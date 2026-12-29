/**
 * Any illustration as a soft object that turns with the pointer and the
 * scroll. It draws while it is turning and then stops, so a page can have
 * several of these at no cost when nobody is moving.
 */

import { inflating } from "./inflate.ts"
import { Spring, clamp, place } from "./math.ts"
import { unhurried } from "./slice.ts"
import { leaveStage, openStage } from "./stage.ts"
import type { Scene, View } from "./stage.ts"

export type SoftOptions = {
	picture: HTMLImageElement
	/** The element whose place on the page it takes. The picture itself, unless
	    the picture was made from something else (an inline drawing). */
	box?: HTMLElement
	canvas: HTMLCanvasElement
	insist: boolean
	still: boolean
	/** Thickness, 0 to 1. */
	puff: number
	/** How strongly ink lines hold the surface down. */
	crease: number
	gloss: number
	/** Largest turn in radians. */
	turn: number
	/** Hangs from its top edge and swings instead of turning on the spot. */
	hangs: boolean
	onGone: () => void
}

/** Room around the picture for the shadow and for turning. */
const MARGIN = 0.22

export async function mountSoft(options: SoftOptions): Promise<() => void> {
	const { picture, canvas, still, hangs } = options
	const box = options.box ?? picture
	let stopped = false
	let view: View | null = null
	const listeners = new AbortController()
	const gone = () => {
		stop()
		options.onGone()
	}
	const stage = openStage(options.insist, gone)
	if (!stage) return () => undefined
	const painter = stage.painter
	await picture.decode().catch(() => undefined)
	if (stopped) return stop
	const shape = await unhurried(inflating(picture, picture.naturalWidth, picture.naturalHeight, { detail: 200, cells: 60, crease: options.crease }))
	if (stopped) return stop
	const model = painter.cushion(picture, picture.naturalWidth, picture.naturalHeight, shape)

	const air = new Spring(0, 80, 8), yaw = new Spring(0, 30, 6), pitch = new Spring(0, 30, 6), sway = new Spring(0, 18, 1.7)
	let aimX = 0, aimY = 0, width = 1, height = 1, near = false

	/** The canvas follows the picture's own box, so no layout has to change. */
	function fit(): void {
		const pad = Math.max(box.offsetWidth, box.offsetHeight) * MARGIN
		canvas.style.left = `${box.offsetLeft - pad}px`
		canvas.style.top = `${box.offsetTop - pad}px`
		canvas.style.width = `${box.offsetWidth + pad * 2}px`
		canvas.style.height = `${box.offsetHeight + pad * 2}px`
	}

	const scene: Scene = {
		eye: [0, 0],
		light: [-0.42, 0.62, 0.66],
		wall: { z: -26, blur: 11, color: [0.32, 0.12, 0.34], strength: 0.24 },
		resize() {
			width = box.offsetWidth
			height = box.offsetHeight
		},
		step(dt) {
			if (still) {
				air.x = 1
				return false
			}
			air.step(1, dt)
			yaw.step(aimX * options.turn, dt)
			pitch.step(aimY * options.turn * 0.55, dt)
			sway.step(0, dt)
			return !(air.still(1) && yaw.still(aimX * options.turn) && pitch.still(aimY * options.turn * 0.55) && sway.still(0))
		},
		draw(ink) {
			ink.drawCushion(model, place(0, hangs ? height / 2 : 0, 0, yaw.x, pitch.x, sway.x), {
				width, height, pivot: [0.5, hangs ? 0 : 0.5], puff: options.puff, air: Math.max(0, air.x), lit: clamp(air.x, 0, 1), gloss: options.gloss, sheen: 0.3,
				bend: hangs ? [clamp(-sway.v * 6, -20, 20), 0, 0] : undefined,
			})
		},
		shown() {
			box.dataset.depth = "on"
		},
	}

	fit()
	const sizer = new ResizeObserver(fit)
	sizer.observe(box)
	view = stage.add(canvas, scene)
	view.wake()

	if (!still) {
		const passive = { signal: listeners.signal, passive: true } as const
		window.addEventListener("pointermove", (event) => {
			if (!view?.visible || event.pointerType === "touch") return
			const at = box.getBoundingClientRect()
			const x = (event.clientX - at.left - at.width / 2) / (at.width / 2 + 220), y = -(event.clientY - at.top - at.height / 2) / (at.height / 2 + 220)
			const close = Math.abs(x) < 1 && Math.abs(y) < 1
			if (!close && !near) return
			if (close && near && hangs) sway.v += clamp((x - aimX) * 2.2, -0.5, 0.5)
			near = close
			aimX = close ? x : 0
			aimY = close ? y : 0
			view.wake()
		}, passive)
		// Without a pointer, the place on the screen turns it instead.
		let last = window.scrollY
		window.addEventListener("scroll", () => {
			if (!view?.visible || near) return
			const at = box.getBoundingClientRect()
			const along = clamp(((at.top + at.height / 2) / window.innerHeight) * 2 - 1, -1, 1)
			aimX = along * -0.7
			aimY = along * 0.6
			if (hangs) sway.v += clamp((window.scrollY - last) * 0.004, -0.3, 0.3)
			last = window.scrollY
			view.wake()
		}, passive)
		box.addEventListener("click", () => {
			air.v += 5
			view?.wake()
		}, { signal: listeners.signal })
	}

	function stop(): void {
		if (stopped) return
		stopped = true
		listeners.abort()
		leaveStage(gone)
		delete box.dataset.depth
		if (view && stage) {
			sizer.disconnect()
			stage.remove(view)
			painter.drop(model)
		}
	}
	return stop
}
