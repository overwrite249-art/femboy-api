import test, { beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { pbkdf2Sync } from "node:crypto"
import { handleAuthRequest } from "../../lib/admin/login.ts"
import { handleAdminRequest } from "../../lib/admin/router.ts"
import { createUser, createToken, updateUser } from "../../lib/admin/store.ts"
import { createSession, assertCsrf, readSession, SESSION_COOKIE, CSRF_HEADER } from "../../lib/admin/session.ts"
import { authenticate } from "../../lib/auth/authenticate.ts"
import { safeRedirect } from "../../lib/http/redirect.ts"
import { setDb, users, oauthStates } from "../../lib/db/index.ts"
import { MemoryDatabase } from "../../lib/db/memory.ts"
import { MemoryRedis } from "../../lib/redis/memory.ts"
import { setRedis } from "../../lib/redis/client.ts"
import { GatewayError } from "../../lib/http/errors.ts"

const originalFetch = globalThis.fetch
const originalNow = Date.now
const environment = { ...process.env }

beforeEach(() => {
	setDb(new MemoryDatabase())
	setRedis(new MemoryRedis())
	Object.assign(process.env, { NODE_ENV: "test" })
	process.env.SESSION_SECRET = "hardening-session-fixture"
	process.env.KEY_PEPPER = "hardening-pepper-fixture"
	process.env.IP_HASH_SECRET = "hardening-ip-fixture"
	process.env.MIN_AUTH_LATENCY_MS = "0"
	process.env.PUBLIC_BASE_URL = "https://gateway.test"
	process.env.REGISTRATION_ENABLED = "true"
	process.env.GITHUB_CLIENT_ID = "fixture-client"
	process.env.GITHUB_CLIENT_SECRET = "fixture-secret"
	process.env.GOOGLE_CLIENT_ID = "google-client"
	process.env.GOOGLE_CLIENT_SECRET = "google-secret"
	process.env.DISCORD_CLIENT_ID = "discord-client"
	process.env.DISCORD_CLIENT_SECRET = "discord-secret"
	process.env.X_CLIENT_ID = "x-client"
	process.env.X_CLIENT_SECRET = "x-secret"
	delete process.env.ADMIN_ALLOWED_CIDRS
})

afterEach(() => {
	globalThis.fetch = originalFetch
	Date.now = originalNow
	for (const key of Object.keys(process.env)) {
		if (!(key in environment)) delete process.env[key]
	}
	Object.assign(process.env, environment)
})

function request(path: string, method = "POST", body?: unknown, headers: Record<string, string> = {}) {
	return new Request(`https://gateway.test/api/${path}`, {
		method,
		headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9", ...headers },
		body: body === undefined ? undefined : JSON.stringify(body),
	})
}
async function start(provider: string, query = "", headers: Record<string, string> = {}) {
	const response = await handleAuthRequest(request(`auth/${provider}${query}`, "GET", undefined, headers), [provider])
	const location = new URL(response.headers.get("location") ?? "https://invalid.test")
	const cookie = response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ")
	return { response, location, state: location.searchParams.get("state") ?? "", cookie }
}

function mockProvider(profile: Record<string, unknown>, seen: Array<{ url: string; init?: RequestInit }> = []) {
	globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
		seen.push({ url: String(url), init })
		if (String(url).includes("token")) return Response.json({ access_token: "provider-access-token" })
		return Response.json(profile)
	}) as typeof fetch
	return seen
}

test("only configured providers are offered", async () => {
	delete process.env.DISCORD_CLIENT_SECRET
	const response = await handleAuthRequest(request("auth/providers", "GET"), ["providers"])
	const body = await response.json() as { providers: Array<{ id: string; enabled: boolean; callbackUrl?: string }> }
	const byId = Object.fromEntries(body.providers.map((p) => [p.id, p]))
	assert.equal(byId.google.enabled, true)
	assert.equal(byId.discord.enabled, false)
	assert.equal(byId.google.callbackUrl, undefined, "anonymous visitors do not get operator details")
	assert.ok(body.providers.length >= 12)
	const unconfigured = await handleAuthRequest(request("auth/discord", "GET"), ["discord"])
	assert.equal(unconfigured.status, 503)
})

test("Google sign-in uses PKCE, the right scopes and an exact callback", async () => {
	const { response, location } = await start("google")
	assert.equal(response.status, 302)
	assert.equal(location.origin + location.pathname, "https://accounts.google.com/o/oauth2/v2/auth")
	assert.equal(location.searchParams.get("redirect_uri"), "https://gateway.test/api/auth/google/callback")
	assert.equal(location.searchParams.get("scope"), "openid email profile")
	assert.equal(location.searchParams.get("code_challenge_method"), "S256")
	assert.match(location.searchParams.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/)
})

test("a Discord callback registers by immutable id and sends the PKCE verifier", async () => {
	const { state, cookie } = await start("discord")
	const seen = mockProvider({ id: "80351110224678912", username: "Nelly", global_name: "Nelly", email: "nelly@example.com", verified: true })
	const response = await handleAuthRequest(request(`auth/discord/callback?state=${state}&code=abc`, "GET", undefined, { cookie }), ["discord", "callback"])
	assert.equal(response.status, 302)
	const tokenCall = seen.find((call) => call.url.includes("token"))!
	assert.match(String(tokenCall.init?.body), /code_verifier=/)
	const user = await (await users()).findOne({ identities: "discord:80351110224678912" })
	assert.equal(user?.username, "nelly")
	assert.equal(user?.role, "user")
})

test("a state issued for one provider cannot finish another provider's callback", async () => {
	const { state, cookie } = await start("google")
	mockProvider({ sub: "1" })
	const response = await handleAuthRequest(request(`auth/discord/callback?state=${state}&code=abc`, "GET", undefined, { cookie }), ["discord", "callback"])
	assert.equal(response.status, 403)
})

test("X uses basic client authentication at the token endpoint", async () => {
	const { state, cookie } = await start("x")
	const seen = mockProvider({ data: { id: "2244994945", username: "dev", name: "Dev" } })
	const response = await handleAuthRequest(request(`auth/x/callback?state=${state}&code=abc`, "GET", undefined, { cookie }), ["x", "callback"])
	assert.equal(response.status, 302)
	const tokenCall = seen.find((call) => call.url.includes("token"))!
	assert.match(String((tokenCall.init?.headers as Record<string, string>).authorization), /^Basic /)
	assert.doesNotMatch(String(tokenCall.init?.body), /client_secret/)
})

test("an email already owned by another account is never used to link", async () => {
	await createUser({ username: "owner", role: "root", quota: 0, email: "same@example.com" })
	const { state, cookie } = await start("google")
	mockProvider({ sub: "g-1", email: "same@example.com", email_verified: true, preferred_username: "intruder" })
	const response = await handleAuthRequest(request(`auth/google/callback?state=${state}&code=abc`, "GET", undefined, { cookie }), ["google", "callback"])
	assert.equal(response.status, 302)
	const created = await (await users()).findOne({ identities: "google:g-1" })
	assert.equal(created?.role, "user")
	assert.equal(created?.email, undefined)
	const owner = await (await users()).findOne({ username: "owner" })
	assert.equal(owner?.identities, undefined)
})

test("a signed-in user can link a provider, and only from their own browser", async () => {
	const root = await createUser({ username: "root", role: "root", quota: 0 })
	const session = await createSession(root)
	const sessionCookie = `${SESSION_COOKIE}=${session.token}`
	const { state, cookie, location } = await start("google", "?link=1", { cookie: sessionCookie })
	assert.ok(location.searchParams.get("state"))
	mockProvider({ sub: "root-google", email: "r@example.com", email_verified: true })

	// Someone else's browser (no session) cannot finish the link.
	const foreign = await handleAuthRequest(request(`auth/google/callback?state=${state}&code=abc`, "GET", undefined, { cookie }), ["google", "callback"])
	assert.equal(foreign.status, 403)

	const again = await start("google", "?link=1", { cookie: sessionCookie })
	const response = await handleAuthRequest(
		request(`auth/google/callback?state=${again.state}&code=abc`, "GET", undefined, { cookie: `${again.cookie}; ${sessionCookie}` }),
		["google", "callback"],
	)
	assert.equal(response.status, 302)
	assert.match(response.headers.get("location") ?? "", /\/console\/settings\?linked=google/)
	const linked = await (await users()).findOne({ _id: root._id })
	assert.deepEqual(linked?.identities, ["google:root-google"])

	// And now Google signs root in.
	const login = await start("google")
	const done = await handleAuthRequest(request(`auth/google/callback?state=${login.state}&code=abc`, "GET", undefined, { cookie: login.cookie }), ["google", "callback"])
	assert.equal(done.status, 302)
	assert.ok(done.headers.getSetCookie().some((value) => value.startsWith(SESSION_COOKIE + "=")))
})

test("linking requires a session", async () => {
	const response = await handleAuthRequest(request("auth/google?link=1", "GET"), ["google"])
	assert.equal(response.status, 403)
})

test("the last sign-in method cannot be unlinked", async () => {
	const member = await createUser({ username: "solo", role: "user", quota: 0 })
	await (await users()).updateOne({ _id: member._id }, { $set: { identities: ["google:solo"] } })
	const session = await createSession(member)
	const response = await handleAuthRequest(request("auth/unlink", "POST", { provider: "google" }, {
		cookie: `${SESSION_COOKIE}=${session.token}`,
		[CSRF_HEADER]: session.csrf,
		origin: "https://gateway.test",
	}), ["unlink"])
	assert.equal(response.status, 400)
})

test("cancelling at the provider returns to the sign-in page", async () => {
	const response = await handleAuthRequest(request("auth/google/callback?error=access_denied&state=x", "GET"), ["google", "callback"])
	assert.equal(response.status, 302)
	assert.equal(response.headers.get("location"), "/login?error=cancelled")
})
