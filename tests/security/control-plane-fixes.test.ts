/** Sign-in, session and control-plane defects, each reproduced through its real call path. */
import test, { afterEach, beforeEach } from "node:test"
import assert from "node:assert/strict"

import { handleAdminRequest } from "../../lib/admin/router.ts"
import { handleAuthRequest } from "../../lib/admin/login.ts"
import { hashPassword } from "../../lib/admin/password.ts"
import { CSRF_HEADER, SESSION_COOKIE, createSession } from "../../lib/admin/session.ts"
import { containsPattern, createChannel, createToken, createUser, getUser, listTokens, listUsers, setUserPassword, updateUser } from "../../lib/admin/store.ts"
import { authenticate } from "../../lib/auth/authenticate.ts"
import { cidrContains } from "../../lib/auth/cidr.ts"
import { config } from "../../lib/config/env.ts"
import { auditSentence } from "../../lib/console/audit-text.ts"
import { expireTokens } from "../../lib/cron/jobs.ts"
import { auditLogs, setDb, settings, users } from "../../lib/db/index.ts"
import { MemoryDatabase } from "../../lib/db/memory.ts"
import type { UserDoc } from "../../lib/db/types.ts"
import { setRedis } from "../../lib/redis/client.ts"
import { MemoryRedis } from "../../lib/redis/memory.ts"
import { assertServiceOpen, clearSiteSettingsCache, getSiteSettings, registrationOpen, updateSiteSettings } from "../../lib/site/settings.ts"

const originalFetch = globalThis.fetch
const originalNow = Date.now
const environment = { ...process.env }

beforeEach(() => {
	setDb(new MemoryDatabase())
	setRedis(new MemoryRedis())
	clearSiteSettingsCache()
	Object.assign(process.env, {
		NODE_ENV: "test", SESSION_SECRET: "control-plane-session-fixture", KEY_PEPPER: "control-plane-pepper-fixture",
		IP_HASH_SECRET: "control-plane-ip-fixture", CHANNEL_KEY_MASTER: "control-plane-master-0123456789abcdef",
		MIN_AUTH_LATENCY_MS: "0", PUBLIC_BASE_URL: "https://gateway.test", REGISTRATION_ENABLED: "true",
		GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret",
	})
	for (const name of ["ADMIN_ALLOWED_CIDRS", "ROOT_PASSWORD", "ROOT_USERNAME", "VERCEL_URL", "VERCEL_ENV", "DISCORD_CLIENT_ID"]) delete process.env[name]
})

afterEach(() => {
	globalThis.fetch = originalFetch
	Date.now = originalNow
	for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key]
	Object.assign(process.env, environment)
})

let address = 0
/** A fresh client address per call, so attempt limits never decide a test. */
function request(path: string, method: string, body?: unknown, headers: Record<string, string> = {}) {
	return new Request(`https://gateway.test/api/${path}`, {
		method,
		headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${(address = (address + 1) % 250) + 1}`, ...headers },
		body: body === undefined ? undefined : JSON.stringify(body),
	})
}
const auth = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
	handleAuthRequest(request("auth/" + path, method, body, headers), path.split("?")[0].split("/"))

/** Calls the admin API the way the console does. `segments` arrive decoded, as Next passes them. */
async function as(user: UserDoc, method: string, path: string, body?: unknown, segments = path.split("?")[0].split("/")) {
	const session = await createSession(user)
	const response = await handleAdminRequest(request("admin/" + path, method, body, {
		cookie: `${SESSION_COOKIE}=${session.token}`, [CSRF_HEADER]: session.csrf, origin: "https://gateway.test",
	}), segments)
	return { status: response.status, body: (await response.json()) as Record<string, any> }
}

/** Starts a provider sign-in and keeps the cookies a browser would. */
async function startOAuth(provider = "google", query = "", cookie = "") {
	const response = await auth(`${provider}${query}`, "GET", undefined, cookie ? { cookie } : {})
	const state = new URL(response.headers.get("location") ?? "https://none.test").searchParams.get("state") ?? ""
	const set = response.headers.getSetCookie().map((value) => value.split(";")[0])
	return { response, state, cookie: [...set, ...(cookie ? [cookie] : [])].join("; ") }
}
function mockProvider(profile: Record<string, unknown>) {
	globalThis.fetch = (async (url: string | URL) =>
		Response.json(String(url).includes("token") ? { access_token: "provider-access-token" } : profile)) as typeof fetch
}

test("saving a profile with blank limits keeps the gateway's default rate limit", async () => {
	process.env.DEFAULT_RPM = "60"
	const root = await createUser({ username: "root", role: "root" })
	const member = await createUser({ username: "olha", quota: 10 })
	const { key } = await createToken({ userId: member._id, unlimitedQuota: true })
	const limits = async () => {
		const { identity } = await authenticate(request("v1/models", "GET", undefined, { authorization: "Bearer " + key }))
		return [identity.rpmLimit, identity.tpmLimit]
	}
	assert.deepEqual(await limits(), [60, 0])

	// What the Users page sends when both fields say "Gateway default".
	const saved = await as(root, "PATCH", "users/" + member._id, { displayName: "Olha", email: "", group: "default", rpmLimit: 0, tpmLimit: 0 })
	assert.equal(saved.status, 200)
	assert.deepEqual(await limits(), [60, 0])

	await updateUser(member._id, { rpmLimit: 5, tpmLimit: 900 })
	assert.deepEqual(await limits(), [5, 900])
	await updateUser(member._id, { rpmLimit: 0, tpmLimit: 0 })
	assert.equal((await getUser(member._id)).rpmLimit, undefined)

	// Accounts saved before this was fixed already hold a zero.
	await (await users()).updateOne({ _id: member._id }, { $set: { rpmLimit: 0 } })
	assert.deepEqual(await limits(), [60, 0])
})

test("a session ended by a password reset cannot finish linking a sign-in method", async () => {
	const victim = await createUser({ username: "olha" }, await hashPassword("the-first-password"))
	Date.now = () => originalNow() - 60_000
	const copied = await createSession(victim)
	Date.now = originalNow
	const stolen = `${SESSION_COOKIE}=${copied.token}`
	mockProvider({ sub: "intruder-google" })

	const flow = await startOAuth("google", "?link=1", stolen)
	assert.equal(flow.response.status, 302)
	await setUserPassword(victim._id, "the-second-password")
	const response = await auth(`google/callback?state=${flow.state}&code=abc`, "GET", undefined, { cookie: flow.cookie })
	assert.equal(response.status, 403)
	assert.equal((await getUser(victim._id)).identities, undefined, "the intruder must not keep a way in")
})

/** Reads of the settings collection fail while `down.value` is true; writes still work. */
function flakySettings(): { value: boolean } {
	const db = new MemoryDatabase()
	const down = { value: false }
	const collection = db.collection.bind(db)
	db.collection = ((name: string) => {
		const real = collection(name)
		if (name !== "settings") return real
		return new Proxy(real, { get: (target, property) =>
			down.value && property === "findOne"
				? async () => { throw new Error("connection reset") }
				: Reflect.get(target, property) })
	}) as typeof db.collection
	setDb(db)
	return down
}

test("a failed settings read never reopens sign-up or lifts maintenance", async () => {
	const down = flakySettings()
	await updateSiteSettings({ access: { registration: "closed" }, maintenance: { enabled: true, message: "brb" } })

	// A cold instance renders its first page during a hiccup, then the database is back.
	clearSiteSettingsCache()
	down.value = true
	assert.equal((await getSiteSettings()).branding.siteName, "femboy api", "pages still render")
	assert.equal(await registrationOpen(), false)
	down.value = false
	const signUp = await auth("register", "POST", { username: "stranger", password: "long enough password" })
	assert.equal(signUp.status, 403)
	await assert.rejects(assertServiceOpen("user"), /brb/)
})

test("a partial settings change during a failed read does not reset everything else", async () => {
	const down = flakySettings()
	await updateSiteSettings({ branding: { siteName: "kitty api" }, access: { registration: "closed" } })
	down.value = true
	await assert.rejects(updateSiteSettings({ announcement: { text: "hello" } }))
	down.value = false
	const site = await getSiteSettings()
	assert.equal(site.branding.siteName, "kitty api")
	assert.equal(site.access.registration, "closed")
})

test("an admin's open form cannot undo what root just changed on another instance", async () => {
	await createUser({ username: "root", role: "root" })
	const admin = await createUser({ username: "mira", role: "admin" })
	const opened = (await as(admin, "GET", "site")).body.site

	// Root closes sign-up and starts maintenance; this instance still has its cached copy.
	await (await settings()).updateOne({ _id: "site" }, { $set: { value: {
		...opened, access: { ...opened.access, registration: "closed" }, maintenance: { enabled: true, message: "brb" },
	} } }, true)

	const stale = await as(admin, "PATCH", "site", { ...opened, branding: { ...opened.branding, tagline: "new" } })
	const stored = (await (await settings()).findOne({ _id: "site" }))?.value as typeof opened
	assert.equal(stored.access.registration, "closed")
	assert.equal(stored.maintenance.enabled, true)
	assert.equal(stale.status, 403)
	assert.equal((await as(admin, "PATCH", "site", { branding: { tagline: "new" } })).status, 200)
})

test("paging through people shows everyone once, however many share a balance", async () => {
	const db = new MemoryDatabase()
	const collection = db.collection.bind(db)
	// MongoDB returns rows with equal sort keys in any order, and in a different one per page.
	db.collection = ((name: string) => {
		const real = collection(name)
		return new Proxy(real, { get: (target, property) => {
			if (name !== "users" || property !== "find") return Reflect.get(target, property)
			return async (filter: Record<string, unknown>, options: { sort: Record<string, 1 | -1>; limit: number; skip: number }) => {
				const rows = (await target.find(filter)) as Array<Record<string, any>>
				const turn = options.skip % rows.length
				const mixed = [...rows.slice(turn), ...rows.slice(0, turn)]
				mixed.sort((left, right) => {
					for (const [field, way] of Object.entries(options.sort)) {
						const a = left[field] ?? 0, b = right[field] ?? 0
						if (a < b) return -way
						if (a > b) return way
					}
					return 0
				})
				return mixed.slice(options.skip, options.skip + options.limit)
			}
		} })
	}) as typeof db.collection
	setDb(db)
	for (let index = 0; index < 12; index += 1) await createUser({ username: "person" + index })
	for (const sort of ["newest", "balance", "lowest", "used", "seen", "name"]) {
		const seen = new Set<string>()
		for (let skip = 0; skip < 12; skip += 5) for (const user of await listUsers({ sort, limit: 5, skip })) seen.add(user._id)
		assert.equal(seen.size, 12, sort)
	}
})

const signIn = (username: string, password: string) => auth("login", "POST", { username, password })

test("a capital letter in the username does not stop a sign-in", async () => {
	await createUser({ username: "olha" }, await hashPassword("password-of-olha"))
	assert.equal((await signIn("Olha", "password-of-olha")).status, 200)
	assert.equal((await signIn("Olha", "not-her-password")).status, 403)
	assert.equal((await signIn("x".repeat(40_000), "password-of-olha")).status, 403)

	process.env.ROOT_PASSWORD = "env-root-password-fixture"
	assert.equal((await signIn("Root", "env-root-password-fixture")).status, 200)
	assert.equal((await (await users()).findOne({ role: "root" }))?.username, "root")
})

test("accounts that already differ only by case keep signing in as themselves", async () => {
	const rows = await users()
	for (const username of ["mira", "Mira"]) {
		const row = await createUser({ username: "temporary-" + username }, await hashPassword("password-of-" + username))
		await rows.updateOne({ _id: row._id }, { $set: { username } })
	}
	assert.equal((await signIn("Mira", "password-of-Mira")).status, 200)
	assert.equal((await signIn("mira", "password-of-mira")).status, 200)
	assert.equal((await signIn("Mira", "password-of-mira")).status, 403)
	assert.equal((await signIn("MIRA", "password-of-mira")).status, 403, "ambiguous names match nobody")
})

test("nobody can sign up under another person's name or email in different case", async () => {
	await createUser({ username: "Mira", role: "admin", email: "Mira@Example.com" })
	const signUp = (body: Record<string, unknown>) => auth("register", "POST", { password: "long enough password", ...body })
	assert.equal((await signUp({ username: "mira" })).status, 400)
	assert.equal((await signUp({ username: "someone", email: "mira@example.com" })).status, 400)
	await assert.rejects(createUser({ username: "MIRA" }), /taken/)

	const flow = await startOAuth()
	mockProvider({ sub: "g-7", preferred_username: "mira", email: "mira@example.com" })
	assert.equal((await auth(`google/callback?state=${flow.state}&code=abc`, "GET", undefined, { cookie: flow.cookie })).status, 302)
	const made = await (await users()).findOne({ identities: "google:g-7" })
	assert.match(made?.username ?? "", /^mira-[0-9a-f]{6}$/)
	assert.equal(made?.email, undefined)
})

test("a profile whose email already clashes by case can still be saved", async () => {
	const one = await createUser({ username: "one", email: "a@example.com" })
	const two = await createUser({ username: "two" })
	await (await users()).updateOne({ _id: two._id }, { $set: { email: "A@example.com" } })
	assert.equal((await updateUser(two._id, { displayName: "Two", email: "A@example.com" })).displayName, "Two")
	await assert.rejects(updateUser(one._id, { email: "A@EXAMPLE.com" }), /already in use/)
})

test("a browser whose provider sign-in fails lands on the sign-in page, not on JSON", async () => {
	const page = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" }
	const finish = async (headers: Record<string, string> = page) => {
		const flow = await startOAuth()
		return auth(`google/callback?state=${flow.state}&code=abc`, "GET", undefined, { cookie: flow.cookie, ...headers })
	}
	const goesTo = (response: Response) => [response.status, response.headers.get("location")]

	assert.deepEqual(goesTo(await auth("google/callback?state=" + "0".repeat(32) + "&code=abc", "GET", undefined, page)), [302, "/login?error=expired"])

	mockProvider({ sub: "g-1", preferred_username: "newcomer" })
	process.env.REGISTRATION_ENABLED = "false"
	assert.deepEqual(goesTo(await finish()), [302, "/login?error=not_linked"])
	assert.equal((await finish({})).status, 403, "API clients still get the status and message")

	const off = await createUser({ username: "off", status: "disabled" })
	await (await users()).updateOne({ _id: off._id }, { $set: { identities: ["google:g-1"] } })
	assert.deepEqual(goesTo(await finish()), [302, "/login?error=inactive"])

	globalThis.fetch = (async () => { throw new TypeError("fetch failed") }) as typeof fetch
	assert.deepEqual(goesTo(await finish()), [302, "/login?error=unavailable"])
})

test("a browser whose linking fails goes back to Preferences with the reason", async () => {
	const page = { accept: "text/html" }
	const member = await createUser({ username: "olha" })
	const cookie = `${SESSION_COOKIE}=${(await createSession(member)).token}`
	const link = async (query: string, headers: Record<string, string> = page) => {
		const flow = await startOAuth("google", "?link=1", cookie)
		return auth(`google/callback?state=${flow.state}${query}`, "GET", undefined, { cookie: flow.cookie, ...headers })
	}
	const goesTo = (response: Response) => [response.status, response.headers.get("location")]

	// The sign-in page would send someone who is signed in straight on.
	assert.deepEqual(goesTo(await link("&error=access_denied")), [302, "/console/settings?link_error=cancelled"])
	globalThis.fetch = (async () => { throw new TypeError("fetch failed") }) as typeof fetch
	assert.deepEqual(goesTo(await link("&code=abc")), [302, "/console/settings?link_error=unavailable"])

	mockProvider({ sub: "g-9", preferred_username: "someone" })
	const other = await createUser({ username: "other" })
	await (await users()).updateOne({ _id: other._id }, { $set: { identities: ["google:g-9"] } })
	assert.deepEqual(goesTo(await link("&code=abc")), [302, "/console/settings?link_error=taken"])
	assert.equal((await link("&code=abc", {})).status, 403, "API clients still get the status and message")
	assert.deepEqual(goesTo(await auth("google/callback?state=" + "0".repeat(32) + "&code=abc", "GET", undefined, { cookie, ...page })), [302, "/console/settings?link_error=expired"])
	assert.equal((await getUser(member._id)).identities, undefined)
})

test("a provider email the gateway would refuse does not block the sign-up", async () => {
	const flow = await startOAuth()
	mockProvider({ sub: "g-2", preferred_username: "olena", email: "olena@intranet" })
	const response = await auth(`google/callback?state=${flow.state}&code=abc`, "GET", undefined, { cookie: flow.cookie })
	assert.equal(response.status, 302)
	const made = await (await users()).findOne({ identities: "google:g-2" })
	assert.equal(made?.username, "olena")
	assert.equal(made?.email, undefined)
})

test("PUBLIC_BASE_URL works without a scheme, in quotes, or copied with a path", async () => {
	for (const value of ["gateway.example.com", '"https://gateway.example.com"', "https://gateway.example.com/console/", " https://gateway.example.com/ "]) {
		process.env.PUBLIC_BASE_URL = value
		assert.equal(config.publicBaseUrl, "https://gateway.example.com", value)
		assert.ok(config.trustedOrigins.includes("https://gateway.example.com"), value)
		const location = new URL((await auth("google")).headers.get("location")!)
		assert.equal(location.searchParams.get("redirect_uri"), "https://gateway.example.com/api/auth/google/callback", value)
	}
	process.env.PUBLIC_BASE_URL = "localhost:3000"
	assert.equal(config.publicBaseUrl, "http://localhost:3000")
	assert.deepEqual(config.trustedOrigins, ["http://localhost:3000"])
})

test("quotes kept by an env file do not flip switches or lock admins out", () => {
	// docker --env-file passes quotes through literally.
	process.env.REGISTRATION_ENABLED = '"false"'
	assert.equal(config.registrationEnabled, false)
	process.env.ADMIN_ALLOWED_CIDRS = '"10.0.0.0/8, 192.168.0.0/16"'
	assert.deepEqual(config.adminAllowedCidrs, ["10.0.0.0/8", "192.168.0.0/16"])
	process.env.DEFAULT_RPM = "'15'"
	assert.equal(config.defaultRpm, 15)
	// Secrets are digest input: changing how they are read would invalidate every key.
	process.env.KEY_PEPPER = '"pepper"'
	assert.equal(config.keyPepper, '"pepper"')
})

test("an IPv4 range written in IPv6 form matches the same addresses", () => {
	assert.ok(cidrContains("::ffff:10.0.0.0/104", "10.1.2.3"))
	assert.ok(cidrContains("::ffff:203.0.113.0/120", "::ffff:203.0.113.9"))
	assert.ok(!cidrContains("::ffff:203.0.113.0/120", "203.0.114.9"))
	assert.ok(!cidrContains("::ffff:203.0.113.0/64", "203.0.113.9"), "shorter than the mapped prefix is not an IPv4 range")
	assert.ok(!cidrContains("::ffff:203.0.113.0/129", "203.0.113.0"))
	assert.ok(!cidrContains("10.0.0.0/104", "10.1.2.3"))
})

test("a mistyped address in a key's allowlist is refused instead of locking the key out", async () => {
	const root = await createUser({ username: "root", role: "root" })
	const body = (allowedIps: unknown) => ({ userId: root._id, name: "app", allowedIps })
	for (const bad of ["10.0.0", "home", "203.0.113.7/33", "203.0.113.7-9"]) {
		const response = await as(root, "POST", "tokens", body([bad]))
		assert.equal(response.status, 400, bad)
		assert.match(response.body.error.message, /not an IP address or range/)
	}
	const made = await as(root, "POST", "tokens", body(["203.0.113.7", "198.51.100.0/24", "2001:db8::/32"]))
	assert.equal(made.status, 201)
	assert.equal((await as(root, "PATCH", "tokens/" + made.body.token._id, { allowedIps: ["nope"] })).status, 400)
	assert.equal((await as(root, "PATCH", "tokens/" + made.body.token._id, { allowedIps: [] })).status, 200)
})

test("names with a percent sign can be deleted", async () => {
	const root = await createUser({ username: "root", role: "root" })
	await as(root, "POST", "mappings", { from: "50%off", to: "gpt-4o" })
	await as(root, "POST", "group-ratios", { group: "50%", ratio: 0.5 })
	assert.equal((await as(root, "DELETE", "mappings/50%25off", undefined, ["mappings", "50%off"])).status, 200)
	assert.equal((await as(root, "DELETE", "group-ratios/50%25", undefined, ["group-ratios", "50%"])).status, 200)
	assert.deepEqual((await as(root, "GET", "mappings")).body.mappings, [])
	// Still decodes for a host that hands segments over as they were sent.
	await as(root, "POST", "mappings", { from: "openai/gpt-4o", to: "gpt-4o" })
	await as(root, "DELETE", "mappings/openai%2Fgpt-4o")
	assert.deepEqual((await as(root, "GET", "mappings")).body.mappings, [])
})

test("the audit trail names what was deleted, what was granted, and only what changed", async () => {
	const root = await createUser({ username: "root", role: "root" })
	const channel = (await as(root, "POST", "channels", { name: "primary", type: "openai", baseUrl: "https://api.example.com", keys: ["sk-x"] })).body.channel
	const token = (await as(root, "POST", "tokens", { userId: root._id, name: "discord bot" })).body.token
	await as(root, "DELETE", "channels/" + channel._id)
	await as(root, "DELETE", "tokens/" + token._id)
	await as(root, "POST", "users", { username: "olha", role: "admin", quota: 5_000_000 })
	const site = (await as(root, "GET", "site")).body.site
	await as(root, "PATCH", "site", { ...site, branding: { ...site.branding, tagline: "new" } })

	const rows = await (await auditLogs()).find({})
	const meta = (action: string) => rows.find((row) => row.action === action)?.meta
	assert.equal(meta("channel.delete")?.name, "primary")
	assert.equal(meta("token.delete")?.name, "discord bot")
	assert.equal(auditSentence(rows.find((row) => row.action === "token.delete")!, {}).target, "discord bot")
	assert.deepEqual(meta("user.create"), { username: "olha", role: "admin", quota: 5_000_000 })
	assert.deepEqual(meta("site.update"), { sections: ["branding"] })
})

test("a bulk change without a group is refused, and failures do not leak internals", async () => {
	const root = await createUser({ username: "root", role: "root" })
	const member = await createUser({ username: "olha" })
	assert.equal((await as(root, "POST", "users/bulk", { ids: [member._id], action: "group" })).status, 400)

	const rows = await users()
	const db = new MemoryDatabase()
	for (const row of await rows.find({})) await db.collection<UserDoc>("users").insertOne(row)
	const collection = db.collection.bind(db)
	db.collection = ((name: string) => {
		const real = collection(name)
		return new Proxy(real, { get: (target, property) => {
			if (name === "users" && property === "updateOne") return () => { throw new Error("connect ECONNREFUSED cluster0-shard.internal:27017") }
			return Reflect.get(target, property)
		} })
	}) as typeof db.collection
	setDb(db)
	const { body } = await as(root, "POST", "users/bulk", { ids: [member._id], action: "disable" })
	assert.deepEqual(body, { done: 0, failed: [{ id: member._id, message: "internal server error" }] })
})

test("a linked provider that is switched off does not count as a way back in", async () => {
	const member = await createUser({ username: "olha" })
	await (await users()).updateOne({ _id: member._id }, { $set: { identities: ["google:1", "discord:2"] } })
	const session = await createSession(member)
	const unlink = () => auth("unlink", "POST", { provider: "google" }, { cookie: `${SESSION_COOKIE}=${session.token}`, [CSRF_HEADER]: session.csrf })
	assert.equal((await unlink()).status, 400, "Discord has no credentials here, so nobody can sign in with it")
	Object.assign(process.env, { DISCORD_CLIENT_ID: "discord-client", DISCORD_CLIENT_SECRET: "discord-secret" })
	assert.equal((await unlink()).status, 200)
	assert.deepEqual((await getUser(member._id)).identities, ["discord:2"])
})

test("the Expired filter still finds keys after the hourly job has turned them off", async () => {
	const user = await createUser({ username: "olha" })
	await createToken({ userId: user._id, name: "old", expiresAt: new Date(Date.now() - 60_000).toISOString() })
	await createToken({ userId: user._id, name: "live" })
	const names = async (status: string) => (await listTokens(undefined, { status })).map((key) => key.name)
	assert.deepEqual(await names("expired"), ["old"])
	await expireTokens()
	assert.deepEqual(await names("expired"), ["old"])
	assert.deepEqual(await names("enabled"), ["live"])
})

test("empty and null values in a change are refused or clear the field, never become data", async () => {
	const root = await createUser({ username: "root", role: "root" })
	const member = await createUser({ username: "olha", quota: 500 })
	assert.equal((await as(root, "PATCH", "users/" + member._id, { quota: "" })).status, 400)
	assert.equal((await as(root, "PATCH", "users/" + member._id, { quota: [] })).status, 400)
	assert.equal((await getUser(member._id)).quota, 500, "an empty value must not wipe a balance")
	assert.equal((await as(root, "PATCH", "users/" + member._id, { quota: "600" })).body.user.quota, 600)

	const make = (baseUrl: string) => as(root, "POST", "channels", { name: "primary", type: "openai", baseUrl, keys: ["sk-x"], testModel: "gpt-4o" })
	for (const bad of ["api.openai.com", "localhost:11434", "ftp://files.example.com"]) assert.equal((await make(bad)).status, 400, bad)
	const { channel } = (await make("https://api.example.com/v1")).body
	assert.equal((await as(root, "PATCH", "channels/" + channel._id, { baseUrl: "api.example.com" })).status, 400)
	assert.equal((await as(root, "PATCH", "channels/" + channel._id, { testModel: null })).body.channel.testModel, "")
})

test("a failed sign-in stores a name, not whatever was sent as one", async () => {
	await auth("login", "POST", { username: "x".repeat(50_000), password: "whatever" })
	const [row] = await (await auditLogs()).find({ action: "auth.login.failed" })
	assert.ok(row.targetId.length <= 64, String(row.targetId.length))
})

test("provider sign-in started on a Vercel address moves to the address the callback uses", async () => {
	process.env.VERCEL_URL = "femboy-abc123-team.vercel.app"
	const alias = { host: "femboy-abc123-team.vercel.app" }
	const moved = await auth("google?redirect=%2Fconsole%2Fusers", "GET", undefined, alias)
	assert.equal(moved.status, 302)
	// The state cookie belongs to one host, so it must be set on the callback's.
	assert.equal(moved.headers.get("location"), "https://gateway.test/api/auth/google?redirect=%2Fconsole%2Fusers&moved=1")
	assert.deepEqual(moved.headers.getSetCookie(), [])
	const forwardedBack = await auth("google?moved=1", "GET", undefined, alias)
	assert.match(forwardedBack.headers.get("location") ?? "", /^https:\/\/accounts\.google\.com\//, "never moves twice")

	for (const host of ["gateway.test", "10.0.0.4:3000", "evil.example"]) {
		const response = await auth("google", "GET", undefined, { host })
		assert.match(response.headers.get("location") ?? "", /^https:\/\/accounts\.google\.com\//, host)
	}
})

test("someone who just signed up is not listed as never signed in", async () => {
	await auth("register", "POST", { username: "olha", password: "long enough password" })
	assert.ok((await (await users()).findOne({ username: "olha" }))?.lastLoginAt)
})

test("my account lists models from channels open to every group", async () => {
	const user = await createUser({ username: "olha", group: "vip" })
	const make = (name: string, groups: string[]) => createChannel({ name, type: "openai", baseUrl: "https://api.example.com", keys: ["sk-x"], groups, models: [name] })
	await make("for-all", ["*"])
	await make("for-default", ["default"])
	assert.deepEqual((await as(user, "GET", "me")).body.models, ["for-all"])
})

test("an address below a key or channel never acts on the key or channel itself", async () => {
	const root = await createUser({ username: "root", role: "root" })
	const channel = (await as(root, "POST", "channels", { name: "primary", type: "openai", baseUrl: "https://api.example.com", keys: ["sk-x"] })).body.channel
	const token = (await as(root, "POST", "tokens", { userId: root._id, name: "app" })).body.token
	for (const [method, path] of [["DELETE", `channels/${channel._id}/keys`], ["PATCH", `channels/${channel._id}/keys`], ["DELETE", `tokens/${token._id}/rotate`], ["PATCH", `tokens/${token._id}/rotate`]] as const) {
		assert.equal((await as(root, method, path, { status: "disabled" })).status, 404, `${method} ${path}`)
	}
	assert.equal((await as(root, "GET", "channels")).body.channels[0].status, "enabled")
	assert.equal((await as(root, "GET", "tokens/" + token._id)).body.token.status, "enabled")
})

test("a model name with a slash is deleted whole, also behind a proxy that decodes it", async () => {
	const root = await createUser({ username: "root", role: "root" })
	for (const from of ["openai", "openai/gpt-4o"]) await as(root, "POST", "mappings", { from, to: "gpt-4o" })
	await as(root, "DELETE", "mappings/openai/gpt-4o")
	assert.deepEqual((await as(root, "GET", "mappings")).body.mappings.map((row: { from: string }) => row.from), ["openai"])
})

test("odd search text and sort names are answered, not turned into a server error", async () => {
	await createUser({ username: "root", role: "root" })
	const collection = await users()
	const orders: unknown[] = []
	const db = new MemoryDatabase()
	db.collection = (() => new Proxy(collection, { get: (target, property) => {
		if (property !== "find") return Reflect.get(target, property)
		return (filter: Record<string, unknown>, options: { sort: unknown }) => { orders.push(options.sort); return target.find(filter) }
	} })) as unknown as typeof db.collection
	setDb(db)
	assert.equal((await listUsers({ sort: "constructor" })).length, 1)
	assert.deepEqual(orders, [{ createdAt: -1, _id: 1 }])

	// The driver refuses a pattern with a NUL in it; the in-memory twin does not.
	assert.ok(!containsPattern("a\u0000b").source.includes("\u0000"))
	assert.ok(containsPattern("a\u0000b").test("xa\u0000bx"))
	assert.equal((await auth("login", "POST", { username: "\u0000", password: "whatever" })).status, 403)
})

test("two root accounts demoting each other at the same moment cannot leave none", async () => {
	const first = await createUser({ username: "first", role: "root" })
	const second = await createUser({ username: "second", role: "root" })
	await Promise.allSettled([updateUser(first._id, { role: "user" }), updateUser(second._id, { status: "disabled" })])
	assert.ok(await (await users()).countDocuments({ role: "root", status: "enabled" }) >= 1)
	// One at a time still works, and still stops at the last one.
	const spare = await createUser({ username: "spare", role: "root" })
	for (const root of [first, second]) await updateUser(root._id, { role: "user" })
	await assert.rejects(updateUser(spare._id, { role: "admin" }), /last active root/)
})

test("credit codes with an unreadable expiry are refused, not made to last forever", async () => {
	const root = await createUser({ username: "root", role: "root" })
	const make = (expiresAt: unknown) => as(root, "POST", "redemption", { count: 1, quota: 100, expiresAt })
	for (const expiresAt of ["next tuesday", "2027-13-45", "20261-01-01T10:00", false]) {
		const { status, body } = await make(expiresAt)
		assert.equal(status, 400, String(expiresAt))
		assert.match(body.error.message, /not a valid date/)
	}
	for (const expiresAt of ["2030-01-01T00:00:00Z", null, ""]) assert.equal((await make(expiresAt)).status, 201)
	const codes = (await as(root, "GET", "redemption")).body.codes as Array<{ expiresAt?: string }>
	assert.deepEqual([codes.length, codes.filter((code) => code.expiresAt).length], [3, 1])
})

test("a price or discount left empty is refused, never saved as free", async () => {
	const { upsertGroupRatio, upsertPricing } = await import("../../lib/admin/catalog.ts")
	for (const empty of ["", "  ", null, undefined, false, []]) {
		await assert.rejects(upsertGroupRatio({ group: "vip", ratio: empty as never }), /non-negative number/)
		await assert.rejects(upsertPricing({ model: "gpt-4o", modelRatio: empty as never, completionRatio: 4 } as never), /non-negative number/)
	}
	await upsertGroupRatio({ group: "vip", ratio: "0" as never })
	await upsertGroupRatio({ group: "friends", ratio: 0.8 })
})
