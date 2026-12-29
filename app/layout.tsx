import type { ReactNode } from "react"
import localFont from "next/font/local"

import "./globals.css"
import "./cozy.css"
import "./cats.css"
import "./preferences.css"
import "./depth.css"
import { config } from "../lib/config/env.ts"
import { preferencesBootScript } from "../lib/console/preferences.ts"
import { publicSiteSettings } from "../lib/site/settings.ts"
import { AnnouncementBar } from "./components/announcement.tsx"
import { InterfaceProvider } from "./components/interface.tsx"

/**
 * Every family is SIL OFL 1.1 and self-hosted, so the browser makes no
 * third-party font request. Nunito carries body copy and the console UI,
 * Young Serif sets display type, Caveat is reserved for short handwritten
 * notes, and IBM Plex Mono stays on anything a reader would copy.
 */
const sans = localFont({
	src: "../public/fonts/nunito-var-latin.woff2",
	weight: "300 900",
	style: "normal",
	display: "swap",
	variable: "--font-gateway-sans",
	fallback: ["ui-rounded", "Helvetica Neue", "Arial", "sans-serif"],
})
const display = localFont({
	src: "../public/fonts/young-serif-400-latin.woff2",
	weight: "400",
	display: "swap",
	variable: "--font-gateway-display",
	fallback: ["Georgia", "Times New Roman", "serif"],
})
const hand = localFont({
	src: "../public/fonts/caveat-600-latin.woff2",
	weight: "600",
	display: "swap",
	// Accents, not reading text: let the page and the headline font go first.
	preload: false,
	variable: "--font-gateway-hand",
	fallback: ["Segoe Print", "Bradley Hand", "cursive"],
})
const mono = localFont({
	src: "../public/fonts/ibm-plex-mono-400-latin.woff2",
	weight: "400",
	display: "swap",
	preload: false,
	variable: "--font-gateway-mono",
	fallback: ["Consolas", "monospace"],
})

// Site settings (name, announcement, defaults) are read per request.
export const dynamic = "force-dynamic"

export async function generateMetadata() {
	const site = await publicSiteSettings()
	const base = config.publicBaseUrl
	return {
		// Link previews need a full address for their picture.
		...(URL.canParse(base) ? { metadataBase: new URL(base) } : {}),
		title: { default: site.branding.siteName, template: `%s · ${site.branding.siteName}` },
		description: site.branding.tagline ||
			"A self-hosted AI gateway that speaks OpenAI, Anthropic and Gemini over one key.",
		// Title, text and picture of a link preview follow from the page itself.
		openGraph: { siteName: site.branding.siteName, type: "website" as const },
	}
}

export const viewport = {
	themeColor: "#ff5a78",
}

export default async function RootLayout(props: { children: ReactNode }) {
	const site = await publicSiteSettings()
	return (
		<html
			lang="en"
			data-scroll-behavior="smooth"
			className={`${sans.variable} ${display.variable} ${hand.variable} ${mono.variable}`}
			suppressHydrationWarning
		>
			<head>
				<script
					dangerouslySetInnerHTML={{
						__html: preferencesBootScript(site.defaults),
					}}
				/>
			</head>
			<body>
				<InterfaceProvider siteName={site.branding.siteName}>
					{site.announcement ? <AnnouncementBar {...site.announcement} /> : null}
					{props.children}
				</InterfaceProvider>
			</body>
		</html>
	)
}
