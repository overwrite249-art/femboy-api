/**
 * Turns a flat drawing into a cushion.
 *
 * The outline of the picture is held shut and the inside is blown up: that is
 * the Poisson equation with the edge fixed at zero, and the square root of
 * its solution has the round profile of a real balloon. Ink lines inside the
 * drawing pull the surface back down, so sleeves, pockets, ribbing and basket
 * weave come out as separate folds instead of one blob.
 *
 * Everything runs once per picture, in a few milliseconds, on a small copy of
 * it. The result is a field of surface directions (sampled per pixel, so
 * shading stays smooth) and a coarse mesh for the actual shape.
 */

import { finish } from "./slice.ts"

export type Cushion = {
	/** Per vertex: u, v, height. Height is relative to the picture's width. */
	vertices: Float32Array
	index: Uint32Array
	/** Surface direction xyz and height, at `fieldWidth` x `fieldHeight`. */
	field: Float32Array
	fieldWidth: number
	fieldHeight: number
	/** Alpha of the small copy, for finding edges to stand on. */
	alpha: Uint8ClampedArray
}

export type InflateOptions = {
	/** Longest side of the small working copy. */
	detail?: number
	/** Cells along the longest side of the mesh. */
	cells?: number
	/** How hard ink lines pull the surface in. 0 ignores them. */
	crease?: number
}

type Level = { w: number; h: number; inside: Uint8Array; pull: Float32Array; value: Float32Array }

function* solve(level: Level, scale: number, sweeps: number): Generator<void, void> {
	const { w, h, inside, pull, value } = level
	const source = scale * scale
	// Over-relaxation: about ten times fewer sweeps than plain averaging.
	const over = 1.86
	for (let sweep = 0; sweep < sweeps; sweep += 1) {
		for (let parity = 0; parity < 2; parity += 1) {
			for (let y = 0; y < h; y += 1) {
				for (let x = (y + parity) & 1; x < w; x += 2) {
					const at = y * w + x
					if (!inside[at]) continue
					const around =
						(x > 0 ? value[at - 1] : 0) + (x < w - 1 ? value[at + 1] : 0) +
						(y > 0 ? value[at - w] : 0) + (y < h - 1 ? value[at + w] : 0)
					const next = (around + source) / (4 + pull[at] * source)
					value[at] = Math.max(0, value[at] + over * (next - value[at]))
				}
			}
		}
		yield
	}
}

function halve(level: Level): Level {
	const w = Math.max(2, level.w >> 1), h = Math.max(2, level.h >> 1)
	const inside = new Uint8Array(w * h), pull = new Float32Array(w * h)
	for (let y = 0; y < h; y += 1) {
		for (let x = 0; x < w; x += 1) {
			let count = 0, sum = 0
			for (let dy = 0; dy < 2; dy += 1) {
				for (let dx = 0; dx < 2; dx += 1) {
					const from = Math.min(level.h - 1, y * 2 + dy) * level.w + Math.min(level.w - 1, x * 2 + dx)
					count += level.inside[from]
					sum += level.pull[from]
				}
			}
			inside[y * w + x] = count >= 3 ? 1 : 0
			pull[y * w + x] = sum / 4
		}
	}
	return { w, h, inside, pull, value: new Float32Array(w * h) }
}

export function inflate(picture: CanvasImageSource, width: number, height: number, options: InflateOptions = {}): Cushion {
	return finish(inflating(picture, width, height, options))
}

/** The same with breaks in between; see slice.ts. */
export function* inflating(picture: CanvasImageSource, width: number, height: number, options: InflateOptions = {}): Generator<void, Cushion> {
	const detail = options.detail ?? 208
	const shrink = detail / Math.max(width, height)
	const w = Math.max(8, Math.round(width * shrink)), h = Math.max(8, Math.round(height * shrink))
	const canvas = document.createElement("canvas")
	canvas.width = w
	canvas.height = h
	const context = canvas.getContext("2d", { willReadFrequently: true })
	if (!context) throw new Error("no 2d canvas")
	context.imageSmoothingQuality = "high"
	context.drawImage(picture, 0, 0, w, h)
	const pixels = context.getImageData(0, 0, w, h).data

	const inside = new Uint8Array(w * h), pull = new Float32Array(w * h), alpha = new Uint8ClampedArray(w * h)
	const crease = options.crease ?? 0.05
	for (let at = 0; at < w * h; at += 1) {
		const a = pixels[at * 4 + 3]
		alpha[at] = a
		inside[at] = a > 150 ? 1 : 0
		const light = (pixels[at * 4] * 0.3 + pixels[at * 4 + 1] * 0.59 + pixels[at * 4 + 2] * 0.11) / 255
		pull[at] = crease * Math.max(0, 1 - light / 0.42)
	}

	// Coarse to fine: big soft shapes settle on the small grids first.
	const levels: Level[] = [{ w, h, inside, pull, value: new Float32Array(w * h) }]
	while (levels.length < 5 && Math.min(levels[levels.length - 1].w, levels[levels.length - 1].h) > 14) {
		levels.push(halve(levels[levels.length - 1]))
	}
	for (let depth = levels.length - 1; depth >= 0; depth -= 1) {
		const level = levels[depth]
		const coarser = levels[depth + 1]
		if (coarser) {
			for (let y = 0; y < level.h; y += 1) {
				for (let x = 0; x < level.w; x += 1) {
					const from = Math.min(coarser.h - 1, y >> 1) * coarser.w + Math.min(coarser.w - 1, x >> 1)
					level.value[y * level.w + x] = level.inside[y * level.w + x] ? coarser.value[from] : 0
				}
			}
		}
		yield* solve(level, 2 ** depth, depth === 0 ? 14 : 34)
	}

	const raw = levels[0].value
	const rise = new Float32Array(w * h)
	for (let at = 0; at < raw.length; at += 1) rise[at] = Math.sqrt(2 * raw[at])
	// One light blur, so single stray pixels do not sparkle under the light.
	const smooth = new Float32Array(w * h)
	const read = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : rise[y * w + x])
	for (let y = 0; y < h; y += 1) {
		for (let x = 0; x < w; x += 1) {
			if (!inside[y * w + x]) continue
			smooth[y * w + x] =
				(read(x, y) * 4 + (read(x - 1, y) + read(x + 1, y) + read(x, y - 1) + read(x, y + 1)) * 2 +
					read(x - 1, y - 1) + read(x + 1, y - 1) + read(x - 1, y + 1) + read(x + 1, y + 1)) / 16
		}
	}

	yield
	const field = new Float32Array(w * h * 4)
	const soft = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : smooth[y * w + x])
	for (let y = 0; y < h; y += 1) {
		for (let x = 0; x < w; x += 1) {
			const gx = (soft(x + 1, y) - soft(x - 1, y)) / 2
			const gy = (soft(x, y + 1) - soft(x, y - 1)) / 2
			const length = Math.hypot(gx, gy, 1)
			const at = (y * w + x) * 4
			field[at] = -gx / length
			field[at + 1] = gy / length
			field[at + 2] = 1 / length
			field[at + 3] = smooth[y * w + x] / w
		}
	}

	// The mesh: a regular grid, keeping only the cells that touch the picture.
	const cells = options.cells ?? 84
	const columns = Math.max(4, Math.round((cells * w) / Math.max(w, h))), rows = Math.max(4, Math.round((cells * h) / Math.max(w, h)))
	const touched = (u: number, v: number) => {
		const x = Math.round(u * w - 0.5), y = Math.round(v * h - 0.5)
		return x >= 0 && y >= 0 && x < w && y < h && alpha[y * w + x] > 12
	}
	const solid = (u: number, v: number) => {
		const x = Math.round(u * w - 0.5), y = Math.round(v * h - 0.5)
		return x >= 0 && y >= 0 && x < w && y < h && inside[y * w + x] === 1
	}
	/** Alpha between pixels, for finding the outline more exactly than a pixel. */
	const ink = (x: number, y: number) => {
		const x0 = Math.floor(x), y0 = Math.floor(y), tx = x - x0, ty = y - y0
		const at = (i: number, j: number) => (i < 0 || j < 0 || i >= w || j >= h ? 0 : alpha[j * w + i])
		return (at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx) * (1 - ty) + (at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx) * ty
	}
	/** The closest pixel on the other side of the outline, if one is in reach. */
	const nearest = (px: number, py: number, within: boolean, reach: number): [number, number] | null => {
		let best = reach * reach, found: [number, number] | null = null
		for (let y = Math.ceil(py - reach); y <= py + reach; y += 1) {
			for (let x = Math.ceil(px - reach); x <= px + reach; x += 1) {
				const filled = x >= 0 && y >= 0 && x < w && y < h && inside[y * w + x] === 1
				const away = (x - px) ** 2 + (y - py) ** 2
				if (filled !== within && away < best) {
					best = away
					found = [x, y]
				}
			}
		}
		return found
	}
	const ids = new Int32Array((columns + 1) * (rows + 1)).fill(-1)
	const vertices: number[] = [], index: number[] = []
	const vertex = (column: number, row: number): number => {
		const slot = row * (columns + 1) + column
		if (ids[slot] >= 0) return ids[slot]
		let u = column / columns, v = row / rows
		const px = u * w - 0.5, py = v * h - 0.5
		const cell = Math.max(w / columns, h / rows)
		const within = solid(u, v)
		const away = nearest(px, py, within, within ? cell * 0.5 : cell * 1.5 + 1)
		if (away || !within) {
			// On or just inside the outline: slide onto it, so the rim of the mesh
			// follows the drawing instead of the grid and turns without a ragged edge.
			if (away) {
				const length = Math.hypot(away[0] - px, away[1] - py) || 1
				const dx = (away[0] - px) / length, dy = (away[1] - py) / length
				let t = 0
				while (t < length + 1 && ink(px + dx * t, py + dy * t) > 128 === within) t += 0.125
				t += within ? 0.2 : -0.2
				u = (px + dx * t + 0.5) / w
				v = (py + dy * t + 0.5) / h
			}
			vertices.push(u, v, 0)
			ids[slot] = vertices.length / 3 - 1
			return ids[slot]
		}
		const fx = u * w - 0.5, fy = v * h - 0.5
		const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0
		const rise0 = soft(x0, y0) * (1 - tx) + soft(x0 + 1, y0) * tx
		const rise1 = soft(x0, y0 + 1) * (1 - tx) + soft(x0 + 1, y0 + 1) * tx
		vertices.push(u, v, (rise0 * (1 - ty) + rise1 * ty) / w)
		ids[slot] = vertices.length / 3 - 1
		return ids[slot]
	}
	const probes = [0.02, 0.26, 0.5, 0.74, 0.98]
	for (let row = 0; row < rows; row += 1) {
		yield
		for (let column = 0; column < columns; column += 1) {
			let used = false
			for (const dy of probes) {
				for (const dx of probes) if (!used && touched((column + dx) / columns, (row + dy) / rows)) used = true
			}
			if (!used) continue
			const a = vertex(column, row), b = vertex(column + 1, row), c = vertex(column, row + 1), d = vertex(column + 1, row + 1)
			index.push(a, c, b, b, c, d)
		}
	}
	return { vertices: new Float32Array(vertices), index: new Uint32Array(index), field, fieldWidth: w, fieldHeight: h, alpha }
}
