/**
 * OAuth / OpenID Connect sign-in providers.
 *
 * Every provider is described as data: where to send the browser, where to
 * exchange the code, where to read the profile, and how to pull a stable id
 * out of it. The flow itself (state, PKCE, linking, session) lives once in
 * login.ts, so adding a provider is a table entry rather than another copy of
 * the security-sensitive code.
 *
 * Three rules hold for every provider:
 *  - Accounts are linked by the provider's immutable account id, never by
 *    email or username. Emails are recycled and usernames are renamed.
 *  - Credentials come from environment variables (<PROVIDER>_CLIENT_ID and
 *    <PROVIDER>_CLIENT_SECRET), never from the settings table, which every
 *    administrator can read.
 *  - All endpoints are fixed HTTPS URLs on the provider's own domain. The only
 *    configurable hosts are a self-hosted GitLab and a generic OIDC issuer,
 *    both set by the operator in the environment.
 */

import { envStr } from "../config/env.ts"

export type OAuthProfile = {
	/** The provider's immutable account id. */
	id: string
	login: string
	email: string
	name: string
}

export type OAuthEndpoints = {
	authorize: string
	token: string
	userinfo: string
}

export type OAuthProvider = {
	id: string
	label: string
	/** Env prefix: <PREFIX>_CLIENT_ID / <PREFIX>_CLIENT_SECRET. */
	envPrefix: string
	scopes: string[]
	/** Send S256 PKCE. Required by X; harmless and safer everywhere else. */
	pkce: boolean
	/** How the client secret is presented to the token endpoint. */
	tokenAuth: "body" | "basic"
	/** Scope separator in the authorize URL. */
	scopeSeparator?: string
	extraAuthorize?: Record<string, string>
	/** Extra headers for the profile request (Twitch wants the client id). */
	userinfoHeaders?: (clientId: string) => Record<string, string>
	/** Static endpoints, or a resolver for configurable hosts / discovery. */
	endpoints: OAuthEndpoints | (() => Promise<OAuthEndpoints>)
	profile: (body: Record<string, unknown>) => OAuthProfile
	/** Optional second lookup when the profile has no email (GitHub). */
	email?: (token: string) => Promise<string>
}

function str(value: unknown): string {
	return typeof value === "string" ? value : typeof value === "number" ? String(value) : ""
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function first(value: unknown): Record<string, unknown> {
	return Array.isArray(value) ? record(value[0]) : {}
}

/** OIDC userinfo: `sub` is the stable id. Unverified emails are ignored. */
function oidcProfile(body: Record<string, unknown>): OAuthProfile {
	const verified = body.email_verified === undefined || body.email_verified === true || body.email_verified === "true"
	return {
		id: str(body.sub),
		login: str(body.preferred_username) || str(body.nickname) || str(body.email).split("@")[0] || "",
		email: verified ? str(body.email) : "",
		name: str(body.name) || str(body.given_name),
	}
}

const discoveryCache = new Map<string, { at: number; endpoints: OAuthEndpoints }>()

/** Reads an issuer's discovery document; endpoints must stay HTTPS. */
async function discover(issuer: string): Promise<OAuthEndpoints> {
	const base = issuer.replace(/\/+$/, "")
	const cached = discoveryCache.get(base)
	if (cached && Date.now() - cached.at < 3_600_000) return cached.endpoints
	const url = new URL(base + "/.well-known/openid-configuration")
	if (url.protocol !== "https:") throw new Error("OIDC_ISSUER must be an https URL")
	const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000), redirect: "error" })
	if (!response.ok) throw new Error("OIDC discovery failed")
	const doc = record(await response.json())
	const endpoints = {
		authorize: str(doc.authorization_endpoint),
		token: str(doc.token_endpoint),
		userinfo: str(doc.userinfo_endpoint),
	}
	for (const value of Object.values(endpoints)) {
		if (!value.startsWith("https://")) throw new Error("OIDC discovery returned a non-https endpoint")
	}
	discoveryCache.set(base, { at: Date.now(), endpoints })
	return endpoints
}

export const OAUTH_PROVIDERS: OAuthProvider[] = [
	{
		id: "github",
		label: "GitHub",
		envPrefix: "GITHUB",
		scopes: ["read:user", "user:email"],
		pkce: true,
		tokenAuth: "body",
		extraAuthorize: { allow_signup: "false" },
		endpoints: {
			authorize: "https://github.com/login/oauth/authorize",
			token: "https://github.com/login/oauth/access_token",
			userinfo: "https://api.github.com/user",
		},
		profile: (body) => ({
			id: str(body.id),
			login: str(body.login),
			email: str(body.email),
			name: str(body.name),
		}),
		email: async (token) => {
			const response = await fetch("https://api.github.com/user/emails", {
				headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "femboy-api" },
				signal: AbortSignal.timeout(10_000),
			})
			if (!response.ok) return ""
			const rows = (await response.json()) as unknown
			const list = Array.isArray(rows) ? rows.map(record) : []
			const primary = list.find((row) => row.primary === true && row.verified === true)
			return primary ? str(primary.email) : ""
		},
	},
	{
		id: "google",
		label: "Google",
		envPrefix: "GOOGLE",
		scopes: ["openid", "email", "profile"],
		pkce: true,
		tokenAuth: "body",
		extraAuthorize: { prompt: "select_account" },
		endpoints: {
			authorize: "https://accounts.google.com/o/oauth2/v2/auth",
			token: "https://oauth2.googleapis.com/token",
			userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
		},
		profile: oidcProfile,
	},
	{
		id: "discord",
		label: "Discord",
		envPrefix: "DISCORD",
		scopes: ["identify", "email"],
		pkce: true,
		tokenAuth: "body",
		extraAuthorize: { prompt: "none" },
		endpoints: {
			authorize: "https://discord.com/oauth2/authorize",
			token: "https://discord.com/api/oauth2/token",
			userinfo: "https://discord.com/api/users/@me",
		},
		profile: (body) => ({
			id: str(body.id),
			login: str(body.username),
			email: body.verified === true ? str(body.email) : "",
			name: str(body.global_name) || str(body.username),
		}),
	},
	{
		id: "microsoft",
		label: "Microsoft",
		envPrefix: "MICROSOFT",
		scopes: ["openid", "email", "profile"],
		pkce: true,
		tokenAuth: "body",
		endpoints: () => {
			const tenant = envStr("MICROSOFT_TENANT", "common").replace(/[^A-Za-z0-9.-]/g, "") || "common"
			return Promise.resolve({
				authorize: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
				token: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
				userinfo: "https://graph.microsoft.com/oidc/userinfo",
			})
		},
		profile: oidcProfile,
	},
	{
		id: "gitlab",
		label: "GitLab",
		envPrefix: "GITLAB",
		scopes: ["read_user"],
		pkce: true,
		tokenAuth: "body",
		endpoints: () => {
			const raw = envStr("GITLAB_BASE_URL", "https://gitlab.com").replace(/\/+$/, "")
			const base = raw.startsWith("https://") ? raw : "https://gitlab.com"
			return Promise.resolve({
				authorize: `${base}/oauth/authorize`,
				token: `${base}/oauth/token`,
				userinfo: `${base}/api/v4/user`,
			})
		},
		profile: (body) => ({
			id: str(body.id),
			login: str(body.username),
			email: body.confirmed_at ? str(body.email) : "",
			name: str(body.name),
		}),
	},
	{
		id: "twitch",
		label: "Twitch",
		envPrefix: "TWITCH",
		scopes: ["user:read:email"],
		pkce: false,
		tokenAuth: "body",
		userinfoHeaders: (clientId) => ({ "client-id": clientId }),
		endpoints: {
			authorize: "https://id.twitch.tv/oauth2/authorize",
			token: "https://id.twitch.tv/oauth2/token",
			userinfo: "https://api.twitch.tv/helix/users",
		},
		profile: (body) => {
			const user = first(body.data)
			return { id: str(user.id), login: str(user.login), email: str(user.email), name: str(user.display_name) }
		},
	},
	{
		id: "slack",
		label: "Slack",
		envPrefix: "SLACK",
		scopes: ["openid", "email", "profile"],
		pkce: false,
		tokenAuth: "body",
		endpoints: {
			authorize: "https://slack.com/openid/connect/authorize",
			token: "https://slack.com/api/openid.connect.token",
			userinfo: "https://slack.com/api/openid.connect.userInfo",
		},
		profile: oidcProfile,
	},
	{
		id: "linkedin",
		label: "LinkedIn",
		envPrefix: "LINKEDIN",
		scopes: ["openid", "profile", "email"],
		pkce: false,
		tokenAuth: "body",
		endpoints: {
			authorize: "https://www.linkedin.com/oauth/v2/authorization",
			token: "https://www.linkedin.com/oauth/v2/accessToken",
			userinfo: "https://api.linkedin.com/v2/userinfo",
		},
		profile: oidcProfile,
	},
	{
		id: "x",
		label: "X",
		envPrefix: "X",
		scopes: ["users.read", "tweet.read"],
		pkce: true,
		tokenAuth: "basic",
		endpoints: {
			authorize: "https://x.com/i/oauth2/authorize",
			token: "https://api.x.com/2/oauth2/token",
			userinfo: "https://api.x.com/2/users/me",
		},
		profile: (body) => {
			const user = record(body.data)
			return { id: str(user.id), login: str(user.username), email: "", name: str(user.name) }
		},
	},
	{
		id: "spotify",
		label: "Spotify",
		envPrefix: "SPOTIFY",
		scopes: ["user-read-email"],
		pkce: true,
		tokenAuth: "basic",
		endpoints: {
			authorize: "https://accounts.spotify.com/authorize",
			token: "https://accounts.spotify.com/api/token",
			userinfo: "https://api.spotify.com/v1/me",
		},
		profile: (body) => ({
			id: str(body.id),
			login: str(body.id),
			email: str(body.email),
			name: str(body.display_name),
		}),
	},
	{
		id: "reddit",
		label: "Reddit",
		envPrefix: "REDDIT",
		scopes: ["identity"],
		pkce: false,
		tokenAuth: "basic",
		extraAuthorize: { duration: "temporary" },
		endpoints: {
			authorize: "https://www.reddit.com/api/v1/authorize",
			token: "https://www.reddit.com/api/v1/access_token",
			userinfo: "https://oauth.reddit.com/api/v1/me",
		},
		profile: (body) => ({ id: str(body.id), login: str(body.name), email: "", name: str(body.name) }),
	},
	{
		id: "facebook",
		label: "Facebook",
		envPrefix: "FACEBOOK",
		scopes: ["public_profile", "email"],
		pkce: true,
		tokenAuth: "body",
		scopeSeparator: ",",
		endpoints: {
			authorize: "https://www.facebook.com/v19.0/dialog/oauth",
			token: "https://graph.facebook.com/v19.0/oauth/access_token",
			userinfo: "https://graph.facebook.com/me?fields=id,name,email",
		},
		profile: (body) => ({ id: str(body.id), login: "", email: str(body.email), name: str(body.name) }),
	},
	{
		id: "oidc",
		label: envStr("OIDC_LABEL", "Single sign-on"),
		envPrefix: "OIDC",
		scopes: ["openid", "email", "profile"],
		pkce: true,
		tokenAuth: "body",
		endpoints: () => discover(envStr("OIDC_ISSUER")),
		profile: oidcProfile,
	},
]

export function oauthProvider(id: string): OAuthProvider | undefined {
	return OAUTH_PROVIDERS.find((provider) => provider.id === id)
}

export function oauthCredentials(provider: OAuthProvider): { clientId: string; clientSecret: string } {
	return {
		clientId: envStr(`${provider.envPrefix}_CLIENT_ID`),
		clientSecret: envStr(`${provider.envPrefix}_CLIENT_SECRET`),
	}
}

export function oauthConfigured(provider: OAuthProvider): boolean {
	const { clientId, clientSecret } = oauthCredentials(provider)
	if (!clientId || !clientSecret) return false
	if (provider.id === "oidc") return envStr("OIDC_ISSUER").startsWith("https://")
	return true
}

/** Display label, evaluated at call time (OIDC_LABEL may change). */
export function oauthLabel(provider: OAuthProvider): string {
	return provider.id === "oidc" ? envStr("OIDC_LABEL", "Single sign-on") : provider.label
}

/** Providers the login page should offer. */
export function enabledOAuthProviders(): Array<{ id: string; label: string }> {
	return OAUTH_PROVIDERS.filter(oauthConfigured).map((provider) => ({ id: provider.id, label: oauthLabel(provider) }))
}

/** The identity key stored on a user: "<provider>:<account id>". */
export function identityKey(provider: string, accountId: string): string {
	return `${provider}:${accountId}`
}
