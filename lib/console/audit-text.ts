/** Turns stored audit rows into sentences a person can skim. */

type Entry = { action?: string; targetType?: string; targetId?: string; meta?: Record<string, unknown> }

const VERBS: Record<string, string> = {
	"user.create": "added the user",
	"user.update": "changed the user",
	"user.delete": "deleted the user",
	"user.balance": "changed the balance of",
	"user.password.set": "set a new password for",
	"user.password.change": "changed their own password",
	"token.create": "created the key",
	"token.update": "changed the key",
	"token.rotate": "replaced the key",
	"token.delete": "deleted the key",
	"channel.create": "connected the channel",
	"channel.update": "changed the channel",
	"channel.delete": "deleted the channel",
	"channel.keys.replace": "replaced the provider keys of",
	"channel.test": "tested",
	"pricing.upsert": "set the price of",
	"pricing.delete": "dropped the price of",
	"mapping.upsert": "set a model alias for",
	"mapping.delete": "removed the model alias for",
	"groupRatio.upsert": "set the discount for group",
	"groupRatio.delete": "removed the discount for group",
	"redemption.create": "made credit codes",
	"redemption.revoke": "revoked credit codes",
	"redemption.redeem": "redeemed a credit code",
	"setting.set": "stored the value",
	"site.update": "changed the site settings",
	"setup.cron-job-org": "connected the scheduler",
	"auth.login": "signed in",
	"auth.login.failed": "failed to sign in as",
	"auth.logout": "signed out",
	"auth.register": "created an account",
	"auth.identity.link": "linked a sign-in method",
	"auth.identity.unlink": "removed a sign-in method",
}

const SELF = new Set(["user.password.change", "redemption.redeem", "auth.login", "auth.logout", "auth.register", "auth.identity.link", "auth.identity.unlink", "site.update", "setup.cron-job-org"])
const NAMED = new Set(["pricing", "mapping", "groupRatio", "setting"])

/** Fields worth showing next to a change; everything else stays in details. */
const FIELDS: Record<string, string> = {
	status: "state", role: "role", group: "group", priority: "priority", weight: "weight", name: "name",
	ratio: "ratio", count: "codes", revoked: "revoked", note: "note", username: "username", provider: "provider", to: "sent as",
}

export function auditSentence(entry: Entry, names: Record<string, string>, quotaPerUnit = 0): { text: string; target?: string; href?: string; notes?: string } {
	const action = entry.action ?? ""
	const meta = entry.meta ?? {}
	const oauth = /^auth\.([a-z]+)\.(login|register)$/.exec(action)
	const text = VERBS[action] ?? (oauth ? `${oauth[2] === "login" ? "signed in" : "created an account"} with ${oauth[1]}` : action.replaceAll(".", " ") || "did something")

	let target: string | undefined, href: string | undefined
	if (action === "auth.login.failed") target = entry.targetId
	else if (!SELF.has(action) && !oauth) {
		if (entry.targetType === "user" && entry.targetId) {
			target = names[entry.targetId] ?? "a deleted user"
			if (names[entry.targetId]) href = "/console/users?open=" + entry.targetId
		} else if (NAMED.has(entry.targetType ?? "")) target = safeDecode(entry.targetId ?? "")
		else if (entry.targetId === "*") target = undefined
		else {
			target = names[entry.targetId ?? ""] ?? (typeof meta.name === "string" ? meta.name : undefined)
			const page = entry.targetType === "channel" ? "channels" : entry.targetType === "token" ? "tokens" : ""
			if (page && names[entry.targetId ?? ""]) href = `/console/${page}?q=${encodeURIComponent(target ?? "")}`
		}
	}

	const notes: string[] = []
	const amount = (units: number) =>
		quotaPerUnit > 0
			? "$" + Math.abs(units / quotaPerUnit).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })
			: `${Math.abs(units).toLocaleString("en-US")} units`
	if (typeof meta.delta === "number") notes.push(`${meta.delta > 0 ? "added" : "took away"} ${amount(meta.delta)}`)
	else if (typeof meta.quota === "number") notes.push(amount(meta.quota))
	for (const [field, label] of Object.entries(FIELDS)) {
		const value = meta[field]
		if ((typeof value !== "string" && typeof value !== "number") || value === "" || String(value) === target) continue
		notes.push(`${label}: ${value === "enabled" ? "on" : value === "disabled" ? "off" : value}`)
	}
	if (Array.isArray(meta.sections)) notes.push(meta.sections.join(", "))
	// "deleted the key" needs its name; without one, say it as "a key".
	const line = target ? text : text === "tested" ? "tested every channel" : text.replace(/ the (channel|key|user)$/, " a $1").replace(/ of$/, " of something since deleted")
	return { text: line, target, href, notes: notes.length ? notes.slice(0, 5).join(" · ") : undefined }
}

function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value)
	} catch {
		return value
	}
}
