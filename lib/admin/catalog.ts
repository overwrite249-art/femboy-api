/**
 * Pricing, model mappings, group ratios, redemption codes, settings, and the
 * read-only reporting the console needs.
 *
 * Two notes worth keeping in mind while reading:
 *
 *  - Pricing is only ever written from here, never fetched from a third party
 *    at request time (GW-029). A poisoned price is a billing bug that looks
 *    like a discount, so the operator has to type it.
 *  - Redemption codes are stored as digests with a 4-character prefix for
 *    support (GW-020). The single-use claim is an atomic conditional update,
 *    so two concurrent redemptions of the same code cannot both win.
 */

import { config } from "../config/env.ts"
import {
	auditLogs,
	channels,
	tokens,
	groupRatios,
	modelMappings,
	modelPricing,
	quotaJournal,
	redemptionCodes,
	settings,
	usageLogs,
	usageRollups,
	users,
	getDb,
	COLLECTIONS,
} from "../db/index.ts"
import type {
	AuditLogDoc,
	GroupRatioDoc,
	ModelMappingDoc,
	ModelPricingDoc,
	RedemptionCodeDoc,
	UsageLogDoc,
	UsageRollupDoc,
	UserDoc,
} from "../db/types.ts"
import { invalidRequest, notFound } from "../http/errors.ts"
import { K } from "../redis/keys.ts"
import { redisDel, redisGetJson, redisSetJson } from "../redis/client.ts"
import { invalidateAbilities } from "../routing/abilities.ts"
import { invalidateMappings } from "../routing/mapping.ts"
import {
	PRICING_VERSION,
	normalizeModelName,
	quotaToUsd,
} from "../pricing/index.ts"
import { randomAlphanumeric, randomHex, sha256Hex } from "../util/crypto.ts"
import { monthBucket, rollupRange } from "../util/time.ts"
export { rollupRange } from "../util/time.ts"
import { enforceAttemptLimit } from "../ratelimit/index.ts"
import { quotaAmount, QUOTA_LEDGER_VERSION } from "../quota/index.ts"
import { SCHEDULER_SILENCE_MS, schedulerHealth } from "./health.ts"
import { getSiteSettings } from "../site/settings.ts"
import { containsPattern, listTokens, listUsers, usernames } from "./store.ts"

function positive(value: unknown, field: string): number {
	// Number("") and Number(null) are 0, and a price of 0 means free.
	const given = typeof value === "number" || (typeof value === "string" && value.trim() !== "")
	const parsed = Number(value)
	if (!given || !Number.isFinite(parsed) || parsed < 0) {
		throw invalidRequest(`${field} must be a non-negative number`, field)
	}
	return parsed
}

function optionalPositive(value: unknown, field: string): number | undefined {
	if (value === undefined || value === null || value === "") return undefined
	return positive(value, field)
}

function name(value: unknown, field: string, max = 200): string {
	if (typeof value !== "string" || !value.trim())
		throw invalidRequest(`${field} is required`, field)
	if (value.length > max) throw invalidRequest(`${field} is too long`, field)
	return value.trim()
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

/**
 * Mirrors the key built in lib/pricing/index.ts.
 *
 * Worth stating plainly because it is an easy bug to write: `K.pricing()` is
 * keyed by pricing *version*, not by model. The model name is a suffix. Using
 * `K.pricing(model)` would delete a key nothing ever wrote, so a price edit
 * would appear to succeed and then not take effect until the TTL expired.
 */
function pricingCacheKey(model: string): string {
	return `${K.pricing(PRICING_VERSION)}:${normalizeModelName(model)}`
}

export async function listPricing(): Promise<ModelPricingDoc[]> {
	return await (await modelPricing()).find({}, { limit: 500 })
}

const OPTIONAL_PRICE_FIELDS = [
	"cachedRatio",
	"cacheWrite5mRatio",
	"cacheWrite1hRatio",
	"imageRatio",
	"audioRatio",
	"audioCompletionRatio",
	"perCallQuota",
]

export async function upsertPricing(
	input: Record<string, unknown>,
): Promise<ModelPricingDoc> {
	// Lookups use the normalised name (lower-case, vendor prefix stripped), so
	// a row saved as "GPT-4o" or "openai/gpt-4o" was never found and the
	// override silently did nothing.
	const model = normalizeModelName(name(input.model ?? input._id, "model"))
	if (!model) throw invalidRequest("model is required", "model")
	const doc: Record<string, unknown> = {
		modelRatio: positive(input.modelRatio, "modelRatio"),
		completionRatio: positive(input.completionRatio, "completionRatio"),
	}
	for (const field of OPTIONAL_PRICE_FIELDS) {
		const value = optionalPositive(input[field], field)
		if (value !== undefined) doc[field] = value
	}

	// A field sent empty is cleared, so an edited price can drop an old
	// cached-token rate instead of silently keeping it.
	const cleared = Object.fromEntries(
		OPTIONAL_PRICE_FIELDS
			.filter((field) => field in input && doc[field] === undefined)
			.map((field) => [field, ""]),
	)
	await (await modelPricing()).updateOne(
		{ _id: model },
		{ $set: doc, ...(Object.keys(cleared).length ? { $unset: cleared } : {}) },
		true,
	)
	// Drop the cached price so the next request bills at the new rate.
	await redisDel(pricingCacheKey(model))
	const saved = await (await modelPricing()).findOne({ _id: model })
	if (!saved) throw notFound("pricing row disappeared immediately after write")
	return saved
}

export async function deletePricing(model: string): Promise<void> {
	// The row as listed first. A leftover "openai/gpt-4o" can sit next to the
	// live "gpt-4o"; matching both at once deleted whichever sorted first.
	const rows = await modelPricing()
	if (!(await rows.deleteOne({ _id: model }))) await rows.deleteOne({ _id: normalizeModelName(model) })
	await redisDel(pricingCacheKey(model))
}

// ---------------------------------------------------------------------------
// Model mappings and group ratios
// ---------------------------------------------------------------------------

export async function listMappings(): Promise<ModelMappingDoc[]> {
	return await (await modelMappings()).find({}, { limit: 500 })
}

export async function upsertMapping(
	input: Record<string, unknown>,
): Promise<ModelMappingDoc> {
	const from = name(input.from, "from")
	const to = name(input.to, "to")
	const channelId =
		typeof input.channelId === "string" && input.channelId.trim()
			? input.channelId.trim()
			: undefined
	const id = channelId ? `${channelId}:${from}` : from
	const doc: ModelMappingDoc = {
		_id: id,
		from,
		to,
		createdAt: new Date(),
	}
	if (channelId) doc.channelId = channelId
	await (await modelMappings()).updateOne({ _id: id }, { $set: doc }, true)
	// The global table is cached separately from abilities; without this an
	// edit took up to CHANNEL_CACHE_TTL_SEC to apply.
	await invalidateMappings()
	await invalidateAbilities()
	return doc
}

export async function deleteMapping(id: string): Promise<void> {
	await (await modelMappings()).deleteOne({ _id: id })
	await invalidateMappings()
	await invalidateAbilities()
}

export async function listGroupRatios(): Promise<GroupRatioDoc[]> {
	return await (await groupRatios()).find({}, { limit: 200 })
}

export async function deleteGroupRatio(group: string): Promise<void> {
	// Pricing treats a group without a row as ratio 1, so removing the row
	// restores list price for that group.
	if (!(await (await groupRatios()).deleteOne({ _id: group }))) throw notFound("group ratio not found")
}

export async function upsertGroupRatio(
	input: Record<string, unknown>,
): Promise<GroupRatioDoc> {
	const group = name(input.group ?? input._id, "group", 64)
	const ratio = positive(input.ratio, "ratio")
	const doc: GroupRatioDoc = { _id: group, ratio, updatedAt: new Date() }
	if (typeof input.description === "string")
		doc.description = input.description.slice(0, 500)
	await (await groupRatios()).updateOne({ _id: group }, { $set: doc }, true)
	return doc
}

// ---------------------------------------------------------------------------
// Redemption codes
// ---------------------------------------------------------------------------

const CODE_LENGTH = 20
const MAX_BATCH = 500
const MAX_REDEEM_ATTEMPTS = 10

function codeDigestFor(code: string): Promise<string> {
	return sha256Hex(`redeem:${code}`)
}

export async function createRedemptionBatch(input: {
	count: unknown
	quota: unknown
	createdBy: string
	expiresAt?: Date | null
}): Promise<{ batchId: string; codes: string[] }> {
	const count = Math.min(Math.max(Math.floor(positive(input.count, "count")), 1), MAX_BATCH)
	const quota = quotaAmount(positive(input.quota, "quota"))
	const batchId = randomHex(8)
	const docs: RedemptionCodeDoc[] = []
	const codes: string[] = []

	for (let index = 0; index < count; index += 1) {
		// ~103 bits of entropy. Guessing is not the attack to worry about; the
		// attempt cap below exists so the endpoint cannot be used as an oracle.
		const code = randomAlphanumeric(CODE_LENGTH).toUpperCase()
		codes.push(code)
		const doc: RedemptionCodeDoc = {
			_id: randomHex(12),
			codeDigest: await codeDigestFor(code),
			codePrefix: code.slice(0, 4),
			quota,
			status: "unused",
			batchId,
			createdBy: input.createdBy,
			createdAt: new Date(),
		}
		if (input.expiresAt) doc.expiresAt = input.expiresAt
		docs.push(doc)
	}

	await (await redemptionCodes()).insertMany(docs)
	// The plaintext codes exist only in this return value.
	return { batchId, codes }
}

export type CodeQuery = { batchId?: string; status?: string; limit?: number; skip?: number }

function codeFilter(query: CodeQuery): Record<string, unknown> {
	const filter: Record<string, unknown> = {}
	if (query.batchId) filter.batchId = query.batchId.slice(0, 64)
	if (["unused", "used", "disabled"].includes(query.status ?? "")) filter.status = query.status
	return filter
}

export async function countRedemptionCodes(query: CodeQuery = {}): Promise<number> {
	return await (await redemptionCodes()).countDocuments(codeFilter(query))
}

/** Revokes codes nobody has spent yet. Used codes are history and stay put. */
export async function revokeRedemptionCodes(target: { id?: string; batchId?: string }): Promise<number> {
	const filter = target.id ? { _id: target.id } : { batchId: name(target.batchId, "batchId", 64) }
	const result = await (await redemptionCodes()).updateMany(
		{ ...filter, status: "unused" },
		{ $set: { status: "disabled" } },
	)
	if (!result.matchedCount) throw invalidRequest("there is no unused code to revoke")
	return result.matchedCount
}

export async function listRedemptionCodes(
	query: CodeQuery = {},
): Promise<Array<Omit<RedemptionCodeDoc, "codeDigest">>> {
	const limit = Math.min(Math.max(Math.floor(query.limit ?? 50), 1), 500)
	const skip = Math.min(Math.max(Math.floor(query.skip ?? 0), 0), 1_000_000)
	// Newest first. A batch shares one time, so _id decides within it; without it
	// MongoDB may put a code on two pages and leave another out.
	const rows = await (await redemptionCodes()).find(codeFilter(query), { sort: { createdAt: -1, _id: 1 }, limit, skip })
	return rows.map((row) => {
		const { codeDigest: _digest, ...rest } = row
		return rest
	})
}

/**
 * Claims a code for a user.
 *
 * The claim is a conditional update on `status: "unused"`, so if two requests
 * race, exactly one of them sees a document come back and the other sees null.
 * Only after winning that race do we credit the account.
 */
export async function redeemCode(
	rawCode: string,
	userId: string,
): Promise<{ quota: number; balance: number }> {
	const code = name(rawCode, "code", 64)
		.toUpperCase()
		.replace(/[^A-Z0-9]/g, "")

	const attemptKey = K.redeemAttempts(userId)
	await enforceAttemptLimit(
		attemptKey,
		MAX_REDEEM_ATTEMPTS,
		3600,
		"too many redemption attempts, try again later",
	)

	const digest = await codeDigestFor(code)
	return (await getDb()).transaction(async (db) => {
		const account = db.collection<UserDoc>(COLLECTIONS.users)
		const user = await account.findOne({ _id: userId, status: "enabled" })
		if (!user || user.quotaLedgerVersion !== QUOTA_LEDGER_VERSION) {
			throw invalidRequest(
				"this account must be active and its quota ledger upgraded",
			)
		}
		const claimed = await db
			.collection<RedemptionCodeDoc>(COLLECTIONS.redemptionCodes)
			.findOneAndUpdate(
				{
					codeDigest: digest,
					status: "unused",
					$or: [
						{ expiresAt: { $exists: false } },
						{ expiresAt: null },
						{ expiresAt: { $gt: new Date() } },
					],
				},
				{ $set: { status: "used", usedBy: userId, usedAt: new Date() } },
			)
		if (!claimed) throw invalidRequest("that code is not valid", "code")
		const credit = quotaAmount(claimed.quota)
		if (!Number.isSafeInteger(user.quota + credit))
			throw invalidRequest("account balance is too large")
		const updated = await account.findOneAndUpdate(
			{ _id: userId },
			{ $inc: { quota: credit }, $set: { updatedAt: new Date() } },
		)
		if (!updated) throw invalidRequest("account not found")
		// Claim and credit commit together. Never drop/reseed a hot balance.
		return { quota: credit, balance: updated.quota }
	})
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
	const row = await (await settings()).findOne({ _id: key })
	if (!row) return fallback
	return (row.value as T) ?? fallback
}

/** Keys the generic settings editor may not touch; they have validated editors. */
const RESERVED_SETTING_KEYS = new Set(["site"])

/**
 * Rejects values Mongo would interpret rather than store: operator-looking
 * keys ("$where", "$set") and dotted paths. Also bounds the size.
 */
export function assertStorableValue(value: unknown, field = "value", depth = 0): void {
	if (depth > 12) throw invalidRequest(`${field} is nested too deeply`, field)
	if (Array.isArray(value)) {
		if (value.length > 500) throw invalidRequest(`${field} has too many items`, field)
		for (const item of value) assertStorableValue(item, field, depth + 1)
		return
	}
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
		if (entries.length > 200) throw invalidRequest(`${field} has too many keys`, field)
		for (const [key, child] of entries) {
			if (key.startsWith("$") || key.includes(".") || key.includes("\u0000") || key.length > 120) {
				throw invalidRequest(`${field} contains a key that is not allowed: ${key.slice(0, 40)}`, field)
			}
			assertStorableValue(child, field, depth + 1)
		}
		return
	}
	if (typeof value === "string" && value.length > 20_000) throw invalidRequest(`${field} is too long`, field)
}

export async function setSetting(key: string, value: unknown): Promise<void> {
	const id = name(key, "key", 120)
	if (!/^[A-Za-z0-9_.:-]+$/.test(id)) throw invalidRequest("setting keys may only use letters, digits and . _ : -", "key")
	if (RESERVED_SETTING_KEYS.has(id)) throw invalidRequest(`"${id}" is managed from Site settings`, "key")
	assertStorableValue(value)
	await (
		await settings()
	).updateOne(
		{ _id: id },
		{ $set: { value, updatedAt: new Date() } },
		true,
	)
}

export async function listSettings(): Promise<
	Array<{ key: string; value: unknown }>
> {
	const rows = await (await settings()).find({}, { limit: 200 })
	return rows
		.filter((row) => !RESERVED_SETTING_KEYS.has(row._id))
		.map((row) => ({ key: row._id, value: row.value }))
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

export type UsageSummary = {
	bucketPrefix: string
	requests: number
	errors: number
	quota: number
	usd: number
	promptTokens: number
	completionTokens: number
	topModels: Array<{ model: string; requests: number; quota: number }>
	/** One entry per UTC day of the month so far, quiet days included. */
	daily: Array<{ day: string; requests: number; errors: number; quota: number; tokens: number }>
	topUsers: Array<{ id: string; name?: string; requests: number; quota: number }>
	/** Per-channel month totals, keyed by channel id. */
	byChannel: Record<string, { requests: number; errors: number; quota: number }>
}

const ROLLUP_PAGE = 100_000

/**
 * A month's rollup rows. One read used to be capped, and a busy month's totals
 * came out too low without a word. A full page may end in the middle of an
 * hour, so that hour is read again with the next page.
 */
async function monthRollups(month: string, filter: Record<string, unknown>): Promise<UsageRollupDoc[]> {
	const { from, to } = rollupRange(month)
	const collection = await usageRollups()
	const out: UsageRollupDoc[] = []
	for (let start = from; ;) {
		const rows = await collection.find({ ...filter, bucket: { $gte: start, $lt: to } }, { sort: { bucket: 1 }, limit: ROLLUP_PAGE })
		const last = rows.at(-1)?.bucket
		if (rows.length < ROLLUP_PAGE || !last || last === rows[0].bucket) return out.concat(rows)
		for (const row of rows) if (row.bucket !== last) out.push(row)
		start = last
	}
}

/**
 * Summarises the rollup collection. The driver here has no aggregation
 * pipeline, so the arithmetic happens in process -- which is fine, because the
 * rollups are already one row per scope per hour.
 */
export async function usageSummary(
	bucketPrefix = monthBucket(),
	userId?: string,
): Promise<UsageSummary> {
	// Month buckets are "YYYYMM" but rollup rows are bucketed by ISO hour
	// ("YYYY-MM-DDTHH"), so the old startsWith() never matched and every
	// summary read zero. Query the month's hour range directly instead of
	// scanning an unsorted, capped page of every rollup ever written.
	if (!/^\d{4}(0[1-9]|1[0-2])$/.test(bucketPrefix)) throw invalidRequest("bucket must be a month like 202612", "bucket")
	const rows = await monthRollups(bucketPrefix, userId ? { scope: "user", key: userId } : { scope: { $in: ["user", "model", "channel"] } })
	const summary: UsageSummary = {
		bucketPrefix,
		requests: 0,
		errors: 0,
		quota: 0,
		usd: 0,
		promptTokens: 0,
		completionTokens: 0,
		topModels: [],
		daily: monthDays(bucketPrefix).map((day) => ({ day, requests: 0, errors: 0, quota: 0, tokens: 0 })),
		topUsers: [],
		byChannel: {},
	}

	const days = new Map(summary.daily.map((entry) => [entry.day, entry]))
	const byUser = new Map<string, { requests: number; quota: number }>()
	const byModel = new Map<string, { requests: number; quota: number }>()
	for (const row of rows) {
		if (row.scope === "model") {
			const entry = byModel.get(row.key) ?? { requests: 0, quota: 0 }
			entry.requests += row.requests
			entry.quota += row.quota
			byModel.set(row.key, entry)
		}
		if (row.scope === "channel") {
			const entry = (summary.byChannel[row.key] ??= { requests: 0, errors: 0, quota: 0 })
			entry.requests += row.requests
			entry.errors += row.errors
			entry.quota += row.quota
		}
		// Count totals from a single scope so nothing is counted twice.
		if (row.scope !== "user") continue
		const owner = byUser.get(row.key) ?? { requests: 0, quota: 0 }
		owner.requests += row.requests
		owner.quota += row.quota
		byUser.set(row.key, owner)
		const day = days.get(String(row.bucket).slice(0, 10))
		if (day) {
			day.requests += row.requests
			day.errors += row.errors
			day.quota += row.quota
			day.tokens += row.promptTokens + row.completionTokens
		}
		summary.requests += row.requests
		summary.errors += row.errors
		summary.quota += row.quota
		summary.promptTokens += row.promptTokens
		summary.completionTokens += row.completionTokens
	}

	summary.usd = quotaToUsd(summary.quota)
	summary.topModels = [...byModel.entries()]
		.map(([model, entry]) => ({ model, ...entry }))
		.sort((left, right) => right.quota - left.quota)
		.slice(0, 10)
	summary.topUsers = [...byUser.entries()]
		.map(([id, entry]) => ({ id, ...entry }))
		.sort((left, right) => right.quota - left.quota || right.requests - left.requests)
		.slice(0, 8)
	return summary
}

/** This month's totals per channel, without reading everyone's rollups. */
export async function channelMonth(): Promise<UsageSummary["byChannel"]> {
	const rows = await monthRollups(monthBucket(), { scope: "channel" })
	const totals: UsageSummary["byChannel"] = {}
	for (const row of rows) {
		const entry = (totals[row.key] ??= { requests: 0, errors: 0, quota: 0 })
		entry.requests += row.requests
		entry.errors += row.errors
		entry.quota += row.quota
	}
	return totals
}

/** ISO days of a "YYYYMM" month, stopping at today for the current one. */
function monthDays(bucket: string, now = new Date()): string[] {
	const year = Number(bucket.slice(0, 4)), month = Number(bucket.slice(4))
	const days: string[] = []
	for (let day = 1; day <= new Date(Date.UTC(year, month, 0)).getUTCDate(); day += 1) {
		const date = new Date(Date.UTC(year, month - 1, day))
		if (date.getTime() > now.getTime()) break
		days.push(date.toISOString().slice(0, 10))
	}
	return days
}

export type UsageQuery = {
	userId?: string
	tokenId?: string
	channelId?: string
	model?: string
	status?: string
	requestId?: string
	limit?: number
	skip?: number
	bucket?: string
}

export async function listUsage(
	query: UsageQuery = {},
): Promise<UsageLogDoc[]> {
	const filter: Record<string, unknown> = {}
	for (const field of [
		"userId",
		"tokenId",
		"channelId",
		"model",
		"status",
		"requestId",
	] as const) {
		const value = query[field]
		if (value) filter[field] = value
	}
	const limit = Math.min(Math.max(Math.floor(query.limit ?? 50), 1), 200)
	const skip = Math.min(Math.max(Math.floor(query.skip ?? 0), 0), 1_000_000)
	// The bucket becomes part of a collection name, and opening a collection
	// creates it with indexes. Unvalidated, any admin request could mint
	// arbitrary collections. Only real "YYYYMM" months are accepted.
	const bucket = query.bucket || monthBucket()
	if (!/^\d{4}(0[1-9]|1[0-2])$/.test(bucket)) throw invalidRequest("bucket must be a month like 202612", "bucket")
	const collection = await usageLogs(bucket)
	return await collection.find(filter, { sort: { createdAt: -1 }, limit, skip })
}

export type AuditQuery = { limit?: number; skip?: number; action?: string; actorId?: string; targetId?: string }

export async function listAudit(
	options: AuditQuery = {},
): Promise<AuditLogDoc[]> {
	const limit = Math.min(Math.max(Math.floor(options.limit ?? 50), 1), 200)
	const skip = Math.min(Math.max(Math.floor(options.skip ?? 0), 0), 1_000_000)
	const filter: Record<string, unknown> = {}
	// "user" matches user.create, user.update, ...; "user.update" just itself.
	if (options.action) {
		const area = options.action.slice(0, 60).replace(/[^A-Za-z0-9._-]/g, "")
		filter.action = { $regex: new RegExp("^" + area.replace(/\./g, "\\.") + "(\\.|$)") }
	}
	if (options.actorId) filter.actorId = options.actorId.slice(0, 64)
	if (options.targetId) filter.targetId = options.targetId.slice(0, 200)
	return await (
		await auditLogs()
	).find(filter, { sort: { createdAt: -1 }, limit, skip })
}

/** Everything the console's overview screen needs, in one round trip. */
export async function consoleOverview(): Promise<Record<string, unknown>> {
	const [summary, channelCount, enabledChannels, tokenCount, userCount, site, attention, failures] =
		await Promise.all([
			usageSummary(),
			channels().then((collection) => collection.countDocuments({})),
			channels().then((collection) =>
				collection.countDocuments({
					status: "enabled",
					autoDisabled: { $ne: true },
				}),
			),
			tokens().then((collection) => collection.countDocuments({})),
			users().then((collection) => collection.countDocuments({ status: { $ne: "deleted" } })),
			getSiteSettings(),
			attentionList(),
			listUsage({ status: "error", limit: 5 }).catch(() => [] as UsageLogDoc[]),
		])
	const names = await usernames([
		...summary.topUsers.map((user) => user.id),
		...failures.map((row) => row.userId),
	])
	for (const user of summary.topUsers) user.name = names[user.id]
	return {
		summary,
		siteName: site.branding.siteName,
		quotaPerUnit: config.quotaPerUnit,
		month: monthBucket(),
		inventory: {
			channels: channelCount,
			enabledChannels,
			tokens: tokenCount,
			users: userCount,
		},
		coordination: config.coordinationBackend,
		attention,
		failures: failures.map((row) => ({
			requestId: row.requestId,
			model: row.model,
			user: names[row.userId] ?? row.userId,
			httpStatus: row.httpStatus,
			errorCode: row.errorCode,
			createdAt: row.createdAt,
		})),
	}
}

export type Attention = { id: string; tone: "bad" | "warn" | "info"; title: string; detail: string; href: string }

/**
 * Things an operator would want to know before they are asked about them.
 * Each check stands alone: one failing query must not blank the overview.
 */
export async function attentionList(now = new Date()): Promise<Attention[]> {
	const plural = (count: number, one: string, many = one + "s") => `${count} ${count === 1 ? one : many}`
	const checks: Array<() => Promise<Attention[]>> = [
		async () => {
			const rows = await (await channels()).find({}, { sort: { priority: -1 }, limit: 200 })
			const items: Attention[] = rows
				.filter((row) => row.autoDisabled)
				.slice(0, 4)
				.map((row) => ({
					id: "channel:" + row._id,
					tone: "bad",
					title: `${row.name} was switched off`,
					detail: `It failed ${plural(row.failCount || 1, "time")} in a row. Test it, then turn it back on.`,
					href: "/console/channels?q=" + encodeURIComponent(row.name),
				}))
			if (!rows.some((row) => row.status === "enabled" && !row.autoDisabled)) {
				items.unshift({
					id: "no-channel",
					tone: "bad",
					title: rows.length ? "No channel is switched on" : "No provider connected yet",
					detail: "Every model request fails until at least one channel can take it.",
					href: rows.length ? "/console/channels" : "/console/channels#create",
				})
			}
			return items
		},
		async () => {
			const site = await getSiteSettings()
			return site.maintenance.enabled
				? [{ id: "maintenance", tone: "warn", title: "Maintenance mode is on", detail: "Ordinary users get a 503 with your message.", href: "/console/site" }]
				: []
		},
		async () => {
			const since = new Date(now.getTime() - 24 * 3_600_000).toISOString().slice(0, 13)
			const rows = await (await usageRollups()).find({ scope: "global", key: "all", bucket: { $gte: since } }, { limit: 48 })
			const requests = rows.reduce((sum, row) => sum + row.requests, 0)
			const errors = rows.reduce((sum, row) => sum + row.errors, 0)
			return requests >= 20 && errors / requests > 0.1
				? [{ id: "errors", tone: "bad", title: `${Math.round((errors / requests) * 100)}% of requests failed in the last day`, detail: `${errors} of ${requests}. The usage log shows which channel and why.`, href: "/console/usage?status=error" }]
				: []
		},
		async () => {
			const broke = await (await users()).find({ status: "enabled", role: "user", quota: { $lte: 0 } }, { limit: 1_000 })
			if (!broke.length) return []
			const owners = await (await tokens()).distinct("userId", { status: "enabled", userId: { $in: broke.map((user) => user._id) } })
			return owners.length
				? [{ id: "balance", tone: "warn", title: `${plural(owners.length, "account")} with a key ${owners.length === 1 ? "has" : "have"} no balance`, detail: "Their requests are refused until you top them up.", href: "/console/users?sort=lowest" }]
				: []
		},
		async () => {
			const soon = new Date(now.getTime() + 7 * 86_400_000)
			const count = await (await tokens()).countDocuments({ status: "enabled", expiresAt: { $gt: now, $lte: soon } })
			return count
				? [{ id: "expiring", tone: "info", title: `${plural(count, "key")} ${count === 1 ? "expires" : "expire"} within a week`, detail: count === 1 ? "Extend it, or let it lapse." : "Extend them, or let them lapse.", href: "/console/tokens" }]
				: []
		},
		async () => {
			const held = await (await quotaJournal()).countDocuments({ state: "pending", expiresAt: { $lte: now } })
			return held
				? [{ id: "holds", tone: "warn", title: `${plural(held, "unsettled hold")} on balances`, detail: "Requests that never reported a cost. See the runbook before releasing them.", href: "/console/usage" }]
				: []
		},
		async () => {
			const { lastRunAt, failing } = await schedulerHealth()
			// Nothing recorded yet is a fresh deployment, not an outage.
			if (!lastRunAt) return []
			if (now.getTime() - Date.parse(lastRunAt) > SCHEDULER_SILENCE_MS)
				return [{ id: "scheduler", tone: "bad", title: "The scheduler has gone quiet", detail: "No maintenance job has run for over an hour, so health checks and usage totals are falling behind.", href: "/console/setup" }]
			return failing.length
				? [{ id: "scheduler", tone: "warn", title: `${plural(failing.length, "scheduled job")} failed last time`, detail: failing.slice(0, 3).join(", ") + ".", href: "/console/setup" }]
				: []
		},
	]
	const results = await Promise.all(checks.map((check) => check().catch(() => [] as Attention[])))
	return results.flat()
}

/** Model names that can actually be requested right now, for pickers. */
export async function servedModels(group?: string): Promise<string[]> {
	const rows = await (await channels()).find({ status: "enabled" }, { limit: 200 })
	const names = new Set<string>()
	for (const row of rows) {
		// The same grant rule as routing: "*" is every group, an empty list none.
		if (group && !row.groups?.includes(group) && !row.groups?.includes("*")) continue
		for (const model of row.models ?? []) if (model && model !== "*") names.add(model)
	}
	return [...names].sort((left, right) => left.localeCompare(right)).slice(0, 500)
}

/** Quick search across people, keys and channels. Never returns a secret. */
export async function searchConsole(query: string): Promise<Array<{ kind: string; label: string; detail: string; href: string }>> {
	const q = query.trim().slice(0, 100)
	if (q.length < 2) return []
	const [people, keys, rows] = await Promise.all([
		listUsers({ q, limit: 5 }),
		listTokens(undefined, { q, limit: 5 }),
		(await channels()).find({ name: { $regex: containsPattern(q) } }, { limit: 5 }),
	])
	const owners = await usernames(keys.map((key) => key.userId))
	return [
		...people.map((user) => ({ kind: "user", label: user.displayName || user.username, detail: `@${user.username} · ${user.role}`, href: "/console/users?open=" + user._id })),
		...rows.map((channel) => ({ kind: "channel", label: channel.name, detail: channel.type, href: "/console/channels?q=" + encodeURIComponent(channel.name) })),
		...keys.map((key) => ({ kind: "key", label: key.name, detail: `${key.masked} · ${owners[key.userId] ?? "unknown owner"}`, href: "/console/tokens?q=" + encodeURIComponent(key.name) })),
	]
}
