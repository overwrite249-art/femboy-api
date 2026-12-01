process.env.CHANNEL_KEY_MASTER = "unit-test-master-key-0123456789abcdef"
process.env.CHANNEL_KEY_VERSION = "1"
process.env.CHANNEL_AUTO_DISABLE_FAILS = "0"
process.env.KEY_PEPPER = "relay-test-pepper"
// Regression tests for the full code review: each one fails on the code
// before the fix it covers.
process.env.IP_HASH_SECRET = "relay-test-ip-secret"

import test from "node:test"
import assert from "node:assert/strict"

import { config } from "../../lib/config/env.ts"
import { channelKeys, channels, setDb, tokens, usageLogs, users } from "../../lib/db/index.ts"
import { MemoryDatabase } from "../../lib/db/memory.ts"
import type { ChannelDoc } from "../../lib/db/types.ts"
import { MemoryRedis } from "../../lib/redis/memory.ts"
import { setRedis } from "../../lib/redis/client.ts"
import { sealSecret } from "../../lib/util/crypto.ts"
import { relay } from "../../lib/relay/pipeline.ts"
import { normalizeUsage } from "../../lib/usage/measure.ts"
import { computeQuota } from "../../lib/usage/billing.ts"
import { defaultPricingFor } from "../../lib/pricing/index.ts"
import { createAnthropicStreamTranslator } from "../../lib/transform/anthropic.ts"
import {
	anthropicToOpenaiRequest,
	createGeminiStreamTranslator,
	geminiToOpenaiRequest,
	openaiToGeminiRequest,
	upstreamUrlFor,
} from "../../lib/transform/index.ts"
import { normalizeOpenaiRequest } from "../../lib/transform/openai.ts"
import { candidatesFor, rebuildAbilities } from "../../lib/routing/abilities.ts"
import { listModelsForGroup } from "../../lib/relay/models.ts"
import { rollupRange } from "../../lib/util/time.ts"
import { usageSummary, upsertPricing } from "../../lib/admin/catalog.ts"
import { persist, buildUsageLog } from "../../lib/usage/index.ts"
import { createTask, refundFailedTask, updateTask } from "../../lib/tasks/index.ts"
import { setUserPassword } from "../../lib/admin/store.ts"
import { verifyPassword } from "../../lib/admin/password.ts"
import { getModelPricing } from "../../lib/pricing/index.ts"
import { middleware } from "../../middleware.ts"
import type { RelayInput, UpstreamCall } from "../../lib/relay/pipeline.ts"
import type { AuthContext } from "../../lib/auth/authenticate.ts"

const UPSTREAM_SECRET = "opaque-provider-credential-fixture"

function channelDoc(type = "openai", baseUrl = "https://api.example.com"): ChannelDoc {
	return {
		_id: "c0",
		name: "c0",
		type: type as ChannelDoc["type"],
		baseUrl,
		status: "enabled",
		priority: 10,
		weight: 0,
		groups: ["default"],
		models: [],
		// The channel calls it something else upstream; the client must never
		// learn that, and must not be billed for it.
		modelMapping: { "gpt-4o": "prod-4o" },
		headers: {},
		autoDisabled: false,
		failCount: 0,
		config: {},
		createdAt: new Date(),
		updatedAt: new Date(),
	}
}

async function fresh(type = "openai"): Promise<void> {
	setDb(new MemoryDatabase())
	setRedis(new MemoryRedis())

	const userCollection = await users()
	await userCollection.insertOne({
		_id: "u1",
		username: "tester",
		displayName: "Tester",
		email: "tester@example.com",
		role: "user",
		status: "enabled",
		group: "default",
		quota: 1_000_000,
		usedQuota: 0,
		quotaLedgerVersion: 2,
		requestCount: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
	})

	const tokenCollection = await tokens()
	await tokenCollection.insertOne({
		_id: "t1",
		userId: "u1",
		name: "test key",
		keyPrefix: "sk-testke",
		keyDigest: "digest",
		keyLast4: "1234",
		status: "enabled",
		quota: 1_000_000,
		usedQuota: 0,
		quotaLedgerVersion: 2,
		unlimitedQuota: false,
		expiresAt: null,
		allowedIps: [],
		allowedModels: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	})

	const channelCollection = await channels()
	await channelCollection.insertOne(channelDoc(type))

	const sealed = await sealSecret(UPSTREAM_SECRET, config.channelKeyMaster, config.channelKeyVersion)
	const keyCollection = await channelKeys()
	await keyCollection.insertOne({
		_id: "k-c0",
		channelId: "c0",
		cipher: sealed.cipher,
		iv: sealed.iv,
		authTag: sealed.authTag,
		keyVersion: sealed.keyVersion,
		fingerprint: sealed.fingerprint,
		status: "enabled",
		index: 0,
		failCount: 0,
		createdAt: new Date(),
	})
}

function authContext(overrides: Partial<AuthContext["identity"]> = {}): AuthContext {
	return {
		identity: {
			tokenId: "t1",
			tokenName: "test key",
			keyPrefix: "sk-testke",
			keyLast4: "1234",
			userId: "u1",
			username: "tester",
			role: "user",
			group: "default",
			unlimitedQuota: false,
			tokenQuota: 1_000_000,
			userQuota: 1_000_000,
			allowedIps: [],
			allowedModels: [],
			rpmLimit: 600,
			tpmLimit: 0,
			...overrides,
		},
		directives: { flags: [] },
		source: "authorization" as AuthContext["source"],
		clientIp: "203.0.113.9",
		ipHash: "hash-of-203.0.113.9",
		requestId: "req-1",
		startedAt: Date.now(),
	}
}

function clientRequest(): Request {
	return new Request("https://gateway.test/v1/chat/completions", {
		method: "POST",
		headers: {
			// The caller's own gateway credential. It must not be forwarded.
			authorization: "Bearer sk-the-clients-own-key",
			"x-api-key": "sk-also-the-clients",
			cookie: "session=secret",
		},
	})
}

type Captured = { url: string; headers: Headers; body: string }

function jsonUpstream(payload: unknown, status = 200) {
	const calls: Captured[] = []
	const call: UpstreamCall = async (url, init) => {
		calls.push({
			url,
			headers: init.headers as Headers,
			body: String(init.body ?? ""),
		})
		return new Response(JSON.stringify(payload), {
			status,
			headers: { "content-type": "application/json" },
		})
	}
	return { call, calls }
}

function sseUpstream(frames: string[]) {
	const call: UpstreamCall = async () =>
		new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					const encoder = new TextEncoder()
					for (const frame of frames) controller.enqueue(encoder.encode(frame))
					controller.close()
				},
			}),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		)
	return call
}

const completion = {
	id: "chatcmpl-x",
	object: "chat.completion",
	model: "prod-4o",
	choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
	usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
}

function baseInput(overrides: Partial<RelayInput> = {}): RelayInput {
	return {
		req: clientRequest(),
		auth: authContext(),
		endpoint: "chat",
		clientDialect: "openai",
		body: { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
		model: "gpt-4o",
		stream: false,
		maxAttempts: 1,
		recordBuffered: false,
		...overrides,
	}
}

async function usageRow(requestId = "req-1"): Promise<Record<string, unknown> | null> {
	const collection = await usageLogs()
	return (await collection.findOne({ _id: requestId })) as Record<string, unknown> | null
}

// ---------------------------------------------------------------------------
// Responses API
// ---------------------------------------------------------------------------

test("the Responses API is sent to /v1/responses, not chat completions", async () => {
	await fresh()
	const { call, calls } = jsonUpstream({
		id: "resp_1", object: "response", model: "prod-4o",
		output: [{ type: "message", content: [{ type: "output_text", text: "hi" }] }],
		usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 800 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 } },
	})
	const response = await relay(baseInput({
		upstream: call, endpoint: "responses",
		body: { model: "gpt-4o", input: "hi" },
	}))
	assert.equal(response.status, 200)
	assert.match(calls[0].url, /\/v1\/responses$/)
	const body = await response.json() as Record<string, unknown>
	assert.equal(body.model, "gpt-4o")
	const row = await usageRow()
	assert.equal(row?.cachedTokens, 800, "cached input tokens must be recognised, not billed at full price")
})

test("a Responses stream keeps event names, captures usage and has no [DONE]", async () => {
	await fresh()
	const event = (type: string, extra: Record<string, unknown>) =>
		`event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`
	const upstream = sseUpstream([
		event("response.created", { response: { id: "r", model: "prod-4o" } }),
		event("response.output_text.delta", { delta: "hel" }),
		event("response.completed", { response: { id: "r", model: "prod-4o", usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 7, output_tokens_details: {} } } }),
	])
	const response = await relay(baseInput({ upstream, stream: true, endpoint: "responses", body: { model: "gpt-4o", input: "hi", stream: true } }))
	const text = await response.text()
	assert.match(text, /event: response\.output_text\.delta/)
	assert.match(text, /event: response\.completed/)
	assert.ok(!text.includes("[DONE]"))
	assert.ok(!text.includes("prod-4o"), "the mapped model must not leak")
	const row = await usageRow()
	assert.equal(row?.promptTokens, 100)
	assert.equal(row?.completionTokens, 7)
})

test("the Responses API is never translated onto a non-OpenAI channel", async () => {
	await fresh("anthropic")
	const { call, calls } = jsonUpstream({})
	await assert.rejects(relay(baseInput({ upstream: call, endpoint: "responses", body: { model: "gpt-4o", input: "x" } })))
	assert.equal(calls.length, 0)
})

test("Responses requests do not get chat's stream_options injected", () => {
	const normalized = normalizeOpenaiRequest({ model: "m", input: "x", stream: true }, { chat: false, injectUsage: false })
	assert.equal(normalized.body.stream_options, undefined)
	assert.equal(normalized.usageInjected, false)
	const chat = normalizeOpenaiRequest({ model: "m", messages: [], stream: true })
	assert.deepEqual(chat.body.stream_options, { include_usage: true })
})

test("Azure routes every endpoint to its own path", () => {
	const azure = { type: "azure", baseUrl: "https://x.openai.azure.com", config: {} } as never
	assert.match(upstreamUrlFor(azure, { endpoint: "images.edits", model: "m" }), /\/images\/edits\?/)
	assert.match(upstreamUrlFor(azure, { endpoint: "audio.translations", model: "m" }), /\/audio\/translations\?/)
	assert.match(upstreamUrlFor(azure, { endpoint: "responses", model: "m" }), /\/openai\/responses\?api-version=/)
})

// ---------------------------------------------------------------------------
// Billing accuracy
// ---------------------------------------------------------------------------

test("streamed Anthropic cache writes keep their premium", () => {
	const translator = createAnthropicStreamTranslator({ model: "claude-sonnet-4" })
	translator.handle({ event: "message_start", data: JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000 } } }), id: null, retry: null, comment: null })
	translator.handle({ event: "message_delta", data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }), id: null, retry: null, comment: null })
	const usage = normalizeUsage(translator.usage())
	assert.equal(usage.cacheWrite5mTokens, 1000)
	const pricing = defaultPricingFor("claude-sonnet-4")
	const streamed = computeQuota(usage, pricing, 1).quota
	const direct = computeQuota(normalizeUsage({ input_tokens: 10, cache_creation_input_tokens: 1000, output_tokens: 5 }), pricing, 1).quota
	assert.equal(streamed, direct, "a stream must bill exactly what the same buffered response bills")
})

test("custom pricing saved with a vendor prefix or capitals applies", async () => {
	await fresh()
	await upsertPricing({ model: "OpenAI/GPT-4o", modelRatio: 9, completionRatio: 2 })
	const pricing = await getModelPricing("gpt-4o")
	assert.equal(pricing.modelRatio, 9)
})

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

test("a failing only channel reports the upstream error, not 'no channel'", async () => {
	await fresh()
	const { call } = jsonUpstream({ error: { message: "overloaded" } }, 503)
	await assert.rejects(relay(baseInput({ upstream: call, maxAttempts: 3, budgetMs: 2_000 })), (error: unknown) => {
		assert.notEqual((error as { code?: string }).code, "no_channel_available")
		return true
	})
})

test("catch-all channels stay candidates next to model-specific ones", async () => {
	await fresh()
	const collection = await channels()
	await collection.insertOne({ ...channelDoc(), _id: "c1", name: "c1", models: ["gpt-4o"], priority: 5 })
	await rebuildAbilities()
	const ids = (await candidatesFor("default", "gpt-4o")).map((c) => c.channelId).sort()
	assert.deepEqual(ids, ["c0", "c1"])
})

test("/v1/models follows the same group grant rule as routing", async () => {
	await fresh()
	const collection = await channels()
	await collection.insertOne({ ...channelDoc(), _id: "c2", name: "c2", groups: ["*"], models: ["claude-x", "*"] })
	await collection.insertOne({ ...channelDoc(), _id: "c3", name: "c3", groups: [], models: ["hidden-model"] })
	const names = await listModelsForGroup("default")
	assert.ok(names.includes("claude-x"))
	assert.ok(!names.includes("hidden-model"))
	assert.ok(!names.includes("*"))
})

// ---------------------------------------------------------------------------
// Dialect conversion
// ---------------------------------------------------------------------------

test("Anthropic images survive conversion to an OpenAI channel", () => {
	const out = anthropicToOpenaiRequest({
		model: "m", max_tokens: 10,
		messages: [{ role: "user", content: [
			{ type: "text", text: "what is this" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
		] }],
	})
	const content = (out.messages as Array<Record<string, unknown>>)[0].content as Array<Record<string, unknown>>
	assert.ok(Array.isArray(content))
	assert.deepEqual(content[1], { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } })
})

test("Gemini function calls get ids that their responses answer", () => {
	const out = geminiToOpenaiRequest({
		contents: [
			{ role: "user", parts: [{ text: "weather?" }] },
			{ role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "Kyiv" } } }] },
			{ role: "user", parts: [{ functionResponse: { name: "get_weather", response: { temp: 3 } } }] },
		],
	}, "m")
	const messages = out.messages as Array<Record<string, unknown>>
	const callId = ((messages[1].tool_calls as Array<Record<string, unknown>>)[0]).id
	assert.equal(messages[2].tool_call_id, callId)
})

test("OpenAI tool results reach Gemini under the function's name", () => {
	const out = openaiToGeminiRequest({
		model: "m",
		messages: [
			{ role: "user", content: "weather?" },
			{ role: "assistant", content: null, tool_calls: [{ id: "call_abc", type: "function", function: { name: "get_weather", arguments: "{}" } }] },
			{ role: "tool", tool_call_id: "call_abc", content: [{ type: "text", text: "3C" }] },
		],
	})
	const contents = out.contents as Array<Record<string, unknown>>
	const response = ((contents[2].parts as Array<Record<string, unknown>>)[0].functionResponse) as Record<string, unknown>
	assert.equal(response.name, "get_weather")
	assert.deepEqual(response.response, { content: "3C" })
})

test("a Gemini stream that calls a tool finishes with tool_calls", () => {
	const translator = createGeminiStreamTranslator({ model: "m" })
	const frame = (payload: unknown) => ({ event: null, data: JSON.stringify(payload), id: null, retry: null, comment: null })
	translator.handle(frame({ candidates: [{ content: { parts: [{ functionCall: { name: "f", args: {} } }] } }] }))
	const last = translator.handle(frame({ candidates: [{ content: { parts: [] }, finishReason: "STOP" }] }))
	const choice = ((last[last.length - 1].choices as Array<Record<string, unknown>>)[0])
	assert.equal(choice.finish_reason, "tool_calls")
})

// ---------------------------------------------------------------------------
// Console data, refunds, passwords, CORS
// ---------------------------------------------------------------------------

test("rollup month ranges match hour buckets", () => {
	assert.deepEqual(rollupRange("202612"), { from: "2026-12", to: "2027-01" })
	assert.ok("2026-12-01T13" >= rollupRange("202612").from && "2026-12-01T13" < rollupRange("202612").to)
})

test("the usage summary counts this month's traffic", async () => {
	await fresh()
	const createdAt = new Date()
	await persist([buildUsageLog({
		requestId: "sum-1", userId: "u1", tokenId: "t1", channelId: "c0", group: "default",
		model: "gpt-4o", mappedModel: "gpt-4o", billedModel: "gpt-4o", endpoint: "chat", dialect: "openai",
		stream: false, quota: 42, elapsedMs: 1, status: "success", httpStatus: 200, ipHash: "h", createdAt,
	})])
	const summary = await usageSummary()
	assert.equal(summary.requests, 1)
	assert.equal(summary.quota, 42)
})

test("a failed async job refunds its charge exactly once", async () => {
	await fresh()
	const task = await createTask({ platform: "suno", action: "generate", userId: "u1", tokenId: "t1", channelId: "c0", model: "suno", quota: 500, tokenLimited: true })
	await updateTask(task.taskId, { status: "failure" })
	assert.equal(await refundFailedTask(task.taskId), 500)
	assert.equal(await refundFailedTask(task.taskId), 0)
	const user = await (await users()).findOne({ _id: "u1" })
	assert.equal(user?.quota, 1_000_500)
	const token = await (await tokens()).findOne({ _id: "t1" })
	assert.equal(token?.quota, 1_000_500)
})

test("setting a password works for console-created accounts and retires sessions", async () => {
	await fresh()
	const updated = await setUserPassword("u1", "a-brand-new-password")
	assert.ok(await verifyPassword("a-brand-new-password", updated))
	assert.ok(updated.sessionsValidAfter instanceof Date)
	await assert.rejects(setUserPassword("u1", "short"))
})

test("relay preflight requests get CORS headers", () => {
	const request = new Request("https://gateway.test/v1/chat/completions", {
		method: "OPTIONS",
		headers: { "access-control-request-headers": "authorization, x-stainless-os, content-type" },
	})
	const response = middleware(request as never)
	assert.ok(response)
	assert.equal(response.status, 204)
	assert.equal(response.headers.get("access-control-allow-origin"), "*")
	assert.match(response.headers.get("access-control-allow-headers") ?? "", /x-stainless-os/)
	assert.equal(middleware(new Request("https://gateway.test/v1/chat/completions", { method: "POST" }) as never), undefined)
})
