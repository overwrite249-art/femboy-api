/**
 * The usage ledger.
 *
 * Every completed request produces one row. It is the record used for billing
 * disputes, so two properties matter more than throughput:
 *
 *   - Exactly one row per request. The row id is the request id, so a retried
 *     flush overwrites the same document instead of charging twice.
 *   - No raw client address, ever (GW-024). Only the HMAC arrives here.
 *
 * Writes are buffered through Redis because a serverless invocation should not
 * wait on a second database round trip after the response has been streamed.
 * The buffer is drained by a cron; if Redis is unavailable the write falls
 * straight through to Mongo, since losing billing data is worse than being
 * slow.
 */

import { usageLogs, getDb, COLLECTIONS, usageCollectionName } from "../db/index.ts"
import type { UsageLogDoc } from "../db/types.ts"
import type { UsageRollupDoc } from "../db/types.ts"
import { DuplicateKeyError, type Database } from "../db/driver.ts"
import { redisCommand, redisSetNx, runScript } from "../redis/client.ts"
import { K } from "../redis/keys.ts"
import { monthBucket } from "../util/time.ts"
import { randomHex } from "../util/crypto.ts"
import { EMPTY_USAGE } from "./measure.ts"
import type { NormalizedUsage } from "./measure.ts"

export type UsageRecordInput = {
	requestId: string
	userId: string
	tokenId: string
	channelId: string
	group: string
	model: string
	mappedModel: string
	billedModel: string
	endpoint: string
	dialect: string
	stream: boolean
	usage?: NormalizedUsage
	quota: number
	elapsedMs: number
	firstByteMs?: number
	retries?: number
	status: "success" | "error" | "aborted"
	errorCode?: string
	httpStatus: number
	/** Already hashed by the caller. A raw address here would be a defect. */
	ipHash: string
	createdAt?: Date
}

function round(value: unknown): number {
	const n = typeof value === "number" ? value : Number(value)
	return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

/** The ISO hour a rollup is bucketed into, e.g. 2026-08-30T21. */
export function hourBucket(date: Date = new Date()): string {
	return date.toISOString().slice(0, 13)
}

/**
 * Builds the row. Pure, so the mapping can be checked without a database.
 *
 * The id is the request id rather than a random value: that is what makes the
 * whole pipeline replay-safe.
 */
export function buildUsageLog(input: UsageRecordInput): UsageLogDoc {
	const usage = input.usage ?? EMPTY_USAGE
	return {
		_id: input.requestId,
		requestId: input.requestId,
		userId: input.userId,
		tokenId: input.tokenId,
		channelId: input.channelId,
		group: input.group,
		model: input.model,
		mappedModel: input.mappedModel,
		billedModel: input.billedModel,
		endpoint: input.endpoint,
		dialect: input.dialect,
		stream: input.stream,
		promptTokens: round(usage.promptTokens),
		completionTokens: round(usage.completionTokens),
		cachedTokens: round(usage.cachedTokens),
		cacheWrite5mTokens: round(usage.cacheWrite5mTokens),
		cacheWrite1hTokens: round(usage.cacheWrite1hTokens),
		imageTokens: round(usage.imageTokens),
		audioPromptTokens: round(usage.audioPromptTokens),
		audioCompletionTokens: round(usage.audioCompletionTokens),
		reasoningTokens: round(usage.reasoningTokens),
		toolCalls: usage.toolCalls ?? {},
		quota: round(input.quota),
		elapsedMs: round(input.elapsedMs),
		firstByteMs: round(input.firstByteMs),
		retries: round(input.retries),
		status: input.status,
		...(input.errorCode ? { errorCode: input.errorCode } : {}),
		httpStatus: round(input.httpStatus),
		ipHash: input.ipHash,
		createdAt: input.createdAt ?? new Date(),
	}
}

/**
 * Records usage.
 *
 * @param options.buffered route through Redis (the default). Set false when
 *   the caller needs the row to be durable before it returns.
 */
export async function recordUsage(
	input: UsageRecordInput,
	options: { buffered?: boolean } = {},
): Promise<void> {
	const doc = buildUsageLog(input)
	const buffered = options.buffered ?? true

	if (buffered) {
		try {
			await redisCommand(["RPUSH", K.usageBuffer(), JSON.stringify(doc)])
			return
		} catch {
			// Fall through: a buffering failure must not lose the row.
		}
	}
	await persist([doc])
}

/**
 * Rows committed per transaction. MongoDB aborts a transaction after about 60
 * seconds, so its length must not grow with the backlog: one round trip per
 * row and per rollup meant a few hundred buffered rows could never be written
 * to a distant cluster, and every later flush retried the same ones.
 */
const PERSIST_CHUNK = 100

/**
 * Writes rows to their monthly collection.
 *
 * Keyed on the request id so a redelivered row is not a second charge: rows
 * already stored are skipped, together with their rollup increments.
 */
export async function persist(docs: UsageLogDoc[]): Promise<number> {
	if (docs.length === 0) return 0

	// Rows can straddle a month boundary during a flush.
	const byBucket = new Map<string, UsageLogDoc[]>()
	for (const doc of docs) {
		const bucket = monthBucket(new Date(doc.createdAt))
		const list = byBucket.get(bucket)
		if (list) list.push(doc)
		else byBucket.set(bucket, [doc])
	}

	let written = 0
	for (const [bucket, rows] of byBucket) {
		// Ensure indexes outside the transaction; index creation is not a
		// transactional operation. The event and every derived counter are.
		await usageLogs(bucket)
		for (let start = 0; start < rows.length; start += PERSIST_CHUNK) {
			const chunk = rows.slice(start, start + PERSIST_CHUNK)
			for (let attempt = 0; ; attempt++) {
				try {
					await (await getDb()).transaction(async (db) => {
						const collection = db.collection<UsageLogDoc>(usageCollectionName(bucket))
						const stored = await collection.find(
							{ _id: { $in: chunk.map((doc) => doc._id) } }, { projection: { _id: 1 } },
						)
						const seen = new Set(stored.map((doc) => doc._id))
						const fresh: UsageLogDoc[] = []
						for (const doc of chunk) {
							if (seen.has(doc._id)) continue
							seen.add(doc._id)
							fresh.push({ ...doc, createdAt: new Date(doc.createdAt) })
						}
						if (!fresh.length) return
						await collection.insertMany(fresh)
						await incrementRollups(db, fresh)
					})
					break
				} catch (error) {
					// Two first deliveries may race at the unique id. Retry against
					// the committed row rather than adding the rollup again.
					if (!DuplicateKeyError.is(error) || attempt >= 2) throw error
				}
			}
		}
		written += rows.length
	}

	return written
}

/**
 * Drains the buffer into Mongo.
 *
 * Peek, persist, then acknowledge under an owner-checked lease. A killed
 * process loses no entries. A worker whose lease expired cannot trim another
 * worker's queue; replaying a committed prefix is safe and idempotent.
 */
export async function flushUsageBuffer(limit = 500): Promise<number> {
	const size = Math.max(1, Math.min(limit, 1000))
	const lock = K.lock("usage-flush")
	const owner = randomHex(16)
	try {
		if (!await redisSetNx(lock, owner, 120)) return 0
	} catch {
		return 0
	}
	try {
		const raw = await redisCommand(["LRANGE", K.usageBuffer(), 0, size - 1])
		if (!Array.isArray(raw) || !raw.length) return 0
		const docs: UsageLogDoc[] = []
		for (const entry of raw) {
			if (typeof entry !== "string" || entry.length === 0) continue
			try {
				const parsed = JSON.parse(entry) as UsageLogDoc
				if (parsed && typeof parsed._id === "string" && Number.isFinite(new Date(parsed.createdAt).getTime())) {
					docs.push(parsed)
				}
			} catch {
				// Corrupt entries cannot poison the entire queue.
			}
		}
		const written = await persist(docs)
		await runScript("ackUsage", [K.usageBuffer(), lock], [owner, raw.length])
		return written
	} finally {
		await runScript("releaseLock", [lock], [owner]).catch(() => {})
	}
}

/** How many rows are waiting to be written. */
export async function pendingUsageCount(): Promise<number> {
	try {
		const raw = await redisCommand(["LLEN", K.usageBuffer()])
		const n = Number(raw)
		return Number.isFinite(n) && n > 0 ? n : 0
	} catch {
		return 0
	}
}

/**
 * Accumulates hourly totals for the console, in the event's own transaction.
 *
 * Rows of one batch mostly share a few buckets, so their increments are summed
 * first and written together.
 */
async function incrementRollups(db: Database, docs: UsageLogDoc[]): Promise<void> {
	const totals = new Map<string, Omit<UsageRollupDoc, "updatedAt">>()
	for (const doc of docs) {
		const bucket = hourBucket(new Date(doc.createdAt))
		const scopes: Array<{ scope: UsageRollupDoc["scope"]; key: string }> = [
			{ scope: "user", key: doc.userId },
			{ scope: "channel", key: doc.channelId },
			{ scope: "model", key: doc.billedModel },
			{ scope: "global", key: "all" },
		]
		for (const { scope, key } of scopes) {
			if (!key) continue
			const _id = `${scope}:${key}:${bucket}`
			let total = totals.get(_id)
			if (!total) {
				total = { _id, scope, key, bucket, requests: 0, errors: 0, quota: 0, promptTokens: 0, completionTokens: 0 }
				totals.set(_id, total)
			}
			total.requests += 1
			total.errors += doc.status === "success" ? 0 : 1
			total.quota += round(doc.quota)
			total.promptTokens += round(doc.promptTokens)
			total.completionTokens += round(doc.completionTokens)
		}
	}
	await db.collection<UsageRollupDoc>(COLLECTIONS.usageRollups).bulkWrite(
		[...totals.values()].map(({ _id, scope, key, bucket, ...counters }) => ({
			updateOne: {
				filter: { _id },
				update: { $inc: counters, $set: { scope, key, bucket, updatedAt: new Date() } },
				upsert: true,
			},
		})),
		true,
	)
}

/** Public replays use the same event-id transaction, never naked increments. */
export async function applyRollups(docs: UsageLogDoc[]): Promise<void> {
	await persist(docs)
}

export { addUsage, detectUsageShape, EMPTY_USAGE, maxUsage, normalizeUsage } from "./measure.ts"
export type { NormalizedUsage } from "./measure.ts"
export { billedModelFor, computeQuota, quotaFor, quotaToUsd } from "./billing.ts"
export type { QuotaBreakdown } from "./billing.ts"
