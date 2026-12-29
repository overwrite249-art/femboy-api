import assert from "node:assert/strict"
import { test } from "node:test"

import { ball, blend, block, limb, sculpt, sculpting, tube } from "../../app/depth/clay.ts"
import type { ClayMesh } from "../../app/depth/clay.ts"
import { Spring, castOnto, multiply, place, windowProjection } from "../../app/depth/math.ts"
import type { Mat4 } from "../../app/depth/math.ts"
import { Rest } from "../../app/depth/rest.ts"
import { unhurried } from "../../app/depth/slice.ts"

function project(matrix: Mat4, x: number, y: number, z: number): [number, number, number] {
	const w = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15]
	const row = (i: number) => (matrix[i] * x + matrix[i + 4] * y + matrix[i + 8] * z + matrix[i + 12]) / w
	return [row(0), row(1), row(2)]
}

/** Every triangle has to face the way its vertex normals point. */
function facesOutward(mesh: ClayMesh): number {
	const v = mesh.vertices
	let wrong = 0
	for (let i = 0; i < mesh.index.length; i += 3) {
		const [a, b, c] = [mesh.index[i] * 7, mesh.index[i + 1] * 7, mesh.index[i + 2] * 7]
		const e = [v[b] - v[a], v[b + 1] - v[a + 1], v[b + 2] - v[a + 2]], f = [v[c] - v[a], v[c + 1] - v[a + 1], v[c + 2] - v[a + 2]]
		const n = [e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]]
		if (Math.hypot(...n) < 1e-9) continue
		if (n[0] * (v[a + 3] + v[b + 3]) + n[1] * (v[a + 4] + v[b + 4]) + n[2] * (v[a + 5] + v[b + 5]) < 0) wrong += 1
	}
	return wrong / (mesh.index.length / 3)
}

test("one unit is one pixel on the page plane, wherever the eye is", () => {
	for (const [eyeX, eyeY] of [[0, 0], [60, -25]] as const) {
		const view = windowProjection(1200, 600, eyeX, eyeY, 1500)
		for (const [x, y] of [[0, 0], [600, 300], [-600, -300], [150, -90]] as const) {
			const [px, py] = project(view, x, y, 0)
			assert.ok(Math.abs(px - x / 600) < 1e-5 && Math.abs(py - y / 300) < 1e-5, `${x},${y} landed on ${px},${py}`)
		}
		// Off the plane, things shift against the page. That shift is the depth.
		const shift = project(view, 0, 0, -60)[0] * 600
		assert.ok(eyeX === 0 ? Math.abs(shift) < 1e-4 : shift > 1)
	}
})

test("shadows land on the wall, on the far side from the light", () => {
	const cast = castOnto(-64, [-0.42, 0.6, 0.68])
	const [x, y, z] = project(cast, 10, 20, 0)
	assert.ok(Math.abs(z + 64) < 1e-4)
	assert.ok(x > 10 && y < 20)
})

test("place puts the pivot where it is told and keeps lengths when only turning", () => {
	const m = place(5, 6, 7, 0.4, -0.3, 0.9)
	assert.deepEqual(project(m, 0, 0, 0).map((n) => Math.round(n * 1e4) / 1e4), [5, 6, 7])
	const [x, y, z] = project(m, 3, 0, 4)
	assert.ok(Math.abs(Math.hypot(x - 5, y - 6, z - 7) - 5) < 1e-4)
	const same = multiply(m, place(0, 0, 0))
	for (let i = 0; i < 16; i += 1) assert.ok(Math.abs(same[i] - m[i]) < 1e-6)
})

test("springs settle on their target and survive a long pause between frames", () => {
	const spring = new Spring(0, 260, 9)
	for (let i = 0; i < 400; i += 1) spring.step(1, i % 40 === 0 ? 5 : 1 / 60)
	assert.ok(spring.still(1), `still moving at ${spring.x}`)
})

test("modelled clay is closed, faces outward and stays on its surface", () => {
	const solid = blend(0.05, ball(0, 0, 0, 0.3, 0.24, 0.22), limb([0.1, 0.1, 0], [0.2, 0.34, 0], 0.09, 0.03))
	const mesh = sculpt(solid, [-0.4, -0.35, -0.35], [0.4, 0.45, 0.35], 0.03)
	assert.ok(mesh.index.length > 900)
	assert.ok(facesOutward(mesh) < 0.01)
	for (let i = 0; i < mesh.vertices.length; i += 7) {
		assert.ok(Math.abs(solid(mesh.vertices[i], mesh.vertices[i + 1], mesh.vertices[i + 2])) < 0.02)
	}
	// Closed: every edge belongs to exactly two triangles.
	const edges = new Map<string, number>()
	for (let i = 0; i < mesh.index.length; i += 3) {
		for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
			const key = [mesh.index[i + a], mesh.index[i + b]].sort((p, q) => p - q).join("-")
			edges.set(key, (edges.get(key) ?? 0) + 1)
		}
	}
	assert.equal([...edges.values()].filter((count) => count !== 2).length, 0)
})

test("tubes face outward too", () => {
	const mesh = tube([[0, 0, 0], [0.1, 0.2, 0], [0.3, 0.3, 0.05], [0.5, 0.3, 0.1]], () => 0.05, 12)
	assert.equal(facesOutward(mesh), 0)
})

test("a block measures the true distance to its faces and rounds its corners", () => {
	const box = block(0.1, 0, 0, 0.3, 0.2, 0.1, 0.05)
	assert.ok(Math.abs(box(0.4, 0, 0)) < 1e-9 && Math.abs(box(0.1, 0.2, 0)) < 1e-9 && Math.abs(box(0.1, 0, -0.1)) < 1e-9)
	assert.ok(Math.abs(box(0.9, 0, 0) - 0.5) < 1e-9)
	// The sharp corner is outside: it has been rounded off.
	assert.ok(box(0.4, 0.2, 0.1) > 0.03 && box(0.1, 0, 0) < -0.09)
	assert.ok(facesOutward(sculpt(box, [-0.3, -0.3, -0.2], [0.5, 0.3, 0.2], 0.03)) < 0.01)
})

test("building in small bites gives the same model and lets the page have its turn", async () => {
	const work = () => sculpting(ball(0, 0, 0, 0.3), [-0.4, -0.4, -0.4], [0.4, 0.4, 0.4], 0.03)
	let turns = 0, building = true
	const page = (): void => {
		turns += 1
		if (building) setTimeout(page, 0)
	}
	setTimeout(page, 0)
	const made = await unhurried(work(), 0)
	building = false
	assert.ok(turns > 3, `the page had ${turns} turns`)
	assert.deepEqual(made, sculpt(ball(0, 0, 0, 0.3), [-0.4, -0.4, -0.4], [0.4, 0.4, 0.4], 0.03))
})

test("a scene nobody touches comes to rest, stirs by itself, and wakes at once when touched", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] })
	let woken = 0
	const rest = new Rest(() => { woken += 1 })
	const run = (limit: number) => {
		for (let seconds = 0; seconds < limit; seconds += 0.02) if (!rest.step(0.02)) return seconds
		return limit
	}
	const first = run(60)
	assert.ok(first > 9 && first < 13, `went on for ${first} s`)
	assert.ok(rest.level < 0.05)
	t.mock.timers.tick(12_000)
	assert.equal(woken, 1)
	const spell = run(60)
	assert.ok(spell > 3 && spell < 7, `stirred for ${spell} s`)
	rest.stir()
	assert.equal(rest.step(0.02), true)
	assert.ok(run(60) > 8)
	rest.stop()
	t.mock.timers.tick(60_000)
	assert.equal(woken, 1)
})
