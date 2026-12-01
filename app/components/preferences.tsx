"use client"

/**
 * Browser-local display preferences.
 *
 * Everything here is cosmetic and stored in localStorage under one key. Each
 * value is applied as a data attribute on <html> (data-accent, data-density,
 * ...), and the CSS in app/preferences.css does the rest, so no component has
 * to know about them. The same whitelist is applied before hydration by the
 * inline script in app/layout.tsx, which keeps the first paint flicker-free.
 *
 * Never put credentials here: localStorage is readable by any script on the
 * origin.
 */

import { useSyncExternalStore } from "react"

import {
	DEFAULT_PREFERENCES,
	PREFERENCE_OPTIONS,
	PREFERENCES_KEY,
} from "../../lib/console/preferences.ts"
import type { PreferenceName, Preferences } from "../../lib/console/preferences.ts"

export { DEFAULT_PREFERENCES, PREFERENCE_OPTIONS, PREFERENCES_KEY }
export type { PreferenceName, Preferences }

function sanitize(input: unknown): Preferences {
	const out: Preferences = { ...DEFAULT_PREFERENCES }
	if (!input || typeof input !== "object") return out
	for (const name of Object.keys(PREFERENCE_OPTIONS) as PreferenceName[]) {
		const value = (input as Record<string, unknown>)[name]
		const allowed = PREFERENCE_OPTIONS[name].map(([key]) => key) as readonly string[]
		if (typeof value === "string" && allowed.includes(value)) {
			;(out as Record<string, string>)[name] = value
		}
	}
	return out
}

let current: Preferences = DEFAULT_PREFERENCES
let loaded = false
const listeners = new Set<() => void>()

function load(): Preferences {
	if (loaded || typeof window === "undefined") return current
	loaded = true
	try {
		current = sanitize(JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? "{}"))
	} catch {
		current = { ...DEFAULT_PREFERENCES }
	}
	return current
}

export function applyPreferences(prefs: Preferences): void {
	const root = document.documentElement
	for (const [name, value] of Object.entries(prefs)) root.dataset[name] = value
}

export function setPreference<K extends PreferenceName>(name: K, value: Preferences[K]): void {
	current = sanitize({ ...load(), [name]: value })
	applyPreferences(current)
	try {
		localStorage.setItem(PREFERENCES_KEY, JSON.stringify(current))
	} catch {
		/* Private mode may block storage; the change still applies to this tab. */
	}
	for (const listener of listeners) listener()
}

export function resetPreferences(): void {
	current = { ...DEFAULT_PREFERENCES }
	applyPreferences(current)
	try {
		localStorage.removeItem(PREFERENCES_KEY)
	} catch {
		/* ignore */
	}
	for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

export function usePreferences(): Preferences {
	return useSyncExternalStore(subscribe, load, () => DEFAULT_PREFERENCES)
}

/** Reads one preference outside React (formatters). Safe during SSR. */
export function preference<K extends PreferenceName>(name: K): Preferences[K] {
	if (typeof document === "undefined") return DEFAULT_PREFERENCES[name]
	const value = document.documentElement.dataset[name]
	const allowed = PREFERENCE_OPTIONS[name].map(([key]) => key) as readonly string[]
	return (value && allowed.includes(value) ? value : DEFAULT_PREFERENCES[name]) as Preferences[K]
}

