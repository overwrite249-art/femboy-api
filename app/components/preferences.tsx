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
	FALLBACKS_GLOBAL,
	PREFERENCE_OPTIONS,
	PREFERENCES_KEY,
	SLOW_KEY,
	chosenPreferences,
} from "../../lib/console/preferences.ts"
import type { PreferenceName, Preferences } from "../../lib/console/preferences.ts"

export { DEFAULT_PREFERENCES, PREFERENCE_OPTIONS, PREFERENCES_KEY }
export type { PreferenceName, Preferences }

/** The operator's defaults, with the built-in ones underneath. */
export function fallbacks(): Preferences & { theme: "system" | "light" | "dark" } {
	const given = typeof window === "undefined" ? undefined : (window as unknown as Record<string, { theme?: unknown } | undefined>)[FALLBACKS_GLOBAL]
	const theme = given?.theme === "light" || given?.theme === "dark" ? given.theme : "system"
	return { ...DEFAULT_PREFERENCES, ...chosenPreferences(given), theme }
}

// Only what this person picked is kept, so that a default the operator changes
// later still reaches everyone who never touched that setting.
let chosen: Partial<Preferences> = {}
let current: Preferences = DEFAULT_PREFERENCES
let loaded = false
const listeners = new Set<() => void>()

function combine(): void {
	const { theme: _theme, ...defaults } = fallbacks()
	current = { ...defaults, ...chosen }
}

function load(): Preferences {
	if (loaded || typeof window === "undefined") return current
	loaded = true
	try {
		chosen = chosenPreferences(JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? "{}"))
	} catch {
		chosen = {}
	}
	combine()
	return current
}

/** The same test the boot script runs; see lib/console/preferences.ts. */
function weakDevice(): boolean {
	const nav = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } }
	const memory = nav.deviceMemory ?? 8, cores = nav.hardwareConcurrency ?? 8
	try {
		if (sessionStorage.getItem(SLOW_KEY)) return true
	} catch {
		/* storage may be blocked */
	}
	return memory <= 2 || cores <= 2 || (memory <= 4 && cores <= 4) || Boolean(nav.connection?.saveData)
}

export function applyPreferences(prefs: Preferences): void {
	const root = document.documentElement
	for (const [name, value] of Object.entries(prefs)) root.dataset[name] = value
	root.dataset.lite = prefs.effects === "lite" || (prefs.effects === "auto" && weakDevice()) ? "on" : "off"
}

/**
 * Specs lie (a throttled laptop still reports eight cores), so "Automatic"
 * also measures: 45 frames once the page has settled. If the typical frame
 * takes longer than 30 ms, this tab switches to light effects.
 */
export function measureEffects(): () => void {
	const root = document.documentElement
	if (root.dataset.effects !== "auto" || root.dataset.lite === "on") return () => {}
	let frame = 0
	const timer = setTimeout(() => {
		const gaps: number[] = []
		let last = 0
		const step = (now: number) => {
			if (document.hidden) return
			if (last) gaps.push(now - last)
			last = now
			if (gaps.length < 45) {
				frame = requestAnimationFrame(step)
				return
			}
			gaps.sort((left, right) => left - right)
			if (gaps[22] > 30 && root.dataset.effects === "auto") {
				root.dataset.lite = "on"
				try {
					sessionStorage.setItem(SLOW_KEY, "1")
				} catch {
					/* measured again on the next page instead */
				}
			}
		}
		frame = requestAnimationFrame(step)
	}, 2500)
	return () => {
		clearTimeout(timer)
		cancelAnimationFrame(frame)
	}
}

export function setPreference<K extends PreferenceName>(name: K, value: Preferences[K]): void {
	load()
	chosen = { ...chosen, ...chosenPreferences({ [name]: value }) }
	combine()
	applyPreferences(current)
	try {
		localStorage.setItem(PREFERENCES_KEY, JSON.stringify(chosen))
	} catch {
		/* Private mode may block storage; the change still applies to this tab. */
	}
	for (const listener of listeners) listener()
}

export function resetPreferences(): void {
	chosen = {}
	combine()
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

