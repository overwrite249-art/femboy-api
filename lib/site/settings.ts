/**
 * Site-wide settings an administrator edits from Console -> Site settings.
 *
 * Stored as one document in the settings collection (key "site"). Everything
 * is validated against the schema below on write AND on read, so a hand-edited
 * or corrupted row can never inject markup, a javascript: link, an operator
 * object or an out-of-range number into a page. Values are rendered by React
 * as text, never as HTML.
 *
 * Reads are cached in-process for a few seconds: the landing page and layout
 * read this on every request, and a stale banner for a few seconds is fine.
 */

import { config } from "../config/env.ts"
import { settings } from "../db/index.ts"
import { ErrorCode, GatewayError, invalidRequest } from "../http/errors.ts"
import { quotaAmount } from "../quota/index.ts"

export const SITE_SETTINGS_KEY = "site"
const CACHE_MS = 15_000

type Choice<T extends string> = readonly T[]
const THEMES = ["system", "light", "dark"] as const
const ACCENTS = ["berry", "lavender", "mint", "peach", "sky", "plum", "mono"] as const
const CATS = ["lively", "calm", "off"] as const
const TONES = ["info", "warn", "success"] as const
const REGISTRATION = ["env", "open", "closed"] as const

export type SiteSettings = {
	branding: {
		siteName: string
		tagline: string
		heroLine1: string
		heroLine2: string
		heroDescription: string
		footerNote: string
		repositoryUrl: string
		supportUrl: string
	}
	announcement: {
		enabled: boolean
		text: string
		tone: (typeof TONES)[number]
		linkUrl: string
		linkLabel: string
		dismissible: boolean
	}
	access: {
		/** "env" follows REGISTRATION_ENABLED; the others override it. */
		registration: (typeof REGISTRATION)[number]
		/** Starting balance (quota units) for self-registered accounts. */
		newUserQuota: number
		/** Billing/routing group for self-registered accounts. */
		newUserGroup: string
		/** Shown on the sign-in page under the form. */
		loginNotice: string
		/** Hide the password form when only OAuth should be used (admins keep it via ?password=1). */
		hidePasswordLogin: boolean
		/**
		 * Ordinary users may create their own gateway keys from My account.
		 * Off by default: a key an operator scoped to certain models is no
		 * restriction if its owner can mint an unscoped one next to it.
		 */
		selfServiceKeys: boolean
	}
	maintenance: {
		/** Refuses relay traffic from ordinary users with a 503. Staff keys still work. */
		enabled: boolean
		message: string
	}
	defaults: {
		/** Used until a visitor picks their own in Settings. */
		theme: (typeof THEMES)[number]
		accent: (typeof ACCENTS)[number]
		cats: (typeof CATS)[number]
	}
	landing: {
		showRoutingDemo: boolean
		showSteps: boolean
		showProviders: boolean
		showOwnership: boolean
		showSdkSamples: boolean
		showSetup: boolean
		showFaq: boolean
	}
}

export const DEFAULT_SITE_SETTINGS: SiteSettings = {
	branding: {
		siteName: "femboy api",
		tagline: "an AI gateway you host yourself",
		heroLine1: "one key in.",
		heroLine2: "every model out.",
		heroDescription:
			"Point an OpenAI, Anthropic or Gemini client at your own deployment, and it routes to the provider accounts you configured. Scoped keys, quotas and usage live in one calm console.",
		footerNote: "Bring your own accounts, and review your providers' terms before production use.",
		repositoryUrl: "https://github.com/overwrite249-art/femboy-api",
		supportUrl: "",
	},
	announcement: { enabled: false, text: "", tone: "info", linkUrl: "", linkLabel: "", dismissible: true },
	access: {
		registration: "env",
		newUserQuota: 0,
		newUserGroup: "default",
		loginNotice: "",
		hidePasswordLogin: false,
		selfServiceKeys: false,
	},
	maintenance: { enabled: false, message: "The gateway is down for maintenance. Please try again shortly." },
	defaults: { theme: "system", accent: "berry", cats: "lively" },
	landing: {
		showRoutingDemo: true,
		showSteps: true,
		showProviders: true,
		showOwnership: true,
		showSdkSamples: true,
		showSetup: true,
		showFaq: true,
	},
}

// ---------------------------------------------------------------- validation

/** Plain text: control characters stripped, trimmed, length-capped. */
function text(value: unknown, field: string, max: number, fallback: string, strict: boolean): string {
	if (value === undefined || value === null) return fallback
	if (typeof value !== "string") {
		if (strict) throw invalidRequest(`${field} must be text`, field)
		return fallback
	}
	const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim()
	if (cleaned.length > max) {
		if (strict) throw invalidRequest(`${field} must be at most ${max} characters`, field)
		return cleaned.slice(0, max)
	}
	return cleaned
}

function flag(value: unknown, field: string, fallback: boolean, strict: boolean): boolean {
	if (value === undefined || value === null) return fallback
	if (typeof value === "boolean") return value
	if (strict) throw invalidRequest(`${field} must be true or false`, field)
	return fallback
}

function choice<T extends string>(value: unknown, field: string, options: Choice<T>, fallback: T, strict: boolean): T {
	if (value === undefined || value === null) return fallback
	if (typeof value === "string" && (options as readonly string[]).includes(value)) return value as T
	if (strict) throw invalidRequest(`${field} must be one of: ${options.join(", ")}`, field)
	return fallback
}

/**
 * A link a visitor may click: https on any host, or a same-site path. Anything
 * else (javascript:, data:, //evil.example, http:) is refused, because these
 * values end up in href attributes.
 */
export function safeLink(value: unknown, field: string, fallback: string, strict: boolean): string {
	const raw = text(value, field, 500, fallback, strict)
	if (raw === "") return ""
	if (/^\/(?![\/\\])[^\s]*$/.test(raw)) return raw
	try {
		const url = new URL(raw)
		if (url.protocol === "https:" && !url.username && !url.password) return url.toString()
	} catch {
		// fall through
	}
	if (strict) throw invalidRequest(`${field} must be an https:// URL or a path starting with /`, field)
	return fallback
}

function section(input: unknown): Record<string, unknown> {
	return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
}

/**
 * Normalises settings. strict=true (writes) rejects bad input with a 400;
 * strict=false (reads) silently falls back to defaults field by field.
 * Unknown keys are dropped either way, so nothing unexpected is ever stored.
 */
export function normalizeSiteSettings(input: unknown, base: SiteSettings = DEFAULT_SITE_SETTINGS, strict = false): SiteSettings {
	const root = section(input)
	const b = section(root.branding), a = section(root.announcement), x = section(root.access)
	const m = section(root.maintenance), d = section(root.defaults), l = section(root.landing)
	let newUserQuota = base.access.newUserQuota
	if (x.newUserQuota !== undefined && x.newUserQuota !== null) {
		const n = typeof x.newUserQuota === "number" ? x.newUserQuota : Number.NaN
		try {
			newUserQuota = quotaAmount(n, "access.newUserQuota")
			if (newUserQuota > 1_000_000_000_000) throw invalidRequest("access.newUserQuota is too large", "access.newUserQuota")
		} catch (error) {
			if (strict) throw error
		}
	}
	const group = text(x.newUserGroup, "access.newUserGroup", 64, base.access.newUserGroup, strict)
	if (strict && group !== "" && !/^[A-Za-z0-9_-]+$/.test(group)) {
		throw invalidRequest("access.newUserGroup may only use letters, digits, - and _", "access.newUserGroup")
	}
	return {
		branding: {
			siteName: text(b.siteName, "branding.siteName", 60, base.branding.siteName, strict) || DEFAULT_SITE_SETTINGS.branding.siteName,
			tagline: text(b.tagline, "branding.tagline", 120, base.branding.tagline, strict),
			heroLine1: text(b.heroLine1, "branding.heroLine1", 60, base.branding.heroLine1, strict) || DEFAULT_SITE_SETTINGS.branding.heroLine1,
			heroLine2: text(b.heroLine2, "branding.heroLine2", 60, base.branding.heroLine2, strict),
			heroDescription: text(b.heroDescription, "branding.heroDescription", 400, base.branding.heroDescription, strict),
			footerNote: text(b.footerNote, "branding.footerNote", 240, base.branding.footerNote, strict),
			repositoryUrl: safeLink(b.repositoryUrl, "branding.repositoryUrl", base.branding.repositoryUrl, strict),
			supportUrl: safeLink(b.supportUrl, "branding.supportUrl", base.branding.supportUrl, strict),
		},
		announcement: {
			enabled: flag(a.enabled, "announcement.enabled", base.announcement.enabled, strict),
			text: text(a.text, "announcement.text", 280, base.announcement.text, strict),
			tone: choice(a.tone, "announcement.tone", TONES, base.announcement.tone, strict),
			linkUrl: safeLink(a.linkUrl, "announcement.linkUrl", base.announcement.linkUrl, strict),
			linkLabel: text(a.linkLabel, "announcement.linkLabel", 40, base.announcement.linkLabel, strict),
			dismissible: flag(a.dismissible, "announcement.dismissible", base.announcement.dismissible, strict),
		},
		access: {
			registration: choice(x.registration, "access.registration", REGISTRATION, base.access.registration, strict),
			newUserQuota,
			newUserGroup: group && /^[A-Za-z0-9_-]+$/.test(group) ? group : "default",
			loginNotice: text(x.loginNotice, "access.loginNotice", 280, base.access.loginNotice, strict),
			hidePasswordLogin: flag(x.hidePasswordLogin, "access.hidePasswordLogin", base.access.hidePasswordLogin, strict),
			selfServiceKeys: flag(x.selfServiceKeys, "access.selfServiceKeys", base.access.selfServiceKeys, strict),
		},
		maintenance: {
			enabled: flag(m.enabled, "maintenance.enabled", base.maintenance.enabled, strict),
			message: text(m.message, "maintenance.message", 280, base.maintenance.message, strict) || DEFAULT_SITE_SETTINGS.maintenance.message,
		},
		defaults: {
			theme: choice(d.theme, "defaults.theme", THEMES, base.defaults.theme, strict),
			accent: choice(d.accent, "defaults.accent", ACCENTS, base.defaults.accent, strict),
			cats: choice(d.cats, "defaults.cats", CATS, base.defaults.cats, strict),
		},
		landing: Object.fromEntries(
			(Object.keys(DEFAULT_SITE_SETTINGS.landing) as Array<keyof SiteSettings["landing"]>).map((key) => [
				key,
				flag(l[key], `landing.${key}`, base.landing[key], strict),
			]),
		) as SiteSettings["landing"],
	}
}

// --------------------------------------------------------------------- store

/** `known` is false while the value is only a stand-in for a failed read. */
let cache: { at: number; value: SiteSettings; known: boolean } | null = null

export function clearSiteSettingsCache(): void {
	cache = null
}

/** What is stored right now. Throws when the database cannot answer. */
export async function storedSiteSettings(): Promise<SiteSettings> {
	const row = await (await settings()).findOne({ _id: SITE_SETTINGS_KEY })
	const value = normalizeSiteSettings(row?.value)
	cache = { at: Date.now(), value, known: true }
	return value
}

/** Never throws: a database hiccup renders the defaults, not an error page. */
export async function getSiteSettings(): Promise<SiteSettings> {
	if (cache && Date.now() - cache.at < CACHE_MS) return cache.value
	try {
		return await storedSiteSettings()
	} catch {
		const value = cache?.value ?? DEFAULT_SITE_SETTINGS
		cache = { at: Date.now(), value, known: cache?.known ?? false }
		return value
	}
}

/**
 * For decisions rather than display. The stand-in defaults are fine for a page
 * title, but as an answer they would open sign-up and end maintenance for as
 * long as they stay cached, so they are read again here.
 */
async function knownSiteSettings(): Promise<SiteSettings> {
	const value = await getSiteSettings()
	return cache?.known ? value : await storedSiteSettings()
}

/** Merges a partial update over the current settings, validating strictly. */
export async function updateSiteSettings(patch: unknown): Promise<SiteSettings> {
	// Merge over what is stored now, not a cached copy: another instance may
	// have saved a different section seconds ago, and it must survive this one.
	// A failed read ends the update, or it would write defaults over the rest.
	const next = normalizeSiteSettings(patch, await storedSiteSettings(), true)
	await (await settings()).updateOne(
		{ _id: SITE_SETTINGS_KEY },
		{ $set: { value: next, updatedAt: new Date() } },
		true,
	)
	clearSiteSettingsCache()
	return next
}

/** Whether self-registration (password or OAuth) may create accounts now. Closed when nobody can tell. */
export async function registrationOpen(): Promise<boolean> {
	const site = await knownSiteSettings().catch(() => null)
	if (!site) return false
	const mode = site.access.registration
	if (mode === "open") return true
	if (mode === "closed") return false
	return config.registrationEnabled
}

/** The subset safe to show anyone: no access internals beyond what pages need. */
export async function publicSiteSettings() {
	const site = await getSiteSettings()
	return {
		branding: site.branding,
		announcement: site.announcement.enabled && site.announcement.text ? site.announcement : null,
		defaults: site.defaults,
		landing: site.landing,
		registration: await registrationOpen(),
		loginNotice: site.access.loginNotice,
		hidePasswordLogin: site.access.hidePasswordLogin,
		maintenance: site.maintenance.enabled ? site.maintenance.message : null,
	}
}

/**
 * Maintenance mode: ordinary users' relay traffic is refused with a 503 and
 * the operator's message. Staff keys keep working so the operator can test.
 */
export async function assertServiceOpen(role: string): Promise<void> {
	if (role === "admin" || role === "root") return
	const site = await knownSiteSettings().catch(getSiteSettings)
	if (!site.maintenance.enabled) return
	throw new GatewayError({
		code: ErrorCode.SERVICE_UNAVAILABLE,
		status: 503,
		message: site.maintenance.message,
		kind: "overloaded_error",
		details: { retryAfterSec: 300 },
	})
}
