import test, { afterEach } from "node:test"
import assert from "node:assert/strict"

import { auth, gateway, json, ORIGIN, provider, usageRow } from "./relay-fixture.ts"
import type { Sent } from "./relay-fixture.ts"
import { usageLogs } from "../../lib/db/index.ts"
import { relayPassthrough } from "../../lib/relay/passthrough.ts"
import type { PassthroughInput } from "../../lib/relay/passthrough.ts"
import { setDnsResolver } from "../../lib/upstream/ssrf.ts"
import { POST as edits } from "../../app/api/v1/images/edits/route.ts"
import { POST as transcriptions } from "../../app/api/v1/audio/transcriptions/route.ts"

const originalFetch = globalThis.fetch
afterEach(() => {
	globalThis.fetch = originalFetch
	setDnsResolver(null)
})

function network(reply: (sent: Sent, index: number) => Response | Promise<Response>): Sent[] {
	const { call, sent } = provider(reply)
	setDnsResolver(async () => ["93.184.216.34"])
	globalThis.fetch = async (url, init) => call(String(url), init ?? {}, {})
	return sent
}

function upload(path: string, key: string, body: BodyInit, contentType: string): Request {
	return new Request(ORIGIN + path, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": contentType }, body })
}

/** A multipart body written out by hand, so that its exact bytes are known. */
function form(fields: Array<[string, string]>, preamble = ""): { body: Uint8Array; contentType: string } {
	const file = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0xff, 0x0d, 0x0a, 0x80])
	const parts = fields.map(([name, value]) => `--XX\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join("")
	const body = Buffer.concat([
		Buffer.from(`${preamble}--XX\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
		file, Buffer.from(`\r\n${parts}--XX--\r\n`),
	])
	return { body: new Uint8Array(body), contentType: "multipart/form-data; boundary=XX" }
}

function speech(overrides: Partial<PassthroughInput>): PassthroughInput {
	return {
		req: new Request(`${ORIGIN}/v1/audio/speech`, { method: "POST" }),
		auth: auth("req-0"),
		endpoint: "audio.speech",
		model: "tts-1",
		bodyBytes: new TextEncoder().encode(JSON.stringify({ model: "tts-1", input: "hello" })),
		contentType: "application/json",
		recordBuffered: false,
		...overrides,
	}
}

test("audio and image edits skip channels that cannot serve them", async () => {
	await gateway([{ _id: "claude", type: "anthropic", priority: 20 }, { _id: "openai", priority: 10 }])
	const { call, sent } = provider(() => new Response("mp3", { headers: { "content-type": "audio/mpeg" } }))
	await (await relayPassthrough(speech({ upstream: call }))).text()
	assert.deepEqual(sent.map((entry) => entry.url), ["https://openai.example.com/v1/audio/speech"])
})

test("a channel's model mapping applies to uploads, and only the name changes", async () => {
	const key = await gateway([{ _id: "c0", modelMapping: { "whisper-1": "whisper-large-v3", "tts-1": "tts-internal" } }])
	const sent = network(() => json({ text: "hi" }))
	const { body, contentType } = form([["model", "whisper-1"], ["language", "uk"]])
	assert.equal((await transcriptions(upload("/v1/audio/transcriptions", key, body as BodyInit, contentType))).status, 200)
	assert.deepEqual(Buffer.from(sent[0].raw as Uint8Array), Buffer.from(form([["model", "whisper-large-v3"], ["language", "uk"]]).body))

	const { call, sent: spoken } = provider(() => new Response("mp3", { headers: { "content-type": "audio/mpeg" } }))
	await (await relayPassthrough(speech({ upstream: call }))).text()
	assert.deepEqual(JSON.parse(new TextDecoder().decode(spoken[0].raw as Uint8Array)), { model: "tts-internal", input: "hello" })
})

test("the model that is checked and billed is the one that is sent", async () => {
	const key = await gateway([{ _id: "c0" }], { allowedModels: ["gpt-image-1", "whisper-1"] })
	const sent = network(() => json({ text: "hi" }))
	// OpenAI takes image edits as JSON too.
	const jsonEdit = JSON.stringify({ model: "gpt-image-expensive", prompt: "x", images: [{ file_id: "f" }] })
	assert.equal((await edits(upload("/v1/images/edits", key, jsonEdit, "application/json"))).status, 403)
	// Two model fields: the check saw the first, a provider may use the last.
	const twice = form([["model", "whisper-1"], ["model", "transcribe-expensive"]])
	assert.equal((await transcriptions(upload("/v1/audio/transcriptions", key, twice.body as BodyInit, twice.contentType))).status, 400)
	// A form that some parsers refuse and others read. Whether this Node can
	// read it (403, the model is not allowed) or not (400), it goes nowhere.
	const odd = form([["model", "transcribe-expensive"]], "ignored preamble\r\n")
	assert.ok([400, 403].includes((await transcriptions(upload("/v1/audio/transcriptions", key, odd.body as BodyInit, odd.contentType))).status))
	assert.equal(sent.length, 0)
	// An omitted model still means the default.
	const plain = form([["language", "uk"]])
	assert.equal((await transcriptions(upload("/v1/audio/transcriptions", key, plain.body as BodyInit, plain.contentType))).status, 200)
})

test("speech is passed on while the provider is still producing it", async () => {
	await gateway([{ _id: "c0" }])
	let finish!: () => void
	const { call } = provider(() => new Response(new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("first"))
			finish = () => { controller.enqueue(new TextEncoder().encode("last")); controller.close() }
		},
	}), { headers: { "content-type": "audio/mpeg" } }))
	const response = await Promise.race([
		relayPassthrough(speech({ upstream: call })),
		new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
	])
	assert.ok(response, "nothing was sent until the whole reply had arrived")
	assert.equal(response.headers.get("content-type"), "audio/mpeg")
	const reader = response.body!.getReader()
	assert.equal(new TextDecoder().decode((await reader.read()).value), "first")
	assert.equal(await (await usageLogs()).findOne({ _id: "req-0" }), null, "settled before it was over")
	finish()
	assert.equal(new TextDecoder().decode((await reader.read()).value), "last")
	assert.equal((await reader.read()).done, true)
	const row = await usageRow("req-0")
	assert.equal(row?.status, "success")
	assert.ok(Number(row?.quota) > 0)
})

test("speech the client stops listening to is settled and logged as aborted", async () => {
	await gateway([{ _id: "c0" }])
	let cancelled = false
	const { call } = provider(() => new Response(new ReadableStream<Uint8Array>({
		start(controller) { controller.enqueue(new TextEncoder().encode("first")) },
		cancel() { cancelled = true },
	}), { headers: { "content-type": "audio/mpeg" } }))
	const response = await Promise.race([
		relayPassthrough(speech({ upstream: call })),
		new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
	])
	assert.ok(response)
	const reader = response.body!.getReader()
	await reader.read()
	await reader.cancel()
	await new Promise((resolve) => setTimeout(resolve, 20))
	const row = await usageRow("req-0")
	assert.equal(row?.status, "aborted")
	assert.ok(Number(row?.quota) > 0)
	assert.equal(cancelled, true)
})
