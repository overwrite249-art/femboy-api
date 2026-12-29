/**
 * Plain words for the reason codes a provider sign-in comes back with
 * (lib/admin/login.ts puts them in ?error= and ?link_error=).
 */

const SIGN_IN: Record<string, string> = {
	cancelled: "Sign-in was cancelled at the provider.",
	expired: "That sign-in took too long or was started in another browser. Please try again.",
	not_linked: "That account is not linked to anyone here, and sign-up is closed. Sign in another way, then link it under Preferences.",
	inactive: "This account is turned off. Ask an administrator to turn it back on.",
	rate_limited: "Too many sign-in attempts. Wait 15 minutes, then try again.",
	unavailable: "The provider could not be reached, or is not set up correctly here. Try again later or sign in another way.",
}

const LINKING: Record<string, string> = {
	cancelled: "Linking was cancelled at the provider. Nothing has changed.",
	expired: "That took too long or was started in another browser. Please link it again.",
	taken: "That account is already linked to somebody else here. Nothing has changed.",
	inactive: SIGN_IN.inactive,
	rate_limited: "Too many attempts. Wait 15 minutes, then link it again.",
	unavailable: "The provider could not be reached, or is not set up correctly here. Nothing has changed.",
}

export function signInError(code: string): string {
	return Object.hasOwn(SIGN_IN, code) ? SIGN_IN[code] : "That sign-in did not complete. Try again or sign in another way."
}

export function linkError(code: string): string {
	return Object.hasOwn(LINKING, code) ? LINKING[code] : "That sign-in method could not be linked. Nothing has changed."
}
