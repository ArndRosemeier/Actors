import { describe, expect, it } from "vitest";
import { RayTargets, TriangleGrid, coveredVertices } from "./coverage";

/** An axis-aligned cube of half size `h` (8 corners, 12 outward triangles), optionally without its top (+y) face. */
function cube(h: number, openTop = false) {
  const positions: number[] = [];
  for (const x of [-h, h]) for (const y of [-h, h]) for (const z of [-h, h]) positions.push(x, y, z);
  // Corner index: x*4 + y*2 + z (0 = minus side).
  const quads = [
    [0, 1, 3, 2], // -x
    [4, 6, 7, 5], // +x
    [0, 4, 5, 1], // -y
    [2, 3, 7, 6], // +y
    [0, 2, 6, 4], // -z
    [1, 5, 7, 3], // +z
  ];
  const indices: number[] = [];
  quads.forEach(([a, b, c, d], q) => {
    if (openTop && q === 3) return;
    indices.push(a, b, c, a, c, d);
  });
  return { positions: Float32Array.from(positions), indices: Uint32Array.from(indices) };
}

describe("coveredVertices", () => {
  const inner = cube(0.01);
  it("covers what a closed garment surrounds, and nothing by an opening", () => {
    const closed = new TriangleGrid([cube(0.03)]);
    expect([...coveredVertices(inner.positions, inner.indices, 8, new RayTargets([closed]))]).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
    const open = new TriangleGrid([cube(0.03, true)]);
    const c = coveredVertices(inner.positions, inner.indices, 8, open);
    // The top corners (y = +h: indices 2, 3, 6, 7) see out through the open top; the bottom ones stay covered.
    expect([0, 1, 4, 5].map((i) => c[i])).toEqual([1, 1, 1, 1]);
    expect([2, 3, 6, 7].map((i) => c[i])).toEqual([0, 0, 0, 0]);
  });
  it("tests only the vertices `only` marks", () => {
    const closed = new TriangleGrid([cube(0.03)]);
    const only = Uint8Array.from([1, 0, 1, 0, 1, 0, 1, 0]);
    expect([...coveredVertices(inner.positions, inner.indices, 8, closed, undefined, only)]).toEqual([1, 0, 1, 0, 1, 0, 1, 0]);
  });
});
