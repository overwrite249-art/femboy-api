/**
 * Small ink-and-fill illustrations for empty states, drawn with the same
 * 3.4px outline and the same palette as the cats. Inline SVG, so an empty
 * page needs no image request and the drawings follow the theme.
 */

export type SpotName = "hanger" | "key" | "box" | "jar" | "scroll" | "chart" | "chat"

const INK = { stroke: "#2a2550", strokeWidth: 3.4, strokeLinecap: "round", strokeLinejoin: "round" } as const
const THIN = { ...INK, strokeWidth: 2.4, fill: "none" } as const
const SOFT = { ...INK, strokeWidth: 2.6, stroke: "#2a2550", strokeOpacity: 0.28, fill: "none" } as const

function Drawing({ name }: { name: SpotName }) {
	switch (name) {
		case "hanger":
			return (
				<>
					<path {...INK} strokeWidth={7} d="M14 26H146" />
					<path {...INK} fill="none" d="M74 33C71.6 26 76 19.6 82 20.4C88.6 21.4 90 30 84.4 33.4C81.4 35.2 80 37 80 41" />
					<path {...INK} fill="#ffcf9a" d="M80 41L127 74C132.6 78 130 86 123.4 86H36.6C30 86 27.4 78 33 74Z" />
					<path {...INK} fill="#ffe3e9" d="M80 52L112 75.4H48Z" />
					<path {...THIN} d="M112 86V93" />
					<path {...INK} fill="#fffaf6" d="M104 95.4L112 90L120 95.4V112C120 113.6 119 114.6 117.4 114.6H106.6C105 114.6 104 113.6 104 112Z" />
					<circle cx="112" cy="97.4" r="2" fill="#2a2550" />
					<path {...SOFT} d="M108.6 104.6H115.4M108.6 109H113" />
				</>
			)
		case "key":
			return (
				<>
					<path {...INK} fill="#ffd36b" d="M59 34C73 34 84.4 45 84.6 58.6L130 58.6C132.6 58.6 134.6 60.6 134.6 63.2V70C134.6 72.6 132.6 74.4 130.2 74.4H127V80.6C127 83 125.4 84.6 123 84.6H118C115.6 84.6 114 83 114 80.6V74.4H107V78.4C107 80.8 105.4 82.4 103 82.4H99.4C97 82.4 95.4 80.8 95.4 78.4V74.4H81.6C77.4 83.4 68.8 89 59 89C44 89 32 76.6 32 61.4C32 46.4 44 34 59 34Z" />
					<circle {...INK} fill="#ffe3e9" cx="56" cy="61.4" r="10.4" />
					<path {...THIN} stroke="#fff6dd" d="M42 53C44 48.4 47.6 45.4 52 44" />
					<path {...THIN} d="M49 53C38 40 34 28 22 24" />
					<path {...INK} fill="#e0245e" d="M22 24C19 16 27.4 10.6 32 16C38 12 44 18.6 40 24.4C36 30.6 27.6 33.4 22 24Z" transform="rotate(-24 28 22)" />
					<path {...SOFT} d="M96 100H142M108 108H130" />
				</>
			)
		case "box":
			return (
				<>
					<path {...INK} fill="#f3b98a" d="M34 56H126V102C126 104.8 124.4 106.6 121.6 106.6H38.4C35.6 106.6 34 104.8 34 102Z" />
					<path {...INK} fill="#ffd9ae" d="M34 56L46 40H114L126 56Z" />
					<path {...INK} fill="#e59f68" d="M34 56L18 66L25 77.4L46 64M126 56L142 66L135 77.4L114 64" />
					<path {...INK} fill="#fffaf6" d="M70 56H90V72L85 68.6L80 72L75 68.6L70 72Z" />
					<path {...THIN} d="M108 92H117M108 97.6H113.6" />
					<path {...THIN} d="M62 26C62 19.4 72 18.8 72 25.4C72 29.6 67.4 29.6 67.4 33.4M67.4 38V38.2" />
					<path {...SOFT} d="M92 28L98 22M104 32L112 28" />
				</>
			)
		case "jar":
			return (
				<>
					<path {...INK} fill="#f2ecff" d="M52 36H108C117 44 122 54 122 66V96C122 104.6 116 109.6 108 109.6H52C44 109.6 38 104.6 38 96V66C38 54 43 44 52 36Z" />
					<path {...INK} fill="#c9b6f2" d="M50 22H110C112.4 22 114 23.6 114 26V32C114 34.4 112.4 36 110 36H50C47.6 36 46 34.4 46 32V26C46 23.6 47.6 22 50 22Z" />
					<g {...INK} strokeWidth={3} fill="#ffd36b">
						<ellipse cx="60" cy="98" rx="12.6" ry="5.8" />
						<ellipse cx="88" cy="99.4" rx="12.6" ry="5.8" />
						<ellipse cx="74" cy="91" rx="12.6" ry="5.8" />
						<ellipse cx="101" cy="91.6" rx="12.6" ry="5.8" />
						<ellipse cx="88" cy="83" rx="12.6" ry="5.8" />
					</g>
					<path fill="#e0245e" stroke="#2a2550" strokeWidth="2.6" d="M80 71C73.6 66.6 70 63 70 58.8C70 55.8 72.2 53.8 75 53.8C77.2 53.8 79 55 80 57C81 55 82.8 53.8 85 53.8C87.8 53.8 90 55.8 90 58.8C90 63 86.4 66.6 80 71Z" />
					<path {...THIN} stroke="#fff" strokeWidth="4" d="M47 66C47.6 59 50 53.6 54 49" />
				</>
			)
		case "scroll":
			return (
				<>
					<path {...INK} fill="#fffaf6" d="M44 24H112C119 24 123 29 123 35V94H54V36C54 29 50 24 44 24Z" />
					<path {...INK} fill="#ffd3dd" d="M44 24C37.6 24 33.6 28.8 33.6 35V42H54V35C54 28.8 50.4 24 44 24Z" />
					<path {...INK} fill="#ffd3dd" d="M46 94H131C131 102 126.6 107.6 119.6 107.6H57.6C50.6 107.6 46 102 46 94Z" />
					<path {...SOFT} strokeOpacity={0.4} d="M66 42H108M66 53H98M66 64H110M66 75H90" />
					<path {...INK} fill="#e0245e" d="M104 70L107.4 76.4L114.4 77.6L109.4 82.6L110.4 89.6L104 86.6L97.6 89.6L98.6 82.6L93.6 77.6L100.6 76.4Z" />
				</>
			)
		case "chart":
			return (
				<>
					<path {...INK} fill="#fffaf6" d="M34 20H126C130 20 133 23 133 27V87C133 91 130 94 126 94H34C30 94 27 91 27 87V27C27 23 30 20 34 20Z" />
					<path {...INK} fill="#ffb3c4" d="M43 66H56V82H43Z" />
					<path {...INK} fill="#c4de85" d="M64 54H77V82H64Z" />
					<path {...INK} fill="#c9b6f2" d="M85 60H98V82H85Z" />
					<path {...INK} fill="#ff5a78" d="M106 40H119V82H106Z" />
					<path {...THIN} d="M43 46L62 38L84 44L110 29" />
					<path {...INK} d="M80 94V104M62 108H98" fill="none" />
				</>
			)
		case "chat":
			return (
				<>
					<path {...INK} fill="#fffaf6" d="M34 22H104C111 22 116 27 116 34V62C116 69 111 74 104 74H64L48 88V74H34C27 74 22 69 22 62V34C22 27 27 22 34 22Z" />
					<path {...SOFT} strokeOpacity={0.4} d="M38 40H98M38 52H78" />
					<path {...INK} fill="#c9b6f2" d="M94 62H128C134 62 138 66 138 72V90C138 96 134 100 128 100H122V110L108 100H94C88 100 84 96 84 90V72C84 66 88 62 94 62Z" />
					<circle cx="99" cy="81" r="3.4" fill="#2a2550" />
					<circle cx="111" cy="81" r="3.4" fill="#2a2550" />
					<circle cx="123" cy="81" r="3.4" fill="#2a2550" />
				</>
			)
	}
}

export function Spot({ name, className = "" }: { name: SpotName; className?: string }) {
	return (
		<svg className={"spot " + className} viewBox="0 0 160 120" aria-hidden="true" focusable="false">
			<Drawing name={name} />
		</svg>
	)
}
