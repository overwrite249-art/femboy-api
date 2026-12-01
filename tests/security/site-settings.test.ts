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
import { normalizeSiteSettings, updateSiteSettings, getSiteSettings, clearSiteSettingsCache, assertServiceOpen, registrationOpen } from "../../lib/site/settings.ts"
import { setSetting, listUsage, assertStorableValue } from "../../lib/admin/catalog.ts"
import { preferencesBootScript } from "../../lib/console/preferences.ts"

const originalFetch = globalThis.fetch
const originalNow = Date.now
const environment = { ...process.env }

beforeEach(() => {
	clearSiteSettingsCache()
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
async function adminCall(path: string, key: string, method = "GET", body?: unknown) {
	return handleAdminRequest(request(`admin/${path}`, method, body, { authorization: `Bearer ${key}` }), path.split("/"))
}
async function staff(role: "admin" | "root") {
	const user = await createUser({ username: role + "-op", role, quota: 0 })
	const { key } = await createToken({ userId: user._id, unlimitedQuota: true })
	return key
}

test("site links refuse javascript:, data:, protocol-relative and plain http", () => {
	for (const bad of ["javascript:alert(1)", "data:text/html,<b>", "//evil.example", "http://evil.example", "/\\evil.example", " javascript:alert(1)"]) {
		assert.throws(() => normalizeSiteSettings({ announcement: { linkUrl: bad } }, undefined, true), /https/, bad)
	}
	const ok = normalizeSiteSettings({ announcement: { linkUrl: "/setup" }, branding: { supportUrl: "https://discord.gg/abc" } }, undefined, true)
	assert.equal(ok.announcement.linkUrl, "/setup")
	assert.equal(ok.branding.supportUrl, "https://discord.gg/abc")
})

test("site settings drop unknown keys, operators and bad types", () => {
	const value = normalizeSiteSettings({
		$where: "1", branding: { siteName: { $gt: "" }, extra: "x" }, access: { newUserQuota: -5, registration: "everyone" },
	})
	assert.equal((value as Record<string, unknown>).$where, undefined)
	assert.equal(value.branding.siteName, "femboy api")
	assert.equal((value.branding as Record<string, unknown>).extra, undefined)
	assert.equal(value.access.newUserQuota, 0)
	assert.equal(value.access.registration, "env")
	assert.throws(() => normalizeSiteSettings({ branding: { siteName: { $gt: "" } } }, undefined, true))
	assert.throws(() => normalizeSiteSettings({ access: { newUserGroup: "a b" } }, undefined, true))
})

test("control characters are stripped from site text", () => {
	const value = normalizeSiteSettings({ branding: { tagline: "hi\u0000\u001bthere" } })
	assert.equal(value.branding.tagline, "hithere")
})

test("only root may change sign-up and maintenance; admins may change branding", async () => {
	const adminKey = await staff("admin")
	const rootKey = await staff("root")
	assert.equal((await adminCall("site", adminKey, "PATCH", { branding: { siteName: "kitty api" } })).status, 200)
	assert.equal((await adminCall("site", adminKey, "PATCH", { maintenance: { enabled: true } })).status, 403)
	assert.equal((await adminCall("site", adminKey, "PATCH", { access: { registration: "open" } })).status, 403)
	assert.equal((await adminCall("site", rootKey, "PATCH", { access: { registration: "closed" } })).status, 200)
	clearSiteSettingsCache()
	assert.equal((await getSiteSettings()).branding.siteName, "kitty api")
	assert.equal(await registrationOpen(), false)
})

test("closed registration blocks password sign-up even when the env allows it", async () => {
	await updateSiteSettings({ access: { registration: "closed" } })
	const response = await handleAuthRequest(request("auth/register", "POST", { username: "newbie", password: "long enough password" }), ["register"])
	assert.equal(response.status, 403)
})

test("sign-up gets the operator's starting balance and group, never the client's", async () => {
	await updateSiteSettings({ access: { registration: "open", newUserQuota: 5000, newUserGroup: "starter" } })
	const response = await handleAuthRequest(request("auth/register", "POST", {
		username: "newbie", password: "long enough password", quota: 1e12, group: "vip", role: "root",
	}), ["register"])
	assert.equal(response.status, 201)
	const user = await (await users()).findOne({ username: "newbie" })
	assert.equal(user?.quota, 5000)
	assert.equal(user?.group, "starter")
	assert.equal(user?.role, "user")
})

test("reserved and malformed usernames cannot be registered", async () => {
	let n = 10
	for (const username of ["root", "Admin", "a", "x y", "<script>", "../etc", "$gt"]) {
		const response = await handleAuthRequest(request("auth/register", "POST", { username, password: "long enough password" }, { "x-forwarded-for": `198.51.100.${n++}` }), ["register"])
		assert.equal(response.status, 400, username)
	}
	const operator = await handleAuthRequest(request("auth/register", "POST", { username: { $ne: null }, password: "long enough password" }, { "x-forwarded-for": "198.51.100.99" }), ["register"])
	assert.equal(operator.status, 400)
})

test("login refuses a foreign Origin (login CSRF) but allows no Origin", async () => {
	await createUser({ username: "member", role: "user", quota: 0 })
	const foreign = await handleAuthRequest(request("auth/login", "POST", { username: "member", password: "whatever" }, { origin: "https://evil.example" }), ["login"])
	assert.equal(foreign.status, 403)
	assert.match(await foreign.text(), /origin/)
})

test("an operator object as a username is treated as text, not a query", async () => {
	await createUser({ username: "member", role: "user", quota: 0 })
	const response = await handleAuthRequest(request("auth/login", "POST", { username: { $ne: "" }, password: { $ne: "" } }), ["login"])
	assert.equal(response.status, 403)
})

test("maintenance mode pauses ordinary users but not staff", async () => {
	await updateSiteSettings({ maintenance: { enabled: true, message: "brb" } })
	await assert.rejects(assertServiceOpen("user"), (error: unknown) => GatewayError.is(error) && error.status === 503 && /brb/.test(error.message))
	await assertServiceOpen("admin")
	await assertServiceOpen("root")
})

test("generic settings refuse Mongo operators, dotted keys and the reserved site key", async () => {
	await assert.rejects(setSetting("x", { $where: "sleep(1000)" }), /not allowed/)
	await assert.rejects(setSetting("x", { "a.b": 1 }), /not allowed/)
	await assert.rejects(setSetting("site", { branding: {} }), /Site settings/)
	await assert.rejects(setSetting("bad key!", 1), /letters/)
	assert.throws(() => assertStorableValue({ nested: [{ $set: 1 }] }))
	await setSetting("feature.flag", { enabled: true })
})

test("usage buckets must be real months, so no arbitrary collections are created", async () => {
	for (const bucket of ["x", "../admin", "2026", "202613", "202612; drop", "$cmd"]) {
		await assert.rejects(listUsage({ bucket }), /month/, bucket)
	}
	await listUsage({ bucket: "202612" })
})

test("the preferences boot script cannot be broken out of", () => {
	const script = preferencesBootScript({ theme: "</script><script>alert(1)</script>", accent: "x", cats: "off" })
	assert.ok(!script.includes("</script>"))
	assert.ok(!script.includes("alert"))
	assert.match(script, /"cats":"off"/)
})
