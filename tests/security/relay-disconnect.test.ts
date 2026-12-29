import test from "node:test"
import assert from "node:assert/strict"

import { gateway, relayInput, usageRow } from "./relay-fixture.ts"
import { channelFailCount } from "../../lib/routing/health.ts"
import { relay } from "../../lib/relay/pipeline.ts"
import type { UpstreamCall } from "../../lib/relay/pipeline.ts"

/** What Next aborts req.signal with when the client goes away. Not a DOMException. */
class ResponseAborted extends Error {
	override name = "ResponseAborted"
}

function abortable(): { req: Request; abort: () => void } {
	const controller = new AbortController()
	return {
		req: new Request("https://gateway.test/v1/chat/completions", { method: "POST", signal: controller.signal }),
		abort: () => controller.abort(new ResponseAborted()),
	}
}

/** Sends its frames and then stays open, as a provider does mid-generation. */
function openStream(frames: unknown[]): UpstreamCall {
	return async (_url, _init, { signal }) => new Response(new ReadableStream<Uint8Array>({
		start(controller) {
			for (const frame of frames) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
			signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true })
		},
	}))
}

async function settledRow(): Promise<Record<string, unknown> | null> {
	for (let i = 0; i < 100; i++) {
		const row = await usageRow()
		if (row) return row
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	return null
}

const words = "word ".repeat(400)
const delta = (content: string, finish: string | null = null) => ({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] })

test("a client that hangs up before the reply is not held against the channel", async () => {
	await gateway([{ _id: "c0" }])
	for (let i = 0; i < 3; i++) {
		const { req, abort } = abortable()
		const waiting: UpstreamCall = (_url, _init, { signal }) => new Promise((_resolve, reject) => {
			signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })
			setTimeout(abort, 5)
		})
		await assert.rejects(relay(relayInput({ req, upstream: waiting })), { status: 499 })
		assert.equal((await usageRow())?.status, "aborted")
	}
	assert.equal(await channelFailCount("c0"), 0)
})

test("a stream cut short by the client is logged as aborted, not as a gateway error", async () => {
	await gateway([{ _id: "c0" }])
	const { req, abort } = abortable()
	const response = await relay(relayInput({ req, stream: true, upstream: openStream([delta("hi")]) }))
	const reader = response.body!.getReader()
	await reader.read()
	abort()
	await reader.read().catch(() => {})
	const row = await settledRow()
	assert.equal(row?.status, "aborted")
})

test("hanging up before the usage frame does not make a stream free", async () => {
	await gateway([{ _id: "c0" }])
	const prompt = "please ".repeat(400)
	const response = await relay(relayInput({
		stream: true,
		upstream: openStream([delta(words), delta("", "stop")]),
		body: { model: "m", messages: [{ role: "user", content: [
			{ type: "text", text: prompt },
			// Attachments are not text and must not be charged as if they were.
			{ type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(400_000) } },
		] }] },
	}))
	const reader = response.body!.getReader()
	await reader.read()
	await reader.read()
	await reader.cancel()
	const row = await settledRow()
	assert.equal(row?.status, "aborted")
	const completion = Number(row?.completionTokens)
	const promptTokens = Number(row?.promptTokens)
	assert.ok(completion >= 400 && completion <= 600, `completion ${completion}`)
	assert.ok(promptTokens >= 700 && promptTokens <= 3_000, `prompt ${promptTokens}`)
	assert.ok(Number(row?.quota) > 0)
})

test("a stream abandoned after the provider reported usage is billed what was reported", async () => {
	await gateway([{ _id: "c0", type: "gemini" }])
	const response = await relay(relayInput({
		stream: true,
		upstream: openStream([{ candidates: [{ content: { parts: [{ text: words }] } }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 9 } }]),
	}))
	const reader = response.body!.getReader()
	await reader.read()
	await reader.cancel()
	const row = await settledRow()
	assert.equal(row?.promptTokens, 7)
	assert.equal(row?.completionTokens, 9)
})

test("a stream abandoned before any output costs nothing", async () => {
	await gateway([{ _id: "c0" }])
	const response = await relay(relayInput({ stream: true, upstream: openStream([]) }))
	await response.body!.cancel()
	assert.equal((await settledRow())?.quota, 0)
})
