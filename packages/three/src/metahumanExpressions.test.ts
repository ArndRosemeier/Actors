import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
  addExpressionBlendshape,
  applyAllBoneTransforms,
  auditExpressionFolds,
  buildFaceTopology,
  skinInfluenceSets,
  skinVerticesAllInfluences,
  unfoldExpressionField,
} from "./metahumanExpressions";

/** Builds a flat NxM quad grid in XY (+Z normal) with unit spacing `step` (metres). */
function makeGrid(nx: number, ny: number, step = 0.002): { pos: Float32Array; idx: Uint32Array } {
  const pos = new Float32Array(nx * ny * 3);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const i = (y * nx + x) * 3;
      pos[i] = x * step;
      pos[i + 1] = y * step;
      pos[i + 2] = 0;
    }
  }
  const idx: number[] = [];
  for (let y = 0; y < ny - 1; y++) {
    for (let x = 0; x < nx - 1; x++) {
      const a = y * nx + x;
      const b = a + 1;
      const c = a + nx;
      const d = c + 1;
      idx.push(a, b, d, a, d, c);
    }
  }
  return { pos, idx: Uint32Array.from(idx) };
}

describe("MetaHuman multi-influence (12IPV) skinning", () => {
  it("reads JOINTS_0..2 / WEIGHTS_0..2 (12 influences) and sums all bone transforms accurately", () => {
    const bones = Array.from({ length: 12 }, (_, i) => {
      const b = new THREE.Bone();
      b.name = `FACIAL_BONE_${i}`;
      return b;
    });
    const root = new THREE.Group();
    for (const b of bones) root.add(b);
    root.updateMatrixWorld(true);

    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 0.01, 0, 0], 3));
    // Vertex 0: 12 equal influences (1/12 each) across bones 0..11 via skinIndex + joints_1 + joints_2
    // Vertex 1: 4 influences on bones 0..3 only (standard 4-bone case)
    const w12 = 1 / 12;
    g.setAttribute("skinIndex", new THREE.Uint16BufferAttribute([0, 1, 2, 3, 0, 1, 2, 3], 4));
    g.setAttribute("skinWeight", new THREE.Float32BufferAttribute([w12, w12, w12, w12, 0.25, 0.25, 0.25, 0.25], 4));
    g.setAttribute("joints_1", new THREE.Uint16BufferAttribute([4, 5, 6, 7, 0, 0, 0, 0], 4));
    g.setAttribute("weights_1", new THREE.Float32BufferAttribute([w12, w12, w12, w12, 0, 0, 0, 0], 4));
    g.setAttribute("joints_2", new THREE.Uint16BufferAttribute([8, 9, 10, 11, 0, 0, 0, 0], 4));
    g.setAttribute("weights_2", new THREE.Float32BufferAttribute([w12, w12, w12, w12, 0, 0, 0, 0], 4));

    const sets = skinInfluenceSets(g);
    expect(sets).toHaveLength(3);

    const mesh = new THREE.SkinnedMesh(g, new THREE.MeshBasicMaterial());
    mesh.bind(new THREE.Skeleton(bones), new THREE.Matrix4());
    root.add(mesh);

    // Move bones 4..11 upward by +0.012 m while keeping bones 0..3 fixed:
    // A 4-influence skinner misses bones 4..11 completely; 12IPV moves vertex 0 by (8/12)*0.012 = +0.008 m!
    for (let i = 4; i < 12; i++) bones[i].position.y = 0.012;
    root.updateMatrixWorld(true);

    const v0 = applyAllBoneTransforms(mesh, 0, new THREE.Vector3(0, 0, 0), sets);
    expect(v0.y).toBeCloseTo(0.008, 6);

    const batch = new Float32Array(6);
    skinVerticesAllInfluences(mesh, g.getAttribute("position").array as Float32Array, batch, sets);
    expect(batch[1]).toBeCloseTo(0.008, 6);
    expect(batch[3]).toBeCloseTo(0.01, 6);
    expect(batch[4]).toBeCloseTo(0, 6);
  });
});

describe("MetaHuman DNA corrective blendshapes", () => {
  it("adds binary expressions.bin sparse slices and inline sparse deltas", () => {
    const buf = new ArrayBuffer(32);
    // 2 vertices: idx [1, 3], quantized deltas [100, -200, 50] and [0, 300, 0] with scale 0.0001
    new Uint16Array(buf, 0, 2).set([1, 3]);
    new Int16Array(buf, 4, 6).set([100, -200, 50, 0, 300, 0]);
    const field = new Float32Array(5 * 3);
    const moved = addExpressionBlendshape(
      field,
      5,
      { offset: 0, count: 2, scale: 0.0001 },
      buf,
      [[3, 0.001, 0, -0.002]],
    );
    expect(moved).toBe(true);
    expect(field[3]).toBeCloseTo(0.01, 6);
    expect(field[4]).toBeCloseTo(-0.02, 6);
    expect(field[5]).toBeCloseTo(0.005, 6);
    expect(field[9]).toBeCloseTo(0.001, 6);
    expect(field[10]).toBeCloseTo(0.03, 6);
    expect(field[11]).toBeCloseTo(-0.002, 6);
  });
});

describe("MetaHuman expression fold audit and localized unfolding", () => {
  it("is a strict no-op on a clean non-folding expression", () => {
    const { pos, idx } = makeGrid(6, 6, 0.002);
    const delta = new Float32Array(pos.length);
    // Smooth gentle upward smile gradient (no self-folding)
    for (let i = 0; i < pos.length / 3; i++) {
      delta[i * 3 + 1] = 0.001 + 0.05 * pos[i * 3 + 1];
    }
    const before = delta.slice();
    const res = unfoldExpressionField(pos, idx, delta);
    expect(res.before.inverted).toBe(0);
    expect(res.before.foldEdges).toBe(0);
    expect(res.before.reversedEdges).toBe(0);
    expect(res.iters).toBe(0);
    expect(res.touched).toBe(0);
    expect(Array.from(delta)).toEqual(Array.from(before));
  });

  it("unfolds a sharp under-nose truncation cliff to zero inversions while leaving distant vertices untouched", () => {
    // 14x14 skin sheet (2 mm spacing): central band (rows 0..4, cols 4..9) shoots +7 mm UP past row 5 (+1 mm),
    // reproducing the exact 4-influence truncation cliff under the nostrils.
    const nx = 14, ny = 14;
    const { pos, idx } = makeGrid(nx, ny, 0.002);
    const delta = new Float32Array(pos.length);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = (y * nx + x) * 3;
        if (y <= 4 && x >= 4 && x <= 9) {
          delta[i + 1] = 0.007; // +7 mm up
          delta[i + 2] = -0.002; // -2 mm inward
        } else if (y === 5 && x >= 4 && x <= 9) {
          delta[i + 1] = 0.001; // +1 mm up (row 4 shoots 4 mm above row 5!)
        }
      }
    }
    const topo = buildFaceTopology(pos, idx);
    const rawAudit = auditExpressionFolds(pos, idx, delta, topo);
    expect(rawAudit.inverted).toBeGreaterThan(0);
    expect(rawAudit.reversedEdges).toBeGreaterThan(0);

    const res = unfoldExpressionField(pos, idx, delta, { collarRings: 4, maxIters: 40 }, topo);
    expect(res.after.inverted).toBe(0);
    expect(res.after.foldEdges).toBe(0);
    expect(res.after.reversedEdges).toBe(0);
    expect(res.after.minNormalDot).toBeGreaterThan(0.5);
    // Distant top-left corner vertex (x=0, y=13) is strictly outside the fold collar -> untouched!
    const far = (13 * nx + 0) * 3;
    expect(delta[far]).toBe(0);
    expect(delta[far + 1]).toBe(0);
    expect(delta[far + 2]).toBe(0);
  });

  it("routes MetaHuman expression posing and game export through the canonical metahumanExpressions seam", () => {
    const mhSrc = readFileSync(new URL("./metahuman.ts", import.meta.url), "utf8");
    const expSrc = readFileSync(new URL("./metahumanExport.ts", import.meta.url), "utf8");
    expect(mhSrc).toContain("skinVerticesAllInfluences");
    expect(mhSrc).toContain("unfoldExpressionField");
    expect(mhSrc).not.toContain("m.applyBoneTransform(");
    expect(expSrc).toContain("skinInfluenceSets");
  });
});
