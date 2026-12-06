/**
 * Builds a clip library (index.json + clips/*.bin, the format of `ActorRuntime.addClipLibrary`) from
 * glTF files of a humanoid rig, e.g. Mixamo downloads converted from FBX. The library can live
 * outside Actors (a private repository) and be added to a runtime by URL.
 *
 *   npx tsx tools/import-makehuman/src/import-clips.ts <spec.json>
 *
 * spec.json: { "name": "...", "source": "...", "license": "...", "input": "<folder of .glb>",
 *   "out": "<folder>", "bones": "mixamo",
 *   "clips": [{ "name": "1h attack 1", "file": "Sword And Shield Slash.glb", "loop": false,
 *               "category": "One hand", "description": "...", "trim": [0.1, 1.6] }] }
 * Paths are relative to the spec file.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type ClipLibrary, encodeClipI16 } from "@actors/core";
import { parseGlb } from "./gltf";
import { type RigClipSpec, importRigClip, mixamoBone } from "./rigclip";

interface Spec {
  name: string;
  source: string;
  license: string;
  input: string;
  out: string;
  bones?: "mixamo";
  clips: (RigClipSpec & { file: string })[];
}

const specPath = process.argv[2];
if (!specPath) {
  console.error("usage: import-clips <spec.json>");
  process.exit(1);
}
const spec = JSON.parse(readFileSync(specPath, "utf8")) as Spec;
const base = dirname(resolve(specPath));
const input = resolve(base, spec.input);
const out = resolve(base, spec.out);
mkdirSync(join(out, "clips"), { recursive: true });

const lib: ClipLibrary = { name: spec.name, rigs: {}, clips: [] };
const names = new Set<string>();
for (const c of spec.clips) {
  if (names.has(c.name)) throw new Error(`clip ${c.name} twice`);
  names.add(c.name);
  const g = parseGlb(readFileSync(join(input, c.file)), { allowScale: true });
  const { def, data } = importRigClip(c, g, `${spec.source}: ${c.file.replace(/\.glb$/i, "")}`, mixamoBone);
  // Clips with the same bones and (within 0.1 degree or so) the same rest directions share a rig entry.
  const same = (r: ClipLibrary["rigs"][string]) =>
    r.rootBone === def.rootBone && r.bones.join() === def.bones.join() && r.refDirs.every((v, i) => Math.abs(v - def.refDirs[i]) < 2e-3);
  let rig = Object.keys(lib.rigs).find((k) => same(lib.rigs[k]));
  if (!rig) {
    rig = `rig${Object.keys(lib.rigs).length}`;
    lib.rigs[rig] = { bones: def.bones, refDirs: def.refDirs.map((v) => +v.toFixed(5)), rootBone: def.rootBone };
  }
  const file = def.file;
  writeFileSync(join(out, file), encodeClipI16(def.bones.length, def.frameCount, data));
  const { bones: _b, refDirs: _r, rootBone: _o, ...rest } = def;
  lib.clips.push({ ...rest, file, encoding: "i16", rig });
  console.log(`${def.name}: ${def.frameCount} frames, ${((def.frameCount - 1) / def.fps).toFixed(2)} s`);
}
writeFileSync(join(out, "index.json"), JSON.stringify(lib, null, 1));
console.log(`${lib.clips.length} clips, ${Object.keys(lib.rigs).length} rig(s) -> ${out}`);
