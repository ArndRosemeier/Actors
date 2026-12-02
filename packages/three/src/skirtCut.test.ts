import { describe, expect, it } from "vitest";
import { type CrowdPiece, hideUnderSkirts } from "./crowdFigure";

/** A piece of `name` and `role` with one vertex per [y, bone] pair. */
function piece(name: string, role: string, verts: [number, number][]): CrowdPiece {
  const n = verts.length;
  const joints = new Uint16Array(n * 4), weights = new Float32Array(n * 4), positions = new Float32Array(n * 3);
  verts.forEach(([y, b], i) => { positions[i * 3 + 1] = y; joints[i * 4] = b; weights[i * 4] = 1; });
  return { name, role, positions, normals: new Float32Array(n * 3), uv: new Float32Array(n * 2), colors: new Float32Array(n * 3), skin: new Float32Array(n), clip: new Float32Array(n).fill(1), joints, weights, indices: new Uint32Array(), hairMap: null };
}

const actor = {
  runtime: {
    manifest: { skeleton: { bones: [{ name: "pelvis" }, { name: "thigh_l" }, { name: "calf_l" }, { name: "hand_l" }] }, proxies: [{ name: "skirt-proxy", legBlend: {} }, { name: "shirt-proxy" }] },
    meshes: [{ def: { name: "skirt", source: { kind: "proxy", proxy: "skirt-proxy" } } }, { def: { name: "shirt", source: { kind: "proxy", proxy: "shirt-proxy" } } }],
  },
} as never;

describe("crowd figures under a skirt", () => {
  it("cut the legs a hand's breadth above the hem, keep them below that, and cut hose over the thigh, keep boots, hands and the skirt itself", () => {
    const skirt = piece("skirt", "garment", [[0.9, 0], [0.4, 1]]);
    const body = piece("body", "body", [[0.7, 1], [0.6, 2], [0.45, 2], [0.2, 2], [0.7, 3], [1.0, 0]]);
    const hose = piece("hose", "garment", [[0.7, 1], [0.6, 2]]);
    hideUnderSkirts(actor, [skirt, body, hose]);
    expect([...body.clip]).toEqual([-1, -1, 1, 1, 1, 1]);
    expect([...skirt.clip]).toEqual([1, 1]);
    expect([...hose.clip]).toEqual([-1, 1]);
  });
  it("leave a figure without a skirt as it is", () => {
    const shirt = piece("shirt", "garment", [[1.2, 0]]);
    const body = piece("body", "body", [[0.7, 1]]);
    hideUnderSkirts(actor, [shirt, body]);
    expect([...body.clip]).toEqual([1]);
  });
});
