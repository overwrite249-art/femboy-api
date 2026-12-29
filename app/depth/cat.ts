/**
 * The cat, in the round. Body, head and tail are three clay models so the
 * head can follow the pointer and the tail can swish; the face and coat are
 * drawn by the shader. One unit is roughly one sitting cat tall.
 */

import { ball, blend, limb, sculpt, sculpting, tube } from "./clay.ts"
import type { ClayMesh } from "./clay.ts"
import { Spring, clamp, ease, multiply, place } from "./math.ts"
import type { Mat4 } from "./math.ts"
import { unhurried } from "./slice.ts"
import { rgb } from "./stage.ts"
import type { ClayModel, Painter, Rgb } from "./stage.ts"

export type Coat = "ginger" | "lavender" | "cream" | "tuxedo" | "grey" | "calico"

type Colours = { fur: Rgb; belly: Rgb; mark: Rgb; ear: Rgb; collar: Rgb; marks: readonly [number, number, number] }
const coat = (fur: string, belly: string, mark: string, collar: string, marks: readonly [number, number, number], ear = "#ffa3b5"): Colours =>
	({ fur: rgb(fur), belly: rgb(belly), mark: rgb(mark), ear: rgb(ear), collar: rgb(collar), marks })

/** The same coats as app/cats.css. marks: stripes, patches, light muzzle. */
const COATS: Record<Coat, Colours> = {
	ginger: coat("#ffab57", "#fff0dc", "#e07f2c", "#e0245e", [1, 0, 1]),
	lavender: coat("#cbb8f5", "#f7f2ff", "#9f86dd", "#ffd36b", [0, 0, 1]),
	cream: coat("#fff6e8", "#ffffff", "#e9b98d", "#8b6fe0", [0, 0, 1]),
	tuxedo: coat("#57508a", "#fffaf4", "#433c6c", "#ff5a78", [0, 0, 1], "#f4a3b8"),
	grey: coat("#bcb7d0", "#f3f0fa", "#8b86a8", "#ff5a78", [1, 0, 1]),
	calico: coat("#fffaf2", "#ffffff", "#f79c4b", "#4a8f6c", [0, 1, 0]),
}

export type CatParts = { body: ClayModel; head: ClayModel; tail: ClayModel; bell: ClayModel; collar: ClayModel }

const both = (make: (side: number) => ReturnType<typeof ball>) => [make(-1), make(1)] as const

function bodyMesh(): Generator<void, ClayMesh> {
	const solid = blend(
		0.07,
		ball(0, 0.24, -0.03, 0.225, 0.235, 0.205),
		ball(0, 0.43, 0.015, 0.15, 0.17, 0.135),
		...both((s) => ball(s * 0.165, 0.15, 0.03, 0.115, 0.135, 0.15)),
		...both((s) => limb([s * 0.082, 0.36, 0.09], [s * 0.078, 0.06, 0.165], 0.064, 0.052)),
		...both((s) => ball(s * 0.078, 0.042, 0.195, 0.058, 0.044, 0.072)),
		...both((s) => ball(s * 0.2, 0.04, 0.14, 0.066, 0.043, 0.095)),
	)
	return sculpting(solid, [-0.34, -0.03, -0.3], [0.34, 0.66, 0.32], 0.0215)
}

/** The same cat lying down, with its tail wrapped round the front. */
function loafMesh(): Generator<void, ClayMesh> {
	const solid = blend(
		0.07,
		ball(-0.1, 0.19, 0, 0.36, 0.2, 0.22),
		ball(-0.3, 0.165, 0.05, 0.18, 0.165, 0.19),
		ball(0.16, 0.2, 0.02, 0.17, 0.17, 0.18),
		limb([0.2, 0.06, 0.12], [0.36, 0.048, 0.2], 0.056, 0.05),
		limb([0.06, 0.06, 0.15], [0.2, 0.048, 0.25], 0.056, 0.05),
		limb([-0.46, 0.08, 0.06], [-0.34, 0.052, 0.24], 0.052, 0.05),
		limb([-0.34, 0.052, 0.24], [-0.06, 0.05, 0.29], 0.05, 0.042),
	)
	return sculpting(solid, [-0.56, -0.03, -0.28], [0.46, 0.46, 0.38], 0.023)
}

function headMesh(): Generator<void, ClayMesh> {
	const solid = blend(
		0.055,
		ball(0, 0, 0, 0.292, 0.232, 0.215),
		...both((s) => ball(s * 0.17, -0.062, 0.05, 0.128, 0.125, 0.135)),
		ball(0, -0.095, 0.155, 0.088, 0.062, 0.068),
		...both((s) => limb([s * 0.165, 0.13, 0], [s * 0.232, 0.325, -0.012], 0.098, 0.026)),
	)
	return sculpting(solid, [-0.36, -0.28, -0.27], [0.36, 0.4, 0.28], 0.0205)
}

function tailMesh(): ClayMesh {
	const path: Array<[number, number, number]> = []
	for (let i = 0; i <= 26; i += 1) {
		const t = i / 26
		// Out to the side, then curling up into a question mark.
		const angle = -0.55 + t * 3.1
		path.push([0.02 + 0.3 * t + 0.085 * Math.sin(angle * 1.05) * t, 0.055 + 0.5 * t * t + 0.05 * Math.sin(t * 5), -0.02 - 0.05 * t])
	}
	return tube(path, (t) => 0.046 * Math.sqrt(Math.max(0, 1 - ((t - 0.5) / 0.5) ** 12)) + 0.004, 14)
}

async function makeCat(painter: Painter): Promise<CatParts> {
	const body = await unhurried(bodyMesh()), head = await unhurried(headMesh())
	return {
		body: painter.clay(body),
		head: painter.clay(head),
		tail: painter.clay(tailMesh()),
		bell: painter.clay(sculpt(ball(0, 0, 0, 0.034), [-0.05, -0.05, -0.05], [0.05, 0.05, 0.05], 0.013)),
		collar: painter.clay(tube(
			Array.from({ length: 25 }, (_, i) => {
				const a = (i / 24) * Math.PI * 2
				return [Math.sin(a) * 0.142, Math.cos(a) * 0.012 * -1, Math.cos(a) * 0.125] as const
			}),
			() => 0.021,
			8,
		)),
	}
}

type Household = { painter: Painter; parts: Promise<CatParts>; loaf: Promise<ClayModel> | null; count: number }
let household: Household | null = null

/** One set of models for all the cats on a page. Every borrower returns it. */
export async function borrowCat(painter: Painter, lying = false): Promise<{ parts: CatParts; loaf: ClayModel | null }> {
	if (household?.painter !== painter) household = { painter, parts: makeCat(painter), loaf: null, count: 0 }
	const home = household
	home.count += 1
	if (lying) home.loaf ??= unhurried(loafMesh()).then((mesh) => painter.clay(mesh))
	return { parts: await home.parts, loaf: await home.loaf }
}

export function returnCat(painter: Painter): void {
	const home = household
	if (home?.painter !== painter) return
	home.count -= 1
	if (home.count > 0) return
	household = null
	void home.parts.then((parts) => {
		for (const part of Object.values(parts)) painter.drop(part)
	})
	void home.loaf?.then((loaf) => painter.drop(loaf))
}

/** What a cat is doing. Positions are in page pixels, y up, like the scene. */
export class CatActor {
	x = 0
	y = 0
	z = 0
	size: number
	coat: Colours
	still = false
	/** 1 breathing and swishing, 0 fast asleep; see rest.ts. */
	level = 1
	private breath = 0
	readonly lookX = new Spring(0, 70, 13)
	readonly lookY = new Spring(0, 70, 13)
	readonly turn = new Spring(0, 60, 11)
	readonly squash = new Spring(0, 340, 15)
	private wag = Math.random() * 6
	private wagSpeed = 1.6
	private blinkAt = 1.5
	private blink = 0
	private happyUntil = 0
	private earAt = 4
	private tilt = new Spring(0, 90, 12)
	private jump: { from: [number, number]; to: [number, number]; start: number; time: number; height: number; land?: () => void } | null = null
	private clock = 0

	constructor(size: number, name: Coat) {
		this.size = size
		this.coat = COATS[name]
	}

	get jumping(): boolean {
		return this.jump !== null
	}

	hop(x: number, y: number, land?: () => void): void {
		if (this.jump) return
		const distance = Math.abs(x - this.x)
		this.jump = {
			from: [this.x, this.y], to: [x, y], start: this.clock + 0.14,
			time: clamp(0.34 + distance / 1500, 0.36, 0.7),
			height: this.size * 0.55 + Math.max(0, y - this.y) + distance * 0.12,
			land,
		}
		this.squash.v -= 5.4
		this.turn.x = this.turn.x * 0.5 + clamp((x - this.x) / this.size, -1, 1) * 0.2
	}

	purr(seconds = 1.6): void {
		this.happyUntil = this.clock + seconds
		this.squash.v -= 3.4
		this.wagSpeed = 5
	}

	/** lookAt: -1..1 on both axes, where the pointer is from the cat's seat. */
	step(dt: number, look: readonly [number, number]): void {
		this.clock += dt
		const jump = this.jump
		if (jump && this.clock >= jump.start) {
			const t = clamp((this.clock - jump.start) / jump.time, 0, 1)
			this.x = jump.from[0] + (jump.to[0] - jump.from[0]) * t
			this.y = jump.from[1] + (jump.to[1] - jump.from[1]) * t + 4 * jump.height * t * (1 - t)
			this.turn.step(clamp((jump.to[0] - jump.from[0]) / this.size, -1, 1) * 0.75, dt)
			if (t >= 1) {
				this.jump = null
				this.squash.v = -6.6
				jump.land?.()
			}
		} else {
			this.turn.step(look[0] * 0.24, dt)
		}
		this.squash.step(jump && this.clock >= jump.start ? 0.12 : 0, dt)
		this.lookX.step(look[0], dt)
		this.lookY.step(look[1], dt)
		if (this.still) return
		this.wagSpeed += (1.6 - this.wagSpeed) * Math.min(1, dt * 0.8)
		this.wag += dt * this.wagSpeed * this.level
		this.breath += dt * this.level
		if (this.clock > this.blinkAt) {
			this.blink = 1
			this.blinkAt = this.clock + 2 + Math.random() * 4.5
		}
		this.blink = Math.max(0, this.blink - dt * 5.2)
		if (this.clock > this.earAt) {
			this.tilt.v += (Math.random() - 0.5) * 3.4
			this.earAt = this.clock + 4 + Math.random() * 6
		}
		this.tilt.step(this.clock < this.happyUntil ? 0.14 : 0, dt)
	}

	/** Asleep, unless somebody just petted it. */
	drawLoaf(painter: Painter, parts: CatParts, loaf: ClayModel, fade = 1): void {
		const { coat: colours, size } = this
		const breath = this.still ? 0 : Math.sin(this.breath * 1.7) * 0.016
		const squash = this.squash.x
		const root = place(this.x, this.y, this.z, this.turn.x * 0.5, 0, 0, size * (1 - squash * 0.4), size * (1 + squash * 0.8 + breath), size)
		const ink = Math.max(1.4, size * 0.019)
		const base = { belly: colours.belly, mark: colours.mark, ear: colours.ear, unit: size, ink, sheen: 0.4, fade }
		const awake = this.clock < this.happyUntil
		painter.drawClay(loaf, root, { ...base, color: colours.fur, part: 4, coat: [...colours.marks, 0] })
		painter.drawClay(parts.head, multiply(root, place(0.24, 0.285 + breath * 0.5, 0.17, awake ? this.lookX.x * 0.3 : -0.12, awake ? 0 : 0.16, -0.1 + this.tilt.x * 0.6)), {
			...base, color: colours.fur, part: 2, coat: [...colours.marks, 0], face: [0, awake ? 0 : -0.4, awake ? 1 : 0, awake ? 1 : 0],
		})
	}

	draw(painter: Painter, parts: CatParts, fade = 1): void {
		const { coat: colours, size } = this
		const squash = this.squash.x
		const breath = this.still ? 0 : Math.sin(this.breath * 2.1) * 0.008
		const wide = size * (1 - squash * 0.55), tall = size * (1 + squash + breath)
		const root = place(this.x, this.y, this.z, this.turn.x, 0, 0, wide, tall, wide)
		const at = (local: Mat4) => multiply(root, local)
		const ink = Math.max(1.4, size * 0.019)
		const base = { belly: colours.belly, mark: colours.mark, ear: colours.ear, unit: size, ink, sheen: 0.4, fade }
		painter.drawClay(parts.tail, at(place(0.1, 0, -0.1)), {
			...base, color: colours.fur, part: 3, coat: [colours.marks[0], 0, colours.marks[2] && !colours.marks[0] ? 1 : 0, 0.68],
			wag: [this.wag, 0.07, 0.05, 0.6],
		})
		painter.drawClay(parts.body, at(place(0, 0, 0)), { ...base, color: colours.fur, part: 1, coat: [...colours.marks, 0] })
		painter.drawClay(parts.collar, at(place(0, 0.535, 0.02)), { color: colours.collar, unit: size, ink: ink * 0.8, gloss: 0.25, fade })
		painter.drawClay(parts.bell, at(place(0, 0.5, 0.165)), { color: rgb("#ffc845"), unit: size, ink: ink * 0.7, gloss: 0.9, fade })
		const lids = this.blink > 0 ? 1 - ease(0, 0.5, this.blink) * ease(1, 0.55, this.blink) : 1
		const head = place(0, 0.73 - Math.max(0, -squash) * 0.06, 0.05, this.lookX.x * 0.46, -this.lookY.x * 0.26, this.tilt.x - this.lookX.x * 0.05)
		painter.drawClay(parts.head, at(head), {
			...base, color: colours.fur, part: 2, coat: [...colours.marks, 0],
			face: [this.lookX.x, this.lookY.x, lids, this.clock < this.happyUntil ? 1 : 0],
		})
	}
}
