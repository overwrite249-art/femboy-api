/**
 * Shared setup for the request-path regression tests: an in-memory gateway
 * with real accounting, whose provider is a stub that records what it was sent.
 */
process.env.CHANNEL_KEY_MASTER = "unit-test-master-key-0123456789abcdef"
process.env.CHANNEL_KEY_VERSION = "1"
process.env.CHANNEL_AUTO_DISABLE_FAILS = "0"
process.env.KEY_PEPPER = "relay-test-pepper"
process.env.IP_HASH_SECRET = "relay-test-ip-secret"
process.env.MIN_AUTH_LATENCY_MS = "0"

import { config } from "../../lib/config/env.ts"
import { channelKeys, channels, setDb, tokens, usageLogs, users } from "../../lib/db/index.ts"
import { MemoryDatabase } from "../../lib/db/memory.ts"
import type { ChannelDoc } from "../../lib/db/types.ts"
import { MemoryRedis } from "../../lib/redis/memory.ts"
import { setRedis } from "../../lib/redis/client.ts"
import { sealSecret } from "../../lib/util/crypto.ts"
import { generateApiKey } from "../../lib/auth/keys.ts"
import type { AuthContext } from "../../lib/auth/authenticate.ts"
import type { RelayInput, UpstreamCall } from "../../lib/relay/pipeline.ts"

export type ChannelSpec = Partial<ChannelDoc> & { _id: string; keys?: string[] }

export const ORIGIN = "https://gateway.test"

/** Seeds one funded user with a working key, plus the given channels. */
export async function gateway(specs: ChannelSpec[], token: { allowedModels?: string[] } = {}): Promise<string> {
	setDb(new MemoryDatabase())
	setRedis(new MemoryRedis())
	const now = new Date()
	const generated = await generateApiKey()
	await (await users()).insertOne({
		_id: "u1", username: "tester", displayName: "Tester", email: "tester@example.com",
		role: "user", status: "enabled", group: "default", quota: 100_000_000, usedQuota: 0,
		quotaLedgerVersion: 2, requestCount: 0, createdAt: now, updatedAt: now,
	})
	await (await tokens()).insertOne({
		_id: "t1", userId: "u1", name: "test key", keyPrefix: generated.prefix, keyDigest: generated.digest,
		keyLast4: generated.last4, status: "enabled", quota: 100_000_000, usedQuota: 0,
		quotaLedgerVersion: 2, unlimitedQuota: false, expiresAt: null, allowedIps: [],
		allowedModels: token.allowedModels ?? [], rpmLimit: 6000, createdAt: now, updatedAt: now,
	})
	for (const { keys = ["provider-secret-" + "fixture"], ...spec } of specs) {
		await (await channels()).insertOne({
			name: spec._id, type: "openai", baseUrl: `https://${spec._id}.example.com`, status: "enabled",
			priority: 10, weight: 0, groups: ["default"], models: [], modelMapping: {}, headers: {},
			autoDisabled: false, failCount: 0, config: {}, createdAt: now, updatedAt: now, ...spec,
		})
		for (const [index, secret] of keys.entries()) {
			const sealed = await sealSecret(secret, config.channelKeyMaster, config.channelKeyVersion)
			await (await channelKeys()).insertOne({
				_id: `k-${spec._id}-${index}`, channelId: spec._id, ...sealed,
				status: "enabled", index, failCount: 0, createdAt: now,
			})
		}
	}
	return generated.key
}

export function auth(requestId = "req-1", identity: Partial<AuthContext["identity"]> = {}): AuthContext {
	return {
		identity: {
			tokenId: "t1", tokenName: "test key", keyPrefix: "sk-testke", keyLast4: "1234", userId: "u1",
			username: "tester", role: "user", group: "default", unlimitedQuota: false,
			tokenQuota: 100_000_000, userQuota: 100_000_000, allowedIps: [], allowedModels: [],
			rpmLimit: 6000, tpmLimit: 0, ...identity,
		},
		directives: { flags: [] },
		source: "authorization" as AuthContext["source"],
		clientIp: "203.0.113.9",
		ipHash: "hash",
		requestId,
		startedAt: Date.now(),
	}
}

let relays = 0

export function relayInput(overrides: Partial<RelayInput> = {}): RelayInput {
	return {
		req: new Request(`${ORIGIN}/v1/chat/completions`, { method: "POST" }),
		auth: auth(`req-${++relays}`),
		endpoint: "chat",
		clientDialect: "openai",
		body: { model: "m", messages: [{ role: "user", content: "hi" }] },
		model: "m",
		stream: false,
		recordBuffered: false,
		...overrides,
	}
}

export type Sent = { url: string; headers: Headers; body: Record<string, unknown>; raw: BodyInit | null | undefined }

/** A provider stub. `reply` may differ per call; every request is recorded. */
export function provider(reply: (sent: Sent, index: number) => Response | Promise<Response>) {
	const sent: Sent[] = []
	const call: UpstreamCall = async (url, init) => {
		let body: Record<string, unknown> = {}
		try { body = JSON.parse(String(init.body)) as Record<string, unknown> } catch { /* multipart */ }
		const entry = { url, headers: new Headers(init.headers), body, raw: init.body }
		sent.push(entry)
		return await reply(entry, sent.length - 1)
	}
	return { call, sent }
}

export function json(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } })
}

/** An SSE reply. Objects become data frames; `type` also names the event. */
export function sse(frames: Array<Record<string, unknown> | string>, named = false): Response {
	const text = frames.map((frame) => typeof frame === "string"
		? `data: ${frame}\n\n`
		: `${named ? `event: ${String(frame.type)}\n` : ""}data: ${JSON.stringify(frame)}\n\n`).join("")
	return new Response(text, { headers: { "content-type": "text/event-stream" } })
}

export type Frame = { event: string | null; data: Record<string, unknown> }

/** Parses a client-side SSE body the way an SDK would. */
export function frames(text: string): Frame[] {
	return text.split("\n\n").filter((block) => block.trim() !== "").map((block) => {
		const lines = block.split("\n")
		const data = lines.filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n")
		const event = lines.find((line) => line.startsWith("event: "))?.slice(7) ?? null
		return { event, data: (data === "[DONE]" ? { done: true } : JSON.parse(data)) as Record<string, unknown> }
	})
}

export async function usageRow(requestId = `req-${relays}`): Promise<Record<string, unknown> | null> {
	return (await (await usageLogs()).findOne({ _id: requestId })) as Record<string, unknown> | null
}
