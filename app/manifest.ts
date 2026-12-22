import type { MetadataRoute } from "next"

import { publicSiteSettings } from "../lib/site/settings.ts"

/** Lets people add the console to a home screen and open it like an app. */
export default async function manifest(): Promise<MetadataRoute.Manifest> {
	const site = await publicSiteSettings()
	return {
		name: site.branding.siteName,
		short_name: site.branding.siteName.slice(0, 12).trim(),
		description: site.branding.tagline || "Channels, keys, balances and usage in one place.",
		start_url: "/console",
		scope: "/",
		display: "standalone",
		background_color: "#fff0f3",
		theme_color: "#ff5a78",
		icons: [
			{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" },
			{ src: "/apple-icon", sizes: "180x180", type: "image/png" },
		],
	}
}
