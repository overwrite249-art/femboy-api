import test, { afterEach } from "node:test"
import assert from "node:assert/strict"

import { gateway, json, provider, relayInput } from "./relay-fixture.ts"
import type { Sent } from "./relay-fixture.ts"
import { errorResponse } from "../../lib/http/respond.ts"
import { channelFailCount } from "../../lib/routing/health.ts"
import { relay } from "../../lib/relay/pipeline.ts"
import { setDnsResolver } from "../../lib/upstream/ssrf.ts"
import { guardStream } from "../../lib/upstream/fetch.ts"

const originalFetch = globalThis.fetch
afterEach(() => {
	globalThis.fetch = originalFetch
	setDnsResolver(null)
})

const ok = () => json({ choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
const failure = (message: string, status: number, headers: Record<string, string> = {}) => json({ error: { message } }, status, headers)
const hosts = (sent: Sent[]) => sent.map((entry) => new URL(entry.url).hostname.split(".")[0])

test("requests the provider refuses as wrong do not take the channel out of service", async () => {
	for (const status of [400, 404, 413, 422]) {
		await gateway([{ _id: "c0" }])
		const { call } = provider(() => failure("no such model, or bad parameter", status))
		for (let i = 0; i < 3; i++) await assert.rejects(relay(relayInput({ upstream: call })))
		assert.equal(await channelFailCount("c0"), 0, `HTTP ${status}`)
	}
	// Refused here, before any provider saw it.
	await gateway([{ _id: "c0" }])
	const body = { contents: [{ role: "system", parts: [{ text: "x" }] }] }
	await assert.rejects(relay(relayInput({ upstream: provider(ok).call, clientDialect: "gemini", body })), { status: 400 })
	assert.equal(await channelFailCount("c0"), 0)
	// Faults of the channel still count.
	const { call } = provider(() => failure("overloaded", 503))
	await assert.rejects(relay(relayInput({ upstream: call })))
	assert.equal(await channelFailCount("c0"), 1)
})

test("a provider's 400 about its own account fails over like any other dead credential", async () => {
	for (const message of [
		"API key not valid. Please pass a valid API key.",
		"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
	]) {
		await gateway([{ _id: "first", priority: 20 }, { _id: "second", priority: 10 }])
		const { call, sent } = provider((_sent, index) => index === 0 ? failure(message, 400) : ok())
		const response = await relay(relayInput({ upstream: call }))
		assert.equal(response.status, 200)
		assert.deepEqual(hosts(sent), ["first", "second"])
		assert.equal(await channelFailCount("first"), 1)
	}
})

test("a provider that is out of credit is not reported as the caller being out of quota", async () => {
	await gateway([{ _id: "c0" }])
	const { call } = provider(() => failure("Insufficient Balance", 402))
	const error = await relay(relayInput({ upstream: call })).catch((cause: unknown) => cause)
	const response = errorResponse(error)
	assert.equal(response.status, 502)
	assert.equal(((await response.json()) as { error: { type: string } }).error.type, "api_error")
})

test("failover visits channels in priority order", async () => {
	await gateway([{ _id: "a", priority: 30 }, { _id: "b", priority: 20 }, { _id: "c", priority: 10 }])
	const { call, sent } = provider(() => failure("overloaded", 503))
	await assert.rejects(relay(relayInput({ upstream: call, maxAttempts: 3 })))
	assert.deepEqual(hosts(sent), ["a", "b", "c"])
})

test("a rejected key is retried with the channel's other key", async () => {
	for (const status of [401, 403, 429]) {
		await gateway([{ _id: "c0", keys: ["provider-key-one", "provider-key-two"] }])
		const { call, sent } = provider((entry) =>
			entry.headers.get("authorization") === "Bearer provider-key-one" ? failure("key trouble", status) : ok())
		// Rotation starts anywhere, so ask often enough to land on the bad key.
		for (let i = 0; i < 4; i++) assert.equal((await relay(relayInput({ upstream: call }))).status, 200, `HTTP ${status}`)
		assert.ok(sent.length > 4, "the bad key was never tried")
	}
	// A failure of the provider itself is not worth a second key.
	await gateway([{ _id: "c0", keys: ["provider-key-one", "provider-key-two"] }])
	const { call, sent } = provider(() => failure("down", 500))
	await assert.rejects(relay(relayInput({ upstream: call })))
	assert.equal(sent.length, 1)
})

test("a provider that cannot be reached is skipped, not reported as an internal error", async () => {
	await gateway([{ _id: "dead", priority: 20 }, { _id: "alive", priority: 10 }])
	setDnsResolver(async () => ["93.184.216.34"])
	globalThis.fetch = async (url) => {
		if (String(url).includes("dead")) throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) })
		return ok()
	}
	assert.equal((await relay(relayInput({}))).status, 200)
	await gateway([{ _id: "dead" }])
	await assert.rejects(relay(relayInput({})), { code: "upstream_unreachable", status: 502 })
})

test("a connection lost in the middle of a reply is an upstream error", async () => {
	const source = new ReadableStream<Uint8Array>({
		pull(controller) { controller.error(new TypeError("terminated", { cause: new Error("other side closed") })) },
	})
	const reader = guardStream(source, { maxBytes: 0, idleMs: 0 }).getReader()
	await assert.rejects(reader.read(), { code: "upstream_unreachable", status: 502 })
})

test("an upstream address the guard refuses fails over and does not disclose the host", async () => {
	await gateway([{ _id: "secret-provider", priority: 20 }, { _id: "alive", priority: 10 }])
	setDnsResolver(async (host) => host.startsWith("alive") ? ["93.184.216.34"] : [])
	const seen: string[] = []
	globalThis.fetch = async (url) => { seen.push(String(url)); return ok() }
	assert.equal((await relay(relayInput({}))).status, 200)
	assert.ok(seen.every((url) => url.startsWith("https://alive.")), "the refused address must never be fetched")

	await gateway([{ _id: "secret-provider" }])
	const error = await relay(relayInput({})).catch((cause: unknown) => cause)
	const response = errorResponse(error)
	assert.equal(response.status, 502, "403 would tell the caller that it lacks permission")
	assert.ok(!(await response.text()).includes("secret-provider"))
	assert.equal(seen.length, 1)
})

test("a provider's Retry-After reaches the client", async () => {
	for (const [header, expected] of [["17", "17"], [new Date(Date.now() + 30_000).toUTCString(), /^(29|30)$/], ["soon", null]] as const) {
		await gateway([{ _id: "c0" }])
		const { call } = provider(() => failure("slow down", 429, { "retry-after": header }))
		const response = errorResponse(await relay(relayInput({ upstream: call })).catch((cause: unknown) => cause))
		assert.equal(response.status, 429)
		const value = response.headers.get("retry-after")
		if (expected instanceof RegExp) assert.match(String(value), expected)
		else assert.equal(value, expected)
	}
})

test("only successful requests use up the success window", async () => {
	process.env.DEFAULT_SUCCESS_PER_WINDOW = "2"
	try {
		await gateway([{ _id: "c0" }])
		let healthy = false
		const { call } = provider(() => healthy ? ok() : failure("down", 500))
		for (let i = 0; i < 3; i++) await assert.rejects(relay(relayInput({ upstream: call })), { code: "upstream_error" })
		// A stream that breaks off with an error is not a success either.
		const broken = provider(() => new Response('data: {"error":{"message":"boom"}}\n\n'))
		await (await relay(relayInput({ upstream: broken.call, stream: true }))).text()
		healthy = true
		for (let i = 0; i < 2; i++) assert.equal((await relay(relayInput({ upstream: call }))).status, 200)
		await assert.rejects(relay(relayInput({ upstream: call })), { code: "rate_limit_exceeded" })
	} finally {
		delete process.env.DEFAULT_SUCCESS_PER_WINDOW
	}
})
