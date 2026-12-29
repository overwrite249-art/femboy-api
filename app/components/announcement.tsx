"use client"

/**
 * The operator's site-wide announcement (Console -> Site settings).
 * Text is rendered as text; the link was validated server-side to be https or
 * a same-site path. Dismissal is remembered per message, in this browser.
 */

import { useEffect, useState } from "react"
import { Info, Megaphone, PartyPopper, X } from "lucide-react"

export function AnnouncementBar({
	text,
	tone,
	linkUrl,
	linkLabel,
	dismissible,
}: {
	text: string
	tone: "info" | "warn" | "success"
	linkUrl: string
	linkLabel: string
	dismissible: boolean
}) {
	const storageKey = "femboy-announcement-dismissed"
	// The whole message: "starts at 14:00" edited to "18:00" is a new one.
	const fingerprint = text + "\n" + linkUrl
	const [hidden, setHidden] = useState(false)
	useEffect(() => {
		try {
			setHidden(dismissible && localStorage.getItem(storageKey) === fingerprint)
		} catch {
			/* storage may be blocked */
		}
	}, [dismissible, fingerprint])
	if (hidden) return null
	const Icon = tone === "warn" ? Megaphone : tone === "success" ? PartyPopper : Info
	const external = linkUrl.startsWith("https://")
	return (
		<div className="announcement" data-tone={tone} role="status">
			<Icon size={17} aria-hidden="true" />
			<p>
				{text}
				{linkUrl ? (
					<>
						{" "}
						<a
							href={linkUrl}
							{...(external ? { target: "_blank", rel: "noreferrer noopener" } : {})}
						>
							{linkLabel || "Learn more"}
						</a>
					</>
				) : null}
			</p>
			{dismissible ? (
				<button
					type="button"
					className="announcement-close"
					aria-label="Dismiss announcement"
					onClick={() => {
						setHidden(true)
						try {
							localStorage.setItem(storageKey, fingerprint)
						} catch {
							/* ignore */
						}
					}}
				>
					<X size={16} />
				</button>
			) : null}
		</div>
	)
}
