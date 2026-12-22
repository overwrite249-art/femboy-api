"use client"

/**
 * Last resort: the root layout itself failed, so neither the stylesheet nor
 * the fonts can be relied on. Everything this page needs is written in it.
 */
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
	return (
		<html lang="en">
			<body style={{ margin: 0, minHeight: "100vh", display: "grid", placeItems: "center", background: "#fff0f3", color: "#2a2550", fontFamily: "ui-rounded, system-ui, sans-serif", textAlign: "center" }}>
				<main style={{ padding: 24, maxWidth: 440 }}>
					<h1 style={{ fontFamily: "Georgia, serif", fontWeight: 400, fontSize: 34, margin: "0 0 12px" }}>The site could not load.</h1>
					<p style={{ fontSize: 17, lineHeight: 1.5, margin: "0 0 24px" }}>The database may be waking up. Give it a few seconds, then try again.</p>
					<button type="button" onClick={reset} style={{ font: "inherit", fontWeight: 700, padding: "12px 26px", border: 0, borderRadius: 999, background: "#c41a52", color: "#fff", cursor: "pointer" }}>Try again</button>
				</main>
			</body>
		</html>
	)
}
