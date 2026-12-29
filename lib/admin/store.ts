/**
 * Control-plane data operations for the three entities that carry authority:
 * users, tokens, and channels.
 *
 * This layer is deliberately HTTP-free so it can be driven from the admin API,
 * the bootstrap script, or a test without a request object. It owns three
 * invariants that the HTTP layer cannot enforce on its own:
 *
 *  - A plaintext credential exists exactly once, as a return value. Tokens are
 *    stored as digests (GW-002 for channel keys, the same principle for user
 *    keys) and there is no code path that can read one back.
 *  - Anything that changes what a channel can serve invalidates the ability
 *    cache, because a stale cache would keep routing to a channel the operator
 *    just took away.
 *  - Anything that changes a token invalidates that token's identity cache, or
 *    a revoked key would keep working until the TTL expired.
 */

import { invalidateTokenCache } from "../auth/authenticate.ts"
import { parseCidr } from "../auth/cidr.ts"
import { digestApiKey, generateApiKey, maskKey } from "../auth/keys.ts"
import { config } from "../config/env.ts"
import {
	channelKeys,
	channels,
	tokens,
	users,
	getDb,
	COLLECTIONS,
} from "../db/index.ts"
import type { Database } from "../db/driver.ts"
import type {
	ChannelDoc,
	ChannelKeyDoc,
	ChannelType,
	EntityStatus,
	TokenDoc,
	UserDoc,
	UserRole,
} from "../db/types.ts"
import { invalidateAbilities, rebuildAbilities } from "../routing/abilities.ts"
import { resetChannelHealth } from "../routing/health.ts"
import { assertStorableValue } from "./catalog.ts"
import { invalidRequest, notFound } from "../http/errors.ts"
import { randomAlphanumeric, randomHex, sealSecret } from "../util/crypto.ts"
import type { PasswordRecord } from "./password.ts"
import { assertPasswordAcceptable, hashPassword } from "./password.ts"
import { QUOTA_LEDGER_VERSION, quotaAmount } from "../quota/index.ts"
import { sanitizeParsed, isPlainObject } from "../util/json.ts"
import { assertSafeHeaderName, assertSafeHeaderValue } from "../http/headers.ts"

export type ListOptions = { limit?: number; skip?: number }

function page(options: ListOptions): { limit: number; skip: number } {
	const limit = Math.min(Math.max(Math.floor(options.limit ?? 50), 1), 200)
	const skip = Math.min(Math.max(Math.floor(options.skip ?? 0), 0), 1_000_000)
	return { limit, skip }
}

function requireText(value: unknown, field: string, max = 200): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw invalidRequest(`${field} is required`, field)
	}
	if (value.length > max) throw invalidRequest(`${field} is too long`, field)
	return value.trim()
}

function optionalNumber(
	value: unknown,
	field: string,
	fallback: number,
): number {
	if (value === undefined || value === null) return fallback
	// Number("") and Number([]) are 0, which turned an empty value into "set the
	// balance to nothing".
	const parsed = typeof value === "number" ? value
		: typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN
	if (!Number.isFinite(parsed))
		throw invalidRequest(`${field} must be a number`, field)
	return parsed
}

function stringList(value: unknown, field: string): string[] {
	if (value === undefined || value === null) return []
	if (!Array.isArray(value))
		throw invalidRequest(`${field} must be an array`, field)
	if (value.length > 200)
		throw invalidRequest(`${field} has too many entries`, field)
	return value.map((entry, index) => requireText(entry, `${field}[${index}]`))
}

/** A rule that cannot be read matches nobody, which locks the key out everywhere. */
function ipRules(value: unknown): string[] {
	const rules = stringList(value, "allowedIps")
	for (const rule of rules) {
		if (!parseCidr(rule)) throw invalidRequest(`"${rule.slice(0, 60)}" is not an IP address or range like 198.51.100.0/24`, "allowedIps")
	}
	return rules
}

const ROLES: UserRole[] = ["user", "admin", "root"]
const STATUSES: EntityStatus[] = ["enabled", "disabled", "deleted"]

function asRole(value: unknown, fallback: UserRole): UserRole {
	if (value === undefined || value === null) return fallback
	if (typeof value !== "string" || !ROLES.includes(value as UserRole)) {
		throw invalidRequest("role must be user, admin, or root", "role")
	}
	return value as UserRole
}

function asStatus(value: unknown, fallback: EntityStatus): EntityStatus {
	if (value === undefined || value === null) return fallback
	if (typeof value !== "string" || !STATUSES.includes(value as EntityStatus)) {
		throw invalidRequest(
			"status must be enabled, disabled, or deleted",
			"status",
		)
	}
	return value as EntityStatus
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

/** BSON has no room for a NUL inside a pattern, so it is written as an escape. */
const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("\0", "\\x00")

/** Case-insensitive "contains" on user input, never as a pattern. */
export function containsPattern(value: string): RegExp {
	return new RegExp(literal(value.slice(0, 100)), "i")
}

/** The whole value, ignoring case. Callers cap the length first. */
const sameText = (value: string) => ({ $regex: new RegExp("^" + literal(value) + "$", "i") })

export type UserQuery = ListOptions & {
	q?: string
	role?: string
	status?: string
	group?: string
	sort?: string
}

/**
 * Every order ends in _id. MongoDB returns rows with equal keys in any order,
 * and a different one per page, so people with the same balance (or who never
 * signed in) showed up on two pages while others were on none.
 */
const USER_SORTS: Record<string, Record<string, 1 | -1>> = {
	newest: { createdAt: -1, _id: 1 },
	balance: { quota: -1, _id: 1 },
	lowest: { quota: 1, _id: 1 },
	used: { usedQuota: -1, _id: 1 },
	name: { username: 1, _id: 1 },
	seen: { lastLoginAt: -1, _id: 1 },
}

/** Deleted accounts stay out of every list unless they are asked for. */
function userFilter(query: UserQuery): Record<string, unknown> {
	const filter: Record<string, unknown> = {}
	if (query.role && ROLES.includes(query.role as UserRole)) filter.role = query.role
	if (query.group) filter.group = query.group.slice(0, 64)
	filter.status =
		query.status && STATUSES.includes(query.status as EntityStatus)
			? query.status
			: { $ne: "deleted" }
	const q = query.q?.trim()
	if (q) {
		const match = { $regex: containsPattern(q) }
		filter.$or = [{ username: match }, { displayName: match }, { email: match }, { _id: q }]
	}
	return filter
}

export async function listUsers(options: UserQuery = {}): Promise<UserDoc[]> {
	const { limit, skip } = page(options)
	return await (
		await users()
	).find(userFilter(options), {
		sort: Object.hasOwn(USER_SORTS, options.sort ?? "") ? USER_SORTS[options.sort ?? ""] : USER_SORTS.newest,
		limit,
		skip,
	})
}

export async function countUsers(options: UserQuery = {}): Promise<number> {
	return await (await users()).countDocuments(userFilter(options))
}

/** Enabled and total key counts for a page of users, in one query. */
export async function keyCounts(userIds: string[]): Promise<Record<string, number>> {
	const counts: Record<string, number> = {}
	if (userIds.length === 0) return counts
	const rows = await (await tokens()).find({ userId: { $in: userIds } }, { limit: 5_000 })
	for (const row of rows) counts[row.userId] = (counts[row.userId] ?? 0) + 1
	return counts
}

export async function getUser(id: string): Promise<UserDoc> {
	const user = await (await users()).findOne({ _id: id })
	if (!user) throw notFound("user not found")
	return user
}

export async function findUserByUsername(
	username: string,
): Promise<UserDoc | null> {
	return await (await users()).findOne({ username })
}

const MAX_USERNAME = 64
const MAX_EMAIL = 200

/**
 * The account somebody means at the sign-in form. Phones capitalise the first
 * letter, so "Olha" finds olha too. The exact name always wins, and a name
 * that only matches several accounts by case finds none of them. Both lookups
 * always run: a second one for unknown names only could be timed.
 */
export async function findUserForSignIn(username: string): Promise<UserDoc | null> {
	if (username.length > MAX_USERNAME) return null
	const [exact, similar] = await Promise.all([
		findUserByUsername(username),
		users().then((collection) => collection.find({ username: sameText(username) }, { limit: 2 })),
	])
	return exact ?? (similar.length === 1 ? similar[0] : null)
}

/** "Mira" next to "mira" would be two people nobody can tell apart. */
export async function usernameTaken(username: string): Promise<boolean> {
	return username.length <= MAX_USERNAME && Boolean(await (await users()).findOne({ username: sameText(username) }))
}

export async function emailTaken(email: string, ownerId?: string): Promise<boolean> {
	if (!email || email.length > MAX_EMAIL) return false
	const owners = await (await users()).find({ email: sameText(email) }, { limit: 2 })
	return owners.some((owner) => owner._id !== ownerId)
}

/** Explicit response allowlist; password verifiers never leave the server. */
export function userView(user: UserDoc) {
	return {
		_id: user._id,
		username: user.username,
		displayName: user.displayName,
		email: user.email ?? "",
		role: user.role,
		status: user.status,
		group: user.group,
		quota: user.quota,
		usedQuota: user.usedQuota,
		requestCount: user.requestCount,
		rpmLimit: user.rpmLimit,
		tpmLimit: user.tpmLimit,
		createdAt: user.createdAt,
		updatedAt: user.updatedAt,
		lastLoginAt: user.lastLoginAt,
	}
}

export const isEmail = (value: string) => value.length <= MAX_EMAIL && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)

/** Accepts an empty address (no email) or something shaped like one. */
function asEmail(value: unknown): string {
	const email = String(value ?? "").trim()
	if (email && !isEmail(email)) {
		throw invalidRequest("enter a valid email address or leave it empty", "email")
	}
	return email
}

async function assertEmailFree(email: string, ownerId?: string): Promise<void> {
	// Without this the unique index answered with a bare duplicate-key 500.
	if (await emailTaken(email, ownerId)) throw invalidRequest("that email address is already in use", "email")
}

function limitNumber(value: unknown, field: string): number {
	const parsed = Math.floor(optionalNumber(value, field, 0))
	if (parsed < 0) throw invalidRequest(`${field} must be zero or more`, field)
	return parsed
}

export async function createUser(
	input: Record<string, unknown>,
	credentials: Partial<PasswordRecord> & { githubId?: string } = {},
): Promise<UserDoc> {
	const username = requireText(input.username, "username", MAX_USERNAME)
	if (await usernameTaken(username)) throw invalidRequest("that username is taken", "username")
	const email = asEmail(input.email)
	await assertEmailFree(email)

	const now = new Date()
	const doc: UserDoc = {
		_id: randomHex(12),
		username,
		displayName:
			typeof input.displayName === "string" && input.displayName.trim()
				? input.displayName.trim().slice(0, 200)
				: username,
		...(email ? { email } : {}),
		...credentials,
		role: asRole(input.role, "user"),
		status: asStatus(input.status, "enabled"),
		group:
			typeof input.group === "string" && input.group.trim()
				? input.group.trim()
				: "default",
		quota: quotaAmount(optionalNumber(input.quota, "quota", 0)),
		quotaLedgerVersion: QUOTA_LEDGER_VERSION,
		legacyUsedQuota: 0,
		usedQuota: 0,
		requestCount: 0,
		createdAt: now,
		updatedAt: now,
	}
	await (
		await getDb()
	).transaction(async (db) => {
		const collection = db.collection<UserDoc>(COLLECTIONS.users)
		if (await collection.findOne({ username }))
			throw invalidRequest("that username is taken", "username")
		await collection.insertOne(doc)
	})
	return doc
}

export async function updateUser(
	id: string,
	patch: Record<string, unknown>,
): Promise<UserDoc> {
	const user = await getUser(id)
	const update: Record<string, unknown> = { updatedAt: new Date() }

	if (patch.displayName !== undefined) {
		update.displayName = requireText(patch.displayName, "displayName")
	}
	if (patch.email !== undefined) {
		const email = asEmail(patch.email)
		// The console sends the address with every profile change, so one that
		// was already stored must not stand in the way of the others.
		if (email !== (user.email ?? "")) await assertEmailFree(email, id)
		update.email = email
	}
	if (patch.role !== undefined) update.role = asRole(patch.role, user.role)
	if (patch.status !== undefined)
		update.status = asStatus(patch.status, user.status)
	if (patch.group !== undefined)
		update.group = requireText(patch.group, "group", 64)
	if (patch.quota !== undefined)
		update.quota = quotaAmount(optionalNumber(patch.quota, "quota", user.quota))
	const unset: Record<string, string> = {}
	for (const field of ["rpmLimit", "tpmLimit"] as const) {
		if (patch[field] === undefined) continue
		const limit = limitNumber(patch[field], field)
		// The console sends 0 for "Gateway default". Stored as a number it would
		// tell the limiters there is no limit at all.
		if (limit === 0) unset[field] = ""
		else update[field] = limit
	}

	// Losing the last root would lock everyone out of access settings for good.
	const losesRoot =
		user.role === "root" &&
		((update.role !== undefined && update.role !== "root") ||
			(update.status !== undefined && update.status !== "enabled"))
	const assertAnotherRoot = async () => {
		if (await (await users()).findOne({ role: "root", status: "enabled", _id: { $ne: id } })) return
		throw invalidRequest("this is the last active root account; promote another one first")
	}
	if (losesRoot) await assertAnotherRoot()

	if (update.email === "") {
		delete update.email
		unset.email = ""
	}
	// Console balance edits carry a compare-and-set guard so in-flight billing
	// or another operator cannot be overwritten by an amount from a stale table.
	const filter: Record<string, unknown> = { _id: id }
	if (patch.expectedQuota !== undefined) {
		if (patch.quota === undefined)
			throw invalidRequest(
				"expectedQuota requires a quota update",
				"expectedQuota",
			)
		filter.quota = quotaAmount(
			optionalNumber(patch.expectedQuota, "expectedQuota", -1),
		)
	}
	const result = await (
		await users()
	).updateOne(filter, {
		$set: update,
		...(Object.keys(unset).length ? { $unset: unset } : {}),
	})
	if (!result.matchedCount)
		throw invalidRequest(
			"The balance changed. Refresh the account and review the current amount before retrying.",
			"expectedQuota",
		)
	// The other root may have been demoted between the check and the write, so
	// look again now that this change is visible to whoever did that.
	if (losesRoot) {
		await assertAnotherRoot().catch(async (error: unknown) => {
			await (await users()).updateOne({ _id: id }, { $set: { role: user.role, status: user.status } })
			throw error
		})
	}

	await dropOwnedTokenCaches(id)
	return await getUser(id)
}

/** A changed owner must take effect on their keys now, not when a cache expires. */
async function dropOwnedTokenCaches(id: string): Promise<void> {
	let after = ""
	for (;;) {
		const owned = await (
			await tokens()
		).find(
			{ userId: id, ...(after ? { _id: { $gt: after } } : {}) },
			{ sort: { _id: 1 }, limit: 200 },
		)
		for (const token of owned) await invalidateTokenCache(token.keyPrefix)
		if (owned.length < 200) break
		after = owned[owned.length - 1]._id
	}
}

/**
 * Adds to (or takes from) a balance atomically. Unlike "set to N" this cannot
 * lose a charge that settles between reading the page and pressing the button.
 */
export async function adjustBalance(id: string, delta: unknown): Promise<UserDoc> {
	const amount = typeof delta === "number" ? delta : Number.NaN
	if (!Number.isSafeInteger(amount) || amount === 0) {
		throw invalidRequest("delta must be a whole number of quota units, not zero", "delta")
	}
	const user = await getUser(id)
	if (user.status === "deleted") throw invalidRequest("this account has been deleted")
	if (!Number.isSafeInteger(user.quota + amount)) throw invalidRequest("account balance is too large", "delta")
	const updated = await (await users()).findOneAndUpdate(
		amount < 0 ? { _id: id, quota: { $gte: -amount } } : { _id: id },
		{ $inc: { quota: amount }, $set: { updatedAt: new Date() } },
	)
	if (!updated) throw invalidRequest("the balance is smaller than the amount you want to take away", "delta")
	await dropOwnedTokenCaches(id)
	return updated
}

/**
 * Sets (or resets) a console password. Every existing console session for the
 * account is retired, so a reset also locks out anyone holding an old cookie.
 * Accounts created from the console start without a password; this is how an
 * operator gives one console access.
 */
export async function setUserPassword(id: string, password: unknown): Promise<UserDoc> {
	const user = await getUser(id)
	if (user.status === "deleted") throw invalidRequest("this account has been deleted")
	if (config.rootPassword && user.username === config.rootUsername) {
		throw invalidRequest(
			"this account's password is set by ROOT_PASSWORD in the Vercel environment; change it there and redeploy",
			"password",
		)
	}
	const credentials = await hashPassword(assertPasswordAcceptable(password))
	const now = new Date()
	await (await users()).updateOne(
		{ _id: id },
		{ $set: { ...credentials, sessionsValidAfter: now, updatedAt: now } },
	)
	return await getUser(id)
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

export type TokenView = Omit<TokenDoc, "keyDigest"> & { masked: string }

/** Never let a digest out of the process, even to an admin. */
export function tokenView(token: TokenDoc): TokenView {
	const { keyDigest: _digest, ...rest } = token
	return { ...rest, masked: maskKey(token.keyPrefix, token.keyLast4) }
}

export type TokenQuery = ListOptions & { q?: string; status?: string }

async function tokenFilter(userId: string | undefined, query: TokenQuery): Promise<Record<string, unknown>> {
	const clauses: Record<string, unknown>[] = []
	if (userId) clauses.push({ userId })
	const now = new Date()
	const live = { $or: [{ expiresAt: null }, { expiresAt: { $exists: false } }, { expiresAt: { $gt: now } }] }
	// Whatever their switch says: the hourly job turns expired keys off, and
	// asking for "enabled" here left this filter empty from then on.
	if (query.status === "expired") clauses.push({ status: { $ne: "deleted" }, expiresAt: { $lte: now, $ne: null } })
	else if (query.status === "enabled") clauses.push({ status: "enabled" }, live)
	else if (query.status === "disabled") clauses.push({ status: "disabled" })
	const q = query.q?.trim()
	if (q) {
		const match = { $regex: containsPattern(q) }
		// People look keys up by whoever owns them at least as often as by name.
		const owners = await (await users()).find(
			{ $or: [{ username: match }, { displayName: match }] },
			{ limit: 200 },
		)
		// "sk-abcd…wxyz" pasted from an app still finds the key.
		const bare = q.replace(/^sk-/i, "")
		clauses.push({
			$or: [
				{ name: match },
				{ keyPrefix: { $regex: containsPattern(bare.slice(0, 8)) } },
				{ keyLast4: q.slice(-4) },
				{ _id: q },
				...(owners.length ? [{ userId: { $in: owners.map((owner) => owner._id) } }] : []),
			],
		})
	}
	return clauses.length === 0 ? {} : clauses.length === 1 ? clauses[0] : { $and: clauses }
}

export async function listTokens(
	userId?: string,
	options: TokenQuery = {},
): Promise<TokenView[]> {
	const { limit, skip } = page(options)
	const rows = await (
		await tokens()
	).find(await tokenFilter(userId, options), { sort: { createdAt: -1, _id: 1 }, limit, skip })
	return rows.map(tokenView)
}

export async function countTokens(userId?: string, options: TokenQuery = {}): Promise<number> {
	return await (await tokens()).countDocuments(await tokenFilter(userId, options))
}

/** id -> username, for every table that would otherwise show a raw id. */
export async function usernames(ids: Array<string | undefined>): Promise<Record<string, string>> {
	const wanted = [...new Set(ids.filter((id): id is string => typeof id === "string" && id !== ""))].slice(0, 500)
	if (wanted.length === 0) return {}
	const rows = await (await users()).find({ _id: { $in: wanted } }, { limit: 500 })
	return Object.fromEntries(rows.map((row) => [row._id, row.username]))
}

export async function getToken(id: string): Promise<TokenDoc> {
	const token = await (await tokens()).findOne({ _id: id })
	if (!token) throw notFound("token not found")
	return token
}

/**
 * Mints a token. The plaintext key is returned once and never stored; if the
 * caller loses it, the only remedy is to issue another one.
 */
export async function createToken(
	input: Record<string, unknown>,
	/** Refuses by throwing, in the same transaction as the insert. */
	allow?: (db: Database) => Promise<void>,
): Promise<{ token: TokenView; key: string }> {
	const userId = requireText(input.userId, "userId")
	await getUser(userId)

	const generated = await generateApiKey()
	const now = new Date()
	const expiresAt =
		input.expiresAt === undefined ||
		input.expiresAt === null ||
		input.expiresAt === ""
			? null
			: new Date(String(input.expiresAt))
	if (expiresAt && Number.isNaN(expiresAt.getTime())) {
		throw invalidRequest("expiresAt is not a valid date", "expiresAt")
	}

	const doc: TokenDoc = {
		_id: randomHex(12),
		userId,
		name:
			typeof input.name === "string" && input.name.trim()
				? input.name.trim().slice(0, 120)
				: "key",
		keyPrefix: generated.prefix,
		keyDigest: generated.digest,
		keyLast4: generated.last4,
		status: "enabled",
		quota: quotaAmount(optionalNumber(input.quota, "quota", 0)),
		quotaLedgerVersion: QUOTA_LEDGER_VERSION,
		usedQuota: 0,
		unlimitedQuota: input.unlimitedQuota === true,
		expiresAt,
		allowedIps: ipRules(input.allowedIps),
		allowedModels: stringList(input.allowedModels, "allowedModels"),
		createdAt: now,
		updatedAt: now,
	}
	if (allow) {
		await (await getDb()).transaction(async (db) => {
			await allow(db)
			await db.collection<TokenDoc>(COLLECTIONS.tokens).insertOne(doc)
		})
	} else await (await tokens()).insertOne(doc)
	return { token: tokenView(doc), key: generated.key }
}

export async function updateToken(
	id: string,
	patch: Record<string, unknown>,
): Promise<TokenView> {
	const token = await getToken(id)
	const update: Record<string, unknown> = { updatedAt: new Date() }

	if (patch.name !== undefined)
		update.name = requireText(patch.name, "name", 120)
	if (patch.status !== undefined)
		update.status = asStatus(patch.status, token.status)
	if (patch.quota !== undefined)
		update.quota = quotaAmount(
			optionalNumber(patch.quota, "quota", token.quota),
		)
	if (patch.unlimitedQuota !== undefined)
		update.unlimitedQuota = patch.unlimitedQuota === true
	if (patch.allowedIps !== undefined)
		update.allowedIps = ipRules(patch.allowedIps)
	if (patch.allowedModels !== undefined) {
		update.allowedModels = stringList(patch.allowedModels, "allowedModels")
	}
	if (patch.expiresAt !== undefined) {
		if (patch.expiresAt === null || patch.expiresAt === "")
			update.expiresAt = null
		else {
			const parsed = new Date(String(patch.expiresAt))
			if (Number.isNaN(parsed.getTime())) {
				throw invalidRequest("expiresAt is not a valid date", "expiresAt")
			}
			update.expiresAt = parsed
		}
	}

	await (await tokens()).updateOne({ _id: id }, { $set: update })
	await invalidateTokenCache(token.keyPrefix)
	return tokenView(await getToken(id))
}

export async function deleteToken(id: string): Promise<void> {
	const token = await getToken(id)
	await (await tokens()).deleteOne({ _id: id })
	await invalidateTokenCache(token.keyPrefix)
}

/**
 * Rotates a token in place: same row, same limits, new secret. Returns the new
 * plaintext once. The old key stops working as soon as the cache is dropped,
 * which happens before this function returns.
 */
export async function rotateToken(
	id: string,
): Promise<{ token: TokenView; key: string }> {
	const token = await getToken(id)
	const generated = await generateApiKey()
	const { matchedCount } = await (
		await tokens()
	).updateOne(
		// Only the key that was read. Of two people replacing it at the same
		// moment, one used to be shown a key that had already stopped working.
		{ _id: id, keyDigest: token.keyDigest },
		{
			$set: {
				keyPrefix: generated.prefix,
				keyDigest: generated.digest,
				keyLast4: generated.last4,
				updatedAt: new Date(),
			},
		},
	)
	if (!matchedCount) throw invalidRequest("this key was just replaced or deleted by someone else; reload and try again")
	await invalidateTokenCache(token.keyPrefix)
	await invalidateTokenCache(generated.prefix)
	return { token: tokenView(await getToken(id)), key: generated.key }
}

/** Used by the bootstrap script: proves a digest matches without storing one. */
export async function digestFor(
	prefix: string,
	secret: string,
): Promise<string> {
	return await digestApiKey(prefix, secret)
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

export type ChannelView = ChannelDoc & {
	keyCount: number
	keyFingerprints: string[]
}

export async function listChannels(
	options: ListOptions = {},
): Promise<ChannelView[]> {
	const { limit, skip } = page(options)
	const rows = await (
		await channels()
	).find({}, { sort: { priority: -1, _id: 1 }, limit, skip })
	const keyCollection = await channelKeys()
	const views: ChannelView[] = []
	for (const channel of rows) {
		const keys = await keyCollection.find(
			{ channelId: channel._id },
			{ limit: 100 },
		)
		views.push({
			...channel,
			keyCount: keys.filter((key) => key.status === "enabled").length,
			// Fingerprints are safe to show: they identify a key without revealing it.
			keyFingerprints: keys.map((key) => key.fingerprint),
		})
	}
	return views
}

export async function getChannel(id: string): Promise<ChannelDoc> {
	const channel = await (await channels()).findOne({ _id: id })
	if (!channel) throw notFound("channel not found")
	return channel
}

/** Chat-dialect providers plus the async task platforms. */
const CHANNEL_TYPES = new Set([
	"openai", "azure", "anthropic", "gemini", "vertex", "deepseek", "moonshot", "zhipu", "qwen",
	"baidu", "xai", "groq", "mistral", "cohere", "openrouter", "ollama",
	"midjourney", "suno", "kling", "jimeng", "vidu", "dify", "video",
])

function asChannelType(value: unknown): ChannelType {
	const text = requireText(value, "type", 40).toLowerCase()
	// An unknown type used to be stored, then fail every request at relay time
	// with "has no chat dialect". Refuse it where the operator can fix it.
	if (!CHANNEL_TYPES.has(text)) {
		throw invalidRequest(`unsupported channel type "${text}"`, "type")
	}
	return text as ChannelType
}

/** An address no request could be sent to is refused here, like an unknown type. */
function asBaseUrl(value: unknown): string {
	const text = requireText(value, "baseUrl", 500)
	const url = URL.canParse(text) ? new URL(text) : null
	if (!url?.hostname || !["https:", "http:"].includes(url.protocol)) {
		throw invalidRequest("baseUrl must be a full address like https://api.example.com", "baseUrl")
	}
	return text
}

function asMapping(value: unknown): Record<string, string> {
	if (value === undefined || value === null) return {}
	if (typeof value !== "object" || Array.isArray(value)) {
		throw invalidRequest("modelMapping must be an object", "modelMapping")
	}
	const out: Record<string, string> = {}
	for (const [from, to] of Object.entries(value as Record<string, unknown>)) {
		out[requireText(from, "modelMapping key", 200)] = requireText(
			to,
			"modelMapping value",
			200,
		)
	}
	return out
}

function asHeaders(value: unknown): Record<string, string> {
	if (value === undefined || value === null) return {}
	if (typeof value !== "object" || Array.isArray(value)) {
		throw invalidRequest("headers must be an object", "headers")
	}
	const out: Record<string, string> = {}
	for (const [name, entry] of Object.entries(
		value as Record<string, unknown>,
	)) {
		const lower = requireText(name, "header name", 120).toLowerCase()
		// The relay sets auth last so a channel header cannot override credentials,
		// but there is no reason to accept one here either.
		if (
			[
				"authorization",
				"x-api-key",
				"x-goog-api-key",
				"api-key",
				"mj-api-secret",
				"cookie",
				"set-cookie",
				"proxy-authorization",
			].includes(lower)
		) {
			throw invalidRequest(
				"credential headers are managed by the gateway",
				"headers",
			)
		}
		try {
			out[assertSafeHeaderName(lower)] = assertSafeHeaderValue(
				lower,
				requireText(entry, "header value", 1000),
			)
		} catch {
			throw invalidRequest("invalid channel header", "headers")
		}
	}
	return out
}

function channelConfig(value: unknown): Record<string, unknown> {
	if (value === undefined || value === null) return {}
	if (!isPlainObject(value))
		throw invalidRequest("config must be an object", "config")
	const config = sanitizeParsed(value)
	assertStorableValue(config, "config")
	if (config.submitPaths !== undefined) {
		const paths = stringList(config.submitPaths, "submitPaths")
		if (
			paths.some(
				(path) => !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(path),
			)
		) {
			throw invalidRequest(
				"submitPaths must contain exact, unencoded local paths",
			)
		}
		config.submitPaths = paths
	}
	return config
}

async function sealKeysFor(
	channelId: string,
	secrets: string[],
): Promise<ChannelKeyDoc[]> {
	const master = config.channelKeyMaster
	if (!master) {
		throw invalidRequest(
			"CHANNEL_KEY_MASTER is not configured, so keys cannot be sealed",
		)
	}
	const docs: ChannelKeyDoc[] = []
	let index = 0
	for (const secret of secrets) {
		const plaintext = requireText(secret, "key", 4096)
		const sealed = await sealSecret(plaintext, master, config.channelKeyVersion)
		docs.push({
			_id: randomHex(12),
			channelId,
			cipher: sealed.cipher,
			iv: sealed.iv,
			authTag: sealed.authTag,
			keyVersion: sealed.keyVersion,
			fingerprint: sealed.fingerprint,
			status: "enabled",
			index,
			failCount: 0,
			createdAt: new Date(),
		})
		index += 1
	}
	return docs
}

async function assertChannelNameFree(name: string, ownerId?: string): Promise<void> {
	const owner = await (await channels()).findOne({ name })
	if (owner && owner._id !== ownerId) throw invalidRequest(`a channel named "${name}" already exists`, "name")
}

export async function createChannel(
	input: Record<string, unknown>,
): Promise<ChannelView> {
	const secrets = stringList(input.keys, "keys")
	if (secrets.length === 0)
		throw invalidRequest("at least one key is required", "keys")

	const now = new Date()
	const id = randomHex(12)
	const doc: ChannelDoc = {
		_id: id,
		name: requireText(input.name, "name", 120),
		type: asChannelType(input.type),
		baseUrl: asBaseUrl(input.baseUrl),
		status: asStatus(input.status, "enabled"),
		priority: optionalNumber(input.priority, "priority", 0),
		weight: optionalNumber(input.weight, "weight", 0),
		groups: stringList(input.groups, "groups"),
		models: stringList(input.models, "models"),
		modelMapping: asMapping(input.modelMapping),
		headers: asHeaders(input.headers),
		autoDisabled: false,
		failCount: 0,
		config: channelConfig(input.config),
		createdAt: now,
		updatedAt: now,
	}
	if (doc.groups.length === 0) doc.groups = ["default"]
	if (typeof input.testModel === "string" && input.testModel.trim()) {
		doc.testModel = input.testModel.trim().slice(0, 200)
	}
	await assertChannelNameFree(doc.name)

	const sealed = await sealKeysFor(id, secrets)
	await (await channels()).insertOne(doc)
	await (await channelKeys()).insertMany(sealed)
	await rebuildAbilities()
	await invalidateAbilities()

	return {
		...doc,
		keyCount: sealed.length,
		keyFingerprints: sealed.map((key) => key.fingerprint),
	}
}

export async function updateChannel(
	id: string,
	patch: Record<string, unknown>,
): Promise<ChannelDoc> {
	const channel = await getChannel(id)
	const update: Record<string, unknown> = { updatedAt: new Date() }

	if (patch.name !== undefined) {
		const name = requireText(patch.name, "name", 120)
		await assertChannelNameFree(name, id)
		update.name = name
	}
	if (patch.type !== undefined) update.type = asChannelType(patch.type)
	if (patch.baseUrl !== undefined)
		update.baseUrl = asBaseUrl(patch.baseUrl)
	if (patch.status !== undefined)
		update.status = asStatus(patch.status, channel.status)
	if (patch.priority !== undefined) {
		update.priority = optionalNumber(
			patch.priority,
			"priority",
			channel.priority,
		)
	}
	if (patch.weight !== undefined) {
		update.weight = optionalNumber(patch.weight, "weight", channel.weight)
	}
	if (patch.groups !== undefined) {
		// An empty list used to be stored as is, which made the channel
		// unreachable for everyone; creation already falls back to "default".
		const groups = stringList(patch.groups, "groups")
		update.groups = groups.length ? groups : ["default"]
	}
	if (patch.models !== undefined)
		update.models = stringList(patch.models, "models")
	if (patch.modelMapping !== undefined)
		update.modelMapping = asMapping(patch.modelMapping)
	if (patch.headers !== undefined) update.headers = asHeaders(patch.headers)
	if (patch.config !== undefined) update.config = channelConfig(patch.config)
	if (patch.testModel !== undefined)
		update.testModel = typeof patch.testModel === "string" ? patch.testModel.trim().slice(0, 200) : ""
	if (patch.rpmLimit !== undefined)
		update.rpmLimit = optionalNumber(patch.rpmLimit, "rpmLimit", 0)

	// Re-enabling a channel clears the breaker, otherwise the operator's fix
	// would appear to do nothing until the failure count decayed.
	if (patch.autoDisabled === false || update.status === "enabled") {
		update.autoDisabled = false
		update.failCount = 0
	}

	await (await channels()).updateOne({ _id: id }, { $set: update })
	// The breaker lives in Redis. Clearing only the database counters left the
	// old consecutive-failure count behind, so the first error after an
	// operator re-enabled a channel disabled it again.
	if (update.autoDisabled === false) await resetChannelHealth(id)
	await rebuildAbilities()
	await invalidateAbilities()
	return await getChannel(id)
}

export async function replaceChannelKeys(
	id: string,
	secrets: string[],
): Promise<number> {
	await getChannel(id)
	if (secrets.length === 0)
		throw invalidRequest("at least one key is required", "keys")
	const sealed = await sealKeysFor(id, secrets)
	// Swap both sides together: a failure between the delete and the insert
	// used to leave the channel with no key at all.
	await (await getDb()).transaction(async (db) => {
		const collection = db.collection<ChannelKeyDoc>(COLLECTIONS.channelKeys)
		await collection.deleteMany({ channelId: id })
		await collection.insertMany(sealed)
	})
	return sealed.length
}

export async function deleteChannel(id: string): Promise<void> {
	await getChannel(id)
	await (await channels()).deleteOne({ _id: id })
	await (await channelKeys()).deleteMany({ channelId: id })
	await rebuildAbilities()
	await invalidateAbilities()
}

/** Generates a memorable-but-random group name for a new tenant. */
export function suggestGroupName(): string {
	return "grp-" + randomAlphanumeric(8).toLowerCase()
}
