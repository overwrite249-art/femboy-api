/**
 * The picture behind the link preview (app/opengraph-image.tsx), made with
 * the same models, light and shadow as the site. A chat app wants a finished
 * picture, so this is drawn once and kept in public/images/share.jpg.
 *
 * It runs in a browser; see docs/design/depth.md for how to draw it again.
 */

import { CatActor, borrowCat } from "../../app/depth/cat.ts"
import { ball, sculpt, tube } from "../../app/depth/clay.ts"
import { findSeat, glyph } from "../../app/depth/hero.ts"
import { inflate } from "../../app/depth/inflate.ts"
import { place } from "../../app/depth/math.ts"
import { Painter, rgb } from "../../app/depth/stage.ts"
import { keySolid } from "../../app/depth/steps.ts"

const WIDTH = 1200, HEIGHT = 630, SCALE = 2
const INK = rgb("#2a2550")

async function load(src: string): Promise<HTMLImageElement> {
	const picture = new Image()
	picture.src = src
	await picture.decode()
	return picture
}

/** From page positions (down from the top left) to the scene's (up from the middle). */
const X = (x: number) => x - WIDTH / 2
const Y = (y: number) => HEIGHT / 2 - y

export async function drawShareCard(word: string): Promise<HTMLCanvasElement> {
	await document.fonts.load("400 100px 'Young Serif'")
	const surface = document.createElement("canvas")
	surface.width = WIDTH * SCALE
	surface.height = HEIGHT * SCALE
	const gl = surface.getContext("webgl2", { alpha: true, antialias: true, premultipliedAlpha: true, preserveDrawingBuffer: true })
	if (!gl) throw new Error("no WebGL 2")
	const painter = new Painter(gl)

	const knit = await load("/images/sweater.webp")
	const sweater = painter.cushion(knit, knit.naturalWidth, knit.naturalHeight, inflate(knit, knit.naturalWidth, knit.naturalHeight, { detail: 320, cells: 160, crease: 0.07 }))
	const rail = painter.clay(tube(Array.from({ length: 9 }, (_, i) => [i / 8 - 0.5, 0, 0] as const), () => 1, 28))
	const key = painter.clay(sculpt(keySolid(), [-0.34, -0.02, -0.14], [0.34, 1.04, 0.14], 0.013))
	const bead = painter.clay(sculpt(ball(0, 0, 0, 0.5), [-0.6, -0.6, -0.6], [0.6, 0.6, 0.6], 0.05))
	const { parts } = await borrowCat(painter)

	// The word along the bottom, a little below the edge like on the page.
	const size = 316, baseline = 616
	const measure = document.createElement("canvas").getContext("2d")
	if (!measure) throw new Error("no 2d canvas")
	measure.font = `400 ${size}px 'Young Serif'`
	const tight = -0.022 * size
	const across = [...word].reduce((sum, character) => sum + measure.measureText(character).width + tight, -tight)
	let pen = (WIDTH - across) / 2
	const letters = [...word].flatMap((character, index) => {
		const shape = glyph(character, "'Young Serif'", size)
		const at = pen
		pen += measure.measureText(character).width + tight
		if (!shape) return []
		const model = painter.cushion(shape.canvas, shape.width, shape.height, inflate(shape.canvas, shape.canvas.width, shape.canvas.height, { detail: 300, cells: 110, crease: 0 }))
		return [{
			model, seat: findSeat(model, shape.width, shape.height), width: shape.width, height: shape.height,
			x: X(at - shape.left + shape.width / 2), y: Y(baseline - shape.ascent + shape.height / 2), tilt: [0.05, -0.03, 0.02, -0.035, 0.03, -0.04][index % 6] ?? 0,
		}]
	})

	const cat = new CatActor(150, "ginger")
	const chair = letters[2]
	if (chair?.seat) {
		cat.x = chair.x + chair.seat[0]
		cat.y = chair.y + chair.seat[1] - 5
	}
	cat.z = 26
	cat.still = true
	// Let its head turn towards the headline.
	for (let i = 0; i < 120; i += 1) cat.step(1 / 60, [-0.45, 0.5])

	const railY = Y(58), hung = { x: X(958), width: 372, height: 372 * (knit.naturalHeight / knit.naturalWidth) }
	const light = [-0.46, 0.62, 0.64] as const
	painter.warm()
	const projection = painter.aim(WIDTH, HEIGHT, [-70, 40], light)
	painter.render(surface.width, surface.height, projection, (ink) => {
		ink.drawClay(rail, place(0, railY, -8, 0, 0, 0, WIDTH * 1.3, 7, 7), { color: INK, gloss: 0.6, sheen: 0.8 })
		ink.drawCushion(sweater, place(hung.x, railY, 0, -0.34, 0.03, 0.045), {
			width: hung.width, height: hung.height, pivot: [0.5, 0.052], puff: 0.95, sheen: 0.42,
			knit: [hung.width / 47, 0.17, 0.9, 0.75], bend: [-10, 14, 0.06],
		})
		// The one key, on a cord from the same rail.
		const cord = { x: X(735), length: 30 }
		ink.drawClay(rail, place(cord.x, railY - cord.length / 2, 4, 0, 0, Math.PI / 2, cord.length, 2.4, 2.4), { color: INK })
		ink.drawClay(bead, place(cord.x, railY, 2, 0, 0, 0, 22), { color: rgb("#e0245e"), gloss: 0.95, sheen: 0.6, ink: 2, unit: 22 })
		ink.drawClay(key, place(cord.x + 6, railY - cord.length - 186, 14, 0.42, 0, 0.09, 196), { color: rgb("#f6b740"), gloss: 0.85, sheen: 0.7, ink: 3, unit: 196 })
		for (const letter of letters) {
			ink.drawCushion(letter.model, place(letter.x, letter.y - letter.height / 2, 30, 0.05, 0, letter.tilt), {
				width: letter.width, height: letter.height, pivot: [0.5, 1], puff: 1.05, gloss: 0.75, sheen: 0.55, tint: [1, 0.76, 0.82],
			})
		}
		cat.draw(ink, parts)
	}, { z: -60, blur: 15, color: [0.42, 0.05, 0.19], strength: 0.4, width: WIDTH }, surface.height)

	const card = document.createElement("canvas")
	card.width = WIDTH
	card.height = HEIGHT
	const paper = card.getContext("2d")
	if (!paper) throw new Error("no 2d canvas")
	paper.fillStyle = "#ff5a78"
	paper.fillRect(0, 0, WIDTH, HEIGHT)
	paper.imageSmoothingQuality = "high"
	paper.drawImage(surface, 0, 0, WIDTH, HEIGHT)
	return card
}
