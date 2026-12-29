import test, { afterEach } from "node:test"
import assert from "node:assert/strict"

import { gateway, json, ORIGIN, provider, relayInput, sse } from "./relay-fixture.ts"
import type { Sent } from "./relay-fixture.ts"
import { modelMappings, usageLogs } from "../../lib/db/index.ts"
import { flushUsageBuffer } from "../../lib/usage/index.ts"
import { listModelsForGroup } from "../../lib/relay/models.ts"
import { candidatesFor } from "../../lib/routing/abilities.ts"
import { setDnsResolver } from "../../lib/upstream/ssrf.ts"
import { relay } from "../../lib/relay/pipeline.ts"
import { POST as responses } from "../../app/api/v1/responses/route.ts"
import { POST as images } from "../../app/api/v1/images/generations/route.ts"
import { POST as compact } from "../../app/api/v1/responses/compact/route.ts"
import { POST as search } from "../../app/api/v1/alpha/search/route.ts"

const originalFetch = globalThis.fetch
afterEach(() => {
	globalThis.fetch = originalFetch
	setDnsResolver(null)
})

/** Runs a route handler against a stubbed network, below the SSRF guard. */
function network(reply: (sent: Sent, index: number) => Response | Promise<Response>): Sent[] {
	const { call, sent } = provider(reply)
	setDnsResolver(async () => ["93.184.216.34"])
	globalThis.fetch = async (url, init) => call(String(url), init ?? {}, {})
	return sent
}

function post(path: string, key: string, body: unknown, headers: Record<string, string> = {}): Request {
	return new Request(ORIGIN + path, {
		method: "POST",
		headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	})
}

test("/v1/responses, its compact variant and /v1/alpha/search reach their own provider paths", async () => {
	const key = await gateway([{ _id: "c0" }])
	const sent = network(() => json({ id: "resp_1", object: "response", output: [], usage: { input_tokens: 1, output_tokens: 1 } }))
	for (const [handler, path] of [[responses, "/v1/responses"], [compact, "/v1/responses/compact"], [search, "/v1/alpha/search"]] as const) {
		const response = await handler(post(path, key, { model: "m", input: "hi" }))
		assert.equal(response.status, 200)
		assert.equal(sent.at(-1)!.url, `https://c0.example.com${path}`)
	}
})

test("a streamed /v1/responses request is not given chat's stream options or chat framing", async () => {
	const key = await gateway([{ _id: "c0" }])
	const sent = network(() => sse([
		{ type: "response.output_text.delta", delta: "hi" },
		{ type: "response.completed", response: { id: "r", model: "m", usage: { input_tokens: 3, output_tokens: 4 } } },
	], true))
	const response = await responses(post("/v1/responses", key, { model: "m", input: "hi", stream: true }))
	const text = await response.text()
	assert.equal(sent[0].body.stream_options, undefined)
	assert.match(text, /^event: response\.output_text\.delta$/m)
	assert.ok(!text.includes("[DONE]"))
})

test("endpoints that cannot be translated skip channels that speak another dialect", async () => {
	const cases = [
		["completions", { model: "m", prompt: "hi" }],
		["embeddings", { model: "m", input: "hi" }],
		["images.generations", { model: "m", prompt: "hi" }],
		["moderations", { model: "m", input: "hi" }],
		["rerank", { model: "m", query: "q", documents: [] }],
	] as const
	for (const [endpoint, body] of cases) {
		await gateway([
			{ _id: "claude", type: "anthropic", priority: 30 },
			{ _id: "google", type: "gemini", priority: 20 },
			{ _id: "openai", priority: 10 },
		])
		const { call, sent } = provider(() => json({ usage: { prompt_tokens: 1, total_tokens: 1 } }))
		const response = await relay(relayInput({ upstream: call, endpoint, body }))
		assert.equal(response.status, 200)
		assert.deepEqual(sent.map((entry) => new URL(entry.url).hostname), ["openai.example.com"], endpoint)
		assert.deepEqual(sent[0].body, body)
	}
})

test("count_tokens never runs a paid completion on an OpenAI channel", async () => {
	await gateway([{ _id: "c0" }])
	const { call, sent } = provider(() => json({ choices: [] }))
	await assert.rejects(relay(relayInput({
		upstream: call, clientDialect: "anthropic", endpoint: "countTokens",
		body: { model: "m", messages: [{ role: "user", content: "hi" }] },
	})), { code: "no_channel_available" })
	assert.equal(sent.length, 0)
})

test("any number of channels of the wrong dialect may precede the right one", async () => {
	await gateway([
		...Array.from({ length: 10 }, (_, index) => ({ _id: `claude${index}`, type: "anthropic" as const, priority: 20 })),
		{ _id: "openai", priority: 10 },
	])
	const { call } = provider(() => json({ data: [] }))
	const response = await relay(relayInput({ upstream: call, endpoint: "embeddings", body: { model: "m", input: "hi" } }))
	assert.equal(response.status, 200)
})

test("/v1/models lists only aliases that can actually be called", async () => {
	const now = new Date()
	const mapping = (from: string, channelId?: string) => ({ _id: `map-${from}`, from, to: "x", createdAt: now, ...(channelId ? { channelId } : {}) })
	const seed = async (specs: Parameters<typeof gateway>[0]) => {
		await gateway(specs)
		for (const doc of [mapping("global-alias"), mapping("vip-alias", "vip"), mapping("open-alias", "open")]) await (await modelMappings()).insertOne(doc)
	}
	const usable = async (names: string[]) => {
		for (const name of names) assert.ok((await candidatesFor("default", name)).length > 0, `${name} is listed but no channel serves it`)
	}
	// Every reachable channel has a fixed list, and no list names an alias.
	await seed([{ _id: "fixed", models: ["real"] }, { _id: "vip", groups: ["vip"] }])
	const fixed = await listModelsForGroup("default")
	assert.deepEqual(fixed, ["real"])
	await usable(fixed)
	// A catch-all channel accepts the global aliases and its own.
	await seed([{ _id: "fixed", models: ["real"] }, { _id: "open" }, { _id: "vip", groups: ["vip"] }])
	const open = await listModelsForGroup("default")
	assert.deepEqual(open, ["global-alias", "open-alias", "real"])
	await usable(open)
})

test("a large batch of embeddings is not taken for a malformed reply", async () => {
	await gateway([{ _id: "c0" }])
	// 150 inputs at 1536 dimensions, as floats: more numbers than the JSON node limit.
	const vector = Array.from({ length: 1536 }, (_, index) => index / 1536)
	const data = Array.from({ length: 150 }, (_, index) => ({ object: "embedding", index, embedding: vector }))
	const { call } = provider(() => json({ object: "list", data, usage: { prompt_tokens: 300, total_tokens: 300 } }))
	const response = await relay(relayInput({ upstream: call, endpoint: "embeddings", body: { model: "m", input: "hi" } }))
	const body = await response.json() as { data: Array<{ embedding: number[] }> }
	assert.equal(body.data.length, 150)
	assert.deepEqual(body.data[149].embedding, vector)
})

test("only flat lists of numbers in an embeddings reply escape the node limit", async () => {
	await gateway([{ _id: "c0" }])
	const nested = Array.from({ length: 250_000 }, () => [])
	for (const [endpoint, payload] of [["embeddings", { data: nested }], ["rerank", { data: Array.from({ length: 250_000 }, () => 1) }]] as const) {
		const { call } = provider(() => json(payload))
		await assert.rejects(relay(relayInput({ upstream: call, endpoint, body: { model: "m", input: "hi" } })), { code: "malformed_upstream_body" }, endpoint)
	}
})

test("a streamed image request works, keeps its final image and is billed", async () => {
	const key = await gateway([{ _id: "c0" }])
	const usage = { input_tokens: 50, output_tokens: 4000, total_tokens: 4050, input_tokens_details: { text_tokens: 50, image_tokens: 0 } }
	const sent = network(() => sse([
		{ type: "image_generation.partial_image", b64_json: "AAAA", partial_image_index: 0 },
		{ type: "image_generation.completed", b64_json: "BBBB", usage },
	], true))
	const response = await images(post("/v1/images/generations", key, { model: "gpt-image-1", prompt: "a cat", stream: true }))
	const text = await response.text()
	// OpenAI refuses this chat option on any other endpoint.
	assert.equal(sent[0].body.stream_options, undefined)
	assert.match(text, /"b64_json":"BBBB"/)
	await flushUsageBuffer()
	const [row] = await (await usageLogs()).find({})
	assert.equal(row.completionTokens, 4000)
	assert.equal(row.promptTokens, 50)
})
