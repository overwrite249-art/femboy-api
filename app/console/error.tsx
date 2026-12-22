"use client"
import { useEffect } from "react"
import Link from "next/link"

import { Lost } from "../components/lost.tsx"

/** Same as the site-wide page, but the sidebar stays so people can move on. */
export default function PageError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
	useEffect(() => {
		console.error(error)
	}, [error])
	return (
		<Lost
			note="oops"
			title="Something slipped off the hanger."
			pose="loaf"
			inside
			actions={
				<>
					<button type="button" className="btn btn-primary" onClick={reset}>Try again</button>
					<Link className="btn" href="/console">Overview</Link>
				</>
			}
		>
			This page could not be shown. Trying again usually helps.
			{error.digest ? <> If it keeps happening, look for <code>{error.digest}</code> in the server log.</> : null}
		</Lost>
	)
}
