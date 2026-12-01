/**
 * Display preference options shared by the client store
 * (app/components/preferences.tsx) and the pre-hydration script in
 * app/layout.tsx. Deliberately not a client module, so the server layout can
 * read the boot script as a plain string.
 */

export const PREFERENCES_KEY = "femboy-ui-prefs"

export const PREFERENCE_OPTIONS = {
	accent: [
		["berry", "Berry"],
		["lavender", "Lavender"],
		["mint", "Mint"],
		["peach", "Peach"],
		["sky", "Sky"],
		["plum", "Plum"],
		["mono", "Graphite"],
	],
	density: [
		["comfortable", "Comfortable"],
		["compact", "Compact"],
	],
	text: [
		["small", "Small"],
		["medium", "Default"],
		["large", "Large"],
		["xlarge", "Extra large"],
	],
	corners: [
		["round", "Round"],
		["soft", "Soft"],
		["square", "Square"],
	],
	motion: [
		["full", "Full"],
		["reduced", "Reduced"],
	],
	cats: [
		["lively", "Lively"],
		["calm", "Sitting still"],
		["off", "No cats"],
	],
	numbers: [
		["full", "1,234,567"],
		["compact", "1.2M"],
	],
	dates: [
		["local", "Local time"],
		["utc", "UTC"],
		["relative", "Relative (5m ago)"],
	],
	stitching: [
		["on", "Stitched"],
		["off", "Plain"],
	],
} as const

export type PreferenceName = keyof typeof PREFERENCE_OPTIONS
export type Preferences = { [K in PreferenceName]: (typeof PREFERENCE_OPTIONS)[K][number][0] }

export const DEFAULT_PREFERENCES: Preferences = {
	accent: "berry",
	density: "comfortable",
	text: "medium",
	corners: "round",
	motion: "full",
	cats: "lively",
	numbers: "full",
	dates: "local",
	stitching: "on",
}

/**
 * The pre-hydration script body. Kept next to the whitelist so the two cannot
 * drift: it only ever copies values that match the allowed options, and falls
 * back to the defaults otherwise.
 */
export const PREFERENCES_BOOT_SCRIPT = `try{var p=JSON.parse(localStorage.getItem('${PREFERENCES_KEY}')||'{}')}catch(e){p={}}var a=${JSON.stringify(
	Object.fromEntries(Object.entries(PREFERENCE_OPTIONS).map(([name, options]) => [name, options.map(([key]) => key)])),
)},f=${JSON.stringify(DEFAULT_PREFERENCES)},d=document.documentElement.dataset;for(var k in a){d[k]=p&&a[k].indexOf(p[k])>=0?p[k]:f[k]}`

/**
 * Boot script with operator defaults (Site settings) for visitors who have
 * not chosen their own. Values are whitelisted enums; "<" is escaped anyway so
 * nothing can close the inline <script>.
 */
export function preferencesBootScript(defaults: { theme?: string; accent?: string; cats?: string } = {}): string {
	const themes = ["system", "light", "dark"]
	const theme = themes.includes(defaults.theme ?? "") ? defaults.theme : "system"
	const fallback: Record<string, string> = { ...DEFAULT_PREFERENCES }
	for (const name of ["accent", "cats"] as const) {
		const value = defaults[name]
		const allowed = PREFERENCE_OPTIONS[name].map(([key]) => key) as readonly string[]
		if (value && allowed.includes(value)) fallback[name] = value
	}
	const allowed = Object.fromEntries(
		Object.entries(PREFERENCE_OPTIONS).map(([name, options]) => [name, options.map(([key]) => key)]),
	)
	const json = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c")
	return (
		`try{var t=localStorage.getItem('femboy-ui-theme')}catch(e){t=null}` +
		`document.documentElement.dataset.theme=t==='light'||t==='dark'||t==='system'?t:${json(theme)};` +
		`try{var p=JSON.parse(localStorage.getItem('${PREFERENCES_KEY}')||'{}')}catch(e){p={}}` +
		`var a=${json(allowed)},f=${json(fallback)},d=document.documentElement.dataset;` +
		`for(var k in a){d[k]=p&&a[k].indexOf(p[k])>=0?p[k]:f[k]}`
	)
}
