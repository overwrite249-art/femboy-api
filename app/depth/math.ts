/** The few matrix and spring helpers the 3D scenes need. Column-major, y up. */

export type Mat4 = Float32Array

export function identity(): Mat4 {
	const m = new Float32Array(16)
	m[0] = m[5] = m[10] = m[15] = 1
	return m
}

export function multiply(a: Mat4, b: Mat4, out: Mat4 = new Float32Array(16)): Mat4 {
	for (let column = 0; column < 4; column += 1) {
		const x = b[column * 4], y = b[column * 4 + 1], z = b[column * 4 + 2], w = b[column * 4 + 3]
		for (let row = 0; row < 4; row += 1) {
			out[column * 4 + row] = a[row] * x + a[row + 4] * y + a[row + 8] * z + a[row + 12] * w
		}
	}
	return out
}

/** Translate, then rotate Y, X, Z, then scale: the order a hanging thing turns in. */
export function place(
	x: number, y: number, z: number,
	yaw = 0, pitch = 0, roll = 0,
	sx = 1, sy = sx, sz = sx,
): Mat4 {
	const cy = Math.cos(yaw), siny = Math.sin(yaw)
	const cx = Math.cos(pitch), sinx = Math.sin(pitch)
	const cz = Math.cos(roll), sinz = Math.sin(roll)
	const m = new Float32Array(16)
	m[0] = (cy * cz + siny * sinx * sinz) * sx
	m[1] = cx * sinz * sx
	m[2] = (-siny * cz + cy * sinx * sinz) * sx
	m[4] = (-cy * sinz + siny * sinx * cz) * sy
	m[5] = cx * cz * sy
	m[6] = (siny * sinz + cy * sinx * cz) * sy
	m[8] = siny * cx * sz
	m[9] = -sinx * sz
	m[10] = cy * cx * sz
	m[12] = x
	m[13] = y
	m[14] = z
	m[15] = 1
	return m
}

/**
 * A window onto the scene: one unit is one CSS pixel on the z = 0 plane, with
 * the origin in the middle of the canvas. Moving the eye shifts everything in
 * front of or behind that plane and leaves the plane itself where the page
 * put it, which is what keeps the 3D lined up with the HTML around it.
 */
export function windowProjection(width: number, height: number, eyeX: number, eyeY: number, distance: number): Mat4 {
	const near = distance * 0.25, far = distance * 3
	const k = near / distance
	const left = (-width / 2 - eyeX) * k, right = (width / 2 - eyeX) * k
	const bottom = (-height / 2 - eyeY) * k, top = (height / 2 - eyeY) * k
	const p = new Float32Array(16)
	p[0] = (2 * near) / (right - left)
	p[5] = (2 * near) / (top - bottom)
	p[8] = (right + left) / (right - left)
	p[9] = (top + bottom) / (top - bottom)
	p[10] = -(far + near) / (far - near)
	p[11] = -1
	p[14] = (-2 * far * near) / (far - near)
	return multiply(p, place(-eyeX, -eyeY, -distance))
}

/** Flattens the world onto the plane z = wall along the light direction. */
export function castOnto(wall: number, light: readonly [number, number, number]): Mat4 {
	const m = identity()
	m[8] = -light[0] / light[2]
	m[9] = -light[1] / light[2]
	m[10] = 0
	m[12] = (wall * light[0]) / light[2]
	m[13] = (wall * light[1]) / light[2]
	m[14] = wall
	return m
}

/** A damped spring. Stable at any frame time because it sub-steps. */
export class Spring {
	x: number
	v = 0
	readonly stiffness: number
	readonly damping: number

	constructor(x: number, stiffness: number, damping: number) {
		this.x = x
		this.stiffness = stiffness
		this.damping = damping
	}

	step(target: number, dt: number): number {
		for (let left = Math.min(dt, 0.064); left > 0; left -= 0.008) {
			const h = Math.min(left, 0.008)
			this.v += (this.stiffness * (target - this.x) - this.damping * this.v) * h
			this.x += this.v * h
		}
		return this.x
	}

	/** Close enough to the target that nobody would see another frame. */
	still(target: number, precision = 0.0015): boolean {
		return Math.abs(this.x - target) < precision && Math.abs(this.v) < precision * 6
	}
}

export const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))
export const mix = (a: number, b: number, t: number): number => a + (b - a) * t
export function ease(edge0: number, edge1: number, value: number): number {
	const t = clamp((value - edge0) / (edge1 - edge0), 0, 1)
	return t * t * (3 - 2 * t)
}
