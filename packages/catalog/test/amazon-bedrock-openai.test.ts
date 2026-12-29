import { expect, test } from "bun:test";
import { apiRouteFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { sharedModelCachePrefix } from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";
import { DEFAULT_MODEL_PER_PROVIDER, PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { filterModelsDevCatalogRows } from "@oh-my-pi/pi-catalog/provider-models/models-dev-policies";
import { bedrockMantleModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { fixtureModel } from "./helpers/ucatalog1";

const mantle = "bedrock-mantle";
const bedrock = "amazon-bedrock";
const baseUrl = "https://bedrock-mantle.{region}.api.aws/openai/v1";
const luna = "openai.gpt-5.6-luna";
const preview = "openai.gpt-5.7-preview";

test("seeds a usable Responses roster but does not bundle account-scoped discovery", () => {
	const seeds = seedModels(mantle);
	const defaultId = DEFAULT_MODEL_PER_PROVIDER[mantle];
	expect(seeds.map(model => model.id)).toContain(defaultId);
	for (const model of seeds) expect(model).toMatchObject({ provider: mantle, api: "openai-responses", baseUrl });
	expect(PROVIDER_DESCRIPTORS.find(descriptor => descriptor.providerId === mantle)?.catalogDiscovery).toBeUndefined();
});

test("uses the regional account roster instead of keeping inaccessible bundled models", async () => {
	const requests: string[] = [];
	const fetch: FetchImpl = async input => {
		requests.push(String(input));
		return Response.json({ data: [{ id: luna }, { id: preview }] });
	};
	const options = bedrockMantleModelManagerOptions({
		authenticated: true,
		baseUrl: "https://bedrock-mantle.eu-west-2.api.aws/openai/v1",
		fetch,
	});
	const { models, stale } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
	expect(stale).toBe(false);
	expect(requests).toEqual(["https://bedrock-mantle.eu-west-2.api.aws/v1/models"]);
	expect(models.map(model => model.id).sort()).toEqual([luna, preview]);
	expect(models.find(model => model.id === luna)).toMatchObject({
		api: "openai-responses",
		baseUrl: "https://bedrock-mantle.eu-west-2.api.aws/openai/v1",
		cost: { input: 0.22, output: 1.32, cacheRead: 0.022, cacheWrite: 0.275 },
	});
});

test("limits discovery to available frontier models while retaining explicit open-weight wire routes", async () => {
	const claude = "anthropic.claude-opus-4-7";
	const glm = "zai.glm-5";
	const qwen = "qwen.qwen3-32b";
	const unlisted = "openai.gpt-7-preview";
	const oss = "openai.gpt-oss-120b";
	const gemma = "google.gemma-4-31b";
	const grok = "xai.grok-4.3";
	const fetch: FetchImpl = async () =>
		Response.json({
			data: [
				{ id: claude, status: "available" },
				{ id: glm, status: "available" },
				{ id: qwen, status: "available" },
				{ id: oss, status: "available" },
				{ id: gemma, status: "available" },
				{ id: unlisted, status: "available" },
				{ id: luna, status: "available" },
				{ id: grok, status: "available" },
				{ id: "anthropic.claude-fable-5", status: "unavailable" },
			],
		});
	const options = bedrockMantleModelManagerOptions({ authenticated: true, fetch });
	const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
	const byId = new Map(models.map(model => [model.id, model]));
	expect([...byId.keys()].sort()).toEqual([claude, unlisted, luna, grok].sort());

	const runtimeClaude = getBundledModel(bedrock, claude);
	expect(byId.get(claude)).toMatchObject({
		api: "anthropic-messages",
		baseUrl: "https://bedrock-mantle.{region}.api.aws/anthropic",
		name: runtimeClaude.name,
		cost: runtimeClaude.cost,
	});
	for (const id of [glm, qwen, oss]) expect(apiRouteFor(mantle, id)?.api).toBe("openai-completions");
	expect(apiRouteFor(mantle, gemma)?.api).toBe("openai-responses");
	// Grok is a non-OpenAI model Mantle serves only on its Responses endpoint.
	for (const id of [luna, grok]) expect(byId.get(id)).toMatchObject({ api: "openai-responses", baseUrl });
	// No Runtime row to price it from: unknown, never advertised as free.
	expect(byId.get(unlisted)).toMatchObject({ api: "openai-responses", name: unlisted, pricingStatus: "unknown" });
});

const west = "https://bedrock-mantle.us-west-2.api.aws";
const east = "https://bedrock-mantle.us-east-1.api.aws";
const denied = "https://bedrock-mantle.us-east-2.api.aws";

test("merges regional rosters in preference order and pins the wire and price for each model", async () => {
	const astra = "openai.gpt-6.3-astra";
	const snapshot = "openai.gpt-5.4-2026-03-05";
	const fable = "anthropic.claude-fable-5";
	const haiku = "anthropic.claude-haiku-4-5";
	const grok = "xai.grok-4.6";
	const catalogFetch: FetchImpl = async () => Response.json({
		"amazon-bedrock": {
			models: {
				[astra]: {
					name: "GPT-6.3 Astra",
					reasoning: true,
					modalities: { input: ["text", "image"], output: ["text"] },
					cost: { input: 8.8, output: 44, cache_read: 0.44, cache_write: 11 },
					limit: { context: 1_050_000, output: 128_000 },
				},
				[fable]: { name: "Claude Fable 5", cost: { input: 11, output: 55, cache_read: 1.1, cache_write: 13.75 } },
				[grok]: { name: "Grok 4.6", cost: { input: 2.2, output: 6.6 } },
				[luna]: { name: "Updated Luna", cost: { input: 0.3, output: 1.8 } },
			},
		},
		anthropic: {
			models: {
				"claude-haiku-4-5": {
					name: "Claude Haiku 4.5",
					tool_call: true,
					cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
					limit: { context: 200_000, output: 64_000 },
				},
			},
		},
	});
	const requests: string[] = [];
	const fetch: FetchImpl = async input => {
		const url = String(input);
		requests.push(url);
		if (url === `${west}/v1/models`) {
			return Response.json({ data: [{ id: luna }, { id: grok }, { id: astra, status: "unavailable" }] });
		}
		if (url === `${east}/v1/models`) {
			return Response.json({ data: [luna, snapshot, astra, fable, haiku].map(id => ({ id, status: "available" })) });
		}
		return new Response("forbidden", { status: 403 });
	};
	const options = bedrockMantleModelManagerOptions({
		authenticated: true,
		discoveryBaseUrls: [`${west}/openai/v1`, `${east}/anthropic/`, `${denied}/v1`],
		fetch,
		catalogFetch,
	});
	const models = await options.fetchDynamicModels?.();
	expect(requests.sort()).toEqual([west, east, denied].map(origin => `${origin}/v1/models`).sort());
	expect(models?.map(row => row.id).sort()).toEqual([luna, grok, snapshot, astra, fable, haiku].sort());
	const byId = new Map(models?.map(row => [row.id, row]));
	expect(byId.get(luna)).toMatchObject({ baseUrl: `${west}/openai/v1`, cost: { input: 0.3, output: 1.8 } });
	expect(byId.get(grok)).toMatchObject({
		api: "openai-responses",
		baseUrl: `${west}/openai/v1`,
		cost: { input: 2.2, output: 6.6 },
	});
	expect(byId.get(astra)).toMatchObject({
		name: "GPT-6.3 Astra",
		api: "openai-responses",
		baseUrl: `${east}/openai/v1`,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 8.8, output: 44, cacheRead: 0.44, cacheWrite: 11 },
		contextWindow: 1_050_000,
		maxTokens: 128_000,
	});
	expect(byId.get(fable)).toMatchObject({
		api: "anthropic-messages",
		baseUrl: `${east}/anthropic`,
		cost: { input: 11, output: 55, cacheRead: 1.1, cacheWrite: 13.75 },
	});
	expect(byId.get(haiku)).toMatchObject({
		api: "anthropic-messages",
		baseUrl: `${east}/anthropic`,
		cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
		contextWindow: 200_000,
	});
	expect(byId.get(snapshot)).toMatchObject({ name: "GPT-5.4 (2026-03-05)", cost: { input: 2.75, output: 16.5 } });
});

test("distinguishes total discovery failure from an authoritative empty roster", async () => {
	const options = bedrockMantleModelManagerOptions({
		authenticated: true,
		discoveryBaseUrls: [west, east],
		fetch: async () => new Response("denied", { status: 403 }),
	});
	expect(await options.fetchDynamicModels?.()).toBeNull();
	const empty = bedrockMantleModelManagerOptions({
		authenticated: true,
		discoveryBaseUrls: [west, east],
		fetch: async input => String(input) === `${west}/v1/models`
			? Response.json({ data: [{ id: luna, status: "unavailable" }] })
			: new Response("denied", { status: 403 }),
	});
	expect(await empty.fetchDynamicModels?.()).toEqual([]);
});

test("isolates cache namespaces by credential and ordered endpoint list", () => {
	const cache = (cacheScope: string, discoveryBaseUrls: string[]) =>
		bedrockMantleModelManagerOptions({ cacheScope, discoveryBaseUrls }).cacheProviderId!;
	const first = cache("profile-a", [west, east]);
	expect(first).not.toBe(cache("profile-b", [west, east]));
	expect(first).not.toBe(cache("profile-a", [east, west]));
	expect(first).not.toBe(cache("profile-a", [west]));
	expect(sharedModelCachePrefix(mantle, first)).toBeUndefined();
});

test("filters only the unusable Converse entries for Mantle models", () => {
	const mantleIds = seedModels(mantle).map(model => model.id);
	const toSpec = (id: string, provider = bedrock) => fixtureModel(id, "bedrock-converse-stream", provider);
	const native = toSpec("openai.gpt-oss-120b");
	const other = toSpec(luna, mantle);
	expect(filterModelsDevCatalogRows([...mantleIds.map(id => toSpec(id)), native, other])).toEqual([native, other]);
});
