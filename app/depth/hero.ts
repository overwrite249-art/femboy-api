/**
 * The hero: a rail across the page, the knitted sweater on it, the name in
 * balloon letters, and a cat that lives on them.
 *
 * Every object starts as an exact copy of the flat artwork it replaces, in
 * the same place, and then fills with air. All positions are read from the
 * page, so the layout stays in CSS and works at every width.
 */

import { CatActor, borrowCat, returnCat } from "./cat.ts"
import type { CatParts, Coat } from "./cat.ts"
import { tube } from "./clay.ts"
import { inflating } from "./inflate.ts"
import { watchLean } from "./lean.ts"
import { Spring, clamp, ease as blend, place } from "./math.ts"
import { Rest } from "./rest.ts"
import { unhurried } from "./slice.ts"
import { leaveStage, openStage, rgb } from "./stage.ts"
import type { ClayModel, CushionModel, Painter, Scene, View } from "./stage.ts"

export type HeroParts = {
	hero: HTMLElement
	canvas: HTMLCanvasElement
	sweater: HTMLImageElement
	word: HTMLElement
	/** The rail drawn across the hero; narrow layouts hang one on `art` instead. */
	rail: HTMLElement
	art: HTMLElement
	tag: HTMLElement
	/** Things the cat must not sit in front of. */
	avoid: HTMLElement[]
	insist: boolean
	still: boolean
	cat: Coat | null
	/** Cats sit still, as set in the preferences. */
	calm: boolean
	onGone: () => void
	onPet: (x: number, y: number) => void
}

type Letter = {
	model: CushionModel
	x: number; y: number; width: number; height: number
	air: Spring; squash: Spring; tilt: Spring; delay: number
	/** Where a cat can stand: offset from the middle, and height, in pixels. */
	seat: [number, number] | null
}

const BLUSH = "#ffe3e9"
const CORAL_SHADE: [number, number, number] = [0.42, 0.05, 0.19]

const idle = () => new Promise<void>((resolve) => {
	if ("requestIdleCallback" in window) requestIdleCallback(() => resolve(), { timeout: 120 })
	else setTimeout(resolve, 16)
})

/** Draws one letter on its own canvas, exactly as the browser sets it. */
export function glyph(character: string, family: string, size: number): { canvas: HTMLCanvasElement; left: number; ascent: number; width: number; height: number } | null {
	const probe = document.createElement("canvas").getContext("2d")
	if (!probe) return null
	const scale = Math.min(1, 460 / size)
	const px = size * scale
	probe.font = `400 ${px}px ${family}`
	const box = probe.measureText(character)
	const pad = Math.ceil(px * 0.03)
	const width = Math.ceil(box.actualBoundingBoxLeft + box.actualBoundingBoxRight) + pad * 2
	const height = Math.ceil(box.actualBoundingBoxAscent + box.actualBoundingBoxDescent) + pad * 2
	if (width <= pad * 2 || height <= pad * 2) return null
	const canvas = document.createElement("canvas")
	canvas.width = width
	canvas.height = height
	const context = canvas.getContext("2d")
	if (!context) return null
	context.font = probe.font
	context.fillStyle = BLUSH
	context.fillText(character, pad + box.actualBoundingBoxLeft, pad + box.actualBoundingBoxAscent)
	return {
		canvas,
		left: (box.actualBoundingBoxLeft + pad) / scale,
		ascent: (box.actualBoundingBoxAscent + pad) / scale,
		width: width / scale,
		height: height / scale,
	}
}

/** The flattest spot near the top middle of a letter. */
export function findSeat(model: CushionModel, width: number, height: number): [number, number] | null {
	const { alpha, fieldWidth: w, fieldHeight: h } = model.cushion
	const top = (x: number) => {
		for (let y = 0; y < h; y += 1) if (alpha[y * w + x] > 150) return y
		return h
	}
	let best: [number, number] | null = null
	const reach = Math.round(w * 0.12)
	for (let x = Math.round(w * 0.22); x <= Math.round(w * 0.78); x += 1) {
		const here = top(x)
		const slope = Math.abs(top(Math.max(0, x - reach)) - here) + Math.abs(top(Math.min(w - 1, x + reach)) - here)
		const score = here + slope * 1.4 + Math.abs(x - w / 2) * 0.25
		if (!best || score < best[1]) best = [x, score]
	}
	if (!best) return null
	return [((best[0] + 0.5) / w - 0.5) * width, (0.5 - top(best[0]) / h) * height]
}

export async function mountHero(parts: HeroParts): Promise<() => void> {
	const { hero, canvas, sweater: picture, word, rail, tag, still } = parts
	const gone = () => {
		stop()
		parts.onGone()
	}
	const stage = openStage(parts.insist, gone)
	if (!stage) return () => undefined
	const painter = stage.painter
	let view: View | null = null
	let stopped = false
	const listeners = new AbortController()

	/** Page geometry in unzoomed pixels relative to the canvas centre, y up. */
	const frame = { width: 1, height: 1 }
	const locate = (element: Element | Range) => {
		const outer = hero.getBoundingClientRect(), box = element.getBoundingClientRect()
		const zoom = outer.width / (hero.offsetWidth || outer.width) || 1
		return {
			x: (box.left + box.width / 2 - outer.left) / zoom - frame.width / 2,
			y: frame.height / 2 - (box.top + box.height / 2 - outer.top) / zoom,
			width: box.width / zoom,
			height: box.height / zoom,
		}
	}

	await Promise.all([picture.decode().catch(() => undefined), document.fonts.ready])
	await idle()
	if (stopped) return stop
	const knitted = await unhurried(inflating(picture, picture.naturalWidth, picture.naturalHeight, { detail: 256, cells: 84, crease: 0.07 }))
	if (stopped) return stop
	const sweater = painter.cushion(picture, picture.naturalWidth, picture.naturalHeight, knitted)
	const bar: ClayModel = painter.clay(tube(Array.from({ length: 9 }, (_, i) => [i / 8 - 0.5, 0, 0] as const), () => 1, 18))
	let cat: { actor: CatActor; parts: CatParts } | null = null
	if (parts.cat && !stopped) {
		const borrowed = await borrowCat(painter)
		if (stopped) {
			returnCat(painter)
			return stop
		}
		cat = { actor: new CatActor(120, parts.cat), parts: borrowed.parts }
		cat.actor.still = still || parts.calm
	}

	/** A letter's model and its size at the font size it was drawn for. */
	type Drawn = { model: CushionModel; left: number; ascent: number; width: number; height: number; size: number }
	/** One per different character; null for one with nothing to see. */
	const drawn = new Map<string, Drawn | null>()
	async function drawLetters(): Promise<void> {
		const style = getComputedStyle(word), size = Number.parseFloat(style.fontSize)
		for (const character of new Set(word.textContent ?? "")) {
			if (!character.trim() || drawn.has(character)) continue
			const made = glyph(character, style.fontFamily, size)
			const shape = made && await unhurried(inflating(made.canvas, made.canvas.width, made.canvas.height, { detail: 190, cells: 52, crease: 0 }))
			if (stopped) return
			drawn.set(character, made && shape ? { ...made, size, model: painter.cushion(made.canvas, made.width, made.height, shape) } : null)
		}
	}

	let letters: Letter[] = []
	/** Puts the letters where the page has them. The models only change size. */
	function setLetters(): void {
		const style = getComputedStyle(word)
		const size = Number.parseFloat(style.fontSize)
		const node = word.firstChild
		const measure = document.createElement("canvas").getContext("2d")
		if (!node || !measure) return
		measure.font = `400 ${size}px ${style.fontFamily}`
		const metrics = measure.measureText("x")
		const range = document.createRange()
		const made: Letter[] = []
		let offset = 0
		for (const character of word.textContent ?? "") {
			range.setStart(node, offset)
			range.setEnd(node, offset + character.length)
			offset += character.length
			const shape = drawn.get(character)
			if (!shape) continue
			const box = locate(range), grown = size / shape.size, slot = made.length
			const width = shape.width * grown, height = shape.height * grown
			const baseline = box.y + box.height / 2 - (box.height - metrics.fontBoundingBoxAscent - metrics.fontBoundingBoxDescent) / 2 - metrics.fontBoundingBoxAscent
			const left = box.x - box.width / 2 - shape.left * grown
			const kept = letters[slot]
			made.push({
				model: shape.model,
				x: left + width / 2, y: baseline + shape.ascent * grown - height / 2, width, height,
				air: kept?.air ?? new Spring(0, 150, 9.5), squash: kept?.squash ?? new Spring(0, 260, 9), tilt: kept?.tilt ?? new Spring(0, 90, 6),
				delay: 0.35 + slot * 0.085,
				seat: findSeat(shape.model, width, height),
			})
		}
		letters = made
	}
	await drawLetters()
	if (stopped) return stop

	/* ------------------------------------------------------------- motion */

	const pointer = { x: 0, y: 0, inside: false }
	const yaw = new Spring(0, 34, 6.4), pitch = new Spring(0, 40, 7), sway = new Spring(0, 16, 1.5), hem = new Spring(0, 26, 2.6), push = new Spring(0, 30, 3.2)
	const air = new Spring(0, 90, 8.5), lamp = new Spring(0, 14, 7.4)
	const stir = () => {
		stirred = clock
		rest.stir()
		view?.wake()
	}
	const rest = new Rest(() => {
		if (!view?.stage.posed) view?.wake()
	})
	const lean = still ? { x: 0, y: 0 } : watchLean(() => view?.visible ?? false, stir, listeners.signal)
	const eyeX = new Spring(0, 26, 10), eyeY = new Spring(0, 26, 10)
	let spin = 0, spinSpeed = 0
	let drag: { id: number; x: number; from: number; moved: number } | null = null
	let clock = 0
	let scrolled = window.scrollY
	let perch = -1
	let nextHop = 7
	/** Last time anything but the breeze moved. */
	let stirred = 0
	/** grip: where along its height the picture meets the rail. */
	let home = { x: 0, width: 1, height: 1, grip: 0.05 }
	const tagSwing = new Spring(0, 30, 2.4)
	let bars = { y: 0, radius: 4 }

	/** Layout position in the hero, ignoring transforms (the artwork sways). */
	function offset(element: HTMLElement): { left: number; top: number } {
		let left = 0, top = 0
		for (let node: HTMLElement | null = element; node && node !== hero; node = node.offsetParent as HTMLElement | null) {
			left += node.offsetLeft
			top += node.offsetTop
		}
		return { left, top }
	}

	/** Letters with room for the cat: on screen and clear of text and tag. */
	function seats(): number[] {
		if (!cat) return []
		const size = cat.actor.size
		const blocks = parts.avoid.map(locate)
		return letters.flatMap((letter, index) => {
			if (!letter.seat) return []
			const x = letter.x + letter.seat[0], y = letter.y + letter.seat[1]
			if (Math.abs(x) > frame.width / 2 - size * 0.45 || y < -frame.height / 2 + 6) return []
			const top = y + size * 1.02
			const free = blocks.every((block) =>
				Math.abs(block.x - x) > block.width / 2 + size * 0.42 || block.y - block.height / 2 > top || block.y + block.height / 2 < y)
			return free ? [index] : []
		})
	}
	function sit(index: number): void {
		const letter = letters[index]
		if (!cat || !letter?.seat) return
		perch = index
		cat.actor.x = letter.x + letter.seat[0]
		cat.actor.y = letter.y + letter.seat[1] - 3
	}
	function hopTo(index: number): void {
		const letter = letters[index]
		if (!cat || !letter?.seat || index === perch) return
		const leaving = letters[perch]
		if (leaving) leaving.squash.v -= 1.6
		perch = index
		cat.actor.hop(letter.x + letter.seat[0], letter.y + letter.seat[1] - 3, () => {
			letter.squash.v -= 3.6
			letter.tilt.v += (Math.random() - 0.5) * 0.8
		})
	}

	const scene: Scene = {
		eye: [0, 0],
		light: [-0.42, 0.6, 0.68],
		wall: { z: -64, blur: 15, color: CORAL_SHADE, strength: 0.34 },

		resize(width, height) {
			frame.width = width
			frame.height = height
			const thickness = rail.offsetHeight || 7
			const railTop = rail.offsetHeight ? offset(rail).top : offset(parts.art).top
			bars = { y: height / 2 - railTop - thickness / 2, radius: thickness * 0.62 }
			// The picture is centred on its `left` by CSS.
			const corner = offset(picture)
			home = {
				x: corner.left - width / 2,
				width: picture.offsetWidth,
				height: picture.offsetHeight,
				grip: (railTop + thickness / 2 - corner.top) / picture.offsetHeight,
			}
			setLetters()
			if (cat) {
				cat.actor.size = clamp(width * 0.095, 56, 128)
				const free = seats()
				if (!free.length) perch = -1
				else sit(free.includes(perch) ? perch : free[Math.floor(free.length / 2)])
			}
		},

		step(dt) {
			clock += dt
			const grow = still ? 1 : air.step(clock > 0.12 ? 1 : 0, dt)
			if (still) {
				air.x = grow
				lamp.x = 1
			} else lamp.step(1, dt)

			// Scrolling drags the clothes along, as it would on a real rail.
			const scroll = window.scrollY
			const rush = clamp((scroll - scrolled) / Math.max(dt, 0.008) / 1000, -4, 4)
			scrolled = scroll
			if (rush || drag || clock < 4) {
				stirred = clock
				rest.stir()
			} else if (cat?.actor.jumping) stirred = clock
			scene.calm = clock - stirred > 3
			const awake = rest.step(dt), ease = rest.level
			if (cat) cat.actor.level = ease
			if (!still) {
				push.v += rush * 1.5
				const breeze = (Math.sin(clock * 0.8) * 0.012 + Math.sin(clock * 0.53 + 1) * 0.009) * ease
				sway.step(breeze, dt)
				hem.step(-sway.v * 26, dt)
				push.step(Math.sin(clock * 0.62) * 0.02 * ease, dt)
				// However hard it is pushed, it stays on its hook.
				for (const [spring, limit] of [[sway, 0.3], [push, 0.55], [hem, 60]] as const) {
					if (Math.abs(spring.x) > limit) {
						spring.x = Math.sign(spring.x) * limit
						spring.v *= -0.2
					}
				}
			}
			yaw.step(drag ? 0 : pointer.inside ? pointer.x * 0.42 : Math.sin(clock * 0.45) * (still ? 0 : 0.1) + lean.x * 0.34, dt)
			pitch.step(pointer.inside ? pointer.y * 0.09 : 0, dt)
			eyeX.step((pointer.inside ? pointer.x : lean.x) * 46, dt)
			eyeY.step((pointer.inside ? pointer.y : lean.y) * 26, dt)
			scene.eye = [eyeX.x, eyeY.x]
			scene.light = [-0.42 + eyeX.x * 0.0036, 0.6 + eyeY.x * 0.004, 0.68]
			if (!drag) {
				spinSpeed *= Math.exp(-dt * 1.5)
				// Let go anywhere and it settles facing front again.
				const rest = Math.round(spin / (Math.PI * 2)) * Math.PI * 2
				if (Math.abs(spinSpeed) < 2.4) spinSpeed += (rest - spin) * dt * 9 - spinSpeed * dt * 2.4
				spin += spinSpeed * dt
			}

			for (const letter of letters) {
				if (still) letter.air.x = 1
				else {
					letter.air.step(clock > letter.delay ? 1 : 0, dt)
					letter.squash.step(0, dt)
					letter.tilt.step(0, dt)
				}
			}
			if (cat) {
				const { actor } = cat
				if (perch >= 0 && !actor.jumping && letters[perch]?.seat) {
					const letter = letters[perch]
					actor.y = letter.y - letter.height / 2 + ((letter.seat?.[1] ?? 0) + letter.height / 2) * (1 + letter.squash.x * 0.5) - 3
				}
				const lookX = clamp((pointer.x * frame.width / 2 - actor.x) / 320, -1, 1), lookY = clamp((pointer.y * frame.height / 2 - actor.y - actor.size * 0.7) / 300, -1, 1)
				actor.step(dt, still || parts.calm ? [0, 0] : pointer.inside ? [lookX, lookY] : [Math.sin(clock * 0.37) * 0.5, 0.05])
				if (!still && !parts.calm && clock > nextHop) {
					const free = seats().filter((index) => index !== perch)
					const near = free.sort((a, b) => Math.abs(a - perch) - Math.abs(b - perch)).slice(0, 2)
					if (near.length) hopTo(near[Math.floor(Math.random() * near.length)])
					nextHop = clock + 7 + Math.random() * 8
				}
			}

			// The paper tag is HTML. Its string is tied to the sweater, so it moves
			// with that point of the knit and swings a little of its own accord.
			const reach = home.height * 0.52, side = home.width * 0.3
			const carried = Math.sin(sway.x) * reach + side * (Math.max(-0.4, Math.cos(yaw.x + spin)) - 1) + hem.x * 0.25
			if (!still) tagSwing.step(clamp(-(sway.v * 0.16 + yaw.v * 0.05), -0.4, 0.4), dt)
			if (!scene.quick) {
				tag.style.setProperty("--carry", `${carried.toFixed(1)}px`)
				tag.style.setProperty("--rise", `${(-Math.sin(sway.x) * side).toFixed(1)}px`)
				tag.style.setProperty("--swing", `${(tagSwing.x * 57).toFixed(2)}deg`)
				tag.style.setProperty("--turn", `${(yaw.x * 24).toFixed(2)}deg`)
				tag.style.setProperty("--nod", `${(push.x * 14).toFixed(2)}deg`)
			}
			// Never stop halfway through a jump or a turn.
			return !still && (awake || drag !== null || Math.abs(spinSpeed) > 0.05 || (cat?.actor.jumping ?? false))
		},

		draw(ink) {
			if (still && !letters.length) return
			for (const letter of letters) {
				const full = clamp(letter.air.x, 0, 1)
				const wide = 1 - letter.squash.x * 0.35, tall = 1 + letter.squash.x * 0.5
				const bob = letter.air.x
				ink.drawCushion(letter.model, place(letter.x, letter.y - letter.height / 2, -6, clamp((pointer.x * frame.width / 2 - letter.x) / 1400, -0.3, 0.3) * bob, 0, letter.tilt.x, wide, tall, wide), {
					width: letter.width, height: letter.height, pivot: [0.5, 1], puff: 0.94, air: Math.max(0, letter.air.x), lit: full, gloss: 0.7, sheen: 0.5,
					// Pale paper to pink vinyl as the air goes in.
					tint: [1, 1 - 0.27 * full, 1 - 0.2 * full],
				})
			}
			ink.drawClay(bar, place(0, bars.y, -8, 0, 0, 0, frame.width * 1.2, bars.radius, bars.radius), { color: rgb("#2a2550"), gloss: 0.5, sheen: 0.7 })
			ink.drawCushion(sweater, place(home.x, bars.y, 0, yaw.x + spin, pitch.x + push.x * 0.4, sway.x), {
				width: home.width, height: home.height, pivot: [0.5, home.grip], puff: 0.8, air: Math.max(0, air.x), lit: clamp(lamp.x, 0, 1), sheen: 0.42,
				knit: [home.width / 47, 0.17, 0.85, 0.75],
				bend: [clamp(hem.x, -46, 46), clamp(push.x * 60, -60, 60), clamp(hem.x * 0.004 + spinSpeed * -0.05, -0.5, 0.5)],
			})
			if (cat && perch >= 0) {
				cat.actor.z = 16
				cat.actor.draw(ink, cat.parts, blend(0.75, 1, letters[perch]?.air.x ?? 1))
			}
		},

		shown() {
			hero.dataset.depth = "on"
		},
	}

	/* -------------------------------------------------------------- input */

	const within = (event: PointerEvent) => {
		const box = hero.getBoundingClientRect()
		return [((event.clientX - box.left) / box.width) * 2 - 1, 1 - ((event.clientY - box.top) / box.height) * 2] as const
	}
	const onCat = (x: number, y: number) => {
		if (!cat || perch < 0) return false
		const px = (x * frame.width) / 2 - cat.actor.x, py = (y * frame.height) / 2 - cat.actor.y
		return Math.abs(px) < cat.actor.size * 0.36 && py > -4 && py < cat.actor.size * 1.02
	}
	const control = (target: EventTarget | null) => target instanceof Element && target.closest("a, button") !== null

	if (!still) {
		const options = { signal: listeners.signal, passive: true } as const
		hero.addEventListener("pointermove", (event) => {
			const [x, y] = within(event)
			// How far it moved since the last event; nothing on the way in.
			const brush = pointer.inside ? clamp(((x - pointer.x) * frame.width) / 2, -60, 60) : 0
			if (Math.abs((x * frame.width) / 2 - home.x) < home.width * 0.5 && !drag) {
				sway.v += brush * 0.006
				hem.v += brush * 1.6
			}
			stir()
			pointer.x = x
			pointer.y = y
			pointer.inside = event.pointerType !== "touch" || drag !== null
			if (drag && drag.id === event.pointerId) {
				const delta = event.clientX - drag.x
				drag.x = event.clientX
				drag.moved += Math.abs(delta)
				spin += delta * 0.0085
				spinSpeed = spinSpeed * 0.7 + (delta * 0.0085) / 0.016 * 0.3
			}
			hero.style.cursor = control(event.target) ? "" : onCat(x, y) ? "pointer" : ""
			// Brushing past a letter knocks it a little.
			if (event.pointerType !== "touch") {
				for (const letter of letters) {
					if (Math.abs((x * frame.width) / 2 - letter.x) < letter.width / 2 && Math.abs((y * frame.height) / 2 - letter.y) < letter.height / 2) letter.tilt.v += clamp(-brush * 0.012, -0.25, 0.25)
				}
			}
		}, options)
		hero.addEventListener("pointerleave", () => {
			pointer.inside = false
			stir()
		}, options)
		window.addEventListener("scroll", () => {
			if (view?.visible) stir()
		}, options)
		picture.addEventListener("pointerdown", (event) => {
			if (event.button !== 0) return
			drag = { id: event.pointerId, x: event.clientX, from: spin, moved: 0 }
			stir()
			picture.setPointerCapture(event.pointerId)
		}, options)
		const release = (event: PointerEvent) => {
			if (!drag || drag.id !== event.pointerId) return
			stir()
			// A tap rather than a drag: give it a friendly shove.
			if (drag.moved < 6) {
				sway.v += pointer.x * 1.1
				push.v -= 1.6
				air.v += 2.4
			}
			drag = null
		}
		picture.addEventListener("pointerup", release, options)
		picture.addEventListener("pointercancel", release, options)
		hero.addEventListener("click", (event) => {
			if (control(event.target)) return
			stir()
			const [x, y] = within(event as PointerEvent)
			if (onCat(x, y) && cat) {
				cat.actor.purr()
				parts.onPet(frame.width / 2 + cat.actor.x, frame.height / 2 - cat.actor.y - cat.actor.size)
				const free = seats().filter((index) => index !== perch)
				if (free.length) nextHop = Math.min(nextHop, clock + 1.1)
				return
			}
			for (const letter of letters) {
				if (Math.abs((x * frame.width) / 2 - letter.x) < letter.width / 2 && Math.abs((y * frame.height) / 2 - letter.y) < letter.height / 2) {
					letter.squash.v -= 5
					letter.air.v += 3
				}
			}
		}, { signal: listeners.signal })
	}

	view = stage.add(canvas, scene)
	view.wake()

	function stop(): void {
		if (stopped) return
		stopped = true
		listeners.abort()
		leaveStage(gone)
		delete hero.dataset.depth
		hero.style.cursor = ""
		if (view && stage) {
			rest.stop()
			stage.remove(view)
			for (const letter of drawn.values()) if (letter) painter.drop(letter.model)
			painter.drop(sweater)
			painter.drop(bar)
			if (cat) returnCat(painter)
		}
	}
	return stop
}
