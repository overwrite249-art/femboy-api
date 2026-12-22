import Link from "next/link"

import { Lost } from "./components/lost.tsx"

export const metadata = { title: "Page not found" }

export default function NotFound() {
	return (
		<Lost
			note="404"
			title="This hanger is empty."
			actions={
				<>
					<Link className="btn btn-primary" href="/">Back to home</Link>
					<Link className="btn" href="/console">Open console</Link>
				</>
			}
		>
			There is no page at this address. It may have moved, or the link has a typo.
		</Lost>
	)
}
