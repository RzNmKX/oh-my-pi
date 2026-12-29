/**
 * Cloud speech session for the vocalizer: the {@link TtsStreamHandle} contract
 * of the local worker stream, backed by the vocalizer's speech chain.
 *
 * Segments are synthesized as WAV through the active candidate in push order;
 * synthesis of the next segment overlaps playback of the current one. A failing
 * candidate is dropped for the rest of the utterance and the segment moves on to
 * the next one; a `local-inference` candidate synthesizes on-device. When every
 * candidate has failed the stream closes, so playback ends instead of stalling.
 *
 * The player runs at one rate per utterance, so every chunk is resampled to the
 * rate of the utterance's first chunk.
 */
import type { Api, ApiKeyResolver, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { logger } from "@oh-my-pi/pi-utils";
import { createSegmentStream, synthesizeRemoteSegment, UndecodableSpeechError } from "./remote-stream";
import { type TtsAudio, type TtsStreamHandle, ttsClient } from "./tts-client";

export interface CloudSpeechStreamOptions {
	/** Candidates in attempt order: cloud speech models, optionally followed by local ones. */
	chain: readonly Model<Api>[];
	resolveApiKey(model: Model<Api>): ApiKeyResolver;
	/** Session the utterance belongs to. */
	sessionId?: string;
	/** Optional override of each cloud model's default voice. */
	remoteVoice?: string;
	/** Phonon voice and speaking rate (also used by openai-speech). */
	localVoice: string;
	localSpeed: number;
	/** A cloud model failed in a way that retrying cannot fix without a configuration change. */
	onPermanentFailure(model: Model<Api>): void;
	signal: AbortSignal;
}

/** Client statuses that may succeed when the same request is sent again. */
const TRANSIENT_CLIENT_STATUSES = new Set([408, 425, 429]);

/**
 * Missing key, undecodable audio, a non-transient 4xx, or a job that outlived its
 * request: a model too slow to speak bills every segment it never delivers. A `ValidationError`
 * is not permanent: it can come from one segment (a length limit), not the model.
 */
function isPermanentSpeechFailure(error: unknown): boolean {
	if (
		error instanceof AIError.MissingApiKeyError ||
		error instanceof AIError.MediaJobUnsettledError ||
		error instanceof UndecodableSpeechError
	) {
		return true;
	}
	if (!(error instanceof AIError.ProviderHttpError)) return false;
	return error.status >= 400 && error.status < 500 && !TRANSIENT_CLIENT_STATUSES.has(error.status);
}

const modelLabel = (model: Model<Api>): string => `${model.provider}/${model.id}`;

export function createCloudSpeechStream(options: CloudSpeechStreamOptions): TtsStreamHandle {
	const { chain, signal } = options;
	let active = 0;

	const synthesizeWith = async (model: Model<Api>, text: string): Promise<TtsAudio> => {
		if (model.api === "local-inference") {
			const audio = await ttsClient.synthesize(model.id, text, {
				voice: options.localVoice,
				speed: options.localSpeed,
				signal,
			});
			if (!audio) throw new Error("local synthesis returned no audio");
			return audio;
		}
		return synthesizeRemoteSegment(model, text, {
			apiKey: options.resolveApiKey(model),
			signal,
			sessionId: options.sessionId,
			voice: options.remoteVoice,
			speed: options.localSpeed,
		});
	};

	const synthesizeSegment = async (text: string): Promise<TtsAudio | null> => {
		for (; active < chain.length; active += 1) {
			const model = chain[active]!;
			try {
				return await synthesizeWith(model, text);
			} catch (error) {
				if (signal.aborted) return null;
				const message = error instanceof Error ? error.message : String(error);
				if (model.api !== "local-inference" && isPermanentSpeechFailure(error)) {
					options.onPermanentFailure(model);
					logger.warn("vocalizer: speech model failed permanently", { model: modelLabel(model), error: message });
				} else {
					logger.debug("vocalizer: speech candidate failed", { model: modelLabel(model), error: message });
				}
			}
		}
		logger.warn("vocalizer: every speech model failed; the rest of the utterance is silent", {
			chain: chain.map(modelLabel),
		});
		return null;
	};

	return createSegmentStream(signal, synthesizeSegment);
}
