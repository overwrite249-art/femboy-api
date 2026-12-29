"use client"

/**
 * The cats.
 *
 * Hand-drawn SVG cats that sit on tags, hop along clothes rails and nap in
 * corners, so the site feels lived in. Everything about them is decorative:
 * they are hidden from assistive technology, never take focus, and can be
 * calmed or turned off in Console -> Settings -> Appearance.
 *
 * How they move, and why it is cheap: nothing loops. One shared timer
 * (cat-life.ts) wakes every few seconds, picks a cat that is on screen and
 * plays one short gesture. Between gestures a page full of cats costs no
 * frames at all, and on light effects, reduced motion or a hidden tab the
 * timer never starts.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import type { CSSProperties, MouseEvent, ReactNode } from "react"

import { catsMayMove, enlistCat } from "./cat-life.ts"
import { usePet } from "./depth.tsx"

export type CatColor = "ginger" | "lavender" | "cream" | "tuxedo" | "grey" | "calico"
export type CatPose = "sit" | "leap" | "loaf" | "peek"

const SOUNDS = ["mrrp!", "nya~", "prrr", "meow", "mew!", "mrow?", "purr…", ":3"]

/** What a coat has drawn on it. Colours themselves live in cats.css. */
const COATS: Record<CatColor, { stripes?: boolean; patches?: boolean; mask?: boolean; points?: boolean }> = {
	ginger: { stripes: true, mask: true },
	grey: { stripes: true },
	lavender: { mask: true },
	cream: { points: true },
	tuxedo: { mask: true },
	calico: { patches: true },
}

/* ------------------------------------------------------------------- parts */

const HEAD =
	"M33 45C33 38.4 34 33.4 36.2 29.4L36.9 13.6C37 10.4 40.4 9.1 42.6 11.4L51.6 20.6C57 19.2 63 19.2 68.4 20.6L77.4 11.4C79.6 9.1 83 10.4 83.1 13.6L83.8 29.4C86 33.4 87 38.4 87 45C87 57.6 75.4 64 60 64C44.6 64 33 57.6 33 45Z"

type Face = "open" | "asleep" | "happy"

/** One head for every pose, so a cat keeps its face when it changes shape. */
function Head({ coat, face, transform }: { coat: CatColor; face: Face; transform?: string }) {
	const marks = COATS[coat]
	return (
		<g transform={transform}>
			<g className="cat-head">
				<path className="cat-fur" d={HEAD} />
				{marks.patches ? (
					<>
						<path className="cat-patch" d="M34.6 38.4C35 34.8 35.5 32 37.6 29.2L38.3 14C38.4 12 40.4 11.2 41.7 12.5L51.4 22.2C54 27 53 35 47 38.6C42.6 41 37.6 40.6 34.6 38.4Z" />
						<path className="cat-patch-2" d="M70.6 21.7L78.3 12.5C79.6 11.2 81.6 12 81.7 14L82.4 28.6C79.6 32.6 73 31 70.6 21.7Z" />
					</>
				) : null}
				{marks.points ? (
					<>
						<path className="cat-patch" d="M38 27.6L38.4 14C38.5 12.2 40.4 11.4 41.7 12.7L50 21.4C45.4 22.6 41 24.8 38 27.6Z" />
						<path className="cat-patch" d="M82 27.6L81.6 14C81.5 12.2 79.6 11.4 78.3 12.7L70 21.4C74.6 22.6 79 24.8 82 27.6Z" />
					</>
				) : null}
				<path className="cat-ear cat-ear-left" d="M41.2 24.8L41.5 17C41.5 16.2 42.4 15.9 42.9 16.4L48.2 21.7C45.6 22.5 43.2 23.5 41.2 24.8Z" />
				<path className="cat-ear cat-ear-right" d="M78.8 24.8L78.5 17C78.5 16.2 77.6 15.9 77.1 16.4L71.8 21.7C74.4 22.5 76.8 23.5 78.8 24.8Z" />
				{marks.mask ? (
					<path className="cat-belly" d="M60 40.5C64.4 43.4 73.4 48.4 73.4 54C73.4 59.6 67.2 62.2 60 62.2C52.8 62.2 46.6 59.6 46.6 54C46.6 48.4 55.6 43.4 60 40.5Z" />
				) : null}
				{marks.stripes ? (
					<path className="cat-stripe" d="M60 22.4V29.6M53.2 23.6L54.6 29M66.8 23.6L65.4 29" />
				) : null}
				{face === "open" ? (
					<g className="cat-eyes">
						<g className="cat-pupils">
							<ellipse className="cat-eye" cx="48.4" cy="43.6" rx="3.5" ry="4.5" />
							<ellipse className="cat-eye" cx="71.6" cy="43.6" rx="3.5" ry="4.5" />
							<circle className="cat-shine" cx="49.7" cy="41.8" r="1.35" />
							<circle className="cat-shine" cx="72.9" cy="41.8" r="1.35" />
						</g>
					</g>
				) : (
					<path
						className="cat-thin"
						d={face === "asleep"
							? "M44 43.4Q48.2 47.6 52.4 43.4M67.6 43.4Q71.8 47.6 76 43.4"
							: "M44 45.6Q48.2 40.6 52.4 45.6M67.6 45.6Q71.8 40.6 76 45.6"}
					/>
				)}
				{/* Swapped in by CSS while a cat is being petted. */}
				{face === "open" ? <path className="cat-thin cat-joy" d="M44 45.6Q48.2 40.6 52.4 45.6M67.6 45.6Q71.8 40.6 76 45.6" /> : null}
				<ellipse className="cat-blush" cx="42.2" cy="51.6" rx="3.9" ry="2.5" />
				<ellipse className="cat-blush" cx="77.8" cy="51.6" rx="3.9" ry="2.5" />
				<path className="cat-nose" d="M57.8 49.2Q60 48.3 62.2 49.2Q61.6 51.8 60 52.1Q58.4 51.8 57.8 49.2Z" />
				<path className="cat-thin" d="M54.6 53.6Q57.6 57 60 53.2Q62.4 57 65.4 53.6" />
				<path className="cat-whisker" d="M37.4 47.4L28.6 45.6M37.2 51.4L28.8 53M82.6 47.4L91.4 45.6M82.8 51.4L91.2 53" />
			</g>
		</g>
	)
}

function Tail({ d, tip }: { d: string; tip?: string }) {
	return (
		<g className="cat-tail">
			<path className="cat-tail-outline" d={d} />
			<path className="cat-tail-fur" d={d} />
			{tip ? <path className="cat-tail-tip" d={tip} /> : null}
		</g>
	)
}

function Collar({ d, bell }: { d: string; bell: [number, number] }) {
	return (
		<>
			<path className="cat-collar-outline" d={d} />
			<path className="cat-collar" d={d} />
			<circle className="cat-bell" cx={bell[0]} cy={bell[1]} r="3.3" />
			<path className="cat-bell-slit" d={`M${bell[0]} ${bell[1] + 0.2}v1.8`} />
		</>
	)
}

/* ------------------------------------------------------------------- poses */

function SitPose({ coat }: { coat: CatColor }) {
	const marks = COATS[coat]
	return (
		<g className="cat-pose cat-pose-sit">
			<ellipse className="cat-shadow" cx="62" cy="95.6" rx="32" ry="3" />
			<Tail
				d="M76 88C92 91 101 83 98.6 72.4C97.2 66 101.4 61.4 106.6 62.8"
				tip="M99.4 67.4C100.4 63.6 103.4 62 106.6 62.8"
			/>
			<path className="cat-fur" d="M46.4 60C38.6 68 35.2 80 36.4 90C36.8 93.4 39.4 95.4 43 95.4H77C80.6 95.4 83.2 93.4 83.6 90C84.8 80 81.4 68 73.6 60Z" />
			{marks.patches ? <path className="cat-patch" d="M82.4 88C83 78.6 79.6 69.4 74.4 63.6C67.4 67 66.4 78 72.4 83.4C75.6 86.4 79.4 87.6 82.4 88Z" /> : null}
			<path className="cat-belly" d="M60 66.4C68 66.4 72 73.6 72 81.4C72 88.6 67.4 93.8 60 93.8C52.6 93.8 48 88.6 48 81.4C48 73.6 52 66.4 60 66.4Z" />
			{marks.stripes ? <path className="cat-stripe" d="M38.6 77.2L44 78.6M37.6 84L42.8 84.6M81.4 77.2L76 78.6M82.4 84L77.2 84.6" /> : null}
			<path className="cat-fur cat-paw" d="M46.6 95.4C44.2 95.4 43 93.8 43 91.6C43 88.4 45.8 86.4 49.6 86.4C53.6 86.4 56.6 88.4 56.6 91.6C56.6 93.8 55.4 95.4 53 95.4Z" />
			<path className="cat-fur cat-paw" d="M67 95.4C64.6 95.4 63.4 93.8 63.4 91.6C63.4 88.4 66.2 86.4 70.2 86.4C74 86.4 77 88.4 77 91.6C77 93.8 75.8 95.4 73.4 95.4Z" />
			<path className="cat-toes" d="M48 92.2V95M51.6 92.2V95M68.4 92.2V95M72 92.2V95" />
			<Collar d="M46.6 63.4Q60 71.4 73.4 63.4" bell={[60, 70.2]} />
			<Head coat={coat} face="open" />
		</g>
	)
}

function LeapPose({ coat }: { coat: CatColor }) {
	const marks = COATS[coat]
	return (
		<g className="cat-pose cat-pose-leap">
			<Tail d="M27 58C16 54 11 43 15.6 31.4" tip="M13.8 39.6C13.8 36.6 14.4 34 15.6 31.4" />
			<path className="cat-limb-outline" d="M34 68L20.4 82M74 70L92 80.6" />
			<path className="cat-limb cat-limb-far" d="M34 68L20.4 82M74 70L92 80.6" />
			<path className="cat-fur" d="M25 60C25 48.4 36.6 43 54 44.6C70 46 84 50.4 85.6 61C87 71.4 74.6 77 56 76.4C38 75.8 25 71.4 25 60Z" />
			{marks.patches ? <path className="cat-patch" d="M31 51.4C36.6 45.6 47 45.4 54 46.2C57 52 53 60.4 45 61C38.4 61.4 33 57 31 51.4Z" /> : null}
			<path className="cat-belly" d="M37 71.2C46 66.6 62 66.4 73 70.2C66 74.4 47 75.8 37 71.2Z" />
			{marks.stripes ? <path className="cat-stripe" d="M37 46.6L38.6 53M44.4 45.6L45.6 52M52 45.8L52.6 52" /> : null}
			<path className="cat-limb-outline" d="M40 71L28.6 87M66 73L83 87.4" />
			<path className="cat-limb" d="M40 71L28.6 87M66 73L83 87.4" />
			<Head coat={coat} face="happy" transform="translate(28.6 -6.4) rotate(-5 60 42) translate(7.8 5.5) scale(.87)" />
		</g>
	)
}

function LoafPose({ coat }: { coat: CatColor }) {
	const marks = COATS[coat]
	return (
		<g className="cat-pose cat-pose-loaf">
			<ellipse className="cat-shadow" cx="58" cy="95.6" rx="42" ry="3" />
			<g className="cat-breath">
				<path className="cat-fur" d="M15.6 84C13 66.4 28.6 53.6 53 53.6C80 53.6 99.4 65.4 98.4 84C98 91.4 93.6 95.4 86 95.4H27C20 95.4 16.6 91.4 15.6 84Z" />
				{marks.patches ? <path className="cat-patch" d="M22.4 69C28.6 59.8 40 55.4 51.4 55.2C54.6 63 50 73.4 40 75C32.4 76.2 25.4 74 22.4 69Z" /> : null}
				{marks.stripes ? <path className="cat-stripe" d="M30.6 60.8L33.4 68.4M39.6 57L41.4 65M49 55.4L49.8 63" /> : null}
			</g>
			<Tail d="M20 88.6C24 93.4 34 93 44 91.4C52 90.2 58 90.6 62.6 92" tip="M54.4 90.8C57.6 90.8 60.2 91.2 62.6 92" />
			<Head coat={coat} face="asleep" transform="translate(15.6 31.4) scale(.94)" />
		</g>
	)
}

/** Head and two paws over an edge; the caller clips everything below it. */
function PeekPose({ coat }: { coat: CatColor }) {
	return (
		<g className="cat-pose cat-pose-peek">
			<path className="cat-fur" d="M42 62H78L84 100H36Z" />
			<Head coat={coat} face="open" transform="translate(0 6)" />
			<path className="cat-fur cat-paw" d="M30.6 82C26.8 82 24.6 79.2 24.6 75.4C24.6 71 27.8 68 32 68C36.2 68 39.4 71 39.4 75.4C39.4 79.2 37.2 82 33.4 82Z" />
			<path className="cat-fur cat-paw" d="M86.6 82C82.8 82 80.6 79.2 80.6 75.4C80.6 71 83.8 68 88 68C92.2 68 95.4 71 95.4 75.4C95.4 79.2 93.2 82 89.4 82Z" />
			<path className="cat-toes" d="M30.2 76.4V80.4M34 76.4V80.4M86.2 76.4V80.4M90 76.4V80.4" />
		</g>
	)
}

function CatSvg({ poses, coat }: { poses: CatPose[]; coat: CatColor }) {
	return (
		<svg className="cat-svg" viewBox="0 0 120 100" aria-hidden="true" focusable="false">
			{poses.includes("sit") ? <SitPose coat={coat} /> : null}
			{poses.includes("leap") ? <LeapPose coat={coat} /> : null}
			{poses.includes("loaf") ? <LoafPose coat={coat} /> : null}
			{poses.includes("peek") ? <PeekPose coat={coat} /> : null}
		</svg>
	)
}

/* --------------------------------------------------------------- behaviour */

/** Reacts to a click with a hop, a few hearts and something to say. */
function usePetting() {
	const [said, setSaid] = useState("")
	const [round, setRound] = useState(0)
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
	useEffect(() => () => {
		if (timer.current) clearTimeout(timer.current)
	}, [])
	const onClick = useCallback((event: MouseEvent) => {
		// A cat sitting on a link or button should not trigger it.
		event.preventDefault()
		event.stopPropagation()
		setSaid(SOUNDS[Math.floor(Math.random() * SOUNDS.length)] ?? "mrrp!")
		setRound((value) => value + 1)
		if (timer.current) clearTimeout(timer.current)
		timer.current = setTimeout(() => setSaid(""), 1400)
	}, [])
	const extras: ReactNode = said ? (
		// Keyed, so petting again restarts the animation instead of ignoring it.
		<span className="cat-reaction" key={round}>
			<span className="cat-says">{said}</span>
			{[0, 1, 2].map((index) => (
				<svg key={index} className="cat-heart" viewBox="0 0 20 18" aria-hidden="true" focusable="false">
					<path d="M10 16.4C4.6 12.8 1.6 9.6 1.6 6.1C1.6 3.5 3.6 1.7 5.9 1.7C7.6 1.7 9.2 2.7 10 4.3C10.8 2.7 12.4 1.7 14.1 1.7C16.4 1.7 18.4 3.5 18.4 6.1C18.4 9.6 15.4 12.8 10 16.4Z" />
				</svg>
			))}
		</span>
	) : null
	return { petted: said !== "", extras, onClick }
}

/** Registers a cat with the shared timer for as long as it is mounted. */
function useLife(gestures: string[]) {
	const ref = useRef<HTMLSpanElement>(null)
	const names = gestures.join(" ")
	useEffect(() => (ref.current ? enlistCat(ref.current, names.split(" ")) : undefined), [names])
	return ref
}

/** A cat that stays put: sitting or napping. */
export function Cat({
	pose = "sit",
	color = "ginger",
	className = "",
	style,
	flat = false,
}: {
	pose?: CatPose
	color?: CatColor
	className?: string
	style?: CSSProperties
	/** Part of a bigger 3D scene that brings its own cat. */
	flat?: boolean
}) {
	const { petted, extras, onClick } = usePetting()
	const canvas = useRef<HTMLCanvasElement>(null)
	const ref = useLife(pose === "loaf" ? ["breathe", "tail", "dream", "ear"] : ["blink", "blink", "tail", "ear", "look", "tilt"])
	usePet(ref, canvas, pose === "loaf" ? "loaf" : "sit", color, petted, !flat)
	return (
		<span
			ref={ref}
			className={`cat cat-${pose} ${petted ? "cat-petted" : ""} ${className}`}
			data-cat={color}
			style={style}
			aria-hidden="true"
			onClick={onClick}
		>
			<CatSvg poses={[pose]} coat={color} />
			<canvas ref={canvas} className="cat-canvas" />
			{pose === "loaf" ? (
				<span className="cat-zzz">
					<i>z</i>
					<i>z</i>
					<i>Z</i>
				</span>
			) : null}
			{extras}
		</span>
	)
}

const HOP_MS = 460

/**
 * A cat that hops between the things it is given and turns round at the end.
 *
 * `along` is a selector for siblings to land on; only the ones in the first
 * row count, so the cat follows the layout from four columns to two. The hop
 * itself is two Web Animations on plain wrappers (across, and up and down),
 * which the compositor runs without repainting the drawing.
 */
export function CatRoute({
	along,
	color = "lavender",
	className = "",
	start = 0,
	height = 44,
	flat = false,
}: {
	along: string
	color?: CatColor
	className?: string
	/** Which stop to begin on. */
	start?: number
	/** How high a hop goes, in pixels. */
	height?: number
	/** Part of a bigger 3D scene that brings its own cat. */
	flat?: boolean
}) {
	const { petted, extras, onClick } = usePetting()
	const canvas = useRef<HTMLCanvasElement>(null)
	const track = useRef<HTMLSpanElement>(null)
	const lift = useRef<HTMLSpanElement>(null)
	const ref = useLife(["blink", "tail", "look", "hop", "hop"])
	usePet(ref, canvas, "sit", color, petted, !flat)
	const state = useRef({ index: start, step: 1 })
	const [facing, setFacing] = useState<"left" | "right">("right")

	useEffect(() => {
		const parent = track.current?.parentElement
		const cat = ref.current
		if (!parent || !cat || !track.current) return

		/** Centres of the first row of landing spots, in the parent's own units. */
		function stops(): number[] {
			const items = [...parent!.querySelectorAll<HTMLElement>(along)]
			const top = items[0]?.offsetTop ?? 0
			return items
				.filter((item) => Math.abs(item.offsetTop - top) < 8)
				.map((item) => {
					let left = item.offsetWidth / 2
					for (let node: HTMLElement | null = item; node && node !== parent; node = node.offsetParent as HTMLElement | null) left += node.offsetLeft
					return left
				})
		}
		function place() {
			const spots = stops()
			if (!spots.length || !track.current) return
			state.current.index = Math.min(state.current.index, spots.length - 1)
			track.current.style.left = `${spots[state.current.index]}px`
			track.current.dataset.ready = "true"
		}
		function hop() {
			const spots = stops()
			if (spots.length < 2 || !track.current || !lift.current || !catsMayMove()) return
			const now = state.current
			let next = now.index + now.step
			if (next < 0 || next >= spots.length) {
				now.step = -now.step
				next = now.index + now.step
			}
			setFacing(now.step > 0 ? "right" : "left")
			const from = spots[now.index] ?? spots[0], to = spots[next]
			now.index = next
			track.current.style.left = `${to}px`
			cat!.dataset.pose = "leap"
			const timing = { duration: HOP_MS, delay: 110, fill: "backwards" as const }
			track.current.animate([{ transform: `translateX(${from - to}px)` }, { transform: "none" }], { ...timing, easing: "cubic-bezier(.35,.1,.6,.95)" })
			lift.current.animate(
				[
					{ transform: "scale(1.08,.86)", offset: 0, easing: "cubic-bezier(.2,.7,.35,1)" },
					{ transform: `translateY(-${height}px) scale(.97,1.04) rotate(${now.step * -4}deg)`, offset: 0.46, easing: "cubic-bezier(.6,0,.8,.35)" },
					{ transform: "scale(1.1,.84)", offset: 0.9 },
					{ transform: "none", offset: 1 },
				],
				{ ...timing, duration: HOP_MS + 120 },
			).finished.catch(() => undefined).finally(() => {
				delete cat!.dataset.pose
			})
		}

		place()
		const observer = new ResizeObserver(place)
		observer.observe(parent)
		cat.addEventListener("cat:hop", hop)
		return () => {
			observer.disconnect()
			cat.removeEventListener("cat:hop", hop)
		}
	}, [along, height, ref])

	return (
		<span className={`cat-route ${className}`} ref={track} aria-hidden="true">
			<span className="cat-lift" ref={lift}>
				<span
					ref={ref}
					className={`cat cat-moving ${petted ? "cat-petted" : ""}`}
					data-cat={color}
					data-facing={facing}
					onClick={onClick}
				>
					<CatSvg poses={["sit", "leap"]} coat={color} />
					<canvas ref={canvas} className="cat-canvas" />
					{extras}
				</span>
			</span>
		</span>
	)
}

/** A cat peeking over an edge: pops up, looks around, ducks back down. */
export function PeekingCat({ color = "tuxedo", className = "" }: { color?: CatColor; className?: string }) {
	const { petted, extras, onClick } = usePetting()
	const ref = useLife(["peek", "blink", "look"])
	return (
		<span className={`cat-ledge ${className}`} aria-hidden="true">
			<span ref={ref} className={`cat cat-peeker ${petted ? "cat-petted" : ""}`} data-cat={color} onClick={onClick}>
				<CatSvg poses={["peek"]} coat={color} />
				{extras}
			</span>
		</span>
	)
}
