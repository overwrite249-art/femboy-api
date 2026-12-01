/**
 * Resets a console password out of band.
 *
 * The HTTP layer deliberately has no "forgot password" flow: on a gateway that
 * holds provider credentials, an email or token reset link is one more way in.
 * Recovery happens here instead, from a machine that already holds
 * MONGODB_URI -- the same trust boundary as `bootstrap:admin`.
 *
 *   npm run reset:password -- --username root --password '...'
 *   ADMIN_PASSWORD='...' npm run reset:password -- --username root
 *
 * What a reset does:
 *   - replaces the password verifier (PBKDF2, new salt);
 *   - signs out every existing console session for that account;
 *   - re-enables the account if it was disabled (pass --keep-status to skip);
 *   - writes an audit entry. The password itself is never logged.
 *
 * API keys are not touched. Pass --revoke-keys to disable every key the
 * account owns as well (use this if you think the account was compromised).
 */

import { recordAudit } from "../lib/admin/audit.ts"
import { hashPassword } from "../lib/admin/password.ts"
import { findUserByUsername, updateToken } from "../lib/admin/store.ts"
import { config } from "../lib/config/env.ts"
import { tokens, users } from "../lib/db/index.ts"

function arg(name: string): string {
	const flag = `--${name}`
	const index = process.argv.indexOf(flag)
	if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1] ?? ""
	const inline = process.argv.find((entry) => entry.startsWith(`${flag}=`))
	return inline ? inline.slice(flag.length + 1) : ""
}

async function main(): Promise<void> {
	if (!config.mongoUri) {
		console.error("MONGODB_URI is not set, so this would change a throwaway in-memory store.")
		process.exit(1)
	}

	const username = arg("username") || process.env.ADMIN_USERNAME || "root"
	const password = arg("password") || process.env.ADMIN_PASSWORD || ""
	const keepStatus = process.argv.includes("--keep-status")
	const revokeKeys = process.argv.includes("--revoke-keys")

	if (!password) {
		console.error("Provide --password or set ADMIN_PASSWORD.")
		process.exit(1)
	}

	if (config.rootPassword && username === config.rootUsername) {
		console.warn(`  Note: ROOT_PASSWORD is set, so ${username} signs in with that value, not this one.`)
	}
	const user = await findUserByUsername(username)
	if (!user || user.status === "deleted") {
		console.error(`No active account is named ${username}. Use bootstrap:admin to create one.`)
		process.exit(1)
	}

	const credentials = await hashPassword(password)
	const now = new Date()
	const update: Record<string, unknown> = { ...credentials, sessionsValidAfter: now, updatedAt: now }
	if (!keepStatus) update.status = "enabled"
	await (await users()).updateOne({ _id: user._id }, { $set: update })

	let revoked = 0
	if (revokeKeys) {
		// updateToken also drops the identity cache, so a key stops working now
		// rather than when the cache entry expires.
		let after = ""
		for (;;) {
			const owned = await (await tokens()).find(
				{ userId: user._id, ...(after ? { _id: { $gt: after } } : {}) },
				{ sort: { _id: 1 }, limit: 200 },
			)
			for (const token of owned) {
				if (token.status !== "enabled") continue
				await updateToken(token._id, { status: "disabled" })
				revoked++
			}
			if (owned.length < 200) break
			after = owned[owned.length - 1]._id
		}
	}

	await recordAudit({
		actorId: "cli",
		actorRole: "root",
		action: "auth.password.reset",
		targetType: "user",
		targetId: user._id,
		meta: { via: "scripts/reset-password.ts", sessionsRetired: true, keysRevoked: revoked },
		ipHash: "",
	})

	console.log("")
	console.log(`  Password reset for ${user.username} (${user.role}, ${user._id}).`)
	console.log("  Every existing console session for this account is now signed out.")
	if (!keepStatus && user.status !== "enabled") console.log("  The account was re-enabled.")
	if (revokeKeys) console.log(`  Disabled ${revoked} API key(s). Issue new ones from the console.`)
	console.log("")
	process.exit(0)
}

await main()
