/**
 * Clay: smooth solids modelled as distance functions and meshed once with
 * surface nets. It is how the cat gets one continuous body instead of a pile
 * of spheres. Each vertex also carries how enclosed it is (soft occlusion),
 * read straight from the distance function.
 */

import { finish } from "./slice.ts"

export type Solid = (x: number, y: number, z: number) => number
/** Interleaved position xyz, normal xyz, openness. */
export type ClayMesh = { vertices: Float32Array; index: Uint32Array }

export const ball = (cx: number, cy: number, cz: number, rx: number, ry = rx, rz = rx): Solid => {
	const least = Math.min(rx, ry, rz)
	return (x, y, z) => {
		const px = x - cx, py = y - cy, pz = z - cz
		const k0 = Math.hypot(px / rx, py / ry, pz / rz)
		if (k0 < 1e-4) return -least
		const k1 = Math.hypot(px / (rx * rx), py / (ry * ry), pz / (rz * rz))
		return (k0 * (k0 - 1)) / k1
	}
}

/** A capsule whose radius changes from one end to the other. */
export const limb = (a: readonly [number, number, number], b: readonly [number, number, number], ra: number, rb: number): Solid => {
	const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2]
	const length = dx * dx + dy * dy + dz * dz
	return (x, y, z) => {
		const px = x - a[0], py = y - a[1], pz = z - a[2]
		const t = Math.min(1, Math.max(0, (px * dx + py * dy + pz * dz) / length))
		return Math.hypot(px - dx * t, py - dy * t, pz - dz * t) - (ra + (rb - ra) * t)
	}
}

/** A box with rounded edges; the half sizes include the rounding. */
export const block = (cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, round: number): Solid => (x, y, z) => {
	const px = Math.abs(x - cx) - hx + round, py = Math.abs(y - cy) - hy + round, pz = Math.abs(z - cz) - hz + round
	return Math.hypot(Math.max(px, 0), Math.max(py, 0), Math.max(pz, 0)) + Math.min(Math.max(px, py, pz), 0) - round
}

/** Joins solids with a rounded seam `k` wide. */
export const blend = (k: number, ...parts: Solid[]): Solid => (x, y, z) => {
	let d = parts[0](x, y, z)
	for (let i = 1; i < parts.length; i += 1) {
		const e = parts[i](x, y, z)
		const h = Math.max(0, k - Math.abs(d - e)) / k
		d = Math.min(d, e) - h * h * k * 0.25
	}
	return d
}

export function sculpt(solid: Solid, low: readonly [number, number, number], high: readonly [number, number, number], step: number): ClayMesh {
	return finish(sculpting(solid, low, high, step))
}

/** The same with breaks in between; see slice.ts. */
export function* sculpting(solid: Solid, low: readonly [number, number, number], high: readonly [number, number, number], step: number): Generator<void, ClayMesh> {
	const nx = Math.ceil((high[0] - low[0]) / step) + 1
	const ny = Math.ceil((high[1] - low[1]) / step) + 1
	const nz = Math.ceil((high[2] - low[2]) / step) + 1
	const grid = new Float32Array(nx * ny * nz)
	const at = (i: number, j: number, k: number) => i + nx * (j + ny * k)
	for (let k = 0; k < nz; k += 1) {
		for (let j = 0; j < ny; j += 1) {
			for (let i = 0; i < nx; i += 1) {
				const d = solid(low[0] + i * step, low[1] + j * step, low[2] + k * step)
				grid[at(i, j, k)] = d
				// Far from the surface the next few samples cannot cross it.
				const skip = Math.min(nx - 1 - i, Math.floor(Math.abs(d) / step / 1.7) - 1)
				for (let s = 1; s <= skip; s += 1) grid[at(i + s, j, k)] = d
				if (skip > 0) i += skip
			}
			yield
		}
	}

	const cell = new Int32Array(nx * ny * nz).fill(-1)
	const points: number[] = []
	for (let k = 0; k < nz - 1; k += 1) {
		for (let j = 0; j < ny - 1; j += 1) {
			for (let i = 0; i < nx - 1; i += 1) {
				let mask = 0, sx = 0, sy = 0, sz = 0, count = 0
				const corner = [
					grid[at(i, j, k)], grid[at(i + 1, j, k)], grid[at(i, j + 1, k)], grid[at(i + 1, j + 1, k)],
					grid[at(i, j, k + 1)], grid[at(i + 1, j, k + 1)], grid[at(i, j + 1, k + 1)], grid[at(i + 1, j + 1, k + 1)],
				]
				for (let c = 0; c < 8; c += 1) if (corner[c] < 0) mask |= 1 << c
				if (mask === 0 || mask === 255) continue
				for (let axis = 0; axis < 3; axis += 1) {
					for (let c = 0; c < 8; c += 1) {
						if (c & (1 << axis)) continue
						const d0 = corner[c], d1 = corner[c | (1 << axis)]
						if (d0 < 0 === d1 < 0) continue
						const t = d0 / (d0 - d1)
						sx += (c & 1) + (axis === 0 ? t : 0)
						sy += ((c >> 1) & 1) + (axis === 1 ? t : 0)
						sz += ((c >> 2) & 1) + (axis === 2 ? t : 0)
						count += 1
					}
				}
				cell[at(i, j, k)] = points.length / 3
				points.push(low[0] + (i + sx / count) * step, low[1] + (j + sy / count) * step, low[2] + (k + sz / count) * step)
			}
		}
		yield
	}

	const index: number[] = []
	const quad = (a: number, b: number, c: number, d: number, flip: boolean) => {
		if (a < 0 || b < 0 || c < 0 || d < 0) return
		if (flip) index.push(a, c, b, b, c, d)
		else index.push(a, b, c, b, d, c)
	}
	for (let k = 1; k < nz - 1; k += 1) {
		for (let j = 1; j < ny - 1; j += 1) {
			for (let i = 1; i < nx - 1; i += 1) {
				const here = grid[at(i, j, k)] < 0
				if (here !== grid[at(i + 1, j, k)] < 0) quad(cell[at(i, j - 1, k - 1)], cell[at(i, j, k - 1)], cell[at(i, j - 1, k)], cell[at(i, j, k)], !here)
				if (here !== grid[at(i, j + 1, k)] < 0) quad(cell[at(i - 1, j, k - 1)], cell[at(i, j, k - 1)], cell[at(i - 1, j, k)], cell[at(i, j, k)], here)
				if (here !== grid[at(i, j, k + 1)] < 0) quad(cell[at(i - 1, j - 1, k)], cell[at(i, j - 1, k)], cell[at(i - 1, j, k)], cell[at(i, j, k)], !here)
			}
		}
		yield
	}

	const total = points.length / 3
	const vertices = new Float32Array(total * 7)
	const e = step * 0.5
	for (let v = 0; v < total; v += 1) {
		const x = points[v * 3], y = points[v * 3 + 1], z = points[v * 3 + 2]
		let gx = solid(x + e, y, z) - solid(x - e, y, z)
		let gy = solid(x, y + e, z) - solid(x, y - e, z)
		let gz = solid(x, y, z + e) - solid(x, y, z - e)
		const length = Math.hypot(gx, gy, gz) || 1
		gx /= length
		gy /= length
		gz /= length
		let closed = 0
		for (const [reach, weight] of [[0.05, 1.5], [0.11, 0.8], [0.2, 0.45]] as const) {
			closed += Math.max(0, reach - solid(x + gx * reach, y + gy * reach, z + gz * reach)) * weight / reach
		}
		vertices.set([x, y, z, gx, gy, gz, Math.max(0.25, 1 - closed * 0.42)], v * 7)
		if (v % 64 === 63) yield
	}
	return { vertices, index: new Uint32Array(index) }
}

/** A tube along a path, radius per point. Round ends. */
export function tube(path: ReadonlyArray<readonly [number, number, number]>, radius: (t: number) => number, sides = 12): ClayMesh {
	const rings = path.length
	const vertices: number[] = [], index: number[] = []
	for (let ring = 0; ring < rings; ring += 1) {
		const before = path[Math.max(0, ring - 1)], after = path[Math.min(rings - 1, ring + 1)], here = path[ring]
		let tx = after[0] - before[0], ty = after[1] - before[1], tz = after[2] - before[2]
		const length = Math.hypot(tx, ty, tz) || 1
		tx /= length
		ty /= length
		tz /= length
		// Any vector not along the path gives a frame; paths here are gentle.
		const up = Math.abs(tz) < 0.9 ? [0, 0, 1] : [0, 1, 0]
		let ax = ty * up[2] - tz * up[1], ay = tz * up[0] - tx * up[2], az = tx * up[1] - ty * up[0]
		const an = Math.hypot(ax, ay, az) || 1
		ax /= an
		ay /= an
		az /= an
		const bx = ty * az - tz * ay, by = tz * ax - tx * az, bz = tx * ay - ty * ax
		const r = radius(ring / (rings - 1))
		for (let side = 0; side < sides; side += 1) {
			const angle = (side / sides) * Math.PI * 2, c = Math.cos(angle), s = Math.sin(angle)
			const nx = ax * c + bx * s, ny = ay * c + by * s, nz = az * c + bz * s
			vertices.push(here[0] + nx * r, here[1] + ny * r, here[2] + nz * r, nx, ny, nz, 1)
			if (ring < rings - 1) {
				const a = ring * sides + side, b = ring * sides + ((side + 1) % sides)
				index.push(a, b, a + sides, b, b + sides, a + sides)
			}
		}
	}
	return { vertices: new Float32Array(vertices), index: new Uint32Array(index) }
}
