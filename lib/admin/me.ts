/**
 * My account: what an ordinary signed-in person may see and do for themselves.
 *
 * Nothing here takes a user id. Every query is scoped to the caller, so there
 * is no parameter to tamper with. Changes also require a console session: a
 * relay key that leaked from an app must not be able to mint more keys or
 * change a password.
 */

import { config } from "../config/env.ts"
import { COLLECTIONS } from "../db/index.ts"
import type { TokenDoc, UserDoc } from "../db/types.ts"
import { ErrorCode, GatewayError, forbidden, invalidRequest, notFound } from "../http/errors.ts"
import { enforceAttemptLimit } from "../ratelimit/index.ts"
import { getSiteSettings } from "../site/settings.ts"
import { listUsage, servedModels, usageSummary } from "./catalog.ts"
import type { AdminContext } from "./guard.ts"
import { verifyPassword } from "./password.ts"
import {
	createToken,
	deleteToken,
	getToken,
	getUser,
	listTokens,
	rotateToken,
	setUserPassword,
	updateToken,
	userView,
} from "./store.ts"

export const MAX_OWN_KEYS = 20

export async function mayCreateKeys(role: string): Promise<boolean> {
	return role !== "user" || (await getSiteSettings()).access.selfServiceKeys
}

export function assertSession(context: AdminContext): void {
	if (context.via !== "session") throw forbidden("sign in to the console to change your account")
}

export async function accountOverview(context: AdminContext): Promise<Record<string, unknown>> {
	const user = await getUser(context.userId)
	const [keys, summary, usage, canCreateKeys, models, site] = await Promise.all([
		listTokens(user._id, { limit: 100 }),
		usageSummary(undefined, user._id),
		listUsage({ userId: user._id, limit: 10 }),
		mayCreateKeys(user.role),
		servedModels(user.group),
		getSiteSettings(),
	])
	return {
		user: {
			...userView(user),
			hasPassword: Boolean(user.passwordHash),
			// Root signs in with ROOT_PASSWORD when it is set; the form is hidden.
			passwordManaged: config.rootPassword !== "" && user.username === config.rootUsername,
		},
		keys,
		summary: { requests: summary.requests, errors: summary.errors, quota: summary.quota, usd: summary.usd, daily: summary.daily },
		recent: usage.map((row) => ({
			requestId: row.requestId,
			model: row.model,
			endpoint: row.endpoint,
			quota: row.quota,
			promptTokens: row.promptTokens,
			completionTokens: row.completionTokens,
			status: row.status,
			httpStatus: row.httpStatus,
			errorCode: row.errorCode,
			createdAt: row.createdAt,
		})),
		canCreateKeys,
		maxKeys: MAX_OWN_KEYS,
		models,
		quotaPerUnit: config.quotaPerUnit,
		supportUrl: site.branding.supportUrl,
	}
}

/** Someone else's key id answers exactly like one that does not exist. */
async function ownToken(context: AdminContext, id: string) {
	const token = await getToken(id)
	if (token.userId !== context.userId) throw notFound("token not found")
	return token
}

export async function createOwnKey(context: AdminContext, body: Record<string, unknown>) {
	assertSession(context)
	if (!(await mayCreateKeys(context.role))) {
		throw forbidden("creating your own keys is switched off here; ask an administrator for one")
	}
	const capped = body.quota !== undefined && body.quota !== null && body.quota !== ""
	// An allowlist, not the request body: groups and limits stay the operator's.
	return await createToken({
		userId: context.userId,
		name: body.name,
		unlimitedQuota: !capped,
		quota: capped ? body.quota : 0,
		expiresAt: body.expiresAt,
		allowedModels: body.allowedModels,
		allowedIps: body.allowedIps,
	}, async (db) => {
		// Writing the account first makes two of these transactions conflict, so
		// the second one counts the first one's key. Counting beforehand let
		// requests sent together all pass.
		await db.collection<UserDoc>(COLLECTIONS.users).updateOne({ _id: context.userId }, { $set: { updatedAt: new Date() } })
		if ((await db.collection<TokenDoc>(COLLECTIONS.tokens).countDocuments({ userId: context.userId })) >= MAX_OWN_KEYS) {
			throw invalidRequest(`you can have at most ${MAX_OWN_KEYS} keys; delete one you no longer use`)
		}
	})
}

export async function rotateOwnKey(context: AdminContext, id: string) {
	assertSession(context)
	await ownToken(context, id)
	// Same row and same limits, so a scoped key stays scoped.
	return await rotateToken(id)
}

export async function renameOwnKey(context: AdminContext, id: string, body: Record<string, unknown>) {
	assertSession(context)
	await ownToken(context, id)
	return await updateToken(id, { name: body.name })
}

export async function deleteOwnKey(context: AdminContext, id: string): Promise<{ name: string }> {
	assertSession(context)
	const { name } = await ownToken(context, id)
	await deleteToken(id)
	return { name }
}

export async function changeOwnPassword(context: AdminContext, body: Record<string, unknown>): Promise<void> {
	assertSession(context)
	const user = await getUser(context.userId)
	if (user.passwordHash) {
		await enforceAttemptLimit(`password:att:${user._id}`, 5, 900, "too many attempts, try again later")
		if (!(await verifyPassword(String(body.current ?? ""), user))) {
			throw new GatewayError({ code: ErrorCode.INVALID_REQUEST, status: 400, message: "your current password is not right" })
		}
	}
	await setUserPassword(user._id, body.password)
}
