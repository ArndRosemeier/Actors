/**
 * Garments made by AssetGenerator's `tools/tailor` (cut as shapes round the base body, draped by a cloth simulation,
 * baked to maps): the near-future wardrobe and the space suit. They come as an archive attached to a release
 * (TAILORED_DATA), because their maps are too large for git: `tailored.json`, one `.bin` per garment with its points
 * already tied to the base body, and WebP maps.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MeshDef, ProxyDef } from "@actors/core";
import { BlobWriter } from "./blob";
import { fetchCached } from "./fetch";
import { GARMENT_LODS, simplifyLevels } from "./lod";
import type { MedievalOutput } from "./medieval";

/** The archive. A new one = a new release `tailored-data-<n>` and this line. */
export const TAILORED_DATA = "https://github.com/ArndRosemeier/Actors/releases/download/tailored-data-2/tailored-data-2.tar.gz";

/** What the archive holds (the outfit presets are checked against it). */
export const TAILORED = `
  suit-body suit-gloves suit-shell suit-cap suit-helmet suit-visor
  crew-jacket fleet-tunic fleet-trousers slim-trousers fine-knit plain-shirt
  crew-boots dress-boots street-shoes field-boots field-hat flight-coverall
  work-coverall medic-tunic padded-vest fleet-field-jacket fleet-greatcoat wrap-coat
  wrap-tunic collarless-jacket shell-jacket plain-blazer long-dress jungle-jacket
  rain-shell cargo-trousers jungle-trousers port-jacket craft-apron
`.trim().split(/\s+/);

type Part = "refs" | "weights" | "offsets" | "baseIndex" | "uv" | "indices" | "hides";

export interface TailoredGarment {
  name: string;
  label: string;
  category: string;
  says: string;
  occupies: string[];
  layer: number;
  fabric: string;
  roughness: number;
  /** Mean colour of the map, sRGB. */
  color: [number, number, number];
  /** Shape vertices. */
  points: number;
  /** Byte offset and number of scalars of each array in `<name>.bin`. */
  arrays: Record<Part, [offset: number, count: number]>;
  scaleRefs: ProxyDef["scaleRefs"];
  maps: Partial<Record<"color" | "normal" | "orm" | "glow", string>>;
  /** Moves as one piece (the suit's chest shell, its helmet). */
  rigid?: boolean;
  glass?: boolean;
  hidesHair?: boolean;
  /** Covers the crotch, as trousers do. */
  covers?: boolean;
  /** A skirt: share of the legs' movement that goes to the hip. */
  hangs?: number;
}

/** The unpacked archive (`folder` instead: a bundle built by hand, `--tailored <folder>`). */
export function tailoredFolder(cache: string, folder?: string): string {
  if (folder) return folder;
  const file = fetchCached(cache, TAILORED_DATA);
  const to = join(dirname(file), "tailored");
  const mark = join(to, ".from");
  if (!existsSync(mark) || readFileSync(mark, "utf8") !== TAILORED_DATA) {
    mkdirSync(to, { recursive: true });
    execFileSync("tar", ["-xzf", file, "-C", to]);
    writeFileSync(mark, TAILORED_DATA);
  }
  return to;
}

/** Takes the garments of a bundle into `out` (their maps into `<out>/textures`). `P`: base positions, metres. */
export function buildTailored(folder: string, P: ArrayLike<number>, skirtBlend: NonNullable<ProxyDef["legBlend"]>, out: string): MedievalOutput {
  const list = JSON.parse(readFileSync(join(folder, "tailored.json"), "utf8")) as { format: number; body: number; garments: TailoredGarment[] };
  if (list.format !== 1) throw new Error(`Tailored garments: format ${list.format} is unknown`);
  if (list.body !== P.length / 3) throw new Error(`Tailored garments were fitted to a body of ${list.body} vertices, this one has ${P.length / 3}`);
  const result: MedievalOutput = { proxies: [], meshes: [], files: [], labels: {}, info: {} };
  for (const g of list.garments) {
    const raw = readFileSync(join(folder, `${g.name}.bin`));
    const bytes = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const u32 = (k: Part) => new Uint32Array(bytes, ...g.arrays[k]);
    const f32 = (k: Part) => new Float32Array(bytes, ...g.arrays[k]);
    const refs = u32("refs"), weights = f32("weights"), offsets = f32("offsets"), map = u32("baseIndex"), indices = u32("indices"), hides = u32("hides");
    const at = new Float32Array(g.points * 3);
    for (let i = 0; i < g.points; i++)
      for (let c = 0; c < 3; c++) at[i * 3 + c] = offsets[i * 3 + c] + [0, 1, 2].reduce((s, j) => s + weights[i * 3 + j] * P[refs[i * 3 + j] * 3 + c], 0);

    const writer = new BlobWriter();
    const file = `garments/${g.name}.bin`;
    const proxy: ProxyDef = {
      name: g.name,
      vertexCount: g.points,
      refs: writer.add("u32", refs),
      weights: writer.add("f32", weights),
      offsets: writer.add("f32", offsets),
      scaleRefs: g.scaleRefs,
      ...(g.hangs ? { legBlend: { ...skirtBlend, hipShare: g.hangs } } : {}),
      blob: file,
    };
    const textures: MeshDef["textures"] = {};
    for (const [slot, name] of Object.entries(g.maps) as ["color" | "normal" | "orm" | "glow", string][]) {
      textures[slot] = `textures/garment_${name}`;
      copyFileSync(join(folder, name), join(out, textures[slot]!));
    }
    const simplified = simplifyLevels(writer, at, { map, indices }, GARMENT_LODS);
    const mesh: MeshDef = {
      name: g.name,
      source: { kind: "proxy", proxy: g.name },
      role: "garment",
      optional: true,
      blob: file,
      material: { kind: g.glass ? "glass" : "cloth", color: g.color, roughness: g.glass ? 0.04 : g.roughness },
      ...(g.glass ? {} : { textures }),
      // "draped": real folds, kept in shape; "solid" keeps rigid parts from being lifted point by point.
      tags: [`fabric:${g.fabric}`, `layer:${g.layer}`, "draped", ...(g.rigid ? ["solid", "rigid"] : []), ...(g.hidesHair ? ["covers:hair"] : []), ...(g.covers ? ["covers:anatomy"] : [])],
      baseIndex: writer.add("u32", map),
      uv: writer.add("f32", f32("uv")),
      indices: writer.add("u32", indices),
      ...(simplified?.length ? { simplified } : {}),
      ...(hides.length ? { hidesBaseVertices: writer.add("u32", hides) } : {}),
    };
    result.proxies.push(proxy);
    result.meshes.push(mesh);
    result.files.push({ file, data: writer.toBuffer() });
    result.labels[g.name] = g.label;
    result.info[g.name] = { label: g.label, category: g.category, occupies: g.occupies, credit: "Actors tailored garment (MIT)" };
  }
  return result;
}
