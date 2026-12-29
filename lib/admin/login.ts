/**
 * Sign-in surfaces for the console: password login, sign-out, and OAuth/OIDC
 * sign-in through any provider in oauth-providers.ts.
 *
 * These endpoints are the one place in the project that issues a session, so
 * they are also the one place that has to be careful about a few browser-only
 * hazards:
 *
 *  - **Open redirect.** `?redirect=` is attacker-controllable, so it is only
 *    ever accepted as a local path. Otherwise the OAuth flow becomes a way to
 *    bounce a victim off a trusted origin.
 *  - **Replayed callbacks.** The OAuth state row is deleted before the code is
 *    exchanged, so a second callback with the same state finds nothing.
 *  - **Password guessing.** Verification always performs a full PBKDF2
 *    derivation, even for an unknown user, so response time does not reveal
 *    whether an account exists. A per-address attempt cap sits on top.
 *  - **Account takeover by email.** A GitHub identity is linked by immutable
 *    numeric id, never by email or login name, both of which the account owner
 *    can change at will.
 */

import { config, assertProductionReady } from "../config/env.ts"
import { oauthStates, users } from "../db/index.ts"
import type { OAuthStateDoc, UserDoc } from "../db/types.ts"
import { ErrorCode, GatewayError, forbidden, invalidRequest } from "../http/errors.ts"
import { getClientIp } from "../http/headers.ts"
import { safeRedirect } from "../http/redirect.ts"
import { hashIp } from "../http/redact.ts"
import { errorResponse, jsonResponse } from "../http/respond.ts"
import { enforceAttemptLimit } from "../ratelimit/index.ts"
import { randomHex, sha256Hex, timingSafeEqualHex } from "../util/crypto.ts"
import { asRecord, readLimitedText, safeJsonParse } from "../util/json.ts"
import { recordAudit } from "./audit.ts"
import { getSiteSettings, registrationOpen } from "../site/settings.ts"
import {
	OAUTH_PROVIDERS,
	identityKey,
	oauthConfigured,
	oauthCredentials,
	oauthLabel,
	oauthProvider,
} from "./oauth-providers.ts"
import type { OAuthEndpoints, OAuthProfile, OAuthProvider } from "./oauth-providers.ts"
import { assertPasswordAcceptable, hashPassword, needsPasswordUpgrade, verifyPassword } from "./password.ts"
import {
	clearedSessionCookies,
	assertCsrf,
	createSession,
	oauthStateCookie,
	OAUTH_STATE_COOKIE,
	readCookie,
	readSession,
	revokeSession,
	sessionCookies,
	sessionRetired,
	withCookies,
} from "./session.ts"
import type { SessionPayload } from "./session.ts"
import { createUser, emailTaken, findUserForSignIn, isEmail, usernameTaken } from "./store.ts"

const MAX_LOGIN_ATTEMPTS = 10
const ATTEMPT_WINDOW_SEC = 900
const STATE_TTL_MS = 10 * 60 * 1000
const OAUTH_TIMEOUT_MS = 10_000
const MAX_BODY_BYTES = 64 * 1024


/** Advisory counter, keyed by hashed address. Not a substitute for a slow hash. */
function attemptKey(ipHash: string): string {
	return `login:att:${ipHash}`
}

function configurationError(message: string): GatewayError {
	return new GatewayError({
		code: ErrorCode.CONFIGURATION_ERROR,
		status: 503,
		message,
	})
}

/** A refused provider sign-in; `reason` is what the page it returns to gets to know. */
function signInRefused(reason: string, message: string): GatewayError {
	return new GatewayError({ code: ErrorCode.INSUFFICIENT_PERMISSIONS, status: 403, message, details: { reason } })
}

function redirectTo(location: string, cookies: string[] = []): Response {
	const response = new Response(null, { status: 302, headers: { location } })
	return cookies.length > 0 ? withCookies(response, cookies) : response
}

/**
 * The account behind a session, or null once it was turned off or its sessions
 * were ended by a password change. A valid signature alone does not say that.
 */
async function activeUser(session: SessionPayload | null): Promise<UserDoc | null> {
	const user = session ? await (await users()).findOne({ _id: session.sub }) : null
	return user && user.status === "enabled" && !sessionRetired(session?.iat, user.sessionsValidAfter) ? user : null
}

function publicUser(user: UserDoc): Record<string, unknown> {
	return {
		id: user._id,
		username: user.username,
		displayName: user.displayName,
		email: user.email,
		role: user.role,
		group: user.group,
		quota: user.quota,
		usedQuota: user.usedQuota,
		requestCount: user.requestCount,
		quotaPerUnit: config.quotaPerUnit,
	}
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
	if (req.method === "GET" || req.method === "HEAD") return {}
	const text = await readLimitedText(req.body, MAX_BODY_BYTES)
	if (!text.trim()) return {}
	return asRecord(safeJsonParse<unknown>(text))
}

// ---------------------------------------------------------------------------
// Password login
// ---------------------------------------------------------------------------

/**
 * Login CSRF: a cross-site page must not be able to sign a victim's browser
 * into an attacker's account. Browsers always send Origin on cross-site POSTs,
 * so a present-but-foreign Origin is refused. Non-browser clients send none.
 */
function assertTrustedOrigin(req: Request): void {
	const origin = req.headers.get("origin")
	if (!origin) return
	let parsed: URL
	try {
		parsed = new URL(origin)
	} catch {
		throw forbidden("request origin is not allowed")
	}
	if (parsed.origin !== origin || !config.trustedOrigins.includes(parsed.origin)) {
		throw forbidden("request origin is not allowed")
	}
}

async function login(req: Request): Promise<Response> {
	assertTrustedOrigin(req)
	const body = await readBody(req)
	const username = String(body.username ?? "").trim()
	const password = String(body.password ?? "")
	const ipHash = await hashIp(getClientIp(req.headers))

	if (!username || !password) throw invalidRequest("username and password are required")

	const key = attemptKey(ipHash)
	await enforceAttemptLimit(key, MAX_LOGIN_ATTEMPTS, ATTEMPT_WINDOW_SEC,
		"too many sign-in attempts, try again later")

	let user = await findUserForSignIn(username)
	// ROOT_PASSWORD (a Vercel env var) overrides the stored hash for root.
	const envRoot = config.rootPassword !== "" && (username === config.rootUsername ||
		(username.toLowerCase() === config.rootUsername.toLowerCase() && (!user || user.username === config.rootUsername)))
	if (envRoot && user?.username !== config.rootUsername) user = null
	let matched: boolean
	if (envRoot) {
		// Same derivation cost as a real check, so timing reveals nothing.
		await verifyPassword(password, {})
		const [presented, expected] = await Promise.all([
			sha256Hex("root-password:" + password),
			sha256Hex("root-password:" + config.rootPassword),
		])
		matched = timingSafeEqualHex(presented, expected)
		// The env password only ever grants the root role, never another account.
		if (user && user.role !== "root") matched = false
		// First sign-in on a fresh database: create root, but only if no root
		// account exists yet under any name.
		if (matched && !user && !(await (await users()).findOne({ role: "root" }))) {
			user = await createUser({ username: config.rootUsername, role: "root", quota: 0 })
		}
	} else {
		// Verify against whatever we have, including nothing: verifyPassword still
		// runs a derivation when the record is absent, so a missing account and a
		// wrong password cost the same.
		matched = await verifyPassword(password, user ?? {})
	}

	if (!user || !matched || user.status !== "enabled") {
		await recordAudit({
			actorId: user?._id ?? "unknown",
			actorRole: user?.role ?? "user",
			action: "auth.login.failed",
			targetType: "user",
			// Anyone can write here, up to the body limit; a name is all it needs.
			targetId: username.slice(0, 64),
			ipHash,
		})
		// One message for every failure mode.
		throw forbidden("those credentials are not valid")
	}

	if (!envRoot && needsPasswordUpgrade(user)) {
		const upgraded = await hashPassword(password)
		// Never overwrite a credential changed concurrently by another operation.
		await (await users()).updateOne(
			{ _id: user._id, passwordHash: user.passwordHash, passwordSalt: user.passwordSalt },
			{ $set: upgraded },
		)
	}
	const session = await createSession(user)
	await (await users()).updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } })
	await recordAudit({
		actorId: user._id,
		actorRole: user.role,
		action: "auth.login",
		targetType: "user",
		targetId: user._id,
		ipHash,
	})

	return withCookies(
		jsonResponse({ user: publicUser(user), csrf: session.csrf }, {}),
		sessionCookies(session.token, session.csrf),
	)
}

/** Names nobody may claim by signing up, so they cannot squat an operator account. */
function reservedUsername(username: string): boolean {
	const lower = username.toLowerCase()
	return lower === config.rootUsername.toLowerCase() ||
		["root", "admin", "administrator", "system", "support", "owner", "superuser"].includes(lower)
}

async function register(req: Request): Promise<Response> {
	assertTrustedOrigin(req)
	if (!(await registrationOpen())) {
		throw forbidden("self-registration is disabled on this deployment")
	}
	const body = await readBody(req)
	const ipHash = await hashIp(getClientIp(req.headers))
	await enforceAttemptLimit(`register:att:${ipHash}`, 5, ATTEMPT_WINDOW_SEC,
		"too many registration attempts, try again later")
	const username = typeof body.username === "string" ? body.username.trim() : ""
	if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$/.test(username)) {
		throw invalidRequest("usernames are 3-32 letters, digits, '.', '-' or '_'", "username")
	}
	// Squatting "root" on a fresh database would block the ROOT_PASSWORD login.
	if (reservedUsername(username)) throw invalidRequest("that username is reserved", "username")
	const email = typeof body.email === "string" ? body.email.trim() : ""
	if (email && !/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(email)) {
		throw invalidRequest("enter a valid email address or leave it empty", "email")
	}
	if (await emailTaken(email)) {
		throw invalidRequest("that email address is already in use", "email")
	}
	const password = assertPasswordAcceptable(body.password)
	const credentials = await hashPassword(password)
	const site = await getSiteSettings()
	// Public input is an allowlist, never a control-plane object with one field
	// overridden. Quota, groups, status and future authority fields come only
	// from the operator's site settings.
	const user = await createUser({
		username,
		displayName: typeof body.displayName === "string" ? body.displayName : username,
		email,
		role: "user",
		quota: site.access.newUserQuota,
		group: site.access.newUserGroup,
	}, credentials)
	await recordAudit({
		actorId: user._id, actorRole: "user", action: "auth.register",
		targetType: "user", targetId: user._id, ipHash,
	})

	const session = await createSession(user)
	// This is a sign-in too; the Users page said "never signed in" about them.
	await (await users()).updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } })
	return withCookies(
		jsonResponse({ user: publicUser(user), csrf: session.csrf }, { status: 201 }),
		sessionCookies(session.token, session.csrf),
	)
}

async function logout(req: Request): Promise<Response> {
	const session = await readSession(req)
	if (session) {
		await assertCsrf(req, session)
		await revokeSession(session)
		await recordAudit({
			actorId: session.sub,
			actorRole: session.role,
			action: "auth.logout",
			targetType: "user",
			targetId: session.sub,
			ipHash: await hashIp(getClientIp(req.headers)),
		})
	}
	// Unconditionally clear: signing out must work even from a stale cookie.
	return withCookies(jsonResponse({ signedOut: true }, {}), clearedSessionCookies())
}

async function currentSession(req: Request): Promise<Response> {
	const session = await readSession(req)
	if (!session) return jsonResponse({ user: null }, {})
	const user = await (await users()).findOne({ _id: session.sub })
	if (!user || user.status !== "enabled" || sessionRetired(session.iat, user.sessionsValidAfter)) {
		return withCookies(jsonResponse({ user: null }, {}), clearedSessionCookies())
	}
	return jsonResponse({ user: publicUser(user) }, {})
}

// ---------------------------------------------------------------------------
// OAuth / OpenID Connect (GitHub, Google, Discord, Microsoft, GitLab, ...)
// ---------------------------------------------------------------------------

function providerFor(id: string): OAuthProvider {
	const provider = oauthProvider(id)
	if (!provider) throw invalidRequest(`unknown sign-in provider "${id.slice(0, 40)}"`)
	if (!oauthConfigured(provider)) throw configurationError(`${oauthLabel(provider)} sign-in is not configured`)
	if (!config.publicBaseUrl) throw configurationError("PUBLIC_BASE_URL must be set for OAuth callbacks")
	return provider
}

function callbackUrl(provider: OAuthProvider): string {
	return `${config.publicBaseUrl}/api/auth/${provider.id}/callback`
}

async function endpointsFor(provider: OAuthProvider): Promise<OAuthEndpoints> {
	try {
		return typeof provider.endpoints === "function" ? await provider.endpoints() : provider.endpoints
	} catch {
		throw configurationError(`${oauthLabel(provider)} sign-in is misconfigured`)
	}
}

function base64Url(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

async function pkceChallenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
	return base64Url(new Uint8Array(digest))
}

/**
 * On Vercel one deployment answers on several hostnames, but providers only
 * ever return to PUBLIC_BASE_URL. The state cookie belongs to a single host,
 * so a sign-in started on another one could never be finished. Only hostnames
 * the platform vouches for are moved; anything else may be a proxy's own name.
 * Once only: that address may itself be set up to forward back to this one.
 */
function onCallbackHost(req: Request, url: URL): string | null {
	if (url.searchParams.has("moved")) return null
	const host = (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "").split(",")[0].trim().toLowerCase()
	const origin = "https://" + host
	if (origin === config.publicBaseUrl || !config.trustedOrigins.includes(origin)) return null
	const target = new URL(url.pathname + url.search, config.publicBaseUrl)
	target.searchParams.set("moved", "1")
	return target.toString()
}

async function oauthStart(req: Request, providerId: string): Promise<Response> {
	const provider = providerFor(providerId)
	const elsewhere = onCallbackHost(req, new URL(req.url))
	if (elsewhere) return redirectTo(elsewhere)
	const ipHash = await hashIp(getClientIp(req.headers))
	await enforceAttemptLimit(`oauth:att:${ipHash}`, 20, ATTEMPT_WINDOW_SEC,
		"too many sign-in attempts, try again later")
	const url = new URL(req.url)
	const endpoints = await endpointsFor(provider)
	const { clientId } = oauthCredentials(provider)

	// ?link=1 attaches the provider to the signed-in account instead of
	// signing in. The session is bound into the state now and re-checked on
	// the callback, so a link cannot be completed in someone else's browser.
	let linkUserId: string | undefined
	if (url.searchParams.get("link") === "1") {
		const linker = await activeUser(await readSession(req))
		if (!linker) throw forbidden("sign in before linking another sign-in method")
		linkUserId = linker._id
	}

	const codeVerifier = provider.pkce ? base64Url(crypto.getRandomValues(new Uint8Array(32))) : undefined
	const state: OAuthStateDoc = {
		_id: randomHex(16),
		provider: provider.id,
		redirect: linkUserId ? "/console/settings" : safeRedirect(url.searchParams.get("redirect")),
		createdAt: new Date(),
		expiresAt: new Date(Date.now() + STATE_TTL_MS),
		...(codeVerifier ? { codeVerifier } : {}),
		...(linkUserId ? { linkUserId } : {}),
	}
	await (await oauthStates()).insertOne(state)

	const authorize = new URL(endpoints.authorize)
	authorize.searchParams.set("client_id", clientId)
	authorize.searchParams.set("redirect_uri", callbackUrl(provider))
	authorize.searchParams.set("response_type", "code")
	authorize.searchParams.set("scope", provider.scopes.join(provider.scopeSeparator ?? " "))
	authorize.searchParams.set("state", state._id)
	if (codeVerifier) {
		authorize.searchParams.set("code_challenge", await pkceChallenge(codeVerifier))
		authorize.searchParams.set("code_challenge_method", "S256")
	}
	for (const [name, value] of Object.entries(provider.extraAuthorize ?? {})) {
		authorize.searchParams.set(name, value)
	}
	return redirectTo(authorize.toString(), [oauthStateCookie(state._id, STATE_TTL_MS / 1000)])
}

async function exchangeCode(provider: OAuthProvider, endpoints: OAuthEndpoints, code: string, codeVerifier?: string): Promise<string> {
	const { clientId, clientSecret } = oauthCredentials(provider)
	const form = new URLSearchParams({
		grant_type: "authorization_code",
		code,
		redirect_uri: callbackUrl(provider),
	})
	if (codeVerifier) form.set("code_verifier", codeVerifier)
	const headers: Record<string, string> = {
		accept: "application/json",
		"content-type": "application/x-www-form-urlencoded",
		"user-agent": "femboy-api",
	}
	if (provider.tokenAuth === "basic") {
		headers.authorization = "Basic " + Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")
		form.set("client_id", clientId)
	} else {
		form.set("client_id", clientId)
		form.set("client_secret", clientSecret)
	}
	const response = await fetch(endpoints.token, {
		method: "POST",
		headers,
		body: form.toString(),
		redirect: "error",
		signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
	})
	const text = await response.text()
	let parsed: Record<string, unknown> = {}
	try {
		parsed = asRecord(safeJsonParse<unknown>(text))
	} catch {
		// Some providers answer form-encoded on error; it carries no token.
	}
	const token = typeof parsed.access_token === "string" ? parsed.access_token : ""
	if (!token) throw forbidden(`${oauthLabel(provider)} did not return an access token`)
	return token
}

async function fetchProfile(provider: OAuthProvider, endpoints: OAuthEndpoints, token: string): Promise<OAuthProfile> {
	const { clientId } = oauthCredentials(provider)
	const response = await fetch(endpoints.userinfo, {
		headers: {
			authorization: `Bearer ${token}`,
			accept: "application/json",
			"user-agent": "femboy-api",
			...(provider.userinfoHeaders?.(clientId) ?? {}),
		},
		redirect: "error",
		signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
	})
	if (!response.ok) throw forbidden(`${oauthLabel(provider)} rejected the profile request`)
	const profile = provider.profile(asRecord(safeJsonParse<unknown>(await response.text())))
	if (!profile.id || profile.id.length > 200) throw forbidden(`${oauthLabel(provider)} profile had no id`)
	return profile
}

/** Finds the account linked to a provider identity (GitHub also via the legacy field). */
async function findLinkedUser(providerId: string, accountId: string): Promise<UserDoc | null> {
	const collection = await users()
	const linked = await collection.findOne({ identities: identityKey(providerId, accountId) })
	if (linked) return linked
	return providerId === "github" ? await collection.findOne({ githubId: accountId }) : null
}

async function oauthCallback(req: Request, providerId: string): Promise<Response> {
	const provider = providerFor(providerId)
	const url = new URL(req.url)
	const code = url.searchParams.get("code") ?? ""
	const stateId = url.searchParams.get("state") ?? ""
	// The user pressed "cancel" at the provider: send them back, not to JSON.
	if (!code && url.searchParams.get("error")) {
		return redirectTo(await returnPage(req) + "cancelled", [oauthStateCookie("", 0)])
	}
	if (!code || !stateId) throw invalidRequest("missing code or state")
	const browserState = readCookie(req, OAUTH_STATE_COOKIE)
	if (!/^[a-f0-9]{32}$/.test(stateId) || !timingSafeEqualHex(stateId, browserState)) {
		throw signInRefused("expired", "that sign-in attempt is no longer valid")
	}

	const states = await oauthStates()
	// Claim atomically. Separate find/delete calls let concurrent callbacks both
	// exchange the code. Expiry and provider are in the predicate.
	const state = await states.findOneAndUpdate(
		{ _id: stateId, provider: provider.id, consumedAt: { $exists: false }, expiresAt: { $gt: new Date() } },
		{ $set: { consumedAt: new Date() } },
	)
	if (!state) throw signInRefused("expired", "that sign-in attempt is no longer valid")

	const endpoints = await endpointsFor(provider)
	const token = await exchangeCode(provider, endpoints, code, state.codeVerifier)
	const profile = await fetchProfile(provider, endpoints, token)
	const collection = await users()
	const ipHash = await hashIp(getClientIp(req.headers))
	const key = identityKey(provider.id, profile.id)

	// Linking an extra sign-in method to the account that started the flow.
	if (state.linkUserId) {
		// The session may have been ended since the flow started, for example by
		// a password reset that was meant to lock its holder out.
		const linker = await activeUser(await readSession(req))
		if (!linker || linker._id !== state.linkUserId) {
			throw signInRefused("expired", "sign in again before linking another sign-in method")
		}
		const owner = await findLinkedUser(provider.id, profile.id)
		if (owner && owner._id !== state.linkUserId) {
			throw signInRefused("taken", `that ${oauthLabel(provider)} account is already linked to another user`)
		}
		await collection.updateOne(
			{ _id: state.linkUserId },
			{ $addToSet: { identities: key }, $set: { updatedAt: new Date() } },
		)
		await recordAudit({
			actorId: state.linkUserId, actorRole: linker.role, action: "auth.identity.link",
			targetType: "user", targetId: state.linkUserId, meta: { provider: provider.id }, ipHash,
		})
		return redirectTo(`/console/settings?linked=${encodeURIComponent(provider.id)}`, [oauthStateCookie("", 0)])
	}

	// Linked by immutable provider id, never by login or email.
	let user = await findLinkedUser(provider.id, profile.id)
	if (!user) {
		if (!(await registrationOpen())) {
			throw signInRefused("not_linked", `this ${oauthLabel(provider)} account is not linked to a user`)
		}
		let username = (profile.login || profile.name || "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32)
		if (username.length < 3) username = `${provider.id}-${randomHex(4)}`
		if (reservedUsername(username) || await usernameTaken(username)) username = `${username}-${randomHex(3)}`
		let email = profile.email || (provider.email ? await provider.email(token).catch(() => "") : "")
		// Emails are unique; another account owning this address is not a
		// reason to refuse sign-up, and never a reason to link. Neither is an
		// address this gateway would not accept, like olena@intranet.
		if (!isEmail(email) || await emailTaken(email)) email = ""
		const site = await getSiteSettings()
		const created = await createUser({
			username,
			displayName: profile.name || username,
			email,
			role: "user",
			quota: site.access.newUserQuota,
			group: site.access.newUserGroup,
		}, provider.id === "github" ? { githubId: profile.id } : {})
		await collection.updateOne({ _id: created._id }, { $addToSet: { identities: key } })
		user = created
		await recordAudit({
			actorId: created._id,
			actorRole: "user",
			action: `auth.${provider.id}.register`,
			targetType: "user",
			targetId: created._id,
			ipHash,
		})
	}

	if (user.status !== "enabled") throw signInRefused("inactive", "this account is not active")

	const session = await createSession(user)
	await collection.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } })
	await recordAudit({
		actorId: user._id,
		actorRole: user.role,
		action: `auth.${provider.id}.login`,
		targetType: "user",
		targetId: user._id,
		ipHash,
	})

	return redirectTo(safeRedirect(state.redirect), [
		...sessionCookies(session.token, session.csrf),
		oauthStateCookie("", 0),
	])
}

/**
 * Where a provider flow that went nowhere ends, up to the reason code. Someone
 * who is signed in was linking a method, and the sign-in page would send them
 * straight on without a word.
 */
async function returnPage(req: Request): Promise<string> {
	const user = await readSession(req).then(activeUser).catch(() => null)
	return user ? "/console/settings?link_error=" : "/login?error="
}

/**
 * Provider sign-in happens in the address bar, so an error answered as JSON
 * left people on a page of raw text with no way back. Null when nobody is
 * looking.
 */
async function signInErrorPage(req: Request, cause: unknown): Promise<Response | null> {
	if (!(req.headers.get("accept") ?? "").includes("text/html")) return null
	const error = GatewayError.from(cause)
	const reason = typeof error.details?.reason === "string" ? error.details.reason
		: error.status === 429 ? "rate_limited" : error.status >= 500 ? "unavailable" : "failed"
	return redirectTo(await returnPage(req) + reason)
}

/** Sign-in methods for the login page, and per-user link state for settings. */
async function listProviders(req: Request): Promise<Response> {
	const session = await readSession(req)
	const user = session ? await (await users()).findOne({ _id: session.sub }) : null
	const signedIn = Boolean(user && user.status === "enabled" && !sessionRetired(session?.iat, user.sessionsValidAfter))
	const identities = signedIn ? (user?.identities ?? []) : []
	const linked = (id: string) =>
		identities.some((entry) => entry.startsWith(id + ":")) || (id === "github" && Boolean(user?.githubId))
	return jsonResponse({
		providers: OAUTH_PROVIDERS.map((provider) => ({
			id: provider.id,
			label: oauthLabel(provider),
			enabled: oauthConfigured(provider),
			...(signedIn ? { linked: linked(provider.id) } : {}),
			// Only operators need the callback URL and env names.
			...(signedIn && user && user.role !== "user"
				? { callbackUrl: callbackUrl(provider), env: [`${provider.envPrefix}_CLIENT_ID`, `${provider.envPrefix}_CLIENT_SECRET`] }
				: {}),
		})),
		passwordLogin: true,
		registration: await registrationOpen(),
	}, {})
}

async function unlinkProvider(req: Request): Promise<Response> {
	const session = await readSession(req)
	if (!session) throw forbidden("sign in first")
	await assertCsrf(req, session)
	const body = await readBody(req)
	const providerId = String(body.provider ?? "")
	if (!oauthProvider(providerId)) throw invalidRequest("unknown sign-in provider")
	const collection = await users()
	const user = await collection.findOne({ _id: session.sub })
	if (!user || user.status !== "enabled" || sessionRetired(session.iat, user.sessionsValidAfter)) {
		throw forbidden("this account is not active")
	}
	const remaining = (user.identities ?? []).filter((entry) => !entry.startsWith(providerId + ":"))
	// A provider without credentials here is not a way back in, linked or not.
	const usable = (id: string) => OAUTH_PROVIDERS.some((provider) => provider.id === id && oauthConfigured(provider))
	const keepsProvider = remaining.some((entry) => usable(entry.split(":")[0])) ||
		(providerId !== "github" && Boolean(user.githubId) && usable("github"))
	const canPassword = Boolean(user.passwordHash) || (config.rootPassword !== "" && user.username === config.rootUsername)
	// Never strand an account with no way back in.
	if (!canPassword && !keepsProvider) {
		throw invalidRequest("set a password or link another method before removing your last sign-in method")
	}
	// An empty array would collide with other empty arrays in the unique
	// multikey index, so the field is removed rather than emptied.
	const unset: Record<string, string> = {}
	if (remaining.length === 0) unset.identities = ""
	if (providerId === "github") unset.githubId = ""
	await collection.updateOne(
		{ _id: user._id },
		{
			$set: { updatedAt: new Date(), ...(remaining.length > 0 ? { identities: remaining } : {}) },
			...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
		},
	)
	await recordAudit({
		actorId: user._id, actorRole: user.role, action: "auth.identity.unlink",
		targetType: "user", targetId: user._id, meta: { provider: providerId },
		ipHash: await hashIp(getClientIp(req.headers)),
	})
	return jsonResponse({ unlinked: providerId }, {})
}

// ---------------------------------------------------------------------------

export async function handleAuthRequest(req: Request, segments: string[]): Promise<Response> {
	const method = req.method.toUpperCase()
	const [head = "", second = ""] = segments

	try {
		assertProductionReady()
		if (head === "login" && method === "POST") return await login(req)
		if (head === "register" && method === "POST") return await register(req)
		if (head === "logout" && method === "POST") return await logout(req)
		if (head === "session" && method === "GET") return await currentSession(req)
		if (head === "providers" && method === "GET") return await listProviders(req)
		if (head === "unlink" && method === "POST") return await unlinkProvider(req)
		if (oauthProvider(head) && !second && method === "GET") return await oauthStart(req, head)
		if (oauthProvider(head) && second === "callback" && method === "GET") {
			return await oauthCallback(req, head)
		}
		throw invalidRequest(`no auth route for ${method} /${segments.join("/")}`)
	} catch (error) {
		const page = method === "GET" && oauthProvider(head) ? await signInErrorPage(req, error) : null
		return page ?? errorResponse(error, "openai", {})
	}
}
