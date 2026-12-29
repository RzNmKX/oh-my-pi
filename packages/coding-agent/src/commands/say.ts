/**
 * Speak text or save a single WAV using the speech role's first eligible model.
 * Local Phonon streams through the worker. An opted-in HTTP model receives one
 * WAV request per segment; a failure must not produce a truncated output file.
 */

import { getProjectDir } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { sayHelp as commandHelp } from "../cli/command-help";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { discoverSessionAuthStorage } from "../session/auth-broker-config";
import type { AuthStorage } from "../session/auth-storage";
import { TTS_LOCAL_VOICE_VALUES } from "../tts/models";
import { createRemoteSpeechStream } from "../tts/remote-stream";
import { cfgSpeechRemoteVoice, cfgTtsLocalSpeed, cfgTtsLocalVoice } from "../tts/settings";
import { SpeakableStream } from "../tts/speakable";
import { StreamingAudioPlayer } from "../tts/streaming-player";
import { shutdownTtsClient, type TtsStreamHandle, ttsClient } from "../tts/tts-client";
import { resolveSpeechTarget, type SpeechTarget } from "../tts/vocalizer";
import { encodeWav } from "../tts/wav";

export default class Say extends Command {
	static description = commandHelp.description;
	static args = {
		text: Args.string({ description: "Text to speak (or use --file)" }),
	};

	static flags = {
		voice: Flags.string({ description: "Phonon voice id or remote speech provider's voice name" }),
		speed: Flags.string({ description: "Speaking rate, 0.8–1.3 (1 = normal; default: tts.localSpeed)" }),
		model: Flags.string({ description: "Force a local TTS model key, bypassing the speech role" }),
		file: Flags.string({ char: "f", description: "Read the text to speak from this file" }),
		out: Flags.string({ char: "o", description: "Write WAV to this path instead of playing" }),
	};

	static examples = [
		'omp say "hello world"',
		"omp say --file notes.md --voice edwin --speed 1.2",
		'omp say "hello world" --out /tmp/hello.wav',
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Say);
		if (args.text && flags.file) {
			process.stderr.write(chalk.red("error: pass either text or --file, not both\n"));
			process.exit(1);
		}

		const settings = await Settings.init({ cwd: getProjectDir() });
		const speed = flags.speed === undefined ? cfgTtsLocalSpeed.get(settings) : Number(flags.speed);
		if (!Number.isFinite(speed) || speed <= 0) {
			process.stderr.write(chalk.red(`error: invalid --speed: ${flags.speed}\n`));
			process.exit(1);
		}

		let authStorage: AuthStorage | undefined;
		let unsubscribe: (() => void) | undefined;
		let player: StreamingAudioPlayer | undefined;
		let exitCode = 0;
		try {
			const text = flags.file ? await Bun.file(flags.file).text() : (args.text ?? "");
			const splitter = new SpeakableStream();
			const segments = [...splitter.push(text), ...splitter.flush()];
			if (!segments.length) throw new Error("nothing speakable in the input");

			let target: SpeechTarget;
			if (flags.model !== undefined) {
				target = { kind: "local", modelKey: flags.model };
			} else {
				// Keep credentials alive until the last queued segment has been synthesized.
				authStorage = await discoverSessionAuthStorage(undefined, { settings });
				const registry = new ModelRegistry(authStorage, undefined, { settings });
				target = resolveSpeechTarget({ settings, registry });
			}

			let stream: TtsStreamHandle;
			let label: string;
			let voice: string;
			if (target.kind === "remote") {
				const { model, apiKey } = target;
				label = `${model.provider}/${model.id}`;
				const remoteVoice = flags.voice ?? (cfgSpeechRemoteVoice.get(settings) || undefined);
				stream = createRemoteSpeechStream(model, { apiKey, voice: remoteVoice, speed });
				voice = remoteVoice ?? model.voice ?? "default voice";
			} else {
				label = target.modelKey;
				voice = flags.voice ?? cfgTtsLocalVoice.get(settings);
				if (!TTS_LOCAL_VOICE_VALUES.includes(voice)) {
					throw new Error(`unknown local voice "${voice}"; expected one of ${TTS_LOCAL_VOICE_VALUES.join(", ")}`);
				}
				unsubscribe = ttsClient.onProgress(event => {
					if (event.status === "progress" && typeof event.progress === "number") {
						process.stderr.write(
							`\r${chalk.dim(`downloading ${event.file ?? label}: ${Math.round(event.progress)}%`)}`,
						);
					} else if (event.status === "done" || event.status === "ready") {
						process.stderr.write("\r\x1b[K");
					}
				});
				stream = ttsClient.synthesizeStream(target.modelKey, { voice, speed });
			}
			const noAudio =
				target.kind === "remote"
					? `speech model "${label}" returned no audio`
					: `could not synthesize with local TTS model "${label}". Run \`omp setup speech\` to install it.`;
			for (const segment of segments) stream.push(segment);
			stream.end();

			if (flags.out) {
				const pcms: Float32Array[] = [];
				let total = 0;
				let sampleRate = 0;
				for await (const chunk of stream.chunks) {
					pcms.push(chunk.pcm);
					total += chunk.pcm.length;
					sampleRate = chunk.sampleRate;
				}
				if (total === 0) throw new Error(noAudio);
				const pcm = new Float32Array(total);
				let offset = 0;
				for (const part of pcms) {
					pcm.set(part, offset);
					offset += part.length;
				}
				const wav = encodeWav(pcm, sampleRate);
				await Bun.write(flags.out, wav);
				const durationSec = total / sampleRate;
				process.stdout.write(
					`${chalk.green("saved")} ${flags.out} ` +
						`${chalk.dim(`(${voice}, ${label}, ${durationSec.toFixed(1)}s, ${wav.byteLength} bytes)`)}\n`,
				);
				return;
			}

			player = new StreamingAudioPlayer();
			let spoken = 0;
			let seconds = 0;
			for await (const chunk of stream.chunks) {
				player.start(chunk.sampleRate);
				player.write(chunk.pcm);
				spoken++;
				seconds += chunk.pcm.length / chunk.sampleRate;
			}
			if (spoken === 0) throw new Error(noAudio);
			await player.end();
			process.stdout.write(
				`${chalk.green("spoke")} ${chalk.dim(`(${voice}, ${label}, ${seconds.toFixed(1)}s, ${spoken} segments)`)}\n`,
			);
		} catch (err) {
			player?.stop();
			process.stderr.write(chalk.red(`error: ${err instanceof Error ? err.message : String(err)}\n`));
			exitCode = 1;
		} finally {
			unsubscribe?.();
			authStorage?.close();
			await shutdownTtsClient();
		}

		if (exitCode !== 0) process.exit(exitCode);
	}
}
