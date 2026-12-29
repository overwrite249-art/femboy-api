"use client"

/**
 * Where the 3D scenes meet the page.
 *
 * The page is complete without them: every scene has its flat artwork in the
 * HTML, and a scene only takes over once its first frame is ready. The code
 * is loaded after the page has settled, and never on light effects, so weak
 * devices neither download nor run any of it.
 */

import { useEffect, useRef, useState } from "react"
import type { CSSProperties, RefObject } from "react"

import { useSiteName } from "./interface.tsx"
import type { Coat } from "../depth/cat.ts"
import type { Pet } from "../depth/pet.ts"
import type { Rack } from "../depth/rack.ts"
import { Spot } from "./spots.tsx"
import type { SpotName } from "./spots.tsx"

type Mode = { on: boolean; still: boolean; insist: boolean; cats: "lively" | "calm" | "off" }

const OFF: Mode = { on: false, still: false, insist: false, cats: "off" }

function readMode(): Mode {
	const root = document.documentElement.dataset
	const calm = root.motion === "reduced" || window.matchMedia("(prefers-reduced-motion: reduce)").matches
	return {
		on: root.lite !== "on",
		still: calm,
		insist: root.effects === "full",
		cats: root.cats === "off" || root.cats === "calm" ? root.cats : "lively",
	}
}

/** Follows the display preferences, so switching them takes effect at once. */
function useMode(): Mode {
	const [mode, setMode] = useState<Mode>(OFF)
	useEffect(() => {
		const update = () => setMode((old) => {
			const next = readMode()
			return old.on === next.on && old.still === next.still && old.insist === next.insist && old.cats === next.cats ? old : next
		})
		let observer: MutationObserver | null = null
		const quiet = window.matchMedia("(prefers-reduced-motion: reduce)")
		const begin = () => {
			update()
			observer = new MutationObserver(update)
			observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-lite", "data-motion", "data-effects", "data-cats"] })
			quiet.addEventListener("change", update)
		}
		// Text, pictures and buttons come first; depth waits for all of them.
		let timer: ReturnType<typeof setTimeout> | null = null
		const settle = () => {
			timer = setTimeout(begin, 60)
		}
		if (document.readyState === "complete") settle()
		else window.addEventListener("load", settle, { once: true })
		return () => {
			window.removeEventListener("load", settle)
			if (timer) clearTimeout(timer)
			observer?.disconnect()
			quiet.removeEventListener("change", update)
		}
	}, [])
	return mode
}

/** Runs a scene for as long as the mode allows and the component is mounted. */
function useScene(mode: Mode, mount: (mode: Mode) => Promise<() => void>, key = ""): void {
	const latest = useRef(mount)
	latest.current = mount
	useEffect(() => {
		if (!mode.on) return
		let stop: (() => void) | null = null
		let left = false
		latest.current(mode).then(
			(end) => {
				if (left) end()
				else stop = end
			},
			// A scene that cannot start leaves the flat artwork in place.
			(error: unknown) => {
				if (process.env.NODE_ENV !== "production") console.error("3d scene", error)
			},
		)
		return () => {
			left = true
			stop?.()
		}
	}, [mode, key])
}

const SOUNDS = ["mrrp!", "nya~", "prrr", "meow", "mew!", "mrow?", "purr…", ":3"]

/** The speech bubble over a cat that was petted, at a point in the scene. */
function useSaying() {
	const [said, setSaid] = useState<{ x: number; y: number; text: string; round: number } | null>(null)
	useEffect(() => {
		if (!said) return
		const timer = setTimeout(() => setSaid(null), 1400)
		return () => clearTimeout(timer)
	}, [said])
	const say = (x: number, y: number) =>
		setSaid((old) => ({ x, y, text: SOUNDS[Math.floor(Math.random() * SOUNDS.length)] ?? "mrrp!", round: (old?.round ?? 0) + 1 }))
	const bubble = said ? (
		<span key={said.round} className="depth-says" style={{ left: said.x, top: said.y }} aria-hidden="true">
			<span className="cat-says">{said.text}</span>
		</span>
	) : null
	return { say, bubble }
}

/** Sits inside the hero section and brings its artwork to life. */
export function HeroDepth({ className, tagSelector }: { className: string; tagSelector: string }) {
	const mode = useMode()
	const canvas = useRef<HTMLCanvasElement>(null)
	const name = useSiteName()
	const { say, bubble } = useSaying()

	useScene(mode, async (now) => {
		const surface = canvas.current
		const hero = surface?.closest<HTMLElement>("section")
		if (!surface || !hero) return () => undefined
		const part = <T extends HTMLElement>(which: string) => hero.querySelector<T>(`[data-part="${which}"]`)
		const sweater = part<HTMLImageElement>("sweater"), word = part("word"), rail = part("rail"), art = part("art")
		const tag = hero.querySelector<HTMLElement>(tagSelector)
		if (!sweater || !word || !rail || !art || !tag) return () => undefined
		const { mountHero } = await import("../depth/hero.ts")
		return mountHero({
			hero, canvas: surface, sweater, word, rail, art, tag,
			avoid: [tag, ...hero.querySelectorAll<HTMLElement>("h1, [data-part='lead'], [data-part='actions']")],
			insist: now.insist,
			still: now.still,
			cat: now.cats === "off" ? null : "ginger",
			calm: now.cats === "calm",
			onGone: () => undefined,
			onPet: say,
		})
	}, name)

	return (
		<>
			<canvas ref={canvas} className={className} aria-hidden="true" />
			{bubble}
		</>
	)
}

/** Starts `then` once the element is about to be scrolled into view. */
function useNear(ref: { current: Element | null }): boolean {
	const [near, setNear] = useState(false)
	useEffect(() => {
		if (!ref.current || near) return
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting)) setNear(true)
		}, { rootMargin: "320px" })
		observer.observe(ref.current)
		return () => observer.disconnect()
	}, [ref, near])
	return near
}

/** The routing example's rail; goes inside the element that holds the list. */
export function RackDepth({ className, down, elected }: { className: string; down: boolean[]; elected: number }) {
	const mode = useMode()
	const canvas = useRef<HTMLCanvasElement>(null)
	const near = useNear(canvas)
	const rack = useRef<Rack | null>(null)
	const state = useRef({ down, elected })
	state.current = { down, elected }

	useScene(near ? mode : OFF, async (now) => {
		const surface = canvas.current, rail = surface?.parentElement
		if (!surface || !rail) return () => undefined
		const { mountRack } = await import("../depth/rack.ts")
		const made = await mountRack({
			rail, canvas: surface, items: [...rail.querySelectorAll<HTMLElement>("li")],
			insist: now.insist, still: now.still, cat: now.cats === "off" ? null : "lavender", calm: now.cats === "calm",
			...state.current,
			onGone: () => undefined,
		})
		made.set(state.current.down, state.current.elected)
		rack.current = made
		return () => {
			rack.current = null
			made.stop()
		}
	})
	useEffect(() => rack.current?.set(down, elected), [down, elected])

	return <canvas ref={canvas} className={className} aria-hidden="true" />
}

/** The four steps; goes inside the element that holds the list of cards. */
export function StepsDepth({ className }: { className: string }) {
	const mode = useMode()
	const canvas = useRef<HTMLCanvasElement>(null)
	const near = useNear(canvas)
	useScene(near ? mode : OFF, async (now) => {
		const surface = canvas.current, box = surface?.parentElement
		if (!surface || !box) return () => undefined
		const { mountSteps } = await import("../depth/steps.ts")
		return mountSteps({
			box, canvas: surface,
			trays: [...box.querySelectorAll<HTMLElement>("[data-part='tray']")], cards: [...box.querySelectorAll<HTMLElement>("li")],
			insist: now.insist, still: now.still, onGone: () => undefined,
		})
	})
	return <canvas ref={canvas} className={className} aria-hidden="true" />
}

/**
 * An illustration that becomes a soft 3D object. Give it the same props as an
 * <img>; the parent has to be positioned, because the canvas is laid over the
 * picture without taking part in the layout.
 */
export function SoftImage({
	puff = 0.6, crease = 0.12, gloss = 0, turn = 0.5, hangs = false, eager = false, ...image
}: {
	src: string
	width: number
	height: number
	className?: string
	style?: CSSProperties
	puff?: number
	crease?: number
	gloss?: number
	turn?: number
	hangs?: boolean
	/** On screen from the start, so not worth delaying. */
	eager?: boolean
}) {
	const mode = useMode()
	const picture = useRef<HTMLImageElement>(null)
	const canvas = useRef<HTMLCanvasElement>(null)
	const near = useNear(picture)
	useScene(near ? mode : OFF, async (now) => {
		if (!picture.current || !canvas.current) return () => undefined
		const { mountSoft } = await import("../depth/soft.ts")
		if (!picture.current || !canvas.current) return () => undefined
		return mountSoft({
			picture: picture.current, canvas: canvas.current, insist: now.insist, still: now.still,
			puff, crease, gloss, turn, hangs, onGone: () => undefined,
		})
	}, image.src)
	return (
		<>
			<img {...image} ref={picture} alt="" loading={eager ? undefined : "lazy"} decoding="async" draggable={false} data-soft="" />
			<canvas ref={canvas} className="soft-canvas" aria-hidden="true" />
		</>
	)
}

/** The closing section: rail, buttons and two cats. Goes directly inside it. */
export function ClosingDepth({ className }: { className: string }) {
	const mode = useMode()
	const canvas = useRef<HTMLCanvasElement>(null)
	const near = useNear(canvas)
	const { say, bubble } = useSaying()
	useScene(near ? mode : OFF, async (now) => {
		const surface = canvas.current, section = surface?.parentElement
		const rail = section?.querySelector<HTMLElement>("[data-part='rail']")
		if (!surface || !section || !rail) return () => undefined
		const { mountClosing } = await import("../depth/closing.ts")
		return mountClosing({
			section, canvas: surface, rail, stops: [...section.querySelectorAll<HTMLElement>("[data-part='actions'] a")],
			insist: now.insist, still: now.still, cats: now.cats !== "off", calm: now.cats === "calm", onGone: () => undefined, onPet: say,
		})
	})
	return (
		<>
			<canvas ref={canvas} className={className} aria-hidden="true" />
			{bubble}
		</>
	)
}

/** One of the small line drawings from spots.tsx, as a soft object. */
export function SoftSpot({ name }: { name: SpotName }) {
	const mode = useMode()
	const box = useRef<HTMLSpanElement>(null)
	const canvas = useRef<HTMLCanvasElement>(null)
	const near = useNear(box)
	useScene(near ? mode : OFF, async (now) => {
		const drawing = box.current?.querySelector("svg")
		if (!box.current || !canvas.current || !drawing) return () => undefined
		// The drawing is part of the page, so it is turned into a picture first.
		const copy = drawing.cloneNode(true) as SVGElement
		copy.setAttribute("xmlns", "http://www.w3.org/2000/svg")
		copy.setAttribute("width", "640")
		copy.setAttribute("height", "480")
		const picture = new Image(640, 480)
		picture.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`
		const { mountSoft } = await import("../depth/soft.ts")
		await picture.decode()
		if (!box.current || !canvas.current) return () => undefined
		return mountSoft({
			picture, box: box.current, canvas: canvas.current, insist: now.insist, still: now.still,
			puff: 0.55, crease: 0.12, gloss: 0.25, turn: 0.5, hangs: false, onGone: () => undefined,
		})
	}, name)
	return (
		<span ref={box} className="spot-box" aria-hidden="true">
			<Spot name={name} />
			<canvas ref={canvas} className="soft-canvas" />
		</span>
	)
}

/** Draws a small cat over its flat version. `petted` turns true on a click. */
export function usePet(
	box: RefObject<HTMLElement | null>, canvas: RefObject<HTMLCanvasElement | null>,
	pose: "sit" | "loaf", coat: Coat, petted: boolean, enabled = true,
): void {
	const mode = useMode()
	const near = useNear(box)
	const pet = useRef<Pet | null>(null)
	useScene(near && enabled && mode.cats !== "off" ? mode : OFF, async (now) => {
		if (!box.current || !canvas.current) return () => undefined
		const { mountPet } = await import("../depth/pet.ts")
		if (!box.current || !canvas.current) return () => undefined
		const made = await mountPet({
			box: box.current, canvas: canvas.current, pose, coat, insist: now.insist, still: now.still || now.cats === "calm", onGone: () => undefined,
		})
		pet.current = made
		return () => {
			pet.current = null
			made.stop()
		}
	}, pose + coat)
	useEffect(() => {
		if (petted) pet.current?.petted()
	}, [petted])
}
