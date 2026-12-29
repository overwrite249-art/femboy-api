/**
 * The /api/admin dispatcher.
 *
 * A hand-written switch rather than a framework router, for the same reason the
 * relay routes are thin: the whole control plane is reviewable in one file, and
 * there is no route-matching library between a request and the authority it is
 * asking for.
 *
 * Every mutation writes an audit row. Every response is JSON. Nothing here
 * returns a credential except the two endpoints that mint one, and those return
 * it exactly once.
 */

import { errorResponse, jsonResponse } from "../http/respond.ts"
import { GatewayError, forbidden, invalidRequest, notFound } from "../http/errors.ts"
import type { UserDoc } from "../db/types.ts"
import { healthCheck, probeChannel } from "../cron/jobs.ts"
import { systemHealth } from "./health.ts"
import { recordAudit } from "./audit.ts"
import {
	channelMonth,
	consoleOverview,
	countRedemptionCodes,
	createRedemptionBatch,
	deleteGroupRatio,
	deleteMapping,
	deletePricing,
	listAudit,
	listGroupRatios,
	listMappings,
	listPricing,
	listRedemptionCodes,
	listSettings,
	listUsage,
	redeemCode,
	revokeRedemptionCodes,
	searchConsole,
	servedModels,
	setSetting,
	upsertGroupRatio,
	upsertMapping,
	upsertPricing,
	usageSummary,
} from "./catalog.ts"
import { pagination, readAdminBody, requireAdmin } from "./guard.ts"
import type { AdminContext } from "./guard.ts"
import {
	accountOverview,
	changeOwnPassword,
	createOwnKey,
	deleteOwnKey,
	renameOwnKey,
	rotateOwnKey,
} from "./me.ts"
import {
	adjustBalance,
	countTokens,
	countUsers,
	createChannel,
	createToken,
	createUser,
	deleteChannel,
	deleteToken,
	getChannel,
	getUser,
	keyCounts,
	listChannels,
	listTokens,
	listUsers,
	replaceChannelKeys,
	rotateToken,
	setUserPassword,
	tokenView,
	updateChannel,
	updateToken,
	updateUser,
	usernames,
	userView,
} from "./store.ts"
import { getToken } from "./store.ts"
import { config } from "../config/env.ts"
import { channels, tokens } from "../db/index.ts"
import { builtinPrices } from "../pricing/index.ts"
import { getSiteSettings, normalizeSiteSettings, storedSiteSettings, updateSiteSettings } from "../site/settings.ts"

function ok(body: unknown, context: AdminContext, status = 200): Response {
	return jsonResponse(body as Record<string, unknown>, {
		status,
		requestId: context.requestId,
	})
}

async function audit(
	context: AdminContext,
	action: string,
	targetType: string,
	targetId: string,
	meta?: Record<string, unknown>,
): Promise<void> {
	await recordAudit({
		actorId: context.userId,
		actorRole: context.role,
		action,
		targetType,
		targetId,
		meta,
		ipHash: context.ipHash,
	})
}

/** Administrators manage members; only root can create or change authorities. */
function assertCanManageUser(context: AdminContext, target?: UserDoc, nextRole?: unknown): void {
	if (context.role === "root") return
	if ((target && target.role !== "user") || (nextRole !== undefined && nextRole !== "user")) {
		throw forbidden("only root can manage elevated accounts and their credentials")
	}
}

/** Editing your own role or status is how people lock themselves out. */
function assertNotSelf(context: AdminContext, id: string, patch: Record<string, unknown>): void {
	if (id !== context.userId) return
	if (patch.role !== undefined && patch.role !== context.role) throw forbidden("you cannot change your own role")
	if (patch.status !== undefined && patch.status !== "enabled") throw forbidden("you cannot disable or delete your own account")
}

/**
 * The name at the end of an address. Next hands segments over already decoded;
 * decoding again is harmless for almost every name, but "50%off" is not a valid
 * escape and answered 500. Joined, because a proxy that decodes %2F turns
 * openai/gpt-4o into two segments, and the row called "openai" was deleted.
 */
function nameFrom(segments: string[]): string {
	const name = segments.slice(1).join("/")
	try {
		return decodeURIComponent(name)
	} catch {
		return name
	}
}

const MAX_BULK = 200

/** The same change for several accounts. Reports per account; never all-or-nothing. */
async function bulkUsers(context: AdminContext, body: Record<string, unknown>): Promise<Record<string, unknown>> {
	const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter((id): id is string => typeof id === "string"))] : []
	if (ids.length === 0 || ids.length > MAX_BULK) throw invalidRequest(`choose between 1 and ${MAX_BULK} accounts`, "ids")
	const action = String(body.action ?? "")
	const patch: Record<string, unknown> =
		action === "enable" ? { status: "enabled" }
			: action === "disable" ? { status: "disabled" }
				: action === "group" ? { group: body.group }
					: {}
	if (action !== "credit" && Object.keys(patch).length === 0) {
		throw invalidRequest("action must be enable, disable, group or credit", "action")
	}
	// Without this every account was reported as updated and none was.
	if (action === "group" && (typeof body.group !== "string" || !body.group.trim())) throw invalidRequest("group is required", "group")
	const failed: Array<{ id: string; message: string }> = []
	let done = 0
	for (const id of ids) {
		try {
			assertCanManageUser(context, await getUser(id))
			assertNotSelf(context, id, patch)
			if (action === "credit") await adjustBalance(id, body.amount)
			else await updateUser(id, patch)
			await audit(context, action === "credit" ? "user.balance" : "user.update", "user", id, {
				bulk: true,
				...(action === "credit" ? { delta: body.amount } : patch),
			})
			done += 1
		} catch (error) {
			// Anything unexpected becomes a generic message, as in every other reply.
			failed.push({ id, message: GatewayError.from(error).message })
		}
	}
	return { done, failed }
}

export async function handleAdminRequest(req: Request, segments: string[]): Promise<Response> {
	const url = new URL(req.url)
	const method = req.method.toUpperCase()
	const [head = "", second = "", third = "", fourth = ""] = segments

	// `redeem` and `me` are the only endpoints an ordinary user may call. Both
	// act on the caller's own account and cannot name a different one.
	const minimum = head === "redeem" || head === "me" ? "user" : "admin"

	let context: AdminContext
	try {
		context = await requireAdmin(req, minimum)
	} catch (error) {
		return errorResponse(error, "openai", {})
	}

	try {
		const body = await readAdminBody(req)
		const { limit, skip } = pagination(url)
		const param = (name: string) => url.searchParams.get(name) || undefined

		switch (head) {
			case "":
			case "overview": {
				return ok(await consoleOverview(), context)
			}

			case "health": {
				if (method === "GET") return ok(await systemHealth(), context)
				break
			}

			case "whoami": {
				return ok(
					{
						userId: context.userId,
						username: context.username,
						role: context.role,
						via: context.via,
					},
					context,
				)
			}

			case "me": {
				if (!second && method === "GET") return ok(await accountOverview(context), context)
				if (second === "password" && method === "POST") {
					await changeOwnPassword(context, body)
					await audit(context, "user.password.change", "user", context.userId)
					return ok({ saved: true }, context)
				}
				if (second === "keys" && !third && method === "POST") {
					const created = await createOwnKey(context, body)
					await audit(context, "token.create", "token", created.token._id, { own: true })
					return ok({ token: created.token, key: created.key }, context, 201)
				}
				if (second === "keys" && third) {
					if (fourth === "rotate" && method === "POST") {
						const rotated = await rotateOwnKey(context, third)
						await audit(context, "token.rotate", "token", third, { own: true })
						return ok({ token: rotated.token, key: rotated.key }, context)
					}
					if (!fourth && method === "PATCH") {
						const token = await renameOwnKey(context, third, body)
						await audit(context, "token.update", "token", third, { own: true, name: token.name })
						return ok({ token }, context)
					}
					if (!fourth && method === "DELETE") {
						const { name } = await deleteOwnKey(context, third)
						await audit(context, "token.delete", "token", third, { own: true, name })
						return ok({ deleted: true }, context)
					}
				}
				break
			}

			case "search": {
				if (method === "GET") return ok({ results: await searchConsole(param("q") ?? "") }, context)
				break
			}

			case "models": {
				if (method === "GET") return ok({ models: await servedModels() }, context)
				break
			}

			// ---------------------------------------------------------------
			case "users": {
				if (!second && method === "GET") {
					const query = { q: param("q"), role: param("role"), status: param("status"), group: param("group"), sort: param("sort") }
					const [rows, total] = await Promise.all([listUsers({ ...query, limit, skip }), countUsers(query)])
					const keys = await keyCounts(rows.map((row) => row._id))
					return ok({ users: rows.map((row) => ({ ...userView(row), keys: keys[row._id] ?? 0 })), total, quotaPerUnit: config.quotaPerUnit }, context)
				}
				if (second === "bulk" && !third && method === "POST") return ok(await bulkUsers(context, body), context)
				if (second && third === "balance" && method === "POST") {
					assertCanManageUser(context, await getUser(second))
					const user = await adjustBalance(second, body.delta)
					await audit(context, "user.balance", "user", second, { delta: body.delta, balance: user.quota, note: body.note })
					return ok({ user: userView(user) }, context)
				}
				if (second && !third && method === "DELETE") {
					assertCanManageUser(context, await getUser(second))
					assertNotSelf(context, second, { status: "deleted" })
					// Kept, not erased: usage, audit rows and codes still point at it.
					await updateUser(second, { status: "deleted" })
					await audit(context, "user.delete", "user", second)
					return ok({ deleted: true }, context)
				}
				if (!second && method === "POST") {
					assertCanManageUser(context, undefined, body.role)
					const user = await createUser(body)
					await audit(context, "user.create", "user", user._id, {
						username: user.username,
						...(user.role !== "user" ? { role: user.role } : {}),
						...(user.quota ? { quota: user.quota } : {}),
					})
					return ok({ user: userView(user) }, context, 201)
				}
				if (second && third === "password" && method === "POST") {
					assertCanManageUser(context, await getUser(second))
					const user = await setUserPassword(second, body.password)
					// The password never reaches the audit row (scrubMeta would drop it anyway).
					await audit(context, "user.password.set", "user", second)
					return ok({ user: userView(user), sessionsRetired: true }, context)
				}
				if (second && method === "GET") return ok({ user: userView(await getUser(second)) }, context)
				if (second && (method === "PATCH" || method === "PUT")) {
					assertCanManageUser(context, await getUser(second), body.role)
					assertNotSelf(context, second, body)
					const user = await updateUser(second, body)
					await audit(context, "user.update", "user", second, body)
					return ok({ user: userView(user) }, context)
				}
				break
			}

			// ---------------------------------------------------------------
			case "tokens": {
				if (!second && method === "GET") {
					const query = { q: param("q"), status: param("status") }
					const [rows, total] = await Promise.all([
						listTokens(param("userId"), { ...query, limit, skip }),
						countTokens(param("userId"), query),
					])
					const owners = await usernames(rows.map((row) => row.userId))
					return ok({ tokens: rows.map((row) => ({ ...row, owner: owners[row.userId] })), total, quotaPerUnit: config.quotaPerUnit }, context)
				}
				if (!second && method === "POST") {
					assertCanManageUser(context, await getUser(String(body.userId ?? "")))
					const created = await createToken(body)
					await audit(context, "token.create", "token", created.token._id, {
						userId: created.token.userId,
					})
					// The only time the plaintext is ever returned.
					return ok({ token: created.token, key: created.key }, context, 201)
				}
				if (second && third === "rotate" && method === "POST") {
					assertCanManageUser(context, await getUser((await getToken(second)).userId))
					const rotated = await rotateToken(second)
					await audit(context, "token.rotate", "token", second)
					return ok({ token: rotated.token, key: rotated.key }, context)
				}
				if (second && !third && method === "GET") {
					return ok({ token: tokenView(await getToken(second)) }, context)
				}
				if (second && !third && (method === "PATCH" || method === "PUT")) {
					assertCanManageUser(context, await getUser((await getToken(second)).userId))
					const token = await updateToken(second, body)
					await audit(context, "token.update", "token", second, body)
					return ok({ token }, context)
				}
				if (second && !third && method === "DELETE") {
					const token = await getToken(second)
					assertCanManageUser(context, await getUser(token.userId))
					await deleteToken(second)
					// Nothing else can still name it once the row is gone.
					await audit(context, "token.delete", "token", second, { name: token.name })
					return ok({ deleted: true }, context)
				}
				break
			}

			// ---------------------------------------------------------------
			case "channels": {
				if (second === "test" && method === "POST") {
					// Tests every enabled channel with a one-token completion and
					// records the outcome, so the breaker state reflects reality.
					const report = await healthCheck()
					await audit(context, "channel.test", "channel", "*")
					return ok(report, context)
				}
				if (second && third === "test" && method === "POST") {
					const result = await probeChannel(await getChannel(second))
					await audit(context, "channel.test", "channel", second, { ok: result.ok })
					return ok({ result }, context)
				}
				if (!second && method === "GET") {
					const [rows, total, month] = await Promise.all([
						listChannels({ limit, skip }),
						(await channels()).countDocuments({}),
						channelMonth().catch(() => ({}) as Awaited<ReturnType<typeof channelMonth>>),
					])
					return ok({
						channels: rows.map((row) => ({ ...row, month: month[row._id] ?? { requests: 0, errors: 0, quota: 0 } })),
						total,
						quotaPerUnit: config.quotaPerUnit,
					}, context)
				}
				if (!second && method === "POST") {
					const channel = await createChannel(body)
					// `body` contains plaintext keys; the audit layer scrubs them.
					await audit(context, "channel.create", "channel", channel._id, body)
					return ok({ channel }, context, 201)
				}
				if (second && third === "keys" && method === "POST") {
					const keys = Array.isArray(body.keys) ? (body.keys as string[]) : []
					const count = await replaceChannelKeys(second, keys)
					await audit(context, "channel.keys.replace", "channel", second, { count })
					return ok({ keyCount: count }, context)
				}
				if (second && !third && (method === "PATCH" || method === "PUT")) {
					const channel = await updateChannel(second, body)
					await audit(context, "channel.update", "channel", second, body)
					return ok({ channel }, context)
				}
				if (second && !third && method === "DELETE") {
					const { name } = await getChannel(second)
					await deleteChannel(second)
					await audit(context, "channel.delete", "channel", second, { name })
					return ok({ deleted: true }, context)
				}
				break
			}

			// ---------------------------------------------------------------
			case "pricing": {
				if (!second && method === "GET") {
					return ok({ pricing: await listPricing(), builtin: builtinPrices(), quotaPerUnit: config.quotaPerUnit, models: await servedModels() }, context)
				}
				if (!second && (method === "POST" || method === "PUT")) {
					const row = await upsertPricing(body)
					await audit(context, "pricing.upsert", "pricing", row._id, body)
					return ok({ pricing: row }, context)
				}
				if (second && method === "DELETE") {
					await deletePricing(nameFrom(segments))
					await audit(context, "pricing.delete", "pricing", nameFrom(segments))
					return ok({ deleted: true }, context)
				}
				break
			}

			// ---------------------------------------------------------------
			case "mappings": {
				if (!second && method === "GET") return ok({ mappings: await listMappings() }, context)
				if (!second && (method === "POST" || method === "PUT")) {
					const row = await upsertMapping(body)
					await audit(context, "mapping.upsert", "mapping", row._id, body)
					return ok({ mapping: row }, context)
				}
				if (second && method === "DELETE") {
					await deleteMapping(nameFrom(segments))
					await audit(context, "mapping.delete", "mapping", nameFrom(segments))
					return ok({ deleted: true }, context)
				}
				break
			}

			// ---------------------------------------------------------------
			case "group-ratios": {
				if (method === "GET") return ok({ groupRatios: await listGroupRatios() }, context)
				if (second && method === "DELETE") {
					await deleteGroupRatio(nameFrom(segments))
					await audit(context, "groupRatio.delete", "groupRatio", nameFrom(segments))
					return ok({ deleted: true }, context)
				}
				if (method === "POST" || method === "PUT") {
					const row = await upsertGroupRatio(body)
					await audit(context, "groupRatio.upsert", "groupRatio", row._id, body)
					return ok({ groupRatio: row }, context)
				}
				break
			}

			// ---------------------------------------------------------------
			case "redemption": {
				if (method === "GET") {
					const query = { batchId: second || param("batch"), status: param("status") }
					const [rows, total] = await Promise.all([
						listRedemptionCodes({ ...query, limit, skip }),
						countRedemptionCodes(query),
					])
					const people = await usernames(rows.map((row) => row.usedBy))
					return ok({ codes: rows.map((row) => ({ ...row, usedByName: row.usedBy ? people[row.usedBy] : undefined })), total, quotaPerUnit: config.quotaPerUnit }, context)
				}
				if (method === "DELETE" && second) {
					const revoked = await revokeRedemptionCodes(second === "batch" ? { batchId: third } : { id: second })
					await audit(context, "redemption.revoke", "redemption", second === "batch" ? third : second, { revoked })
					return ok({ revoked }, context)
				}
				if (method === "POST") {
					// Dropping a date that cannot be read made codes that never expire.
					const expiresAt = body.expiresAt === undefined || body.expiresAt === null || body.expiresAt === "" ? null : new Date(String(body.expiresAt))
					if (expiresAt && Number.isNaN(expiresAt.getTime())) throw invalidRequest("the expiry is not a valid date", "expiresAt")
					const batch = await createRedemptionBatch({
						// As sent: Number() reads an empty amount as 0, which made codes
						// worth nothing, and an unreadable count made a batch of none.
						count: body.count ?? 1,
						quota: body.quota,
						createdBy: context.userId,
						expiresAt,
					})
					await audit(context, "redemption.create", "redemption", batch.batchId, {
						count: batch.codes.length,
						quota: body.quota,
					})
					// Codes are shown once, like keys.
					return ok(batch, context, 201)
				}
				break
			}

			case "redeem": {
				if (method === "POST") {
					const result = await redeemCode(String(body.code ?? ""), context.userId)
					await audit(context, "redemption.redeem", "user", context.userId, {
						quota: result.quota,
					})
					return ok(result, context)
				}
				break
			}

			// ---------------------------------------------------------------
			case "settings": {
				if (method === "GET") return ok({ settings: await listSettings() }, context)
				if (method === "POST" || method === "PUT") {
					const key = String(body.key ?? "")
					await setSetting(key, body.value)
					await audit(context, "setting.set", "setting", key, { key })
					return ok({ saved: true }, context)
				}
				break
			}

			// ---------------------------------------------------------------
			case "usage": {
				if (method === "GET") {
					if (second === "summary") {
						const summary = await usageSummary(param("bucket"))
						const people = await usernames(summary.topUsers.map((user) => user.id))
						for (const user of summary.topUsers) user.name = people[user.id]
						return ok({ summary, quotaPerUnit: config.quotaPerUnit }, context)
					}
					const usage = await listUsage({
						userId: param("userId"),
						tokenId: param("tokenId"),
						channelId: param("channelId"),
						model: param("model"),
						status: param("status"),
						requestId: param("requestId"),
						bucket: param("bucket"),
						limit,
						skip,
					})
					const lanes = await (await channels()).find({}, { limit: 200 })
					return ok(
						{
							usage,
							quotaPerUnit: config.quotaPerUnit,
							users: await usernames(usage.map((row) => row.userId)),
							channels: Object.fromEntries(lanes.map((channel) => [channel._id, channel.name])),
						},
						context,
					)
				}
				break
			}

			// ---------------------------------------------------------------
			case "site": {
				if (method === "GET") return ok({ site: await getSiteSettings() }, context)
				if (method === "PUT" || method === "PATCH" || method === "POST") {
					// Who may sign up, their starting balance and maintenance mode
					// change who can use the gateway; only root changes those.
					// Compared with what is stored, not with this instance's cached
					// copy: a form opened before root's change would match the cache
					// and put the old values back.
					const before = await storedSiteSettings()
					const next = normalizeSiteSettings(body, before, true)
					if (context.role !== "root" &&
						(JSON.stringify(next.access) !== JSON.stringify(before.access) ||
							JSON.stringify(next.maintenance) !== JSON.stringify(before.maintenance))) {
						throw forbidden("only root can change access and maintenance settings")
					}
					const saved = await updateSiteSettings(context.role === "root" ? body : { ...body, access: undefined, maintenance: undefined })
					// The page sends the whole form, so the body names every section.
					const sections = (Object.keys(saved) as Array<keyof typeof saved>).filter((key) => JSON.stringify(saved[key]) !== JSON.stringify(before[key]))
					await audit(context, "site.update", "setting", "site", { sections })
					return ok({ site: saved }, context)
				}
				break
			}

			case "audit": {
				if (method === "GET") {
					const rows = await listAudit({ limit, skip, action: param("action"), actorId: param("actorId"), targetId: param("targetId") })
					const people = await usernames([
						...rows.map((row) => row.actorId),
						...rows.filter((row) => row.targetType === "user").map((row) => row.targetId),
					])
					// Channels and keys go by name too, for as long as they exist.
					const targets = (type: string) => [...new Set(rows.filter((row) => row.targetType === type).map((row) => row.targetId))]
					const named = [
						...(await (await channels()).find({ _id: { $in: targets("channel") } }, { limit: 200 })),
						...(await (await tokens()).find({ _id: { $in: targets("token") } }, { limit: 200 })),
					]
					return ok({ audit: rows, names: { ...people, ...Object.fromEntries(named.map((row) => [row._id, row.name])) }, quotaPerUnit: config.quotaPerUnit }, context)
				}
				break
			}
		}

		throw notFound(`no admin route for ${method} /${segments.join("/")}`)
	} catch (error) {
		return errorResponse(error, "openai", { requestId: context.requestId })
	}
}
