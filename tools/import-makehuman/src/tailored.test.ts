import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fitProxy, readBuffer } from "@actors/core";
import { ready } from "./lod";
import { SKIRT_BLEND } from "./skirtBlend";
import { buildTailored } from "./tailored";

it("takes a tailored bundle in: points sit where they were cut, maps and tags come along", async () => {
  await ready;
  const from = mkdtempSync(join(tmpdir(), "tailored-")), out = mkdtempSync(join(tmpdir(), "pack-"));
  mkdirSync(join(out, "textures"));
  const P = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];
  const arrays = {
    refs: new Uint32Array([0, 1, 2, 0, 1, 2, 0, 1, 2]),
    weights: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
    offsets: new Float32Array([0, 0, 0.02, 0, 0, 0.02, 0, 0, 0.02]),
    baseIndex: new Uint32Array([0, 1, 2]),
    uv: new Float32Array([0, 0, 1, 0, 0, 1]),
    indices: new Uint32Array([0, 1, 2]),
    hides: new Uint32Array([1]),
  };
  let at = 0;
  const refs = Object.fromEntries(Object.entries(arrays).map(([k, a]) => [k, [(at += a.byteLength) - a.byteLength, a.length]]));
  writeFileSync(join(from, "coat.bin"), Buffer.concat(Object.values(arrays).map((a) => Buffer.from(a.buffer))));
  for (const f of ["coat_color.webp", "coat_orm.webp"]) writeFileSync(join(from, f), "x");
  const garment = {
    name: "coat", label: "Coat", category: "Near future", says: "", occupies: ["jacket"], layer: 3, fabric: "weave", roughness: 0.8, color: [0.5, 0.5, 0.5], points: 3, arrays: refs,
    scaleRefs: [[0, 1, 1], [0, 2, 1], [0, 3, 1]], maps: { color: "coat_color.webp", orm: "coat_orm.webp" }, rigid: true, hangs: 0.5,
  };
  const write = (body: number) => writeFileSync(join(from, "tailored.json"), JSON.stringify({ format: 1, body, garments: [garment] }));
  write(4);
  const made = buildTailored(from, P, SKIRT_BLEND, out);
  const [mesh] = made.meshes, [def] = made.proxies;
  expect(mesh.textures).toEqual({ color: "textures/garment_coat_color.webp", orm: "textures/garment_coat_orm.webp" });
  expect(mesh.tags).toEqual(["fabric:weave", "layer:3", "draped", "solid", "rigid"]);
  expect(def.legBlend?.hipShare).toBe(0.5);
  const blob = Uint8Array.from(made.files[0].data).buffer;
  const fitted = fitProxy({ def: def, refs: readBuffer(blob, def.refs as never), weights: readBuffer(blob, def.weights as never), offsets: readBuffer(blob, def.offsets as never) } as never, Float32Array.from(P));
  expect([...fitted].map((x) => +x.toFixed(4))).toEqual([0, 0, 0.02, 1, 0, 0.02, 0, 1, 0.02]);
  write(5);
  expect(() => buildTailored(from, P, SKIRT_BLEND, out)).toThrow(/body/);
});
