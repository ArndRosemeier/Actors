/**
 * Puts the tailored garments (see tailored.ts) into a human pack that is already built, in seconds:
 *
 *   npm run import:tailored [-- --bundle <folder from AssetGenerator's tools/tailor/bundle.py>] [--pack <pack folder>]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ActorPackManifest } from "@actors/core";
import type { GarmentInfo } from "@actors/human";
import { ready } from "./lod";
import { SKIRT_BLEND } from "./skirtBlend";
import { buildTailored, tailoredFolder } from "./tailored";

await ready;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const pack = resolve(arg("pack") ?? join(root, "apps/viewer/public/packs/human"));
const path = join(pack, "manifest.json");
const manifest = JSON.parse(readFileSync(path, "utf8")) as ActorPackManifest;
const base = readFileSync(join(pack, manifest.blob));
const { offset, count } = manifest.basePositions;
const P = new Float32Array(base.buffer.slice(base.byteOffset + offset, base.byteOffset + offset + count * 4));

for (const d of ["garments", "textures"]) mkdirSync(join(pack, d), { recursive: true });
const made = buildTailored(tailoredFolder(join(root, ".cache"), arg("bundle")), P, SKIRT_BLEND, pack);
for (const { file, data } of made.files) writeFileSync(join(pack, file), data);
const names = new Set(made.meshes.map((m) => m.name));
manifest.meshes = [...manifest.meshes.filter((m) => !names.has(m.name)), ...made.meshes];
manifest.proxies = [...manifest.proxies.filter((p) => !names.has(p.name)), ...made.proxies];
const human = (manifest.extra as { human: { garmentLabels: Record<string, string>; garments: Record<string, GarmentInfo> } }).human;
Object.assign(human.garmentLabels, made.labels);
Object.assign(human.garments, made.info);
writeFileSync(path, JSON.stringify(manifest));
console.log(`${made.meshes.length} tailored garments in ${path}`);
