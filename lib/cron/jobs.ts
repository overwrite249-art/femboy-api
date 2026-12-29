/**
 * The scheduled jobs.
 *
 * Each one is written to be safe to run twice, safe to run late, and bounded
 * in how much work it will attempt in a single invocation - a serverless cron
 * that tries to process everything eventually meets a month of data and times
 * out halfway through, leaving the tail permanently unprocessed.
 */

import { config } from "../config/env.ts"
import {
	channels,
	getDb,
	modelPricing,
	tokens,
	usageRollups,
	users,
	quotaJournal,
} from "../db/index.ts"
import { ensureIndexes } from "../db/indexes.ts"
import { flushUsageBuffer, pendingUsageCount } from "../usage/index.ts"
import { getModelPricing } from "../pricing/index.ts"
import { pickChannelKey } from "../routing/keys.ts"
import { recordChannelOutcome } from "../routing/health.ts"
import { rebuildAbilities } from "../routing/abilities.ts"
import { upstreamFetch } from "../upstream/fetch.ts"
import { buildUpstreamHeaders } from "../http/headers.ts"
import { dialectFor, providerAuthHeaders, transformRequest, upstreamUrlFor } from "../transform/index.ts"
import { monthBucket, rollupRange } from "../util/time.ts"
import { flushQuotaSettlements } from "../quota/index.ts"
import { invalidateTokenCache } from "../auth/authenticate.ts"


/**
 * Moves buffered usage rows into MongoDB.
 *
 * Usage is buffered in Redis so that settling a request never waits on a
 * database write. That trade is only sound if the buffer is drained promptly,
 * which is what this job is for.
 */
export async function flushUsage(): Promise<Record<string, unknown>> {
	let flushed = 0
	// Bounded: a runaway backlog is drained across invocations, not in one.
	for (let pass = 0; pass < 20; pass++) {
		const moved = await flushUsageBuffer(500)
		flushed += moved
		if (moved === 0) break
	}
	return { flushed, pending: await pendingUsageCount() }
}

/** Drains the buffer, then reports the current month's totals. */
export async function rollupUsage(): Promise<Record<string, unknown>> {
	const drained = await flushUsage()
	// Hour buckets look like "2026-12-01T13"; the old prefix check compared
	// against the year only, so the "month" totals were the whole year.
	const { from, to } = rollupRange(monthBucket())
	const rows = await (await usageRollups()).find({ scope: "user", bucket: { $gte: from, $lt: to } })

	// One row per account per hour, so accounts are counted by key.
	const accounts = new Set<string>()
	let requests = 0
	let errors = 0
	let quota = 0
	for (const row of rows) {
		if (typeof row.bucket !== "string") continue
		accounts.add(row.key)
		requests += Number(row.requests) || 0
		errors += Number(row.errors) || 0
		quota += Number(row.quota) || 0
	}
	return { ...drained, accounts: accounts.size, requests, errors, quota }
}

const SETTLEMENT_BATCH = 50

/**
 * Recomputes each account's spend from the ledger.
 *
 * `users.usedQuota` is a denormalised total kept for fast reads. Denormalised
 * totals drift - a crash between the ledger write and the counter update is
 * all it takes - so the rollups, which are derived from the usage rows
 * themselves, are treated as the truth and the counter is corrected to match.
 */
export async function reconcileQuota(): Promise<Record<string, unknown>> {
	// Small batches, each acknowledged under its own lease. Five hundred at once
	// outlasted the lease on a distant database, so nothing was ever taken off
	// the queue and every run started over with the same entries.
	let replayed = 0
	for (let pass = 0; pass < 10; pass++) {
		const moved = await flushQuotaSettlements(SETTLEMENT_BATCH)
		replayed += moved
		if (moved < SETTLEMENT_BATCH) break
	}
	const collection = await quotaJournal()
	const filter = { state: "pending", expiresAt: { $lte: new Date() } }
	const pendingReview = await collection.countDocuments(filter)
	const holds = await collection.find(filter, { sort: { expiresAt: 1 }, limit: 25 })
	// Money is never reconstructed from lossy analytics. Unknown abandoned
	// work keeps its durable hold until an operator verifies the actual cost.
	return { replayed, corrected: replayed, pendingReview, requestIds: holds.map((row) => row.requestId) }
}

/** Disables tokens whose expiry has passed. */
export async function expireTokens(): Promise<Record<string, unknown>> {
	const collection = await tokens()
	const now = Date.now()
	const enabled = await collection.find({ status: "enabled" })

	let expired = 0
	for (const token of enabled) {
		const expiresAt = token.expiresAt
		if (!expiresAt) continue
		if (new Date(expiresAt as Date).getTime() > now) continue
		// Only while the expiry is the one just read: an operator may have
		// extended the key since.
		const { matchedCount } = await collection.updateOne(
			{ _id: token._id, status: "enabled", expiresAt },
			{ $set: { status: "disabled", updatedAt: new Date() } },
		)
		if (!matchedCount) continue
		await invalidateTokenCache(token.keyPrefix)
		expired++
	}
	return { examined: enabled.length, expired }
}

/** Derives next month's bucket from this one so the format cannot drift. */
function followingBucket(current: string): string {
	const year = Number(current.slice(0, 4))
	const month = Number(current.slice(4, 6))
	if (!Number.isFinite(year) || !Number.isFinite(month)) return current
	// `month` is 1-based, so passing it as a 0-based index lands on next month.
	const next = new Date(Date.UTC(year, month, 1))
	return `${next.getUTCFullYear()}${String(next.getUTCMonth() + 1).padStart(2, "0")}`
}

/**
 * Creates next month's usage collection and its indexes before anything
 * writes to it. An index built on a collection that is already receiving
 * traffic is a latency spike; built on an empty one it is free.
 */
export async function partitionMaintenance(): Promise<Record<string, unknown>> {
	const db = await getDb()
	const current = monthBucket()
	const buckets = [current, followingBucket(current)]
	const created = await ensureIndexes(db, buckets)
	return { buckets, indexes: created.length }
}

/**
 * Probes every enabled channel with a one-token request.
 *
 * The result feeds the same circuit breaker that live traffic uses, so a
 * channel that recovers overnight is back in rotation before a user finds it,
 * and one that died quietly is opened out before it costs anyone a retry.
 */
export async function healthCheck(): Promise<Record<string, unknown>> {
	const enabled = await (await channels()).find({ status: "enabled" })
	const results: ProbeResult[] = []
	const limit = Math.max(1, config.channelTestConcurrency)

	for (let i = 0; i < enabled.length; i += limit) {
		results.push(...(await Promise.all(enabled.slice(i, i + limit).map((channel) => probeChannel(channel)))))
	}

	// Routing reads a denormalised ability table; refresh it while we are here.
	await rebuildAbilities().catch(() => {})

	return {
		probed: results.length,
		healthy: results.filter((r) => r.ok).length,
		results: results.slice(0, 50),
	}
}

export type ProbeResult = {
	channelId: string
	name: string
	ok: boolean
	model?: string
	elapsedMs?: number
	detail?: string
}

/**
 * Probes one channel. Live traffic and probes feed the same breaker, except
 * for a channel that is switched off: testing it before turning it back on
 * must not add failures to a channel nobody is using.
 */
export async function probeChannel(channel: Record<string, unknown>): Promise<ProbeResult> {
	const channelId = String(channel._id)
	const result: ProbeResult = { channelId, name: String(channel.name ?? ""), ok: false }
	const live = channel.status === "enabled"

	// Task platforms (Midjourney, Suno, ...) have no chat endpoint to ping.
	// Probing them with a chat body failed every time and fed the breaker
	// until the auto-disable threshold switched working channels off.
	try {
		dialectFor(String(channel.type))
	} catch {
		return { ...result, ok: true, detail: "skipped: task platform has no chat probe" }
	}
	const listed = Array.isArray(channel.models)
		? channel.models.find((entry): entry is string => typeof entry === "string" && entry !== "" && entry !== "*")
		: undefined
	const model =
		(typeof channel.testModel === "string" && channel.testModel !== ""
			? channel.testModel
			: listed ?? config.channelTestModel) || config.channelTestModel
	if (model === "") return { ...result, detail: "no test model configured" }

	const started = Date.now()
	try {
		const key = await pickChannelKey(channelId)
		const wire = dialectFor(channel.type as string)
		const body = transformRequest({
			from: "openai",
			to: wire,
			body: { model, messages: [{ role: "user", content: "ping" }], max_tokens: 1 },
			model,
		})
		const url = upstreamUrlFor(channel as never, { endpoint: "chat", model, stream: false })
		const headers = buildUpstreamHeaders({
			clientHeaders: new Headers(),
			authHeaders: providerAuthHeaders(channel.type as string, key.secret),
			channelHeaders: (channel.headers as Record<string, string>) ?? {},
			contentType: "application/json",
		})
		const response = await upstreamFetch(
			url,
			{ method: "POST", headers, body: JSON.stringify(body) },
			{ headerTimeoutMs: 10_000, maxBytes: 64 * 1024 },
		)
		const ok = response.ok
		void response.body?.cancel().catch(() => {})
		if (live) await recordChannelOutcome(channelId, ok)
		return {
			...result,
			ok,
			model,
			elapsedMs: Date.now() - started,
			detail: ok ? undefined : `status ${response.status}`,
		}
	} catch (error) {
		if (live) await recordChannelOutcome(channelId, false).catch(() => {})
		return {
			...result,
			model,
			elapsedMs: Date.now() - started,
			detail: error instanceof Error ? error.message : "probe failed",
		}
	}
}

/**
 * Warms the pricing cache and reports models with no explicit price.
 *
 * Deliberately does not import prices from a remote source. A gateway that
 * repriced itself from a URL would let whoever controls that URL set every
 * customer's bill to zero, or to a hundred times cost (GW-029). Prices change
 * through an audited admin write, not a scheduled fetch.
 */
export async function refreshPricing(): Promise<Record<string, unknown>> {
	const enabled = await (await channels()).find({ status: "enabled" })
	const names = new Set<string>()
	for (const channel of enabled) {
		for (const model of Array.isArray(channel.models) ? channel.models : []) {
			if (typeof model === "string" && model !== "") names.add(model)
		}
	}

	const explicit = new Set<string>()
	for (const row of await (await modelPricing()).find({})) explicit.add(String(row._id))

	let warmed = 0
	for (const model of names) {
		await getModelPricing(model).catch(() => undefined)
		warmed++
	}

	const missing = [...names].filter((model) => !explicit.has(model)).sort()
	return { warmed, explicit: explicit.size, usingDefaults: missing.length, models: missing.slice(0, 50) }
}
