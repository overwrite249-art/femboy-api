/**
 * One small cat, sitting or napping, in the place of a flat one.
 *
 * It moves in short spells with pauses in between, like the drawn cats do:
 * a blink, a flick of the tail, a look at the pointer when that comes close.
 * Between spells nothing is drawn at all.
 */

import { CatActor, borrowCat, returnCat } from "./cat.ts"
import type { Coat } from "./cat.ts"
import { clamp } from "./math.ts"
import { leaveStage, openStage } from "./stage.ts"
import type { Scene, View } from "./stage.ts"

export type PetOptions = {
	/** The flat cat's box; the canvas goes inside it. */
	box: HTMLElement
	canvas: HTMLCanvasElement
	pose: "sit" | "loaf"
	coat: Coat
	insist: boolean
	/** Reduced motion, or cats set to sit still. */
	still: boolean
	onGone: () => void
}

export type Pet = { petted(): void; stop(): void }

export async function mountPet(options: PetOptions): Promise<Pet> {
	const { box, canvas, pose, still } = options
	const listeners = new AbortController()
	let stopped = false
	let view: View | null = null
	let timer: ReturnType<typeof setTimeout> | null = null
	const gone = () => {
		stop()
		options.onGone()
	}
	const stage = openStage(options.insist, gone)
	if (!stage) return { petted: () => undefined, stop: () => undefined }
	const painter = stage.painter
	const lying = pose === "loaf"
	const cat = await borrowCat(painter, lying)
	if (stopped) {
		returnCat(painter)
		return { petted: () => undefined, stop: () => undefined }
	}
	const actor = new CatActor(60, options.coat)
	actor.still = still
	let clock = 0, until = 2.5
	let lookX = 0, lookY = 0, near = false

	function fit(): void {
		// Head room for a hop, and space either side for the tail.
		canvas.style.left = `${-box.offsetWidth * 0.15}px`
		canvas.style.top = `${-box.offsetHeight * 0.3}px`
		canvas.style.width = `${box.offsetWidth * 1.3}px`
		canvas.style.height = `${box.offsetHeight * 1.36}px`
	}

	const scene: Scene = {
		light: [-0.42, 0.62, 0.66],
		resize(width, height) {
			actor.size = lying ? box.offsetWidth * 0.86 : box.offsetHeight * 0.82
			// The drawings stand 5% above the bottom of their box.
			actor.y = height / 2 - box.offsetHeight * (0.3 + 0.95)
			actor.x = lying ? box.offsetWidth * 0.02 : 0
		},
		step(dt) {
			clock += dt
			actor.step(dt, near && !lying ? [lookX, lookY] : [0, 0])
			scene.calm = !near && Math.abs(actor.squash.v) < 0.05
			// Posed for a device that cannot keep up: no spells of its own either.
			if (still || view?.stage.posed) return false
			if (clock < until || Math.abs(actor.squash.v) > 0.05) return true
			timer = setTimeout(() => {
				timer = null
				until = clock + 1.3 + Math.random() * 1.6
				view?.wake()
			}, 1200 + Math.random() * 3600)
			return false
		},
		draw(ink) {
			if (lying && cat.loaf) actor.drawLoaf(ink, cat.parts, cat.loaf)
			else actor.draw(ink, cat.parts)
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

	if (!still && !lying) {
		window.addEventListener("pointermove", (event) => {
			if (!view?.visible || event.pointerType === "touch") return
			const at = box.getBoundingClientRect()
			const x = event.clientX - at.left - at.width / 2, y = at.top + at.height * 0.35 - event.clientY
			near = Math.hypot(x, y) < 420
			if (!near) return
			lookX = clamp(x / 220, -1, 1)
			lookY = clamp(y / 220, -1, 1)
			until = clock + 0.9
			view.wake()
		}, { signal: listeners.signal, passive: true })
	}

	function stop(): void {
		if (stopped) return
		stopped = true
		listeners.abort()
		if (timer) clearTimeout(timer)
		sizer.disconnect()
		leaveStage(gone)
		delete box.dataset.depth
		if (view && stage) {
			stage.remove(view)
			returnCat(painter)
		}
	}
	return {
		petted() {
			actor.purr(1.2)
			until = clock + 1.6
			view?.wake()
		},
		stop,
	}
}
