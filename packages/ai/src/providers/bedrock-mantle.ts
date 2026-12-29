import { NO_AUTH_SENTINEL } from "../auth-retry";
import { type AwsBedrockProviderOptions, resolveAwsBearerToken } from "../registry/aws";
import type { FetchImpl, Model } from "../types";
import { resolveAwsRegion } from "../utils/aws-profile";
import { createAwsAuthenticatedFetch } from "./aws-fetch";
import type { OpenAIResponsesOptions } from "./openai-responses";

export type BedrockMantleProviderOptions = AwsBedrockProviderOptions;

export interface BedrockMantleOptions extends OpenAIResponsesOptions {
	providerOptions?: BedrockMantleProviderOptions;
}

function resolveBearerToken(options: BedrockMantleOptions): string | undefined {
	const apiKey = options.apiKey === NO_AUTH_SENTINEL ? undefined : options.apiKey;
	return resolveAwsBearerToken(apiKey, options.providerOptions?.bearerToken);
}

/** A concrete Mantle host pins the signing region; templates and proxies use the configured region. */
const MANTLE_HOST = /^bedrock-mantle\.([a-z0-9-]+)\.api\.aws$/;

export function createBedrockMantleAuthenticatedFetch(options: BedrockMantleOptions = {}): FetchImpl {
	const profile = options.providerOptions?.profile;
	const region = resolveAwsRegion(options.providerOptions?.region, profile);
	const bearerToken = resolveBearerToken(options);
	const aws = { service: "bedrock-mantle", region, profile, bearerToken, fetch: options.fetch, signal: options.signal };
	const primary = createAwsAuthenticatedFetch(aws);
	if (bearerToken) return primary;
	// Discovery can reuse one fetch across multiple regions. Delegate signing,
	// credential lookup and rejection invalidation together to the AWS transport.
	const signed: FetchImpl = (input, init) => {
		const url = input instanceof URL ? input : new URL(input instanceof Request ? input.url : input);
		const pinned = MANTLE_HOST.exec(url.hostname)?.[1];
		if (!pinned || pinned === region) return primary(input, init);
		return createAwsAuthenticatedFetch({ ...aws, region: pinned })(input, init);
	};
	return Object.assign(signed, primary.preconnect ? { preconnect: primary.preconnect } : {});
}

export interface PreparedBedrockMantleRequest {
	model: Model<"openai-responses">;
	options: OpenAIResponsesOptions;
}

export function prepareBedrockMantleRequest(
	model: Model<"openai-responses">,
	options: BedrockMantleOptions,
): PreparedBedrockMantleRequest {
	const region = resolveAwsRegion(options.providerOptions?.region, options.providerOptions?.profile);
	const resolvedModel = { ...model, baseUrl: model.baseUrl.replaceAll("{region}", encodeURIComponent(region)) };
	const bearerToken = resolveBearerToken(options);
	if (bearerToken) {
		return { model: resolvedModel, options: { ...options, apiKey: bearerToken } };
	}
	return {
		model: resolvedModel,
		options: {
			...options,
			apiKey: NO_AUTH_SENTINEL,
			fetch: createBedrockMantleAuthenticatedFetch(options),
		},
	};
}
