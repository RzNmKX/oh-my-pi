import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TTS_LOCAL_MODELS } from "@oh-my-pi/pi-coding-agent/tts/models";
import { createRemoteSpeechStream } from "@oh-my-pi/pi-coding-agent/tts/remote-stream";
import { ttsClient } from "@oh-my-pi/pi-coding-agent/tts/tts-client";
import { resolveSpeechTarget, Vocalizer, type VocalizerPlayer } from "@oh-my-pi/pi-coding-agent/tts/vocalizer";
import { decodeWav, encodeWav } from "@oh-my-pi/pi-coding-agent/tts/wav";

/** Build a WAV with arbitrary chunks so decoder paths beyond encodeWav's canonical layout are exercised. */
function buildWav(chunks: Array<{ id: string; body: Uint8Array }>): Uint8Array {
	const size = 12 + chunks.reduce((sum, chunk) => sum + 8 + chunk.body.length + (chunk.body.length & 1), 0);
	const out = new Uint8Array(size);
	const view = new DataView(out.buffer);
	const ascii = (offset: number, text: string) => {
		for (let i = 0; i < 4; i += 1) out[offset + i] = text.charCodeAt(i);
	};
	ascii(0, "RIFF");
	view.setUint32(4, size - 8, true);
	ascii(8, "WAVE");
	let offset = 12;
	for (const chunk of chunks) {
		ascii(offset, chunk.id);
		view.setUint32(offset + 4, chunk.body.length, true);
		out.set(chunk.body, offset + 8);
		offset += 8 + chunk.body.length + (chunk.body.length & 1);
	}
	return out;
}

function fmtChunk(audioFormat: number, channels: number, sampleRate: number, bitsPerSample: number): Uint8Array {
	const body = new Uint8Array(16);
	const view = new DataView(body.buffer);
	const blockAlign = channels * (bitsPerSample / 8);
	view.setUint16(0, audioFormat, true);
	view.setUint16(2, channels, true);
	view.setUint32(4, sampleRate, true);
	view.setUint32(8, sampleRate * blockAlign, true);
	view.setUint16(12, blockAlign, true);
	view.setUint16(14, bitsPerSample, true);
	return body;
}

describe("decodeWav", () => {
	test("round-trips encodeWav PCM16 output within one quantization step", () => {
		const samples = new Float32Array([0, 0.5, -0.5, 1, -1, 0.123]);
		const decoded = decodeWav(encodeWav(samples, 24_000));
		expect(decoded.sampleRate).toBe(24_000);
		expect(decoded.pcm.length).toBe(samples.length);
		for (let i = 0; i < samples.length; i += 1) {
			expect(Math.abs(decoded.pcm[i]! - samples[i]!)).toBeLessThanOrEqual(1 / 32_767);
		}
	});

	test("skips odd-sized chunks before data and downmixes float32 stereo to mono", () => {
		const data = new Uint8Array(16);
		const view = new DataView(data.buffer);
		// Two stereo frames: (0.2, 0.4) and (-1, 1).
		[0.2, 0.4, -1, 1].forEach((value, index) => view.setFloat32(index * 4, value, true));
		const wav = buildWav([
			{ id: "fmt ", body: fmtChunk(3, 2, 22_050, 32) },
			{ id: "LIST", body: new Uint8Array([1, 2, 3]) },
			{ id: "data", body: data },
		]);

		const decoded = decodeWav(wav);

		expect(decoded.sampleRate).toBe(22_050);
		expect(decoded.pcm.length).toBe(2);
		expect(decoded.pcm[0]).toBeCloseTo(0.3, 6);
		expect(decoded.pcm[1]).toBeCloseTo(0, 6);
	});

	test("clamps a placeholder data size to the bytes actually present", () => {
		const wav = encodeWav(new Float32Array([0.25, -0.25]), 16_000);
		new DataView(wav.buffer).setUint32(40, 0xffff_ffff, true);
		expect(decodeWav(wav).pcm.length).toBe(2);
	});

	test("rejects non-WAV bytes and unsupported encodings", () => {
		expect(() => decodeWav(new TextEncoder().encode("ID3 not a wav file"))).toThrow("Not a WAVE file");
		const adpcm = buildWav([
			{ id: "fmt ", body: fmtChunk(2, 1, 24_000, 4) },
			{ id: "data", body: new Uint8Array(6) },
		]);
		expect(() => decodeWav(adpcm)).toThrow("Unsupported WAVE sample format");
	});
});

interface RecordingPlayer extends VocalizerPlayer {
	starts: number[];
	written: Float32Array[];
}

function recordingPlayer(): RecordingPlayer {
	const player: RecordingPlayer = {
		starts: [],
		written: [],
		start: sampleRate => void player.starts.push(sampleRate),
		write: pcm => void player.written.push(pcm),
		setGain: () => {},
		end: async () => {},
		stop: () => {},
	};
	return player;
}

describe("vocalizer with an HTTP speech model", () => {
	let authStorage: AuthStorage;
	let tempDir: string;
	let server: Bun.Server<undefined>;
	let requests: Array<{ path: string; body: Record<string, unknown> }>;
	let respond: () => Response;

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-remote-tts-"));
		requests = [];
		respond = () => new Response(encodeWav(new Float32Array([0.1, 0.2, 0.3]), 24_000));
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				requests.push({
					path: new URL(request.url).pathname,
					body: (await request.json()) as Record<string, unknown>,
				});
				return respond();
			},
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		server.stop(true);
		authStorage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	const role = { speech: "qwen-tts/qwen3-tts" };
	const cloud = { modelRoles: role, "speech.cloud": true, "speech.enabled": true };

	function registryWith(settings: Settings): ModelRegistry {
		const modelsPath = path.join(tempDir, "models.yml");
		fs.writeFileSync(
			modelsPath,
			[
				"providers:",
				"  qwen-tts:",
				`    baseUrl: http://127.0.0.1:${server.port}/v1`,
				"    auth: none",
				"    models:",
				"      - id: qwen3-tts",
				"        api: openai-speech",
				"",
			].join("\n"),
		);
		return new ModelRegistry(authStorage, modelsPath, { settings });
	}

	test("the local model is the default and a remote role alone is not cloud consent", () => {
		const unset = Settings.isolated();
		const registry = registryWith(unset);
		const local = { kind: "local", modelKey: TTS_LOCAL_MODELS[0].key } as const;
		expect(resolveSpeechTarget({ settings: unset, registry })).toEqual(local);
		expect(resolveSpeechTarget({ settings: Settings.isolated({ modelRoles: role }), registry })).toEqual(local);
		const target = resolveSpeechTarget({ settings: Settings.isolated(cloud), registry });
		expect(target.kind).toBe("remote");
		expect(target.kind === "remote" && `${target.model.provider}/${target.model.id}`).toBe(role.speech);
	});

	test("offline speech uses only the session provider and never falls through to another engine", async () => {
		const settings = Settings.isolated({ ...cloud, "models.offline": true });
		const registry = registryWith(settings);
		const local = spyOn(ttsClient, "synthesizeStream");
		const player = recordingPlayer();
		const vocalizer = new Vocalizer(() => player);
		let provider = "anthropic";
		const source = { settings, registry, getSessionProvider: () => provider };
		vocalizer.setModelSource(source);
		expect(resolveSpeechTarget(source).kind).toBe("local");
		vocalizer.speak("Not allowed.");
		await vocalizer.idle();
		expect(requests).toHaveLength(0);
		expect(local).not.toHaveBeenCalled();
		provider = "qwen-tts";
		expect(resolveSpeechTarget(source).kind).toBe("remote");
		vocalizer.speak("Same provider.");
		await vocalizer.idle();
		expect(player.written).toHaveLength(1);
		expect(requests[0]!.body).not.toHaveProperty("voice");
	});

	test("posts each segment as a WAV request and plays decoded audio in order", async () => {
		const settings = Settings.isolated({ ...cloud, "speech.remoteVoice": "vivian", "speech.speed": 1.25 });
		const registry = registryWith(settings);
		const resolver = spyOn(registry, "resolver");
		const player = recordingPlayer();
		const vocalizer = new Vocalizer(() => player);
		vocalizer.setModelSource({ settings, registry, getSessionId: () => "session-1" });
		respond = () => new Response(encodeWav(new Float32Array([requests.length / 4]), 24_000));
		vocalizer.speak("First sentence here. Second sentence here.");
		await vocalizer.idle();

		expect(resolver).toHaveBeenCalledWith(expect.objectContaining({ id: "qwen3-tts" }), "session-1");
		expect(requests.map(request => request.body.input)).toEqual(["First sentence here.", "Second sentence here."]);
		for (const request of requests) {
			expect(request.path).toBe("/v1/audio/speech");
			expect(request.body).toMatchObject({
				model: "qwen3-tts",
				response_format: "wav",
				voice: "vivian",
				speed: 1.25,
			});
		}
		expect(player.starts).toEqual([24_000]);
		expect(player.written.map(pcm => pcm[0])).toEqual([0.25, 0.5]);
	});

	test("an HTTP failure with no configured fallbacks plays nothing and does not run Phonon", async () => {
		const settings = Settings.isolated({ ...cloud, "retry.fallbackChains": { speech: [] } });
		const registry = registryWith(settings);
		respond = () => new Response("model not loaded", { status: 400 });
		const localStream = spyOn(ttsClient, "synthesizeStream");
		const local = spyOn(ttsClient, "synthesize");
		const player = recordingPlayer();
		const vocalizer = new Vocalizer(() => player);
		vocalizer.setModelSource({ settings, registry });
		vocalizer.speak("This should fail.");
		await vocalizer.idle();

		expect(requests).toHaveLength(1);
		expect(player.starts).toEqual([]);
		expect(localStream).not.toHaveBeenCalled();
		expect(local).not.toHaveBeenCalled();
	});

	test("a malformed response fails the single-target stream and skips queued segments", async () => {
		const settings = Settings.isolated(cloud);
		const target = resolveSpeechTarget({ settings, registry: registryWith(settings) });
		if (target.kind !== "remote") throw new Error("expected HTTP model");
		respond = () => new Response("not a WAV");
		const stream = createRemoteSpeechStream(target.model, { apiKey: target.apiKey });
		stream.push("First.");
		stream.push("Second.");
		stream.end();
		await expect(stream.chunks.next()).rejects.toThrow("Not a WAVE file");
		expect(requests).toHaveLength(1);
	});

	test("an abort closes the iterator and stops queued requests", async () => {
		const settings = Settings.isolated(cloud);
		const target = resolveSpeechTarget({ settings, registry: registryWith(settings) });
		if (target.kind !== "remote") throw new Error("expected HTTP model");
		const abort = new AbortController();
		respond = () => {
			abort.abort();
			return new Response("cancelled", { status: 400 });
		};
		const stream = createRemoteSpeechStream(target.model, { apiKey: target.apiKey, signal: abort.signal });
		stream.push("First.");
		stream.push("Second.");
		stream.end();
		expect((await stream.chunks.next()).done).toBe(true);
		expect(requests).toHaveLength(1);
	});

	test("omp say uses the remote role without vocalization and saves all segments in one WAV", async () => {
		const settings = Settings.isolated(cloud);
		registryWith(settings);
		const home = path.join(tempDir, "home");
		const agent = path.join(home, ".omp", "agent");
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({ modelRoles: role, speech: { cloud: true, remoteVoice: "default-voice" } }),
		);
		fs.copyFileSync(path.join(tempDir, "models.yml"), path.join(agent, "models.yml"));
		const out = path.join(tempDir, "speech.wav");
		const cli = path.resolve(import.meta.dir, "../../src/cli.ts");
		const child = Bun.spawn(
			[process.execPath, cli, "say", "Hello there. How are you?", "--voice", "vivian", "--speed", "1.1", "--out", out],
			{
				cwd: tempDir,
				env: { HOME: home, USERPROFILE: home, PATH: Bun.env.PATH, PI_TEST_RUNTIME: "1" },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		expect(exitCode, stderr).toBe(0);
		expect(requests.map(request => request.body.input)).toEqual(["Hello there.", "How are you?"]);
		expect(requests[0]!.body).toMatchObject({ voice: "vivian", speed: 1.1, response_format: "wav" });
		const audio = decodeWav(await Bun.file(out).bytes());
		expect(audio.sampleRate).toBe(24_000);
		expect(audio.pcm).toHaveLength(6);
	}, 20_000);
});
