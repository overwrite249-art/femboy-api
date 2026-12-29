/**
 * The routing example in the round. Healthy channels are full of air; taking
 * one down lets it out. The request is a bead on the rail that rolls to
 * whichever channel was elected and drops off the end when there is none.
 */

import { CatActor, borrowCat, returnCat } from "./cat.ts"
import type { CatParts, Coat } from "./cat.ts"
import { ball, sculpt, tube } from "./clay.ts"
import { inflating } from "./inflate.ts"
import { watchLean } from "./lean.ts"
import { Spring, clamp, place } from "./math.ts"
import { Rest } from "./rest.ts"
import { unhurried } from "./slice.ts"
import { leaveStage, openStage, rgb } from "./stage.ts"
import type { ClayModel, CushionModel, Scene, View } from "./stage.ts"

export type RackParts = {
	/** The element the canvas sits in; listeners go here too. */
	rail: HTMLElement
	canvas: HTMLCanvasElement
	items: HTMLElement[]
	insist: boolean
	still: boolean
	cat: Coat | null
	/** Cats sit still, as set in the preferences. */
	calm: boolean
	down: boolean[]
	elected: number
	onGone: () => void
}

export type Rack = { set(down: boolean[], elected: number): void; stop(): void }

type Garment = {
	item: HTMLElement
	model: CushionModel
	x: number; top: number; width: number; height: number; grip: number; rail: number; row: number
	air: Spring; grey: Spring; sway: Spring; hem: Spring; yaw: Spring; glow: Spring
}

/** Stitch depth per garment: cables and rib want more, the hoodie almost none. */
const KNIT = [0.5, 0.18, 0.7, 0.7]
const INK = rgb("#2a2550")
const BERRY = rgb("#e0245e")

export async function mountRack(parts: RackParts): Promise<Rack> {
	const { rail, canvas, items, still } = parts
	const nothing: Rack = { set: () => undefined, stop: () => undefined }
	const gone = () => {
		stop()
		parts.onGone()
	}
	const stage = openStage(parts.insist, gone)
	if (!stage) return nothing
	const painter = stage.painter
	const listeners = new AbortController()
	let stopped = false
	let view: View | null = null
	let down = parts.down, elected = parts.elected

	const garments: Garment[] = []
	for (const [index, item] of items.entries()) {
		const picture = item.querySelector("img")
		if (!picture) continue
		await picture.decode().catch(() => undefined)
		const shape = await unhurried(inflating(picture, picture.naturalWidth, picture.naturalHeight, { detail: 190, cells: 60, crease: index === 0 ? 0.03 : 0.07 }))
		if (stopped) return nothing
		garments.push({
			item,
			model: painter.cushion(picture, picture.naturalWidth, picture.naturalHeight, shape),
			x: 0, top: 0, width: 1, height: 1, grip: 0.05, rail: 0, row: 0,
			air: new Spring(0, 105, 7.4), grey: new Spring(0, 40, 11), sway: new Spring(0, 20, 1.9), hem: new Spring(0, 26, 2.8), yaw: new Spring(0, 34, 6.4), glow: new Spring(0, 30, 9),
		})
	}
	const bar: ClayModel = painter.clay(tube(Array.from({ length: 9 }, (_, i) => [i / 8 - 0.5, 0, 0] as const), () => 1, 18))
	const knob: ClayModel = painter.clay(sculpt(ball(0, 0, 0, 0.5), [-0.6, -0.6, -0.6], [0.6, 0.6, 0.6], 0.075))
	let cat: { actor: CatActor; parts: CatParts; stop: number; step: number } | null = null
	if (parts.cat && !stopped) {
		const borrowed = await borrowCat(painter)
		if (stopped) {
			returnCat(painter)
			return nothing
		}
		cat = { actor: new CatActor(76, parts.cat), parts: borrowed.parts, stop: 1, step: 1 }
		cat.actor.still = still || parts.calm
	}

	const frame = { width: 1, height: 1, left: 0, top: 0 }
	let rails: Array<{ left: number; right: number; y: number; radius: number }> = []
	const pointer = { x: 0, y: 0, inside: false }
	const held = still ? { x: 0, y: 0 } : watchLean(() => view?.visible ?? false, () => view?.wake(), listeners.signal)
	const rest = new Rest(() => {
		if (!view?.stage.posed) view?.wake()
	})
	const eyeX = new Spring(0, 26, 10), eyeY = new Spring(0, 26, 10)
	const bead = { x: new Spring(0, 22, 7.5), y: 0, fall: 0, falling: false, spin: 0, shown: 0 }
	let clock = 0
	let arrived = -1
	let nextHop = 4
	let scrolled = window.scrollY

	/** Layout position in the rail, ignoring transforms. */
	function offset(element: HTMLElement): { left: number; top: number } {
		let left = 0, top = 0
		for (let node: HTMLElement | null = element; node && node !== rail; node = node.offsetParent as HTMLElement | null) {
			left += node.offsetLeft
			top += node.offsetTop
		}
		return { left, top }
	}
	const beadStop = (index: number) => garments[index]?.x ?? 0

	const scene: Scene = {
		eye: [0, 0],
		light: [-0.42, 0.6, 0.68],
		wall: { z: -46, blur: 13, color: [0.62, 0.2, 0.36], strength: 0.3 },

		resize(width, height) {
			frame.width = width
			frame.height = height
			frame.left = canvas.offsetLeft
			frame.top = canvas.offsetTop
			const rows: number[] = []
			for (const garment of garments) {
				const picture = garment.item.querySelector("img") as HTMLElement
				const hook = garment.item.querySelector<HTMLElement>("[data-part='hook']")
				const at = offset(picture)
				const line = hook ? offset(hook).top + 4 : at.top + 16
				garment.width = picture.offsetWidth
				garment.height = picture.offsetHeight
				garment.x = at.left + garment.width / 2 - frame.left - width / 2
				garment.top = height / 2 - (at.top - frame.top)
				garment.rail = height / 2 - (line - frame.top)
				garment.grip = (garment.top - garment.rail) / garment.height
				let row = rows.findIndex((y) => Math.abs(y - garment.rail) < 6)
				if (row < 0) row = rows.push(garment.rail) - 1
				garment.row = row
			}
			const edge = rail.offsetWidth / 2
			const middle = rail.offsetWidth / 2 - frame.left - width / 2
			rails = rows.map((y) => ({ left: middle - edge + 14, right: middle + edge - 14, y, radius: 5 }))
			if (cat) {
				cat.actor.size = garments[0] ? clamp(garments[0].width * 0.34, 52, 82) : 76
				cat.stop = Math.min(cat.stop, garments.filter((garment) => garment.row === 0).length - 1)
				sit()
			}
			bead.x.x = arrived < 0 && !still ? rails[0].left + 16 : beadStop(Math.max(0, elected))
			bead.y = garments[elected]?.rail ?? rails[0].y
		},

		step(dt) {
			clock += dt
			const scroll = window.scrollY
			const rush = clamp((scroll - scrolled) / Math.max(dt, 0.008) / 1000, -4, 4)
			scrolled = scroll
			eyeX.step((pointer.inside ? pointer.x : held.x) * 40, dt)
			eyeY.step((pointer.inside ? pointer.y : held.y) * 16, dt)
			scene.eye = [eyeX.x, eyeY.x]

			// The bead.
			if (elected >= 0) {
				const goal = garments[elected]
				if (bead.falling) {
					bead.falling = false
					bead.fall = 0
					bead.x.x = rails[0].left + 16
					bead.x.v = 0
				}
				const before = bead.x.x
				if (still) bead.x.x = goal.x
				else bead.x.step(goal.x, dt)
				bead.spin += (bead.x.x - before) / 12
				bead.shown = Math.min(1, bead.shown + dt * 5)
				if (Math.abs(bead.y - goal.rail) > 1) bead.y += (goal.rail - bead.y) * Math.min(1, dt * 9)
				if (arrived !== elected && Math.abs(bead.x.x - goal.x) < 12) {
					arrived = elected
					if (!still) {
						goal.air.v += 3.2
						goal.sway.v += clamp(bead.x.v * 0.0016, -0.9, 0.9)
						goal.glow.v += 9
					}
				}
			} else {
				arrived = -1
				bead.falling = true
				bead.fall += 1500 * dt
				bead.y -= bead.fall * dt
				bead.x.x += dt * 60
				bead.shown = Math.max(0, bead.shown - dt * 1.6)
			}

			let moving = Math.abs(bead.x.v) > 2 || (bead.shown > 0 && bead.falling) || !eyeX.still((pointer.inside ? pointer.x : held.x) * 40, 0.05)
			garments.forEach((garment, index) => {
				const off = down[index] ?? false
				const near = pointer.inside ? clamp(((pointer.x * frame.width) / 2 - garment.x) / (garment.width * 1.6), -1, 1) : held.x * 0.7
				const fill = off ? 0.1 : 1, colour = off ? 1 : 0, lean = off ? -0.12 : 0
				if (still) {
					garment.air.x = fill
					garment.grey.x = colour
					garment.sway.x = lean
					return
				}
				garment.sway.v += rush * (index % 2 ? 0.2 : -0.2)
				garment.air.step(clock > index * 0.12 ? fill : 0, dt)
				garment.grey.step(colour, dt)
				garment.sway.step(lean, dt)
				garment.hem.step(-garment.sway.v * 24, dt)
				garment.yaw.step(near * 0.5, dt)
				garment.glow.step(0, dt)
				garment.sway.x = clamp(garment.sway.x, -0.42, 0.42)
				if (!garment.air.still(fill) || !garment.sway.still(lean) || !garment.yaw.still(near * 0.5) || !garment.grey.still(colour)) moving = true
				if (!scene.quick) garment.item.style.setProperty("--swing", `${(garment.sway.x * 40).toFixed(2)}deg`)
			})

			if (cat && !still) {
				const { actor } = cat
				const dx = clamp(((pointer.x * frame.width) / 2 - actor.x) / 300, -1, 1), dy = clamp(((pointer.y * frame.height) / 2 - actor.y - actor.size * 0.7) / 260, -1, 1)
				actor.step(dt, parts.calm ? [0, 0] : pointer.inside ? [dx, dy] : [Math.sin(clock * 0.4) * 0.5, 0])
				// Not while it is dozing off: every landing sets the clothes swinging.
				if (!parts.calm && clock > nextHop && rest.level > 0.6) {
					const row = garments.filter((garment) => garment.row === 0)
					let next = cat.stop + cat.step
					if (next < 0 || next >= row.length) {
						cat.step = -cat.step
						next = cat.stop + cat.step
					}
					const goal = row[next]
					if (goal) {
						cat.stop = next
						actor.hop(goal.x + goal.width * 0.24, goal.rail + 4, () => {
							goal.sway.v += cat ? cat.step * 0.5 : 0
						})
					}
					nextHop = clock + 5 + Math.random() * 7
				}
			}
			const jumping = cat?.actor.jumping ?? false
			scene.calm = !moving && !pointer.inside && !jumping
			if (rush) rest.stir()
			// A cat keeps breathing for a while; without one an idle rack just stops.
			if (still || !cat || parts.calm) return !still && moving
			const awake = rest.step(dt)
			cat.actor.level = rest.level
			return moving || jumping || awake
		},

		draw(ink) {
			for (const line of rails) {
				const length = line.right - line.left
				ink.drawClay(bar, place(line.left + length / 2, line.y, -8, 0, 0, 0, length, line.radius, line.radius), { color: INK, gloss: 0.5, sheen: 0.6 })
				for (const x of [line.left, line.right]) ink.drawClay(knob, place(x, line.y, -8, 0, 0, 0, 20, 40, 20), { color: INK, gloss: 0.55, sheen: 0.6 })
			}
			garments.forEach((garment, index) => {
				const full = clamp(garment.air.x, 0, 1)
				ink.drawCushion(garment.model, place(garment.x, garment.rail, 0, garment.yaw.x, 0, garment.sway.x), {
					width: garment.width, height: garment.height, pivot: [0.5, garment.grip], puff: 0.82,
					air: Math.max(0.02, garment.air.x), lit: clamp(garment.air.x * 1.2 + garment.grey.x, 0, 1), grey: garment.grey.x * 0.85, sheen: 0.4 * full + 0.1,
					knit: [garment.width / 42, 0.2, (KNIT[index % KNIT.length] ?? 0.5) * 0.9, 0.5],
					bend: [clamp(garment.hem.x, -30, 30), 0, clamp(garment.hem.x * 0.006, -0.4, 0.4)],
					glow: clamp(garment.glow.x, 0, 1.2),
				})
			})
			if (bead.shown > 0) {
				ink.drawClay(knob, place(bead.x.x, bead.y, 6, 0, 0, bead.spin, 27), { color: BERRY, gloss: 0.95, sheen: 0.6, ink: 2, unit: 27, fade: bead.shown })
			}
			if (cat) {
				cat.actor.z = -4
				cat.actor.draw(ink, cat.parts)
			}
		},

		shown() {
			rail.dataset.depth = "on"
		},
	}

	function sit(): void {
		const spot = garments.filter((garment) => garment.row === 0)[cat?.stop ?? 0]
		if (!cat || !spot) return
		cat.actor.x = spot.x + spot.width * 0.24
		cat.actor.y = spot.rail + 4
	}

	if (!still) {
		const options = { signal: listeners.signal, passive: true } as const
		rail.addEventListener("pointermove", (event) => {
			if (event.pointerType === "touch") return
			const box = canvas.getBoundingClientRect()
			const x = ((event.clientX - box.left) / box.width) * 2 - 1, y = 1 - ((event.clientY - box.top) / box.height) * 2
			const brush = pointer.inside ? clamp(((x - pointer.x) * frame.width) / 2, -50, 50) : 0
			for (const garment of garments) {
				const inside = Math.abs((x * frame.width) / 2 - garment.x) < garment.width * 0.5 && (y * frame.height) / 2 < garment.top && (y * frame.height) / 2 > garment.top - garment.height
				if (inside) garment.sway.v += brush * 0.012
			}
			pointer.x = x
			pointer.y = y
			pointer.inside = true
			rest.stir()
			view?.wake()
		}, options)
		rail.addEventListener("pointerleave", () => {
			pointer.inside = false
			view?.wake()
		}, options)
		window.addEventListener("scroll", () => view?.wake(), options)
	}

	view = stage.add(canvas, scene)
	view.wake()

	function stop(): void {
		if (stopped) return
		stopped = true
		listeners.abort()
		leaveStage(gone)
		delete rail.dataset.depth
		if (view && stage) {
			rest.stop()
			stage.remove(view)
			for (const garment of garments) painter.drop(garment.model)
			painter.drop(bar)
			painter.drop(knob)
			if (cat) returnCat(painter)
		}
	}

	return {
		set(nextDown, nextElected) {
			nextDown.forEach((off, index) => {
				if (off === (down[index] ?? false) || still) return
				const garment = garments[index]
				if (!garment) return
				garment.sway.v += off ? -1.5 : 1.2
				if (!off) garment.air.v += 5
			})
			rest.stir()
			down = nextDown
			elected = nextElected
			view?.wake()
		},
		stop,
	}
}
