import { $env } from "@oh-my-pi/pi-utils";
import {
	type BedrockMantleOptions,
	createBedrockMantleAuthenticatedFetch,
	prepareBedrockMantleRequest,
} from "../providers/bedrock-mantle";
import type { Model } from "../types";
import { resolveAwsProfile, resolveAwsRegion } from "../utils/aws-profile";
import { hasAwsCredentialSource, resolveAwsBearerToken } from "./aws";
import type { ProviderTransport } from "./build";

function mantleDiscoveryRegions(): string[] {
	const regions = $env.AWS_BEDROCK_MANTLE_REGIONS?.split(",")
		.map(region => region.trim())
		.filter(Boolean);
	if (regions?.length) return [...new Set(regions)];
	const primary = resolveAwsRegion();
	return primary.startsWith("us-") ? [...new Set([primary, "us-east-1", "us-west-2"])] : [primary];
}

/** Bedrock Mantle request/discovery shaping; auth policy lives in `rules/auth/bedrock-mantle.kdl`. */
export const bedrockMantleTransport: ProviderTransport = {
	prepareRequest: (model, options) =>
		prepareBedrockMantleRequest(model as Model<"openai-responses">, options as BedrockMantleOptions),
	mapSimpleOptions: options => ({ providerOptions: options.providerOptions }),
	prepareModelDiscovery: config => {
		const bearerToken = resolveAwsBearerToken(config.apiKey);
		if (!bearerToken && !hasAwsCredentialSource()) {
			return { ...config, apiKey: undefined, authenticated: false };
		}
		const regions = mantleDiscoveryRegions();
		const template = config.baseUrl?.trim() || "https://bedrock-mantle.{region}.api.aws/openai/v1";
		const discoveryBaseUrls = template.includes("{region}")
			? regions.map(region => template.replaceAll("{region}", encodeURIComponent(region)))
			: [template];
		const cacheScope = bearerToken
			? `bearer:${Bun.hash(bearerToken).toString(36)}`
			: `sigv4:${resolveAwsProfile()}:${$env.AWS_ACCESS_KEY_ID ?? ""}`;
		return {
			authenticated: true,
			baseUrl: discoveryBaseUrls[0],
			discoveryBaseUrls,
			cacheScope,
			// Never sign the shared models.dev request or send the Bedrock bearer token to it.
			catalogFetch: config.catalogFetch ?? config.fetch ?? globalThis.fetch,
			fetch: createBedrockMantleAuthenticatedFetch({
				fetch: config.fetch,
				providerOptions: { bearerToken, region: regions[0] },
			}),
		};
	},
};
