import { describe, expect, it } from "vitest";
import { GAP, LAYER_GAP, type ShellGarment, type ShellInput, type VertexAffine, bindShells, bodySurface, boundAffine, poseShells, tuckLoose, vertexNeighbours } from "./shells";

/** A flat body: a 3×3 grid in the XZ plane (normal +Y), plus one helper vertex with no triangles under its middle. */
function flatBody() {
  const positions = new Float32Array(10 * 3);
  for (let z = 0; z < 3; z++) for (let x = 0; x < 3; x++) positions.set([x * 0.5, 0, z * 0.5], (z * 3 + x) * 3);
  positions.set([0.5, -0.001, 0.5], 9 * 3);
  const normals = new Float32Array(10 * 3);
  for (let v = 0; v < 9; v++) normals[v * 3 + 1] = 1;
  const tris: number[] = [];
  for (let z = 0; z < 2; z++)
    for (let x = 0; x < 2; x++) {
      const a = z * 3 + x, b = a + 1, c = a + 3, d = a + 4;
      tris.push(a, c, b, b, c, d);
    }
  const triangles = Uint32Array.from(tris);
  return bodySurface(positions, normals, 10, triangles, vertexNeighbours(10, triangles));
}

/** One garment of a single vertex at `at`, bound to three base vertices. */
function garment(name: string, order: number, at: [number, number, number], refs: [number, number, number]): ShellInput {
  return {
    name,
    order,
    rest: Float32Array.from(at),
    map: Uint32Array.from([0]),
    refs: Uint32Array.from(refs),
    weights: Float32Array.from([1, 0, 0]),
    weld: null,
    joints: Uint16Array.from([0, 0, 0, 0]),
    skinWeights: Float32Array.from([1, 0, 0, 0]),
    positions: Float32Array.from(at),
  };
}

/** The same rigid move for every vertex: a quarter turn about Z, then up 1 m. */
const turn: VertexAffine = (_j, _w, _at, out) => out.set([0, 1, 0, -1, 0, 0, 0, 0, 1, 0, 1, 0]);

describe("garment shells", () => {
  it("lifts an outer garment over the one under it, even when it is bound to helper geometry", () => {
    const body = flatBody();
    expect(body.seed[9]).toBe(4); // the helper vertex starts its search at the body vertex over it
    const inner = garment("inner", 2, [0.5, 0.01, 0.5], [4, 4, 4]);
    const outer = garment("outer", 3, [0.5, 0.005, 0.5], [9, 9, 9]); // inside the inner one at rest
    const [a, b] = bindShells([outer, inner], body, [], { toSkin: true });
    expect(a.name).toBe("inner");
    expect(a.offsets[1]).toBeCloseTo(0.01, 5);
    expect(b.offsets[1]).toBeCloseTo(0.01 + LAYER_GAP, 5);
    expect(b.refs.every((r) => r < 9)).toBe(true);
  });

  it("keeps the skin under the first garment", () => {
    const [g] = bindShells([garment("shirt", 2, [1, -0.004, 1], [4, 4, 4])], flatBody());
    expect(g.offsets[1]).toBeCloseTo(GAP, 5);
  });

  it("writes bind positions that the garment's own skinning carries onto the posed shell", () => {
    const body = flatBody();
    const shells = bindShells([garment("inner", 2, [0.5, 0.01, 0.5], [4, 4, 4]), garment("outer", 3, [0.5, 0.005, 0.5], [4, 4, 4])], body);
    const joints = new Uint16Array(10 * 4), weights = new Float32Array(10 * 4);
    for (let v = 0; v < 10; v++) weights[v * 4] = 1;
    poseShells(shells, turn, body.positions, joints, weights, 10, {}, () => turn);
    // Same move for body and garment: the bind positions are the rest ones, lifted.
    expect(shells[0].positions[1]).toBeCloseTo(0.01, 5);
    expect(shells[1].positions[1]).toBeCloseTo(0.01 + LAYER_GAP, 5);
  });

  it("composes an affine with a mesh's bind matrix", () => {
    const shift: VertexAffine = (_j, _w, _at, out) => out.set([1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0]);
    const bind = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 2, 0, 1];
    const inverse = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -2, 0, 1];
    const out = new Float64Array(12);
    boundAffine(shift, bind, inverse)([0], [1], 0, out);
    expect(Array.from(out)).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0]);
  });

  it("pulls loose cloth of an inner garment that stands out past an outer one back under it", () => {
    const body = flatBody();
    // A square panel (two triangles, normal +Y) at height y, bound to body vertex 4; hold 0 = loose.
    const panel = (name: string, y: number, hold: number): ShellGarment => {
      const p = Float32Array.from([0.3, y, 0.3, 0.7, y, 0.3, 0.3, y, 0.7, 0.7, y, 0.7]);
      return { name, refs: new Uint32Array(12).fill(4), weights: Float32Array.from({ length: 12 }, (_, i) => (i % 3 ? 0 : 1)), offsets: new Float32Array(12), joints: new Uint16Array(16), skinWeights: new Float32Array(16), positions: Float32Array.from(p), rest: Float32Array.from(p), hold: new Float32Array(4).fill(hold) };
    };
    const quad = Uint32Array.from([0, 2, 1, 1, 2, 3]);
    const inner = panel("skirt", 0.05, 0), outer = panel("coat", 0.04, 1);
    const moved = tuckLoose([{ shell: inner, order: 2, indices: quad, weld: null }, { shell: outer, order: 3, indices: quad, weld: null }], body.neighbours, 0.003);
    expect(moved).toBe(4);
    for (let v = 0; v < 4; v++) expect(inner.positions[v * 3 + 1]).toBeCloseTo(0.037, 4);
    // Held cloth is the shells' to layer: left alone.
    const held = panel("tunic", 0.05, 1);
    expect(tuckLoose([{ shell: held, order: 2, indices: quad, weld: null }, { shell: panel("coat", 0.04, 1), order: 3, indices: quad, weld: null }], body.neighbours)).toBe(0);
  });
});
