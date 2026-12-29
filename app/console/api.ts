"use client"

/*
 * The console's only way of talking to the gateway.
 *
 * Two rules are enforced here rather than at each call site, because a call
 * site that forgets either one fails in a way that looks like a server bug:
 *
 *   1. Cookies are sent, so the browser's session authenticates the request.
 *   2. Every unsafe method carries the CSRF token as a *header*. The server
 *      deliberately does not accept the cookie copy as proof of itself.
 */

export const CSRF_COOKIE = "fb_csrf"
export const CSRF_HEADER = "x-csrf-token"

function readCookie(name: string): string {
	if (typeof document === "undefined") return ""
	const prefix = name + "="
	for (const part of document.cookie.split("; ")) {
		if (part.startsWith(prefix))
			return decodeURIComponent(part.slice(prefix.length))
	}
	return ""
}

export class ApiError extends Error {
	status: number
	code: string

	constructor(status: number, code: string, message: string) {
		super(message)
		this.name = "ApiError"
		this.status = status
		this.code = code
	}
}

type ErrorEnvelope = { error?: { message?: string; code?: string } }

async function request<T>(
	method: string,
	path: string,
	body?: unknown,
	signal?: AbortSignal,
): Promise<T> {
	const headers: Record<string, string> = {}
	if (body !== undefined) headers["content-type"] = "application/json"

	const unsafe = method !== "GET" && method !== "HEAD"
	if (unsafe) {
		const csrf = readCookie(CSRF_COOKIE)
		if (csrf) headers[CSRF_HEADER] = csrf
	}

	const response = await fetch(path, {
		method,
		headers,
		signal,
		redirect: "error",
		credentials: "same-origin",
		body: body === undefined ? undefined : JSON.stringify(body),
	})

	// The session ended somewhere else (password reset, sign-out in another
	// tab). Say so once; the layout sends the person to sign in again.
	if (response.status === 401 || (response.status === 403 && path.startsWith("/api/admin/")))
		window.dispatchEvent(new Event("console:recheck-session"))

	const text = await response.text()
	let parsed: unknown = null
	if (text.length > 0) {
		try {
			parsed = JSON.parse(text)
		} catch {
			parsed = null
		}
	}

	if (!response.ok) {
		const envelope = (parsed ?? {}) as ErrorEnvelope
		throw new ApiError(
			response.status,
			envelope.error?.code ?? "request_failed",
			// No message of ours means the host answered, not the gateway: a timeout
			// page for example, after which the change may still have been made.
			envelope.error?.message ??
				(response.status >= 500
					? `the server did not answer in time or had a problem (${response.status}). ${unsafe ? "Refresh to see whether the change was made." : "Try again in a moment."}`
					: "the request was refused"),
		)
	}

	return parsed as T
}

export const api = {
	get: function get<T>(path: string, signal?: AbortSignal): Promise<T> {
		return request<T>("GET", path, undefined, signal)
	},
	post: function post<T>(path: string, body?: unknown): Promise<T> {
		return request<T>("POST", path, body)
	},
	patch: function patch<T>(path: string, body?: unknown): Promise<T> {
		return request<T>("PATCH", path, body)
	},
	remove: function remove<T>(path: string): Promise<T> {
		return request<T>("DELETE", path)
	},
}

export type ConsoleUser = {
	id: string
	username: string
	displayName?: string
	role: string
	status?: string
	group?: string
	quota?: number
	usedQuota?: number
	quotaPerUnit?: number
}

/**
 * null means "signed out". A network error or a 5xx throws instead: treating
 * those as signed out used to bounce people to the sign-in page whenever the
 * connection hiccuped between two pages.
 */
export async function loadSession(): Promise<ConsoleUser | null> {
	const body = await api.get<{ user: ConsoleUser | null }>("/api/auth/session")
	return body.user ?? null
}

export async function signOut(): Promise<void> {
	// A failed request has neither cleared nor revoked the HttpOnly cookie.
	await api.post("/api/auth/logout")
}

export function messageOf(cause: unknown, fallback = "The request was refused."): string {
	const text = cause instanceof Error && cause.message ? cause.message : fallback
	// The same thing in Chrome, Firefox and Safari.
	if (text === "Failed to fetch" || text.startsWith("NetworkError") || text === "Load failed")
		return "The gateway could not be reached. Check your connection and try again."
	return text.charAt(0).toUpperCase() + text.slice(1)
}
