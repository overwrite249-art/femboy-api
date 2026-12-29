/**
 * The last section: a rail, a cat that hops from button to button (each one
 * gives a little under it), and another that keeps an eye on you from behind
 * the footer.
 */

import { CatActor, borrowCat, returnCat } from "./cat.ts"
import type { CatParts } from "./cat.ts"
import { tube } from "./clay.ts"
import { Spring, clamp, place } from "./math.ts"
import { Rest } from "./rest.ts"
import { leaveStage, openStage, rgb } from "./stage.ts"
import type { ClayModel, Scene, View } from "./stage.ts"

export type ClosingParts = {
	section: HTMLElement
	canvas: HTMLCanvasElement
	rail: HTMLElement
	/** The buttons, left to right. */
	stops: HTMLElement[]
	insist: boolean
	still: boolean
	cats: boolean
	/** Cats sit still, as set in the preferences. */
	calm: boolean
	onGone: () => void
	onPet: (x: number, y: number) => void
}

export async function mountClosing(parts: ClosingParts): Promise<() => void> {
	const { section, canvas, rail, stops, still } = parts
	const listeners = new AbortController()
	let stopped = false
	let view: View | null = null
	const gone = () => {
		stop()
		parts.onGone()
	}
	const stage = openStage(parts.insist, gone)
	if (!stage) return () => undefined
	const painter = stage.painter
	const bar: ClayModel = painter.clay(tube(Array.from({ length: 9 }, (_, i) => [i / 8 - 0.5, 0, 0] as const), () => 1, 18))
	const models: CatParts | null = parts.cats ? (await borrowCat(painter)).parts : null
	if (stopped) {
		if (models) returnCat(painter)
		return stop
	}
	const rest = new Rest(() => {
		if (!view?.stage.posed) view?.wake()
	})
	const hopper = new CatActor(88, "cream"), watcher = new CatActor(150, "tuxedo")
	hopper.still = watcher.still = still || parts.calm
	const dips = stops.map(() => new Spring(0, 420, 17))
	const rise = new Spring(0, 44, 7)

	const frame = { width: 1, height: 1 }
	const pointer = { x: 0, y: 0, inside: false }
	const eyeX = new Spring(0, 26, 10), eyeY = new Spring(0, 26, 10)
	let bars = { y: 0, radius: 4 }
	let spots: Array<{ x: number; y: number }> = []
	let at = 0, step = 1, clock = 0, nextHop = 3.5, hideUntil = 0
	/** On a phone there is no room above the buttons, so only the watcher shows up. */
	let narrow = false

	const seat = () => spots[at]
	const scene: Scene = {
		eye: [0, 0],
		light: [-0.42, 0.6, 0.68],
		wall: { z: -52, blur: 15, color: [0.42, 0.05, 0.19], strength: 0.32 },

		resize(width, height) {
			frame.width = width
			frame.height = height
			narrow = window.innerWidth <= 760
			const outer = section.getBoundingClientRect(), zoom = outer.width / section.offsetWidth || 1
			bars = { y: height / 2 - rail.offsetTop - rail.offsetHeight / 2, radius: rail.offsetHeight * 0.62 }
			spots = stops.map((element) => {
				const box = element.getBoundingClientRect()
				return { x: (box.left + box.width / 2 - outer.left) / zoom - width / 2, y: height / 2 - (box.top - outer.top) / zoom }
			})
			// Stacked buttons on a phone: stay on the top one.
			if (spots.length > 1 && Math.abs(spots[0].y - spots[1].y) > 8) spots = spots.slice(0, 1)
			at = Math.min(at, spots.length - 1)
			hopper.size = clamp(width * 0.09, 74, 88)
			watcher.size = clamp(width * 0.13, 104, 158)
			const here = seat()
			if (here) {
				hopper.x = here.x
				hopper.y = here.y - 5
			}
			watcher.x = width / 2 - Math.max(watcher.size * 0.75, width * 0.16)
		},

		step(dt) {
			clock += dt
			eyeX.step(pointer.inside ? pointer.x * 44 : 0, dt)
			eyeY.step(pointer.inside ? pointer.y * 20 : 0, dt)
			scene.eye = [eyeX.x, eyeY.x]
			const px = (pointer.x * frame.width) / 2, py = (pointer.y * frame.height) / 2
			const towards = (actor: CatActor, drift: number): [number, number] => pointer.inside && !still && !parts.calm
				? [clamp((px - actor.x) / 320, -1, 1), clamp((py - actor.y - actor.size * 0.7) / 300, -1, 1)]
				: [still || parts.calm ? 0 : Math.sin(clock * 0.41 + drift) * 0.5, 0.05]
			dips.forEach((dip, index) => {
				if (still) return
				dip.step(0, dt)
				const element = stops[index]
				const offset = dip.still(0, 0.02) ? "" : `0 ${dip.x.toFixed(2)}px`
				if (element && !scene.quick && element.style.translate !== offset) element.style.translate = offset
			})
			if (models) {
				const here = seat()
				if (here && !hopper.jumping) hopper.y = here.y - 5 - (dips[at]?.x ?? 0)
				hopper.step(dt, towards(hopper, 0))
				if (!still && !narrow && !parts.calm && clock > nextHop && spots.length > 1) {
					let next = at + step
					if (next < 0 || next >= spots.length) {
						step = -step
						next = at + step
					}
					const goal = spots[next]
					const leaving = dips[at], landing = dips[next]
					if (leaving) leaving.v += 60
					at = next
					hopper.hop(goal.x, goal.y - 5, () => {
						if (landing) landing.v += 190
					})
					nextHop = clock + 5 + Math.random() * 6
				}
				// The watcher ducks when you reach for it, then cannot resist.
				const near = pointer.inside && Math.hypot(px - watcher.x, py + frame.height / 2 - watcher.size * 0.4) < watcher.size * 0.75
				if (near && !still) hideUntil = clock + 1.1
				const up = still ? 1 : rise.step(clock < hideUntil ? -0.25 : clock > 0.6 ? 1 : 0, dt)
				watcher.y = -frame.height / 2 - watcher.size * (1.04 - 0.56 * up)
				watcher.step(dt, towards(watcher, 2))
			}
			scene.calm = !pointer.inside && !hopper.jumping
			if (still || !models) return false
			const awake = rest.step(dt)
			hopper.level = watcher.level = rest.level
			return awake || hopper.jumping || clock < hideUntil || !rise.still(1, 0.004) || dips.some((dip) => !dip.still(0, 0.05))
		},

		draw(ink) {
			ink.drawClay(bar, place(0, bars.y, -8, 0, 0, 0, frame.width * 1.2, bars.radius, bars.radius), { color: rgb("#2a2550"), gloss: 0.5, sheen: 0.7 })
			if (!models) return
			hopper.z = 10
			if (!narrow) hopper.draw(ink, models)
			watcher.draw(ink, models)
		},

		shown() {
			section.dataset.depth = "on"
		},
	}

	if (!still) {
		const options = { signal: listeners.signal, passive: true } as const
		section.addEventListener("pointermove", (event) => {
			const box = section.getBoundingClientRect()
			pointer.x = ((event.clientX - box.left) / box.width) * 2 - 1
			pointer.y = 1 - ((event.clientY - box.top) / box.height) * 2
			pointer.inside = event.pointerType !== "touch"
			rest.stir()
			view?.wake()
		}, options)
		section.addEventListener("pointerleave", () => {
			pointer.inside = false
			view?.wake()
		}, options)
		section.addEventListener("click", (event) => {
			if (!models || (event.target instanceof Element && event.target.closest("a, button"))) return
			const box = section.getBoundingClientRect()
			const x = ((event.clientX - box.left) / box.width - 0.5) * frame.width, y = (0.5 - (event.clientY - box.top) / box.height) * frame.height
			for (const actor of narrow ? [watcher] : [hopper, watcher]) {
				if (Math.abs(x - actor.x) > actor.size * 0.4 || y < actor.y || y > actor.y + actor.size * 1.05) continue
				actor.purr()
				rest.stir()
				view?.wake()
				parts.onPet(frame.width / 2 + actor.x, frame.height / 2 - actor.y - actor.size)
				return
			}
		}, options)
	}

	view = stage.add(canvas, scene)
	view.wake()

	function stop(): void {
		if (stopped) return
		stopped = true
		listeners.abort()
		leaveStage(gone)
		delete section.dataset.depth
		for (const element of stops) element.style.translate = ""
		if (view && stage) {
			rest.stop()
			stage.remove(view)
			painter.drop(bar)
			if (models) returnCat(painter)
		}
	}
	return stop
}
