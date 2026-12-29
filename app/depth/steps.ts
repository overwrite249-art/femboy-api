/**
 * The four steps, acted out by one request. The same berry bead that rolls
 * along the routing rail hops from card to card, and on each card a thing
 * does its job: the key turns, the piggy bank takes a coin, the signpost
 * swings round, the receipt is printed.
 *
 * It runs once when the section comes into view and again when somebody asks
 * for it. In between nothing moves, so nothing is drawn.
 */

import { ball, blend, block, limb, sculpt, tube } from "./clay.ts"
import type { Solid } from "./clay.ts"
import { watchLean } from "./lean.ts"
import { Spring, clamp, ease, multiply, place } from "./math.ts"
import type { Mat4 } from "./math.ts"
import { leaveStage, openStage, rgb } from "./stage.ts"
import type { ClayModel, Painter, Scene, View } from "./stage.ts"

export type StepsParts = {
	/** The element the canvas sits in; it is also what gets clicked. */
	box: HTMLElement
	canvas: HTMLCanvasElement
	/** One per step: the tray the thing stands in. */
	trays: HTMLElement[]
	/** The cards, marked while the request is on them. */
	cards: HTMLElement[]
	insist: boolean
	still: boolean
	onGone: () => void
}

const GOLD = rgb("#f6b740"), PINK = rgb("#ff9db4"), SNOUT = rgb("#ff7f9c"), INK = rgb("#2a2550"), BERRY = rgb("#e0245e")
const WOOD = rgb("#d99a5b"), LAVENDER = rgb("#b7a3ec"), OLIVE = rgb("#a9c44c"), PAPER = rgb("#fffaf6"), CORAL = rgb("#ff5a78")

/** Things are modelled standing on y = 0 and about one unit tall. */
function keySolid(): Solid {
	const heart = (t: number): [number, number, number] => {
		const a = t * Math.PI * 2, s = 0.0142
		return [16 * Math.sin(a) ** 3 * s, 0.77 + (13 * Math.cos(a) - 5 * Math.cos(2 * a) - 2 * Math.cos(3 * a) - Math.cos(4 * a)) * s, 0]
	}
	const bow = Array.from({ length: 22 }, (_, i) => limb(heart(i / 22), heart((i + 1) / 22), 0.058, 0.058))
	return blend(
		0.03,
		(x, y, z) => {
			let d = Infinity
			for (const part of bow) d = Math.min(d, part(x, y, z))
			return d
		},
		limb([0, 0.52, 0], [0, 0.07, 0], 0.054, 0.054),
		ball(0, 0.47, 0, 0.098, 0.05, 0.098),
		limb([0, 0.11, 0], [0.17, 0.11, 0], 0.046, 0.046),
		limb([0, 0.26, 0], [0.12, 0.26, 0], 0.046, 0.046),
	)
}

function pigSolid(): Solid {
	const pair = (make: (side: number) => Solid) => [make(-1), make(1)] as const
	return blend(
		0.05,
		ball(0, 0.4, 0, 0.39, 0.31, 0.31),
		ball(0, 0.36, 0.29, 0.135, 0.1, 0.09),
		...pair((s) => limb([s * 0.2, 0.18, 0.12], [s * 0.21, 0.07, 0.14], 0.085, 0.075)),
		...pair((s) => limb([s * 0.2, 0.18, -0.12], [s * 0.21, 0.07, -0.13], 0.085, 0.075)),
		...pair((s) => limb([s * 0.22, 0.62, 0.1], [s * 0.31, 0.74, 0.13], 0.085, 0.028)),
	)
}

/** A board that points to the right. */
function boardSolid(): Solid {
	const slab = block(0, 0, 0, 0.34, 0.095, 0.034, 0.024)
	return (x, y, z) => Math.max(slab(x, y, z), (x + Math.abs(y) * 0.95 - 0.33) * 0.725)
}

/** How far the paper leans towards you at a height. */
const curl = (y: number) => 0.045 * Math.sin(y * 7.2 + 0.4) + 0.05 * Math.max(0, 0.2 - y) * 4

/** The strip hangs down from y = 0, so printing it is only a stretch. */
function paperSolid(): Solid {
	return (x, y, z) => {
		const teeth = Math.abs(((x * 10 + 100) % 1) - 0.5) * 0.06
		return Math.max(Math.abs(x) - 0.27, y - 0.93, 0.03 + teeth - y, Math.abs(z - curl(y)) * 0.9 - 0.021)
	}
}

const idle = () => new Promise<void>((resolve) => {
	if ("requestIdleCallback" in window) requestIdleCallback(() => resolve(), { timeout: 120 })
	else setTimeout(resolve, 16)
})

type Thing = { x: number; floor: number; size: number; near: number; yaw: Spring; pitch: Spring; squash: Spring; act: Spring; grow: Spring }

/** Seconds the request spends on a card before it moves on. */
const PAUSE = [0.95, 1.25, 1.15, 1.5]

export async function mountSteps(parts: StepsParts): Promise<() => void> {
	const { box, canvas, trays, cards, still } = parts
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
	const owned: ClayModel[] = []
	const model = async (make: () => Parameters<Painter["clay"]>[0]): Promise<ClayModel> => {
		await idle()
		const made = painter.clay(make())
		// Left while it was being modelled: nobody else would clean this up.
		if (stopped) painter.drop(made)
		else owned.push(made)
		return made
	}
	const key = await model(() => sculpt(keySolid(), [-0.34, -0.02, -0.14], [0.34, 1.04, 0.14], 0.0175))
	const pig = await model(() => sculpt(pigSolid(), [-0.46, -0.04, -0.38], [0.46, 0.82, 0.44], 0.0205))
	const board = await model(() => sculpt(boardSolid(), [-0.38, -0.13, -0.08], [0.38, 0.13, 0.08], 0.0155))
	const paper = await model(() => sculpt(paperSolid(), [-0.32, -0.02, -0.14], [0.32, 0.98, 0.16], 0.0165))
	const round = await model(() => sculpt(ball(0, 0, 0, 0.5), [-0.6, -0.6, -0.6], [0.6, 0.6, 0.6], 0.075))
	const rod = await model(() => tube(Array.from({ length: 9 }, (_, i) => [i / 8 - 0.5, 0, 0] as const), () => 1, 18))
	if (stopped) return stop

	const frame = { width: 1, height: 1 }
	const pointer = { x: 0, y: 0, inside: false }
	const held = still ? { x: 0, y: 0 } : watchLean(() => view?.visible ?? false, () => view?.wake(), listeners.signal)
	const eyeX = new Spring(0, 26, 10), eyeY = new Spring(0, 26, 10)
	const things: Thing[] = trays.map(() => ({
		x: 0, floor: 0, size: 100, near: 0,
		yaw: new Spring(0, 42, 7), pitch: new Spring(0, 42, 8), squash: new Spring(0, 300, 13), act: new Spring(1, 46, 7.5), grow: new Spring(0, 120, 11),
	}))
	let clock = 0
	/** The card the request is on or flying to; -1 between journeys. */
	let on = -1
	let landed = 0
	let hop: { from: [number, number]; to: [number, number]; start: number; time: number; high: number } | null = null
	const bead = { x: 0, y: 0, lift: 0, shown: 0, spin: 0, squash: new Spring(0, 340, 14) }
	let coin = -1
	let played = false

	const RADIUS = 13
	const seat = (index: number): [number, number] => {
		const thing = things[index]
		return [thing.x - thing.size * 0.7, thing.floor + RADIUS]
	}
	function mark(index: number): void {
		cards.forEach((card, at) => {
			if (at === index) card.dataset.now = ""
			else delete card.dataset.now
		})
	}
	function fly(index: number): void {
		const to = seat(index)
		const from: [number, number] = on < 0 ? [to[0] - 54, to[1] + 78] : [bead.x, bead.y]
		const far = Math.hypot(to[0] - from[0], to[1] - from[1])
		on = index
		hop = { from, to, start: clock, time: clamp(0.36 + far / 1300, 0.42, 0.85), high: index === 0 ? 22 : 62 }
	}
	/** Sends one request through all four steps. */
	function play(): void {
		if (still || !things.length) return
		on = -1
		coin = -1
		bead.shown = 0
		const last = things[3]
		if (last) last.act.x = 0.42
		fly(0)
		view?.wake()
	}
	function arrive(index: number): void {
		const thing = things[index]
		landed = clock
		bead.squash.v -= 6
		mark(index)
		thing.squash.v -= 2.6
		if (index === 0) thing.act.x = 0
		if (index === 1) coin = clock
		if (index === 2) {
			thing.act.x = 0
			thing.act.v = 3
		}
	}

	const scene: Scene = {
		eye: [0, 0],
		light: [-0.42, 0.6, 0.68],
		// Close behind, so shadows stay in the tray and off the text below it.
		wall: { z: -13, blur: 8, color: [0.36, 0.14, 0.34], strength: 0.34 },

		resize(width, height) {
			frame.width = width
			frame.height = height
			trays.forEach((tray, index) => {
				let left = 0, top = 0
				for (let node: HTMLElement | null = tray; node && node !== box; node = node.offsetParent as HTMLElement | null) {
					left += node.offsetLeft
					top += node.offsetTop
				}
				const thing = things[index]
				thing.x = left + tray.offsetWidth / 2 - canvas.offsetLeft - width / 2
				thing.floor = height / 2 - (top + tray.offsetHeight - 20 - canvas.offsetTop)
				// Taller than its tray on purpose: it stands in front of the card.
				thing.size = tray.offsetHeight * 0.94
			})
			if (on >= 0) {
				const [x, y] = seat(on)
				if (hop) hop.to = [x, y]
				else {
					bead.x = x
					bead.y = y
				}
			}
		},

		step(dt) {
			clock += dt
			const aimX = (pointer.inside ? pointer.x : held.x) * 40, aimY = (pointer.inside ? pointer.y : held.y) * 16
			eyeX.step(aimX, dt)
			eyeY.step(aimY, dt)
			scene.eye = [eyeX.x, eyeY.x]
			if (still) {
				for (const thing of things) thing.grow.x = 1
				return false
			}
			let moving = !eyeX.still(aimX, 0.05) || !eyeY.still(aimY, 0.05) || on >= 0
			things.forEach((thing, index) => {
				const px = (pointer.x * frame.width) / 2 - thing.x, py = (pointer.y * frame.height) / 2 - thing.floor - thing.size / 2
				const turn = pointer.inside ? clamp(px / 260, -1, 1) * 0.55 : held.x * 0.5
				const nod = pointer.inside ? clamp(-py / 300, -1, 1) * 0.16 : 0
				const up = clock > 0.1 + index * 0.13 ? 1 : 0
				// The receipt waits for the request; everything else springs back.
				const act = index === 3 && on >= 0 && !(on === 3 && !hop) ? 0.42 : 1
				thing.yaw.step(turn, dt)
				thing.pitch.step(nod, dt)
				thing.squash.step(0, dt)
				thing.act.step(act, dt)
				thing.grow.step(up, dt)
				if (!thing.yaw.still(turn) || !thing.pitch.still(nod) || !thing.squash.still(0) || !thing.act.still(act) || !thing.grow.still(1)) moving = true
			})
			if (!played && things.every((thing) => thing.grow.x > 0.9)) {
				played = true
				play()
			}

			if (on >= 0) {
				bead.squash.step(0, dt)
				if (hop) {
					const t = clamp((clock - hop.start) / hop.time, 0, 1)
					const before = bead.x
					bead.x = hop.from[0] + (hop.to[0] - hop.from[0]) * t
					bead.y = hop.from[1] + (hop.to[1] - hop.from[1]) * t + 4 * hop.high * t * (1 - t)
					// Up in the air it passes in front of the things.
					bead.lift = 6 + 128 * t * (1 - t)
					bead.spin -= (bead.x - before) / RADIUS
					bead.shown = Math.min(1, bead.shown + dt * 6)
					if (t >= 1) {
						hop = null
						arrive(on)
					}
				} else if (clock - landed > (PAUSE[on] ?? 1)) {
					if (on < things.length - 1) fly(on + 1)
					else {
						on = -1
						mark(-1)
					}
				} else if (on === things.length - 1) {
					// Settled: there is nothing left to carry.
					bead.shown = 1 - ease(0.35, 0.8, clock - landed)
				}
			}
			if (coin >= 0 && clock - coin > 1) coin = -1
			return moving || coin >= 0
		},

		draw(ink) {
			/** Puts a model on a thing, in the thing's own units. */
			const stand = (thing: Thing, lean = 0): { root: Mat4; unit: number; line: number } => {
				const grown = Math.max(0.001, thing.grow.x), unit = thing.size * grown
				const wide = unit * (1 - thing.squash.x * 0.5), tall = unit * (1 + thing.squash.x)
				return { root: place(thing.x, thing.floor, 0, thing.yaw.x, thing.pitch.x, lean, wide, tall, wide), unit, line: Math.max(1.6, thing.size * 0.019) }
			}
			const at = (root: Mat4, ...spot: Parameters<typeof place>) => multiply(root, place(...spot))
			const [first, second, third, fourth] = things

			if (first) {
				const { root, unit, line } = stand(first, 0.17)
				// One full turn in the lock.
				const turned = (1 - first.act.x) * Math.PI * -2
				ink.drawClay(key, at(root, 0, 0.02, 0, turned), { color: GOLD, gloss: 0.8, sheen: 0.6, ink: line, unit })
			}

			if (second) {
				const { root, unit, line } = stand(second)
				const face = at(root, 0, 0, 0, -0.32)
				ink.drawClay(pig, face, { color: PINK, gloss: 0.4, sheen: 0.55, ink: line, unit })
				ink.drawClay(round, at(face, 0, 0.36, 0.352, 0, 0, 0, 0.2, 0.15, 0.09), { color: SNOUT, gloss: 0.3, sheen: 0.4 })
				for (const side of [-1, 1]) {
					ink.drawClay(round, at(face, side * 0.045, 0.362, 0.392, 0, 0, 0, 0.034, 0.052, 0.03), { color: INK })
					ink.drawClay(round, at(face, side * 0.165, 0.505, 0.25, 0, 0, 0, 0.058, 0.076, 0.05), { color: INK, gloss: 0.9 })
				}
				ink.drawClay(round, at(face, 0, 0.688, 0.09, 0, -0.32, 0, 0.24, 0.035, 0.05), { color: INK })
				if (coin >= 0) {
					const t = clock - coin, fall = Math.min(1, t / 0.5)
					const y = 1.28 - fall * fall * 0.62
					if (y > 0.69) ink.drawClay(round, at(root, 0.02, y, 0.08, t * 7, 0, 0, 0.23, 0.23, 0.05), { color: GOLD, gloss: 0.9, sheen: 0.6, ink: line, unit: unit * 0.23, fade: ease(0, 0.12, t) })
				}
			}

			if (third) {
				const { root, unit, line } = stand(third)
				ink.drawClay(rod, at(root, 0, 0.47, -0.02, 0, 0, Math.PI / 2, 0.96, 0.042, 0.042), { color: WOOD, sheen: 0.35, gloss: 0.15 })
				ink.drawClay(round, at(root, 0, 0.96, -0.02, 0, 0, 0, 0.13), { color: GOLD, gloss: 0.8, sheen: 0.5, ink: line, unit: unit * 0.13 })
				ink.drawClay(round, at(root, 0, 0, -0.02, 0, 0, 0, 0.4, 0.11, 0.3), { color: OLIVE, sheen: 0.35, ink: line, unit: unit * 0.4 })
				const swing = 1 - third.act.x
				const boards = [[0.8, 0.12, CORAL, 1], [0.58, Math.PI - 0.16, LAVENDER, -1.6], [0.36, -0.1, OLIVE, 2.1]] as const
				for (const [y, rest, color, way] of boards) {
					ink.drawClay(board, at(root, 0, y, 0.035, rest + swing * way * 1.7), { color, gloss: 0.35, sheen: 0.45, ink: line, unit })
				}
			}

			if (fourth) {
				const { root, unit, line } = stand(fourth, 0.06)
				const long = clamp(fourth.act.x, 0.05, 1.15)
				// It hangs from the printer's roll, so it grows downwards.
				const sheet = at(root, 0, 0.98 - 0.93 * long, 0, 0, 0, 0, 1, long, 1)
				ink.drawClay(paper, sheet, { color: PAPER, gloss: 0.1, sheen: 0.35, ink: line, unit })
				const rows = [[0.74, 0.3, INK], [0.62, 0.38, INK], [0.5, 0.24, INK], [0.32, 0.36, BERRY]] as const
				for (const [y, wide, color] of rows) {
					ink.drawClay(rod, at(sheet, wide / 2 - 0.19, y, curl(y) + 0.03, 0, 0, 0, wide, 0.017 / Math.max(0.4, long), 0.012), { color })
				}
				ink.drawClay(rod, at(root, 0, 0.965, 0, 0, 0, 0, 0.7, 0.085, 0.085), { color: LAVENDER, gloss: 0.5, sheen: 0.5 })
				for (const side of [-1, 1]) ink.drawClay(round, at(root, side * 0.35, 0.965, 0, 0, 0, 0, 0.08, 0.24, 0.24), { color: INK, gloss: 0.5, sheen: 0.5 })
			}

			if (on >= 0 && bead.shown > 0.01) {
				const across = RADIUS * 2 * (0.55 + 0.45 * bead.shown), s = bead.squash.x
				ink.drawClay(round, place(bead.x, bead.y + (s * across) / 2, bead.lift, 0, 0, bead.spin, across * (1 - s * 0.5), across * (1 + s), across), { color: BERRY, gloss: 0.95, sheen: 0.6, ink: 2, unit: across, fade: bead.shown })
			}
		},

		shown() {
			box.dataset.depth = "on"
		},
	}

	if (!still) {
		const options = { signal: listeners.signal, passive: true } as const
		box.addEventListener("pointermove", (event) => {
			if (event.pointerType === "touch") return
			const area = canvas.getBoundingClientRect()
			pointer.x = ((event.clientX - area.left) / area.width) * 2 - 1
			pointer.y = 1 - ((event.clientY - area.top) / area.height) * 2
			pointer.inside = true
			view?.wake()
		}, options)
		box.addEventListener("pointerleave", () => {
			pointer.inside = false
			view?.wake()
		}, options)
		// A click sends the next request, unless one is still on its way.
		box.addEventListener("click", () => {
			if (on < 0 && played) play()
		}, options)
	}

	view = stage.add(canvas, scene)
	view.wake()

	function stop(): void {
		if (stopped) return
		stopped = true
		listeners.abort()
		leaveStage(gone)
		delete box.dataset.depth
		mark(-1)
		if (view && stage) stage.remove(view)
		for (const made of owned) painter.drop(made)
	}
	return stop
}
