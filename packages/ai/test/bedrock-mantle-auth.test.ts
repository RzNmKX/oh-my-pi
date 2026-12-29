import { expect, test } from "bun:test";
import { clearAwsCredentialCache } from "@oh-my-pi/pi-ai/providers/aws-credentials";
import type { BedrockMantleOptions } from "@oh-my-pi/pi-ai/providers/bedrock-mantle";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { withEnv } from "./helpers";
import { captureRequests, testModel, userMessage } from "./helpers/uai7";

const provider = "bedrock-mantle";
const model = testModel({
	id: "openai.gpt-5.6-sol",
	api: "openai-responses",
	provider,
	baseUrl: "https://bedrock-mantle.{region}.api.aws/openai/v1",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 5.5, output: 33, cacheRead: 0.55, cacheWrite: 6.88 },
	contextWindow: 272_000,
	maxTokens: 128_000,
});
const context = { messages: [userMessage("Say hello")] };
const cleanAwsEnv = {
	AWS_BEARER_TOKEN_BEDROCK: undefined,
	AWS_BEDROCK_MANTLE_REGIONS: undefined,
	AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
	AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
	AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
	AWS_ACCESS_KEY_ID: undefined,
	AWS_SECRET_ACCESS_KEY: undefined,
	AWS_SESSION_TOKEN: undefined,
	AWS_PROFILE: undefined,
	AWS_REGION: undefined,
	AWS_CONFIG_FILE: undefined,
	AWS_SHARED_CREDENTIALS_FILE: undefined,
	AWS_EC2_METADATA_SERVICE_ENDPOINT: undefined,
	AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE: undefined,
	AWS_DEFAULT_REGION: undefined,
	AWS_EC2_METADATA_DISABLED: "true",
};
const sigV4 = { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "example-secret" };
const bearer = { AWS_BEARER_TOKEN_BEDROCK: "test-token" };
const rejected = () => new Response("captured", { status: 418 });
const endpoint = (region: string) => `https://bedrock-mantle.${region}.api.aws/openai/v1`;

function withAws(env: Record<string, string | undefined>, run: () => Promise<void>) {
	return withEnv({ ...cleanAwsEnv, ...env }, async () => {
		clearAwsCredentialCache();
		try {
			await run();
		} finally {
			clearAwsCredentialCache();
		}
	});
}

async function direct(env: Record<string, string | undefined>, options: BedrockMantleOptions = {}) {
	const { fetch, requests } = captureRequests(rejected);
	await withAws(env, async () => {
		await stream(model, context, { ...options, fetch, maxTokens: 16 }).result();
	});
	expect(requests).toHaveLength(1);
	return requests[0]!;
}

test("uses the configured region and Bedrock bearer token", async () => {
	const { url, headers } = await direct({ ...bearer, AWS_REGION: "us-east-2" });
	expect(url).toStartWith(`${endpoint("us-east-2")}/responses`);
	expect(headers.get("authorization")).toBe("Bearer test-token");
});

test("uses the selected profile region when environment regions are absent", async () => {
	await using dir = await TempDir.create("bedrock-mantle-region-");
	const config = dir.join("config");
	await Bun.write(config, "[profile regional]\nregion = eu-west-2\n");
	const { url } = await direct({
		...bearer,
		AWS_PROFILE: "regional",
		AWS_CONFIG_FILE: config,
		AWS_SHARED_CREDENTIALS_FILE: dir.join("missing-credentials"),
	});
	expect(url).toStartWith(`${endpoint("eu-west-2")}/responses`);
});

test.each([
	["bearer token", bearer, "Bearer test-token"],
	["SigV4 credentials", sigV4, "/eu-west-2/bedrock-mantle/aws4_request"],
] as const)("limits %s discovery to the configured non-US region", async (_name, credentials, authorization) => {
	const { fetch, requests } = captureRequests(rejected);
	await withAws({ ...credentials, AWS_REGION: "eu-west-2" }, async () => {
		const config = getProviderDefinition(provider)?.prepareModelDiscovery?.({ fetch });
		expect(config?.authenticated).toBeTrue();
		expect(config?.baseUrl).toBe(endpoint("eu-west-2"));
		expect(config?.discoveryBaseUrls).toEqual([endpoint("eu-west-2")]);
		await config?.fetch?.("https://bedrock-mantle.eu-west-2.api.aws/v1/models", { method: "GET" });
	});
	expect(requests[0]?.headers.get("authorization")).toContain(authorization);
	expect(requests[0]?.body).toBeUndefined();
});

test("does not enable discovery without AWS credentials", async () => {
	await using dir = await TempDir.create("bedrock-mantle-no-credentials-");
	await withAws(
		{ AWS_CONFIG_FILE: dir.join("config"), AWS_SHARED_CREDENTIALS_FILE: dir.join("credentials") },
		async () => {
			const config = getProviderDefinition(provider)?.prepareModelDiscovery?.({});
			expect(config?.authenticated).toBeFalse();
			expect(config?.baseUrl).toBeUndefined();
		},
	);
});

test("signs discovery GETs for each US host without authenticating the reference fetch", async () => {
	const { fetch, requests } = captureRequests(rejected);
	await withAws({ ...sigV4, AWS_REGION: "us-west-2" }, async () => {
		const config = getProviderDefinition(provider)?.prepareModelDiscovery?.({ fetch });
		expect(config?.authenticated).toBeTrue();
		expect(config?.discoveryBaseUrls).toEqual([endpoint("us-west-2"), endpoint("us-east-1")]);
		expect(config?.catalogFetch).toBe(fetch);
		for (const region of ["us-west-2", "us-east-1"]) {
			await config?.fetch?.(`https://bedrock-mantle.${region}.api.aws/v1/models`, { method: "GET" });
			const headers = requests.at(-1)?.headers;
			expect(headers?.get("authorization")).toContain(`/${region}/bedrock-mantle/aws4_request`);
			expect(headers?.has("content-type")).toBeFalse();
		}
	});
});

test("deduplicates ordered regional overrides unless a concrete endpoint is configured", async () => {
	await withAws({ ...sigV4, AWS_BEDROCK_MANTLE_REGIONS: "us-east-1, us-east-2, ,us-east-1" }, async () => {
		const prepare = getProviderDefinition(provider)?.prepareModelDiscovery;
		expect(prepare?.({ baseUrl: model.baseUrl }).discoveryBaseUrls).toEqual([endpoint("us-east-1"), endpoint("us-east-2")]);
		const pinned = endpoint("eu-west-2");
		expect(prepare?.({ baseUrl: pinned }).discoveryBaseUrls).toEqual([pinned]);
	});
});

test("separates discovery scopes by AWS credential source", async () => {
	await withAws({ ...sigV4, AWS_PROFILE: "first" }, async () => {
		const prepare = getProviderDefinition(provider)?.prepareModelDiscovery;
		const first = prepare?.({}).cacheScope;
		Bun.env.AWS_PROFILE = "second";
		const second = prepare?.({}).cacheScope;
		expect(second).not.toBe(first);
		Bun.env.AWS_ACCESS_KEY_ID = "AKIASECOND";
		expect(prepare?.({}).cacheScope).not.toBe(second);
		const tokenScope = prepare?.({ apiKey: "first-token" }).cacheScope;
		expect(tokenScope).not.toContain("first-token");
		expect(prepare?.({ apiKey: "second-token" }).cacheScope).not.toBe(tokenScope);
	});
});

test("signs a pinned regional model for its host rather than the ambient region", async () => {
	const { fetch, requests } = captureRequests(rejected);
	const pinned = { ...model, baseUrl: endpoint("us-east-1") };
	await withAws({ ...sigV4, AWS_REGION: "us-west-2" }, async () => {
		await stream(pinned, context, { fetch, maxTokens: 16 }).result();
	});
	expect(requests[0]?.url).toStartWith(`${pinned.baseUrl}/responses`);
	expect(requests[0]?.headers.get("authorization")).toContain("/us-east-1/bedrock-mantle/aws4_request");
});

test("SigV4-signs with the standard AWS credential chain and its session token", async () => {
	const { url, headers } = await direct({
		...sigV4,
		AWS_SESSION_TOKEN: "test-session-token",
		AWS_REGION: "us-west-2",
	});
	expect(url).toStartWith(`${endpoint("us-west-2")}/responses`);
	expect(headers.get("authorization")).toContain("/us-west-2/bedrock-mantle/aws4_request");
	expect(headers.get("x-amz-security-token")).toBe("test-session-token");
});

test("invalidates cached SigV4 credentials after an authentication rejection", async () => {
	const { fetch, requests } = captureRequests(() => new Response("rejected", { status: 403 }));
	await withAws(
		{ AWS_ACCESS_KEY_ID: "AKIAFIRST", AWS_SECRET_ACCESS_KEY: "first-secret", AWS_REGION: "us-west-2" },
		async () => {
			const options = { fetch, maxTokens: 16 };
			await stream(model, context, options).result();
			Bun.env.AWS_ACCESS_KEY_ID = "AKIASECOND";
			Bun.env.AWS_SECRET_ACCESS_KEY = "second-secret";
			await stream(model, context, options).result();
		},
	);
	expect(requests.map(request => request.headers.get("authorization"))).toEqual([
		expect.stringContaining("Credential=AKIAFIRST/"),
		expect.stringContaining("Credential=AKIASECOND/"),
	]);
});

test.each(["resolved-token", undefined])(
	"honors streamSimple's optional key resolver (%j) and AWS options",
	async token => {
		const { fetch, requests } = captureRequests(rejected);
		let calls = 0;
		await withAws(token ? {} : sigV4, async () => {
			await streamSimple(model, context, {
				apiKey: async () => {
					calls++;
					return token;
				},
				providerOptions: { region: "us-east-2", ...(token ? { profile: "ignored-for-bearer" } : {}) },
				fetch,
				maxTokens: 16,
			}).result();
		});
		expect(calls).toBe(1);
		expect(requests[0]?.url).toStartWith(`${endpoint("us-east-2")}/responses`);
		const auth = requests[0]?.headers.get("authorization");
		if (token) expect(auth).toBe(`Bearer ${token}`);
		else expect(auth).toContain("/us-east-2/bedrock-mantle/aws4_request");
	},
);

test("pi-native transport wins over local Mantle authentication", async () => {
	const { fetch, requests } = captureRequests(rejected);
	const gatewayModel = { ...model, baseUrl: "http://gateway.internal", transport: "pi-native" as const };
	await expect(
		streamSimple(gatewayModel, context, { apiKey: "gateway-token", fetch, maxTokens: 16 }).result(),
	).rejects.toThrow("auth-gateway 418");
	expect(requests[0]?.url).toBe("http://gateway.internal/v1/pi/stream");
});
