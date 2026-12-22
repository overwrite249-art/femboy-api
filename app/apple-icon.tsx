import { ImageResponse } from "next/og"

import { hangerSvg, svgUri } from "../lib/site/share-art.ts"

/** Home-screen icon. Phones round the corners themselves and need a bitmap. */
export const size = { width: 180, height: 180 }
export const contentType = "image/png"

export default function AppleIcon() {
	return new ImageResponse(
		(
			<div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: "#ff5a78" }}>
				<img src={svgUri(hangerSvg("#fffaf4"))} width={132} height={132} alt="" />
			</div>
		),
		size,
	)
}
