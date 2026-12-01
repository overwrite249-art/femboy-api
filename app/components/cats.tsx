"use client"

/**
 * The cats.
 *
 * Small hand-drawn SVG cats that sit on tags, hop along clothes rails and nap
 * in corners, so the site feels lived in. Everything about them is
 * decorative: they are hidden from assistive technology, never take focus,
 * stay still for anyone who prefers reduced motion, and can be turned off or
 * calmed down in Console -> Settings -> Appearance (data-cats on <html>).
 *
 * Motion is pure CSS (app/cats.css). The only script is the click reaction,
 * which makes a cat jump and say something.
 */

import { useEffect, useRef, useState } from "react"
import type { CSSProperties, MouseEvent } from "react"

export type CatColor = "ginger" | "lavender" | "cream" | "tuxedo" | "grey" | "calico"
export type CatPose = "sit" | "leap" | "loaf"

const SOUNDS = ["mrrp!", "nya~", "prrr", "meow", "mew!", "mrow?", "purr…", ":3"]

function SitPose() {
	return (
		<g className="cat-pose cat-pose-sit">
			<path className="cat-tail cat-tail-outline" d="M25 60 C10 61 7 48 13 40" />
			<path className="cat-tail cat-tail-fur" d="M25 60 C10 61 7 48 13 40" />
			<path className="cat-fur" d="M22 61 C18 50 21 36 33 33 C45 31 50 43 50 61 Z" />
			<path className="cat-belly" d="M37 61 C36 53 38 46 43 43 C47 48 48 55 47 61 Z" />
			<path className="cat-line" d="M38 61 v-7 M45 61 v-7" />
			<g className="cat-head">
				<path className="cat-fur" d="M33 21 L34 8 L42 16 Z" />
				<path className="cat-fur" d="M47 16 L54 8 L55 21 Z" />
				<path className="cat-ear" d="M35 18 L35.5 12 L39.5 16 Z" />
				<path className="cat-ear" d="M50 15.5 L53.2 11.5 L53.4 18 Z" />
				<ellipse className="cat-fur" cx="44" cy="25" rx="12" ry="10.5" />
				<ellipse className="cat-patch" cx="38" cy="19.5" rx="5" ry="4" />
				<g className="cat-eyes">
					<circle className="cat-eye" cx="39.5" cy="24" r="1.7" />
					<circle className="cat-eye" cx="48.5" cy="24" r="1.7" />
				</g>
				<circle className="cat-blush" cx="36.6" cy="28" r="2" />
				<circle className="cat-blush" cx="51.4" cy="28" r="2" />
				<path className="cat-nose" d="M43 27.4 h2 l-1 1.3 Z" />
				<path className="cat-thin" d="M44 28.7 q-1.2 1.6 -2.6 .6 M44 28.7 q1.2 1.6 2.6 .6" />
				<path className="cat-thin cat-whisker" d="M33 27 h-5 M33 29 l-4.5 1.5 M55 27 h5 M55 29 l4.5 1.5" />
			</g>
		</g>
	)
}

function LeapPose() {
	return (
		<g className="cat-pose cat-pose-leap">
			<path className="cat-tail cat-tail-outline" d="M17 32 C9 27 7 20 10 13" />
			<path className="cat-tail cat-tail-fur" d="M17 32 C9 27 7 20 10 13" />
			<path className="cat-limb" d="M23 40 L13 49 M28 41 L20 51" />
			<path className="cat-limb" d="M52 39 L64 46 M48 41 L59 50" />
			<path className="cat-fur" d="M15 34 C17 26 30 24 42 26 C52 27 58 30 58 36 C56 42 44 44 32 43 C22 42 14 40 15 34 Z" />
			<path className="cat-belly" d="M30 42 C36 39 46 39 52 40 C47 43 38 44 30 42 Z" />
			<g className="cat-head">
				<path className="cat-fur" d="M53 19 L54 7 L61 15 Z" />
				<path className="cat-fur" d="M65 14 L71 6 L73 19 Z" />
				<ellipse className="cat-fur" cx="63" cy="25" rx="11" ry="9.5" />
				<ellipse className="cat-patch" cx="57.5" cy="19.5" rx="4.5" ry="3.5" />
				<path className="cat-thin cat-squint" d="M57.5 24.5 l2 -1.4 l-2 -1.4 M68.5 24.5 l-2 -1.4 l2 -1.4" />
				<path className="cat-nose" d="M62 27.2 h2 l-1 1.3 Z" />
				<path className="cat-thin" d="M60.5 29.5 q2.5 2.6 5 0" />
			</g>
		</g>
	)
}

function LoafPose() {
	return (
		<g className="cat-pose cat-pose-loaf">
			<path className="cat-tail cat-tail-outline" d="M20 61 C9 61 9 51 19 52 L34 53" />
			<path className="cat-tail cat-tail-fur" d="M20 61 C9 61 9 51 19 52 L34 53" />
			<path className="cat-fur" d="M14 61 C12 48 22 40 36 40 C50 40 58 48 56 61 Z" />
			<path className="cat-belly" d="M42 61 C42 56 46 52 51 52 C54 55 55 58 55 61 Z" />
			<g className="cat-head cat-head-loaf">
				<path className="cat-fur" d="M41 38 L42 27 L49 34 Z" />
				<path className="cat-fur" d="M54 33 L60 26 L61 38 Z" />
				<ellipse className="cat-fur" cx="51" cy="42" rx="11.5" ry="9.5" />
				<ellipse className="cat-patch" cx="45" cy="37" rx="4.5" ry="3.5" />
				<path className="cat-thin" d="M44.5 42 q2 1.8 4 0 M53.5 42 q2 1.8 4 0" />
				<circle className="cat-blush" cx="43.2" cy="45.5" r="1.8" />
				<circle className="cat-blush" cx="58.8" cy="45.5" r="1.8" />
				<path className="cat-nose" d="M50 45 h2 l-1 1.2 Z" />
			</g>
		</g>
	)
}

function CatSvg({ poses }: { poses: CatPose[] }) {
	return (
		<svg className="cat-svg" viewBox="0 0 80 64" aria-hidden="true" focusable="false">
			{poses.includes("sit") ? <SitPose /> : null}
			{poses.includes("leap") ? <LeapPose /> : null}
			{poses.includes("loaf") ? <LoafPose /> : null}
		</svg>
	)
}

/** Reacts to a click with a hop and a speech bubble. Returns props to spread. */
function useBoing() {
	const [said, setSaid] = useState("")
	const [boing, setBoing] = useState(false)
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
	useEffect(() => () => {
		if (timer.current) clearTimeout(timer.current)
	}, [])
	function onClick(event: MouseEvent) {
		// A cat sitting on a link or button should not trigger it.
		event.preventDefault()
		event.stopPropagation()
		setSaid(SOUNDS[Math.floor(Math.random() * SOUNDS.length)] ?? "mrrp!")
		setBoing(false)
		requestAnimationFrame(() => setBoing(true))
		if (timer.current) clearTimeout(timer.current)
		timer.current = setTimeout(() => {
			setBoing(false)
			setSaid("")
		}, 1400)
	}
	return { said, boing, onClick }
}

/** A cat that stays put: sitting, napping, or frozen mid-leap. */
export function Cat({
	pose = "sit",
	color = "ginger",
	className = "",
	style,
	sleepy = false,
}: {
	pose?: CatPose
	color?: CatColor
	className?: string
	style?: CSSProperties
	/** Show floating z's (only meaningful for a loaf). */
	sleepy?: boolean
}) {
	const { said, boing, onClick } = useBoing()
	return (
		<span
			className={`cat cat-static cat-${pose} ${boing ? "cat-boing" : ""} ${className}`}
			data-cat={color}
			style={style}
			aria-hidden="true"
			onClick={onClick}
		>
			<CatSvg poses={[pose]} />
			{sleepy || pose === "loaf" ? (
				<span className="cat-zzz">
					<i>z</i>
					<i>z</i>
					<i>Z</i>
				</span>
			) : null}
			{said ? <span className="cat-says">{said}</span> : null}
		</span>
	)
}

/**
 * A cat that hops between evenly spaced spots along its container, turns
 * round at the end and hops back. Routes are defined in app/cats.css; the
 * container must be position: relative.
 */
export function CatRoute({
	route,
	color = "lavender",
	className = "",
	delay = 0,
}: {
	route: "rail" | "cards" | "buttons"
	color?: CatColor
	className?: string
	/** Seconds to offset the loop, so two cats on a page are out of step. */
	delay?: number
}) {
	const { said, boing, onClick } = useBoing()
	return (
		<span
			className={`cat-route cat-route-${route} ${className}`}
			style={{ ["--cat-delay" as string]: `-${delay}s` }}
			aria-hidden="true"
		>
			<span className="cat-track">
				<span className="cat-hop">
					<span className="cat-flip">
						<span
							className={`cat cat-moving ${boing ? "cat-boing" : ""}`}
							data-cat={color}
							onClick={onClick}
						>
							<CatSvg poses={["sit", "leap"]} />
							{said ? <span className="cat-says">{said}</span> : null}
						</span>
					</span>
				</span>
			</span>
		</span>
	)
}

/** A cat peeking over an edge: pops up, looks around, ducks back down. */
export function PeekingCat({ color = "tuxedo", className = "" }: { color?: CatColor; className?: string }) {
	const { said, boing, onClick } = useBoing()
	return (
		<span className={`cat-peek ${className}`} aria-hidden="true">
			<span className={`cat cat-sit cat-peeker ${boing ? "cat-boing" : ""}`} data-cat={color} onClick={onClick}>
				<CatSvg poses={["sit"]} />
				{said ? <span className="cat-says">{said}</span> : null}
			</span>
		</span>
	)
}
