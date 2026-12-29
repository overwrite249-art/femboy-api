import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { ImageResponse } from "next/og"

import { CAT_SVG, hangerSvg, svgUri } from "../lib/site/share-art.ts"
import { publicSiteSettings } from "../lib/site/settings.ts"

/** The picture a chat app shows when somebody shares a link to this site. */
export const runtime = "nodejs"
export const revalidate = 3600
export const alt = "A knitted sweater and a golden key on a clothes rail, and a cat, with the headline of this gateway"
export const size = { width: 1200, height: 630 }
export const contentType = "image/png"

export default async function ShareImage() {
	const [site, font] = await Promise.all([
		publicSiteSettings(),
		readFile(join(process.cwd(), "public/fonts/young-serif-400-latin.woff")),
	])
	const name = site.branding.siteName
	const lines = [site.branding.heroLine1 || "one key in.", site.branding.heroLine2 || "every model out."]
	const fonts = [{ name: "Young Serif", data: font, weight: 400 as const, style: "normal" as const }]
	// The balloon letters are part of the picture, so it only suits a site that
	// goes by that name. Every other one gets the card further down.
	if (name.split(" ")[0]?.toLowerCase() === "femboy") {
		const art = await readFile(join(process.cwd(), "public/images/share.jpg"))
		// Up to the key; a longer headline is set smaller to end there too.
		const fontSize = Math.max(34, Math.min(76, Math.floor(1210 / Math.max(...lines.map((text) => text.length)))))
		return new ImageResponse(
			(
				<div style={{ width: "100%", height: "100%", display: "flex", background: "#ff5a78", color: "#2a2550", fontFamily: "Young Serif" }}>
					<img src={`data:image/jpeg;base64,${art.toString("base64")}`} width={1200} height={630} alt="" style={{ position: "absolute", top: 0, left: 0 }} />
					<div style={{ position: "absolute", top: 104, left: 60, width: 640, display: "flex", flexDirection: "column", fontSize, lineHeight: 1.06, letterSpacing: "-0.02em" }}>
						{lines.map((text, index) => <div key={index} style={{ display: "flex" }}>{text}</div>)}
					</div>
				</div>
			),
			{ ...size, fonts },
		)
	}
	const long = Math.max(...lines.map((text) => text.length)) > 20
	return new ImageResponse(
		(
			<div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", background: "#ff5a78", color: "#2a2550", fontFamily: "Young Serif", position: "relative" }}>
				<div style={{ position: "absolute", top: 118, left: 0, width: 1200, height: 14, background: "#2a2550", display: "flex" }} />
				<div style={{ display: "flex", alignItems: "center", gap: 20, padding: "34px 72px 0", height: 96 }}>
					<div style={{ width: 60, height: 60, borderRadius: 30, background: "#2a2550", display: "flex", alignItems: "center", justifyContent: "center" }}>
						<img src={svgUri(hangerSvg("#fffaf4"))} width={38} height={38} alt="" />
					</div>
					<div style={{ fontSize: 42, display: "flex", color: "#fffaf4" }}>{name.slice(0, 40)}</div>
				</div>
				<div style={{ display: "flex", flexDirection: "column", padding: "104px 72px 0", fontSize: long ? 64 : 92, lineHeight: 1.08, letterSpacing: "-0.02em", width: 900 }}>
					{lines.map((text) => <div key={text} style={{ display: "flex" }}>{text}</div>)}
				</div>
				<div style={{ position: "absolute", left: 72, bottom: 60, fontSize: 30, display: "flex", color: "#2a2550" }}>OpenAI · Anthropic · Gemini, one key</div>
				<div style={{ position: "absolute", right: -70, bottom: -190, width: 470, height: 470, borderRadius: 235, background: "#ffe3e9", display: "flex" }} />
				<img src={svgUri(CAT_SVG)} width={360} height={300} alt="" style={{ position: "absolute", right: 14, bottom: 36 }} />
			</div>
		),
		{ ...size, fonts },
	)
}
