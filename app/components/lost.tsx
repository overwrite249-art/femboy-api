import type { ReactNode } from "react"

import { Cat } from "./cats.tsx"
import type { CatPose } from "./cats.tsx"
import { HangerMark } from "./interface.tsx"

/** A bare rail with one empty hanger: nothing here, and that is all right. */
export function Lost({ note, title, children, actions, pose = "sit", inside = false }: {
	note: string
	title: string
	children: ReactNode
	actions: ReactNode
	pose?: CatPose
	/** Set where the page already has a main landmark around this. */
	inside?: boolean
}) {
	const Root = inside ? "div" : "main"
	return (
		<Root className={inside ? "lost lost-inside" : "lost"}>
			<div className="lost-rail" aria-hidden="true">
				<span className="lost-hanger"><HangerMark size={150} /></span>
				<Cat pose={pose} color="ginger" />
			</div>
			<p className="lost-note">{note}</p>
			<h1>{title}</h1>
			<p className="lost-text">{children}</p>
			<div className="lost-actions">{actions}</div>
		</Root>
	)
}
