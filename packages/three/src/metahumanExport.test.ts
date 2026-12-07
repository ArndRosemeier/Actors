import { describe, expect, it } from "vitest";
import { sparseMorphs } from "./metahumanExport";

/** A GLB of one triangle with two morph targets (one moves vertex 1, one moves nothing). */
function tinyGlb(): ArrayBuffer {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const t0 = new Float32Array([0, 0, 0, 0, 0.5, 0, 0, 0, 0]);
  const t1 = new Float32Array(9);
  const bin = new Uint8Array(108);
  bin.set(new Uint8Array(pos.buffer), 0);
  bin.set(new Uint8Array(t0.buffer), 36);
  bin.set(new Uint8Array(t1.buffer), 72);
  const json = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 108 }],
    bufferViews: [0, 36, 72].map((o) => ({ buffer: 0, byteOffset: o, byteLength: 36 })),
    accessors: [0, 1, 2].map((v) => ({ bufferView: v, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] })),
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 1 }, { POSITION: 2 }] }], extras: { targetNames: ["a", "b"] } }],
  };
  let text = new TextEncoder().encode(JSON.stringify(json));
  text = new Uint8Array([...text, ...new Array((4 - (text.length % 4)) % 4).fill(0x20)]);
  const out = new ArrayBuffer(12 + 8 + text.length + 8 + bin.length);
  const w = new DataView(out);
  w.setUint32(0, 0x46546c67, true);
  w.setUint32(4, 2, true);
  w.setUint32(8, out.byteLength, true);
  w.setUint32(12, text.length, true);
  w.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(out, 20, text.length).set(text);
  w.setUint32(20 + text.length, bin.length, true);
  w.setUint32(24 + text.length, 0x004e4942, true);
  new Uint8Array(out, 28 + text.length).set(bin);
  return out;
}

function read(file: ArrayBuffer) {
  const dv = new DataView(file);
  const n = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 20, n)));
  const bin = 20 + n + 8;
  const view = (i: number) => json.bufferViews[i] as { byteOffset: number; byteLength: number };
  return { json, floats: (i: number) => new Float32Array(file.slice(bin + view(i).byteOffset, bin + view(i).byteOffset + view(i).byteLength)), uints: (i: number) => new Uint32Array(file.slice(bin + view(i).byteOffset, bin + view(i).byteOffset + view(i).byteLength)) };
}

describe("sparseMorphs", () => {
  it("keeps only the vertices a morph target moves, and the rest of the file", () => {
    const { json, floats, uints } = read(sparseMorphs(tinyGlb()));
    const [p, a, b] = json.accessors;
    expect(Array.from(floats(p.bufferView))).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    expect(a.bufferView).toBeUndefined();
    expect(a.sparse.count).toBe(1);
    expect(Array.from(uints(a.sparse.indices.bufferView))).toEqual([1]);
    expect(Array.from(floats(a.sparse.values.bufferView))).toEqual([0, 0.5, 0]);
    expect(b.bufferView).toBeUndefined();
    // moves nothing: one zero entry, so strict readers (Rust's gltf crate) load it
    expect(b.sparse.count).toBe(1);
    expect(Array.from(floats(b.sparse.values.bufferView))).toEqual([0, 0, 0]);
    expect(json.buffers[0].byteLength % 4).toBe(0);
  });
});
