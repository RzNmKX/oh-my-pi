import type { Model } from "@oh-my-pi/pi-ai";
import { type SpeechOptions, synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { toError } from "@oh-my-pi/pi-utils";
import { resolveTtsSpeed } from "./models";
import { AudioChunkChannel, type TtsAudio, type TtsStreamHandle } from "./tts-client";
import { decodeWav, resamplePcm } from "./wav";

export interface RemoteSpeechStreamOptions extends SpeechOptions {
	voice?: string;
	speed?: number;
}

/** The provider answered, but the audio cannot be played as WAV. */
export class UndecodableSpeechError extends Error {
	override readonly name = "UndecodableSpeechError";
}

/** One WAV request. Omit an unset voice so the media API can apply the model's own default. */
export async function synthesizeRemoteSegment(
	model: Model,
	text: string,
	options: RemoteSpeechStreamOptions,
): Promise<TtsAudio> {
	const { audio } = await synthesizeSpeech(
		model,
		{
			text,
			format: "wav",
			...(options.voice ? { voice: options.voice } : {}),
			...(model.api === "openai-speech" && options.speed !== undefined ? { speed: resolveTtsSpeed(options.speed) } : {}),
		},
		options,
	);
	options.signal?.throwIfAborted();
	try {
		const decoded = decodeWav(audio);
		if (!decoded.sampleRate || !decoded.pcm.length) throw new Error("WAVE file has no playable audio");
		return decoded;
	} catch (error) {
		throw new UndecodableSpeechError(toError(error).message);
	}
}

/** `omp say` has one target: surface a failed segment rather than saving an incomplete WAV. */
export function createRemoteSpeechStream(model: Model, options: RemoteSpeechStreamOptions): TtsStreamHandle {
	return createSegmentStream(options.signal, text => synthesizeRemoteSegment(model, text, options));
}

/**
 * Serialize requests while playback drains concurrently. Keep the first sample rate
 * even when the vocalizer switches models. A null segment ends playback quietly;
 * a rejected request fails the iterator and cancels the rest of the queue.
 */
export function createSegmentStream(
	signal: AbortSignal | undefined,
	synthesize: (text: string) => Promise<TtsAudio | null>,
): TtsStreamHandle {
	let ended = false;
	let closed = false;
	let index = 0;
	let sampleRate: number | undefined;
	let tail = Promise.resolve();
	const channel = new AudioChunkChannel(() => {
		closed = true;
		signal?.removeEventListener("abort", close);
	});
	function close(): void {
		channel.close();
	}
	if (signal?.aborted) close();
	else signal?.addEventListener("abort", close, { once: true });

	return {
		push(text: string): void {
			if (ended || closed) return;
			tail = tail.then(async () => {
				if (closed) return;
				try {
					const audio = await synthesize(text);
					if (!audio || closed) return close();
					sampleRate ??= audio.sampleRate;
					channel.push({
						index: index++,
						text,
						pcm: resamplePcm(audio.pcm, audio.sampleRate, sampleRate),
						sampleRate,
					});
				} catch (error) {
					channel.fail(toError(error));
				}
			});
		},
		end(): void {
			if (ended || closed) return;
			ended = true;
			void tail.then(close);
		},
		chunks: channel.iterator(),
	};
}
