/**
 * Drawings for places CSS cannot reach: link previews and home-screen icons
 * are rendered to a picture on the server. Same cat and hanger as the site,
 * with the colours written in.
 */

const INK = "#2a2550"

export function svgUri(svg: string): string {
	return "data:image/svg+xml;base64," + Buffer.from(svg, "utf8").toString("base64")
}

const line = (d: string, width: number, color = INK) =>
	`<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`
const fur = (d: string, fill = "#ffab57") =>
	`<path d="${d}" fill="${fill}" stroke="${INK}" stroke-width="3.2" stroke-linejoin="round"/>`

/** The sitting ginger cat, 120 by 100. */
const TAIL = "M76 88C92 91 101 83 98.6 72.4C97.2 66 101.4 61.4 106.6 62.8"
export const CAT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 100">${[
	line(TAIL, 13),
	line(TAIL, 6.4, "#ffab57"),
	line("M99.4 67.4C100.4 63.6 103.4 62 106.6 62.8", 6.4, "#e07f2c"),
	fur("M46.4 60C38.6 68 35.2 80 36.4 90C36.8 93.4 39.4 95.4 43 95.4H77C80.6 95.4 83.2 93.4 83.6 90C84.8 80 81.4 68 73.6 60Z"),
	`<path d="M60 66.4C68 66.4 72 73.6 72 81.4C72 88.6 67.4 93.8 60 93.8C52.6 93.8 48 88.6 48 81.4C48 73.6 52 66.4 60 66.4Z" fill="#fff0dc"/>`,
	line("M38.6 77.2L44 78.6M37.6 84L42.8 84.6M81.4 77.2L76 78.6M82.4 84L77.2 84.6", 2.8, "#e07f2c"),
	fur("M46.6 95.4C44.2 95.4 43 93.8 43 91.6C43 88.4 45.8 86.4 49.6 86.4C53.6 86.4 56.6 88.4 56.6 91.6C56.6 93.8 55.4 95.4 53 95.4Z"),
	fur("M67 95.4C64.6 95.4 63.4 93.8 63.4 91.6C63.4 88.4 66.2 86.4 70.2 86.4C74 86.4 77 88.4 77 91.6C77 93.8 75.8 95.4 73.4 95.4Z"),
	line("M46.6 63.4Q60 71.4 73.4 63.4", 7.4),
	line("M46.6 63.4Q60 71.4 73.4 63.4", 3.6, "#e0245e"),
	`<circle cx="60" cy="70.2" r="3.3" fill="#ffd36b" stroke="${INK}" stroke-width="1.8"/>`,
	fur("M33 45C33 38.4 34 33.4 36.2 29.4L36.9 13.6C37 10.4 40.4 9.1 42.6 11.4L51.6 20.6C57 19.2 63 19.2 68.4 20.6L77.4 11.4C79.6 9.1 83 10.4 83.1 13.6L83.8 29.4C86 33.4 87 38.4 87 45C87 57.6 75.4 64 60 64C44.6 64 33 57.6 33 45Z"),
	`<path d="M41.2 24.8L41.5 17C41.5 16.2 42.4 15.9 42.9 16.4L48.2 21.7C45.6 22.5 43.2 23.5 41.2 24.8ZM78.8 24.8L78.5 17C78.5 16.2 77.6 15.9 77.1 16.4L71.8 21.7C74.4 22.5 76.8 23.5 78.8 24.8Z" fill="#ffa3b5"/>`,
	`<path d="M60 40.5C64.4 43.4 73.4 48.4 73.4 54C73.4 59.6 67.2 62.2 60 62.2C52.8 62.2 46.6 59.6 46.6 54C46.6 48.4 55.6 43.4 60 40.5Z" fill="#fff0dc"/>`,
	line("M60 22.4V29.6M53.2 23.6L54.6 29M66.8 23.6L65.4 29", 2.8, "#e07f2c"),
	`<ellipse cx="48.4" cy="43.6" rx="3.5" ry="4.5" fill="${INK}"/><ellipse cx="71.6" cy="43.6" rx="3.5" ry="4.5" fill="${INK}"/>`,
	`<circle cx="49.7" cy="41.8" r="1.35" fill="#fff"/><circle cx="72.9" cy="41.8" r="1.35" fill="#fff"/>`,
	`<ellipse cx="42.2" cy="51.6" rx="3.9" ry="2.5" fill="#ff7f98" opacity=".5"/><ellipse cx="77.8" cy="51.6" rx="3.9" ry="2.5" fill="#ff7f98" opacity=".5"/>`,
	`<path d="M57.8 49.2Q60 48.3 62.2 49.2Q61.6 51.8 60 52.1Q58.4 51.8 57.8 49.2Z" fill="${INK}"/>`,
	line("M54.6 53.6Q57.6 57 60 53.2Q62.4 57 65.4 53.6", 1.9),
].join("")}</svg>`

/** The hanger mark, 32 by 32, in any colour. */
export const hangerSvg = (color: string) =>
	`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${line("M12.6 8.7A3.4 3.4 0 1 1 17.3 11.8C16.4 12.2 16 12.8 16 13.7M16 13.7C12.6 15.9 8.8 18.5 5.3 21C3.8 22.1 4.5 24.2 6.3 24.2H25.700C27.5 24.2 28.2 22.1 26.7 21C23.2 18.5 19.4 15.9 16 13.7Z", 2.4, color)}</svg>`
