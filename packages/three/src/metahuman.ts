// MetaHumans (Epic's MetaHuman Creator characters) as an alternative to the generated humans.
// The files are Epic MetaHuman content built by PrivateAssets' tools/metahuman-build.mjs and live only
// in the private PrivateAssets repo (like the library animals): never copy a .glb, texture or render of
// them into this repo, a release or Pages.
//
// A set (`<baseUrl>/`) holds controls.json + controls.bin (MetaHuman Creator's body controls as vertex and
// joint deltas on the neutral MetaHuman topology) and one folder per character with body.glb, face.glb,
// hair.glb and look.json. Every vertex carries `_mhgeo`, its vertex on that neutral topology, so one set
// of deltas reshapes every character. Animation: the pack's retargetable clips (UE bone names, which
// MetaHumans share) through `Retargeter`, on a fitted skeleton built from the MetaHuman bones.
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { type ActorRuntime, type Clip, type PartMesh, type FittedSkeleton, type MeshData, type Quat, type RetargetOptions, type Vec3, LIMB_BONES, Retargeter, add, computeNormals, createPose, fitProxy, mat3FromQuat, proxySkin, quatFromTo, linearToSrgb, srgbToLinear, quatApply as qrot, quatMul as qmul } from "@actors/core";
import { type ClothTintUniforms, clothLayerDepths, createClothMaterial, createGlassMaterial, dressSurface, setClothLayerDepth } from "./materials";
import { createPartGeometry, createPartMaterial } from "./parts";
import { fitLeg, poseLeg, type LegFit } from "./legFit";
import { MAX_COLLIDERS, clothTent, createColliderUniforms, useColliders } from "./colliders";
import { RayTargets, TriangleGrid, coveredVertices, surfaceNormals } from "./coverage";
import { type ShellCache, type ShellGarment, type ShellInput, type ShellUnder, type VertexAffine, bindShells, bodySurface, boneDualQuats, boundAffine, dqsAffine, carryDrape, drapeOf, jointAffines, lbsAffine, legHold, legShare, poseShells, seamWeld, tuckLoose, vertexNeighbours } from "./shells";
import { garmentLayer } from "./layers";
import { type HandSkin, gloveCovers, handPart, pushOutside, wrapHands } from "./handwrap";
import { GLSL_NOISE, GLSL_PATTERN, SKIN_PATTERNS, type SkinPatternId } from "./racepatterns";
import { type EarFrame, type MetaHumanRace, type RaceRegion, type RegionFrame, RaceMap, earFrame, earTip, raceShapes, regionEdit, regionFrames } from "./metahumanRace";
import { type HoldOptions, Holds, type Side } from "./hold";
import { type ExpressionBlendshapeSlice, type ExpressionSparseDelta, type FaceTopology, addExpressionBlendshape, buildFaceTopology, skinInfluenceSets, skinVerticesAllInfluences, unfoldExpressionField } from "./metahumanExpressions";
import { DEFAULT_HEAD_HEIGHT, scalpCoverFromCount, scalpCoverageRadius } from "./metahumanHair";
import type { GripMark } from "@actors/core";

/**
 * How a MetaHuman's own materials are made: the WebGL kit (the default, `onBeforeCompile` shaders) or the node kit
 * for three's WebGPURenderer (`metaHumanNodeMaterials` in `@actors/three/webgpu`). Set it on the set before loading
 * characters: `set.materials = metaHumanNodeMaterials`.
 */
export interface MetaHumanMaterialKit {
  /** Skin of the head, the body or a skin-like part, from the loaded material `mat` (its maps and values). */
  skin(mat: THREE.MeshStandardMaterial, pattern: SkinPatternUniforms): THREE.Material;
  /** Hair cards from the groom's glTF material (coverage atlas in its map). */
  hair(src: THREE.MeshStandardMaterial, hair: MetaHumanHair | undefined, alphaTest: number): THREE.Material;
  /** The eye's material with the iris recolour, from the loaded eye material. */
  iris(mat: THREE.MeshStandardMaterial, uniforms: IrisUniforms): THREE.Material;
  /** An Actors garment (see createClothMaterial). */
  cloth(...args: Parameters<typeof createClothMaterial>): THREE.Material;
  /** A see-through garment part (a helmet's visor). */
  glass(color: THREE.Color, roughness?: number): THREE.Material;
  /** Pushes a skirt-skinned garment out of the leg capsules. */
  colliders<T extends THREE.Material>(material: T, c: ReturnType<typeof createColliderUniforms>, tent: number): T;
  /** A non-skin part (horns, tusks, leaf hair). */
  part(part: PartMesh): THREE.Material;
}

/** The WebGL kit (MetaHumanMaterialKit). */
export const metaHumanMaterials: MetaHumanMaterialKit = {
  skin: (mat, pattern) => (skinShader(mat, pattern), mat),
  hair: (src, hair, alphaTest) => hairMaterial(src, hair, alphaTest),
  iris: (mat, uniforms) => (irisTint(mat, uniforms), mat),
  cloth: createClothMaterial,
  glass: createGlassMaterial,
  colliders: (material, c, tent) => useColliders(material, c, tent),
  part: (part) => createPartMaterial(part, undefined as never),
};

export interface MetaHumanControl {
  name: string;
  min: number;
  max: number;
  /** Value of the blank MetaHuman Creator template. */
  neutral: number;
}

interface Delta {
  offset: number;
  scale: number;
}
interface Variant {
  control: string;
  end: "min" | "max";
  value: number;
  body: Delta;
  face?: Delta;
  joints: Delta;
}
interface ControlsFile {
  controls: MetaHumanControl[];
  body: { count: number };
  face: { count: number };
  joints: string[];
  variants: Variant[];
}

/** One face slider: MetaHuman Creator's face model, compressed to symmetric sliders per face region. */
export interface MetaHumanFaceSlider {
  /** e.g. "nose.width"; values are standard deviations of MetaHuman's own faces (about -3..3, 0 = neutral). */
  name: string;
  /** Region it belongs to (MetaHumanSet.faceGroups). */
  group: string;
  /**
   * "rigid": the region moves or turns as a whole; "shape": its form changes (both symmetric). "asym": a
   * left/right difference (optional; 0 = symmetric; 1 = as lopsided as MetaHuman's presets).
   */
  kind: "rigid" | "shape" | "asym";
}
interface FaceSliderFile extends MetaHumanFaceSlider {
  offset: number;
  count: number;
  scale: number;
}
/**
 * A facial expression of the set (expressions.json): MetaHuman's face rig evaluated for it, as per-joint deltas in the
 * joint's local frame: translation (m) and rotation (degrees, X then Y then Z, after the joint's rest rotation), plus
 * optional DNA corrective blendshape deltas (in optional expressions.bin or inline sparse tuples).
 */
interface ExpressionFileEntry {
  name: string;
  label: string;
  joints: Record<string, [number, number, number, number, number, number]>;
  /** Optional sparse quantized corrective blendshape slice in `expressions.bin` (same layout as `face.json`/`face.bin`). */
  blendshape?: ExpressionBlendshapeSlice;
  /** Optional inline sparse corrective deltas `[mhgeoIndex, dx, dy, dz]` in model-space metres. */
  deltas?: ExpressionSparseDelta[];
}
interface ExpressionFile {
  expressions: ExpressionFileEntry[];
}

interface FaceFile {
  groups: { name: string; label: string }[];
  sliders: FaceSliderFile[];
  population?: FacePopulation;
  simple?: FaceSimpleFile;
}

/**
 * Simple face sliders (face.json `simple`, optional): things players care about (eye size, jaw width, ...), each a
 * fixed mix of the face sliders (`weights` by `names`, per unit; -1..1 covers real faces).
 */
export interface FaceSimpleFile {
  names: string[];
  sliders: { name: string; label: string; group: string; weights: number[] }[];
}

/** A simple face slider (MetaHumanSet.simpleSliders). */
export interface MetaHumanSimpleSlider {
  name: string;
  label: string;
  /** Section in a character editor ("Face", "Eyes and brows", ...). */
  group: string;
}

/**
 * MetaHuman Creator's own faces in slider space (face.json `population`, optional): per slider the mean, the
 * linear trend per unit of Masculine/Feminine, and the residual faces (one row per source face) to sample from.
 */
export interface FacePopulation {
  /** The slider of each entry (older files: the face's sliders in order). */
  names?: string[];
  mean: number[];
  masculine: number[];
  residuals: number[][];
}

export interface MetaHumanHair {
  groom: string;
  melanin: number;
  redness: number;
  white: number;
  roughness: number;
  /** A colour no melanin makes (sRGB "#rrggbb": green leaves, violet, blue-silver); it replaces melanin and redness. */
  dye?: string;
}
export type MetaHumanHairKind = "hair" | "eyebrows" | "beard" | "mustache";

export interface MetaHumanLook {
  id: string;
  hair: Partial<Record<MetaHumanHairKind, MetaHumanHair>>;
  /** The character's own MetaHuman Creator body measurements (where its sliders start). */
  body: Record<string, number>;
  /** Body index buffer: triangles under the outfit come last, from index `covered` on. */
  cover?: { covered: number; coveredCount: number };
  /** Outfit parts (outfit.glb), e.g. ["Shirt", "Short"]. */
  outfit?: string[];
  /** The character's own face slider values (where its face sliders start; absent = 0). */
  face?: Record<string, number>;
}

/** The shared part of a MetaHuman set: control deltas and the list of characters. Load once per page. */
export class MetaHumanSet {
  /** How characters of this set make their materials (MetaHumanMaterialKit); WebGL unless set. */
  materials: MetaHumanMaterialKit = metaHumanMaterials;

  private constructor(
    readonly baseUrl: string,
    readonly controls: MetaHumanControl[],
    readonly characters: string[],
    private readonly file: ControlsFile,
    private readonly data: ArrayBuffer,
    private readonly faceFile?: FaceFile,
    private readonly faceData?: ArrayBuffer,
    /** MetaHuman Creator's groom library (hair/<groom>.glb), fitted to the Neutral head; empty if the set has none. */
    readonly hairLibrary: { groom: string; kind: MetaHumanHairKind }[] = [],
    /** Irises (eyes/<id>.webp) with a swatch colour each; empty if the set has none. */
    readonly eyeLibrary: { id: string; swatch: string }[] = [],
    private readonly skinFile?: SkinFile,
    private readonly expressionFile?: ExpressionFile,
    private readonly expressionData?: ArrayBuffer,
  ) {}

  /**
   * Facial expressions (expressions.json, optional: PrivateAssets tools/metahuman-expressions.py): MetaHuman's own face
   * rig evaluated for a few expressions (blink, mouthOpen, smile, laugh, sad, angry, surprise, fear, disgust, pain,
   * shout) as face-joint deltas (plus optional DNA corrective blendshapes in expressions.bin). Each character poses its
   * own face with them and keeps the result as morph targets (`MetaHuman.setExpression`); the game export writes those.
   */
  get expressions(): { name: string; label: string }[] {
    return this.expressionFile?.expressions.map(({ name, label }) => ({ name, label })) ?? [];
  }

  /** One expression's joint deltas (see ExpressionFileEntry); undefined if the set has no such expression. */
  expressionJoints(name: string): Record<string, [number, number, number, number, number, number]> | undefined {
    return this.expressionFile?.expressions.find((x) => x.name === name)?.joints;
  }

  /** Adds an expression's optional DNA corrective blendshape deltas (model-space metres by `_MHGEO`) into `field`. */
  applyExpressionBlendshape(name: string, field: Float32Array): boolean {
    const entry = this.expressionFile?.expressions.find((x) => x.name === name);
    if (!entry) return false;
    return addExpressionBlendshape(field, this.file.face.count, entry.blendshape, this.expressionData, entry.deltas);
  }

  /**
   * MetaHuman Creator's skin textures (skins/<id>.webp): the person's skin detail, with a cheek swatch each and,
   * where the set knows it, `wrinkles` (0 = the smoothest skin of the library .. 1 = the most lined, an older face).
   */
  get skinLibrary(): { id: string; swatch: string; wrinkles?: number }[] {
    return this.skinFile?.textures.map(({ id, swatch, wrinkles }) => ({ id, swatch, wrinkles })) ?? [];
  }

  /** The tone grid's cheek swatches (index 0 at each tone), to draw a tone picker: rows = tone, columns = undertone. */
  get skinTones(): { tone: number; undertone: number; swatch: string }[] {
    const f = this.skinFile;
    if (!f) return [];
    return f.u.flatMap((u, i) => f.v.map((v, j) => ({ tone: u, undertone: v, swatch: f.toneSwatch[i * f.v.length + j] })));
  }

  private readonly images = new Map<string, Promise<Pixels>>();
  /** Decoded RGBA pixels of a set file, cached. */
  pixels(file: string): Promise<Pixels> {
    let p = this.images.get(file);
    if (!p) {
      this.images.set(file, (p = decodePixels(this.baseUrl + file)));
      // A lost download must not stay the answer: the next call tries again.
      p.catch(() => this.images.delete(file));
    }
    return p;
  }

  /**
   * A skin's face base colour (detail of `texture` x the low-frequency ratio tone(u, v) / tone(reference) of the
   * tone grid, see PrivateAssets tools/metahuman-build.mjs buildSkinLibrary) and the body tint (linear RGB).
   */
  async skinAlbedo(skin: MetaHumanSkin): Promise<{ albedo: Pixels; body: [number, number, number]; neck: [number, number, number] }> {
    const f = this.skinFile;
    if (!f) throw new Error("this MetaHuman set has no skins/index.json");
    const tex = f.textures.find((t) => t.id === skin.texture);
    if (!tex) throw new Error(`no skin texture ${skin.texture}`);
    const [iu0, iu1, tu] = gridWeights(f.u, skin.tone), [iv0, iv1, tv] = gridWeights(f.v, skin.undertone);
    const at = (i: number, j: number) => i * f.v.length + j;
    const corners: [number, number][] = [[at(iu0, iv0), (1 - tu) * (1 - tv)], [at(iu1, iv0), tu * (1 - tv)], [at(iu0, iv1), (1 - tu) * tv], [at(iu1, iv1), tu * tv]];
    const nearest = (axis: number[], x: number) => axis.reduce((best, a, i) => (Math.abs(a - x) < Math.abs(axis[best] - x) ? i : best), 0);
    const refAt = at(nearest(f.u, f.ref.u), nearest(f.v, f.ref.v)); // the reference tone is a grid entry
    const [detail, ref, ...grid] = await Promise.all([this.pixels(`skins/${tex.id}.webp`), this.pixels(`skins/${f.tones[refAt]}`), ...corners.map(([k]) => this.pixels(`skins/${f.tones[k]}`))]);
    const ratio = toneRatio(grid.map((g, k) => ({ px: g.data, w: corners[k][1] })), ref.data, f.toneSize);
    const neck = [0, 1, 2].map((c) => corners.reduce((s, [k, w]) => s + w * f.toneNeck[k][c], 0) / f.toneNeck[refAt][c]);
    // a tint: the skin's colour at the neck becomes the tint, every texel scaled alike (its detail stays)
    const tint = skin.tint ? srgbHexToLinear(skin.tint) : undefined;
    const k = [0, 1, 2].map((c) => (tint ? tint[c] / Math.max(1e-4, neck[c] * tex.neck[c]) : 1));
    if (tint) for (let i = 0; i < ratio.length; i++) ratio[i] *= k[i % 3];
    return {
      albedo: { data: skinPixels(detail.data, detail.width, detail.height, ratio, f.toneSize), width: detail.width, height: detail.height },
      // the face's colour where it meets the body, over the body texture's colour there
      body: [0, 1, 2].map((c) => (k[c] * neck[c] * tex.neck[c]) / f.bodySeam[c]) as [number, number, number],
      // the face's own colour at the neck (linear): the reference the skin shader tells redder lips from
      neck: [0, 1, 2].map((c) => k[c] * neck[c] * tex.neck[c]) as [number, number, number],
    };
  }

  static async load(baseUrl: string): Promise<MetaHumanSet> {
    const base = baseUrl.endsWith("/") ? baseUrl : baseUrl + "/";
    const [file, data, index, faceFile, faceData, hair, eyes, skinFile, exprFile, exprData] = await Promise.all([
      setFile(base + "controls.json").then((r) => r.json() as Promise<ControlsFile>),
      setFile(base + "controls.bin").then((r) => r.arrayBuffer()),
      optionalFile(base + "index.json", (r) => r.json() as Promise<{ characters: string[] }>),
      optionalFile(base + "face.json", (r) => r.json() as Promise<FaceFile>),
      optionalFile(base + "face.bin", (r) => r.arrayBuffer()),
      optionalFile(base + "hair/index.json", (r) => r.json() as Promise<{ grooms: { groom: string; kind: MetaHumanHairKind }[] }>),
      optionalFile(base + "eyes/index.json", (r) => r.json() as Promise<{ eyes: { id: string; swatch: string }[] }>),
      optionalFile(base + "skins/index.json", (r) => r.json() as Promise<SkinFile>),
      optionalFile(base + "expressions.json", (r) => r.json() as Promise<ExpressionFile>),
      optionalFile(base + "expressions.bin", (r) => r.arrayBuffer()),
    ]);
    const face = faceFile && faceData ? faceFile : undefined;
    return new MetaHumanSet(base, file.controls, index?.characters ?? [], file, data, face, face && faceData, hair?.grooms ?? [], eyes?.eyes ?? [], skinFile, exprFile, exprFile && exprData);
  }

  private makehumanMap?: Promise<MakeHumanMap>;

  /** The Actors-pack-to-MetaHuman map (makehuman.json/.bin), loaded on first use by MetaHuman.wear. */
  makehuman(): Promise<MakeHumanMap> {
    this.makehumanMap ??= (async () => {
      const [j, b] = await Promise.all([
        fetch(this.baseUrl + "makehuman.json").then((r) => {
          if (!r.ok) throw new Error("this MetaHuman set has no makehuman.json (tools/metahuman-makehuman.py)");
          return r.json() as Promise<{ count: number; bodyCount: number; joints: string[]; headBit: number; layout: Record<string, { offset: number }> }>;
        }),
        setFile(this.baseUrl + "makehuman.bin").then((r) => r.arrayBuffer()),
      ]);
      const n = j.count, at = (k: string) => j.layout[k].offset;
      return {
        count: n,
        surface: new Uint16Array(b, at("surface"), n * 3),
        barycentric: new Float32Array(b, at("barycentric"), n * 3),
        offset: new Float32Array(b, at("offset"), n * 3),
        skinJoints: new Uint16Array(b, at("joints"), n * 4),
        skinWeights: new Float32Array(b, at("weights"), n * 4),
        joints: j.joints,
        headBit: j.headBit,
        inverse: new Uint16Array(b, at("inverse"), j.bodyCount),
      };
    })();
    this.makehumanMap.catch(() => (this.makehumanMap = undefined)); // the next call tries again
    return this.makehumanMap;
  }

  /** Face sliders (empty when the set has no face.json): MetaHuman Creator's face model, symmetric, per region. */
  get faceSliders(): MetaHumanFaceSlider[] {
    // The file's own "asym" sliders (the presets' left/right differences, under 1 mm) are too faint to steer a
    // face; left/right sliders are made here instead from each region's rigid sliders and first shape.
    const sym = (this.faceFile?.sliders ?? []).filter((f) => f.kind !== "asym").map(({ name, group, kind }) => ({ name, group, kind }));
    const lr = sym.filter((f) => f.kind === "rigid" || /\.shape1$/.test(f.name)).map((f) => ({ name: f.name + LR, group: f.group, kind: "asym" as const }));
    return [...sym, ...lr];
  }

  /**
   * Per neutral face vertex: −1 (character's right) .. 1 (left), smooth across the midline (tanh of x / 15 mm).
   * A left/right slider moves the left side as its symmetric slider does and the right side the opposite way.
   * Set by the first MetaHuman made from this set (it knows where the vertices are).
   */
  lateral?: Float32Array;

  private bodyRangeCache?: Promise<Record<string, { min: number; max: number }>>;

  /**
   * Body control ranges where people are: per control the span of the set's characters (look.json of each,
   * Neutral left out) widened by a quarter of that span on each side, within the control's own min..max. The
   * controls' own ranges reach far into extremes (Waist up to 160 cm), so a slider over them leaves every normal
   * body in its left third; use these for sliders and random bodies.
   */
  bodyRanges(): Promise<Record<string, { min: number; max: number }>> {
    this.bodyRangeCache ??= (async () => {
      const ids = this.characters.filter((c) => c !== "Neutral");
      const looks = await Promise.all(ids.map((id) => optionalFile(`${this.baseUrl}${id}/look.json`, (r) => r.json() as Promise<MetaHumanLook>)));
      const out: Record<string, { min: number; max: number }> = {};
      for (const c of this.controls) {
        const vals = looks.map((l) => l?.body?.[c.name]).filter((v): v is number => typeof v === "number");
        if (!vals.length) {
          out[c.name] = { min: c.min, max: c.max };
          continue;
        }
        const lo = Math.min(...vals), hi = Math.max(...vals), pad = Math.max((hi - lo) * 0.25, (c.max - c.min) * 0.03);
        out[c.name] = { min: Math.max(c.min, lo - pad), max: Math.min(c.max, hi + pad) };
      }
      return out;
    })();
    this.bodyRangeCache.catch(() => (this.bodyRangeCache = undefined)); // the next call tries again
    return this.bodyRangeCache;
  }

  /** Face regions of the sliders, in display order. */
  get faceGroups(): { name: string; label: string }[] {
    return this.faceFile?.groups ?? [];
  }

  /**
   * A random face. With the set's face population (face.json `population`) it is a plausible face of MetaHuman's
   * own kind: the mean face, moved by the population's trend for `masculine` (the body's Masculine/Feminine
   * value: negative = masculine; default 0), plus a random mix of the population's faces, so regions that go
   * together (a wide jaw with a strong chin) stay together. `spread` scales that mix (1 = as varied as
   * MetaHuman's presets) and adds a little independent variation (0.2 × spread per slider). Without a
   * population every slider is drawn on its own (normal, `spread` standard deviations). Asymmetry sliders (kind
   * "asym") stay 0 (a symmetric face) unless `asymmetry` > 0: then they are drawn with that spread (1 = as
   * lopsided as MetaHuman's presets). Values are clamped to ±4.
   * `random` is a [0, 1) source (default Math.random), so a seeded one gives the same face again.
   */
  randomFace(spread = 1, random: () => number = Math.random, masculine = 0, asymmetry = 0): Record<string, number> {
    const pop = this.faceFile?.population;
    const sym = this.faceSliders.filter((f) => f.kind !== "asym");
    const face = pop && (pop.names ?? (pop.mean.length === sym.length ? sym.map((f) => f.name) : undefined))
      ? populationFace(sym, pop, spread, random, masculine)
      : randomSliders(sym, spread * 1.1, random);
    for (const f of this.faceSliders) if (f.kind === "asym") face[f.name] = asymmetry ? randomSliders([f], asymmetry, random)[f.name] : 0;
    return face;
  }

  /**
   * A random face that looks well: close to the average of MetaHuman's own faces (averageness is the strongest
   * known cue of an attractive face), a little more typical of its sex (`masculine`: the body's
   * Masculine/Feminine, negative = masculine), symmetric, and no simple slider (simpleSliders) beyond ±0.35, so
   * no feature stands out. Players who want a striking or odd face have the sliders.
   */
  attractiveFace(random: () => number = Math.random, masculine = 0): Record<string, number> {
    const pop = this.faceFile?.population;
    const sym = this.faceSliders.filter((f) => f.kind !== "asym");
    let face = pop && pop.names ? populationFace(sym, pop, 0.5, random, masculine * 1.15, 0) : randomSliders(sym, 0.35, random);
    const basis = this.simpleBasis;
    if (basis) {
      const m = basis.values(face);
      const clamped = Object.fromEntries(Object.entries(m).map(([k, v]) => [k, k === "face.feminine" ? v : Math.max(-0.35, Math.min(0.35, v))]));
      face = basis.apply(face, clamped);
    }
    for (const f of this.faceSliders) if (f.kind === "asym") face[f.name] = 0;
    for (const k in face) face[k] = Math.round(face[k] * 100) / 100;
    return face;
  }

  /** The simple face sliders (face.json `simple`), in editor order; empty if the set has none. */
  get simpleSliders(): MetaHumanSimpleSlider[] {
    return (this.faceFile?.simple?.sliders ?? []).map(({ name, label, group }) => ({ name, label, group }));
  }

  /**
   * Where a face sits on the simple sliders (0 = the average face of MetaHuman's own, -1..1 covers real faces).
   * Each simple slider is read so that moving another one (withSimple) leaves it where it is.
   */
  simpleValues(face: Record<string, number>): Record<string, number> {
    return this.simpleBasis?.values(face) ?? {};
  }

  /** `face` with simple sliders set to `values` (the rest of the face, simple or not, stays as it is). */
  withSimple(face: Record<string, number>, values: Record<string, number>): Record<string, number> {
    return this.simpleBasis ? this.simpleBasis.apply(face, values) : { ...face };
  }

  private simpleCache?: SimpleBasis | null;
  private get simpleBasis(): SimpleBasis | undefined {
    if (this.simpleCache === undefined) {
      const f = this.faceFile;
      this.simpleCache = f?.simple?.sliders.length ? new SimpleBasis(f.simple, f.population) : null;
    }
    return this.simpleCache ?? undefined;
  }

  private regionCache = new Map<string, Float32Array | null>();
  /**
   * Per neutral face vertex 0..1: how much it belongs to a face region (a face slider group: "ears", "nose", "jaw"...),
   * from the length of the region's moving sliders' deltas (normalised): 1 inside, falling off where MetaHuman blends
   * the region into its neighbours. For a race's regions and pointed ears (MetaHuman.setRace).
   */
  regionMask(group: string): Float32Array | undefined {
    if (!this.regionCache.has(group)) {
      this.regionCache.set(group, null);
      const f = this.faceFile;
      if (f && this.faceData) {
        const n = this.file.face.count;
        const out = new Float32Array(n);
        for (const name of ["up", "forward", "apart"].map((k) => `${group}.${k}`)) {
          const d = faceDeltas(f.sliders.filter((s) => s.name === name), this.faceData, n, { [name]: 1 });
          if (d) for (let i = 0; i < n; i++) out[i] += Math.hypot(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]) ** 2;
        }
        let max = 0;
        for (let i = 0; i < n; i++) max = Math.max(max, (out[i] = Math.sqrt(out[i])));
        if (max > 0) {
          for (let i = 0; i < n; i++) out[i] /= max;
          this.regionCache.set(group, out);
        }
      }
    }
    return this.regionCache.get(group) ?? undefined;
  }

  /** True when the set has asymmetry sliders (kind "asym": left/right differences, 0 = symmetric). */
  get hasAsymmetry(): boolean {
    return this.faceSliders.some((f) => f.kind === "asym");
  }

  /**
   * Face slider deltas for target values relative to a character's own (`from`), as one dense field over the
   * neutral face's vertices (model-space metres, xyz per vertex); undefined when nothing moves.
   */
  faceField(target: Record<string, number>, from: Record<string, number> = {}): Float32Array | undefined {
    if (!this.faceFile || !this.faceData) return undefined;
    return faceDeltas(this.faceFile.sliders, this.faceData, this.file.face.count, target, from, this.lateral);
  }

  /** Vertices of the neutral MetaHuman body and face (all face parts). */
  get bodyCount(): number {
    return this.file.body.count;
  }
  get faceCount(): number {
    return this.file.face.count;
  }

  get jointNames(): string[] {
    return this.file.joints;
  }

  /**
   * Weighted deltas for target control values, relative to a character's own values (`from`).
   * Moving a control from its value toward `max` blends in the "max" variant by the share of the
   * template's way from neutral to max (likewise toward min). Each variant was made with only its
   * control pinned and the rest left to MetaHuman's body solver, so a control also brings the
   * proportions that statistically come with it (as a single slider in MetaHuman Creator does).
   */
  weights(target: Record<string, number>, from: Record<string, number>): { variant: Variant; w: number }[] {
    return controlWeights(this.controls, this.file.variants, target, from);
  }

  /** Adds Σ w·delta (part "body" | "face" | "joints") at `index` into out[0..2]. */
  addDelta(part: "body" | "face" | "joints", weights: { variant: Variant; w: number }[], index: number, out: Float64Array | number[]): void {
    for (const { variant, w } of weights) {
      const d = variant[part];
      if (!d) continue;
      const q = new Int16Array(this.data, d.offset + index * 6, 3);
      const k = w * d.scale;
      out[0] += q[0] * k;
      out[1] += q[1] * k;
      out[2] += q[2] * k;
    }
  }
}

/**
 * Face slider deltas as one dense field over `count` neutral face vertices (xyz each): Σ (target − from) · slider.
 * A slider's data at `offset`: uint16[count] vertex indices, then int16[count·3] deltas × scale. undefined = no move.
 */
export function faceDeltas(
  sliders: readonly { name: string; offset: number; count: number; scale: number }[],
  data: ArrayBuffer,
  count: number,
  target: Record<string, number>,
  from: Record<string, number> = {},
  lateral?: Float32Array,
): Float32Array | undefined {
  let out: Float32Array | undefined;
  for (const s of sliders) {
    const w = (target[s.name] ?? 0) - (from[s.name] ?? 0);
    // its left/right slider (name + ".lr"): + on the character's left, − on the right (needs `lateral`)
    const wl = lateral ? (target[s.name + LR] ?? 0) - (from[s.name + LR] ?? 0) : 0;
    if (Math.abs(w) < 1e-4 && Math.abs(wl) < 1e-4) continue;
    out ??= new Float32Array(count * 3);
    const idx = new Uint16Array(data, s.offset, s.count);
    const q = new Int16Array(data, s.offset + s.count * 2, s.count * 3);
    for (let i = 0; i < s.count; i++) {
      const v = idx[i];
      const k = (w + (wl ? wl * lateral![v] : 0)) * s.scale;
      const j = v * 3;
      out[j] += q[i * 3] * k;
      out[j + 1] += q[i * 3 + 1] * k;
      out[j + 2] += q[i * 3 + 2] * k;
    }
  }
  return out;
}

/** Suffix of a left/right face slider: "<slider>.lr" (MetaHumanSet.faceSliders, kind "asym"). */
export const LR = ".lr";

/** A skin of MetaHuman Creator's skin system (MetaHuman.setSkin). */
export interface MetaHumanSkin {
  /** The person's skin detail: an id of MetaHumanSet.skinLibrary ("000".."152"). */
  texture: string;
  /** 0 = lightest .. 1 = darkest (MetaHuman Creator's skin tone u). */
  tone: number;
  /** 0 = warm, golden .. 1 = rosy (MetaHuman Creator's skin tone v). */
  undertone: number;
  /**
   * A colour no human skin has (an orc's green, an umbral's lavender, a giant's slate), sRGB "#rrggbb": the skin's
   * mean colour becomes it and its detail (pores, blood, freckles) stays. null/absent = the tone grid's colour.
   */
  tint?: string | null;
  /** A fantasy people's skin pattern (scales, bark, veins...), drawn over the skin; null/absent = none. */
  pattern?: MetaHumanSkinPattern | null;
}

/**
 * A skin pattern of racepatterns.ts (the old actors' fantasy skins), in 3D on the shaped rest pose, so it has no UV
 * seams and stays put while the character moves.
 */
export interface MetaHumanSkinPattern {
  kind: SkinPatternId;
  /** 0..1 */
  strength: number;
  /** The pattern's colour (scales' plates, bark furrows, veins), sRGB "#rrggbb". */
  colour: string;
  /** Veins and crystals shine by themselves: 0..1.5. */
  glow?: number;
  /** Varies the pattern's layout. */
  seed?: number;
}

/** "#rrggbb" (sRGB) as linear RGB. */
export function srgbHexToLinear(hex: string): [number, number, number] {
  const n = parseInt(hex.replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => SRGB_TO_LINEAR[c]) as [number, number, number];
}
interface SkinFile {
  ref: { u: number; v: number };
  u: number[];
  v: number[];
  toneSize: number;
  tones: string[];
  /** Per tone: mean linear colour of the face texture at the face/body seam. */
  toneNeck: number[][];
  /** Mean linear colour of the body texture at the seam. */
  bodySeam: number[];
  toneSwatch: string[];
  /** neck: mean linear colour at the face/body seam, at the reference tone. */
  textures: { id: string; swatch: string; neck: number[]; wrinkles?: number }[];
}
/** RGBA pixels, rows from the top of the image. */
export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** A file every set has: anything but the file is an error. */
async function setFile(url: string): Promise<Response> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r;
}

/**
 * A file a set may leave out: undefined when the server has none (404, or the page some dev servers send in its
 * place). Any other failure is an error, or a lost connection would pass for a set without skins or hair.
 */
export async function optionalFile<T>(url: string, read: (r: Response) => Promise<T>): Promise<T | undefined> {
  const r = await fetch(url);
  if (r.status === 404 || (r.headers.get("content-type") ?? "").includes("text/html")) return undefined;
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return read(r);
}

async function decodePixels(url: string): Promise<Pixels> {
  const blob = await setFile(url).then((r) => r.blob());
  const bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(bmp.width, bmp.height) : Object.assign(document.createElement("canvas"), { width: bmp.width, height: bmp.height });
  const ctx = canvas.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return { data: ctx.getImageData(0, 0, canvas.width, canvas.height).data, width: canvas.width, height: canvas.height };
}

/** The two grid entries around x (clamped to the grid) and the blend weight of the second. */
export function gridWeights(axis: readonly number[], x: number): [number, number, number] {
  if (x <= axis[0]) return [0, 0, 0];
  const last = axis.length - 1;
  if (x >= axis[last]) return [last, last, 0];
  let i = 0;
  while (axis[i + 1] < x) i++;
  return [i, i + 1, (x - axis[i]) / (axis[i + 1] - axis[i])];
}

const SRGB_TO_LINEAR = Float32Array.from({ length: 256 }, (_, i) => srgbToLinear(i / 255));
const LINEAR_STEPS = 8192;
const LINEAR_TO_SRGB = Uint8Array.from({ length: LINEAR_STEPS + 1 }, (_, i) => Math.round(linearToSrgb(i / LINEAR_STEPS) * 255));

/**
 * Per texel of a size x size tone map: the weighted blend of grid tones divided by the reference tone (linear RGB,
 * 3 floats per texel), the factor that moves a skin texture from the reference tone to the blended one.
 */
export function toneRatio(grid: readonly { px: ArrayLike<number>; w: number }[], ref: ArrayLike<number>, size: number): Float32Array {
  const out = new Float32Array(size * size * 3);
  for (let p = 0; p < size * size; p++) {
    for (let c = 0; c < 3; c++) {
      let t = 0;
      for (const g of grid) if (g.w) t += g.w * SRGB_TO_LINEAR[g.px[p * 4 + c]];
      out[p * 3 + c] = Math.min(16, t / Math.max(SRGB_TO_LINEAR[ref[p * 4 + c]], 1e-3));
    }
  }
  return out;
}

/** Skin texture (sRGB RGBA) x a tone ratio map sampled bilinearly (texel centres), multiplied in linear light. */
export function skinPixels(detail: ArrayLike<number>, width: number, height: number, ratio: Float32Array, size: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const fy = Math.min(size - 1, Math.max(0, ((y + 0.5) / height) * size - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(size - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < width; x++) {
      const fx = Math.min(size - 1, Math.max(0, ((x + 0.5) / width) * size - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(size - 1, x0 + 1), tx = fx - x0;
      const a = (y0 * size + x0) * 3, b = (y0 * size + x1) * 3, c = (y1 * size + x0) * 3, d = (y1 * size + x1) * 3;
      const o = (y * width + x) * 4;
      for (let k = 0; k < 3; k++) {
        const r = (ratio[a + k] * (1 - tx) + ratio[b + k] * tx) * (1 - ty) + (ratio[c + k] * (1 - tx) + ratio[d + k] * tx) * ty;
        const l = Math.min(1, SRGB_TO_LINEAR[detail[o + k]] * r);
        out[o + k] = LINEAR_TO_SRGB[Math.round(l * LINEAR_STEPS)];
      }
      out[o + 3] = 255;
    }
  }
  return out;
}

/** A standard normal draw from a [0, 1) source (Box-Muller). */
/**
 * Simple face sliders as a linear basis over the face sliders: value k of a face = row k of
 * (W Wᵀ + εI)⁻¹ W · (face − mean), so that adding Δ·W_k (setting slider k) moves value k by Δ and leaves the
 * others (all but exactly) where they are.
 */
export class SimpleBasis {
  readonly names: string[];
  private readonly w: Float64Array[];
  private readonly read: Float64Array[];
  private readonly mean: Float64Array;

  constructor(file: FaceSimpleFile, pop?: FacePopulation) {
    this.names = file.names;
    const S = file.names.length;
    const K = file.sliders.length;
    this.w = file.sliders.map((s) => Float64Array.from(s.weights));
    this.mean = new Float64Array(S);
    if (pop?.names) {
      const at = new Map(pop.names.map((n, i) => [n, pop.mean[i]]));
      file.names.forEach((n, i) => (this.mean[i] = at.get(n) ?? 0));
    }
    // Gram matrix, a touch of ridge so near-parallel sliders don't read as wild values
    const G = Array.from({ length: K }, (_, a) => Array.from({ length: K }, (_, b) => dot(this.w[a], this.w[b])));
    const tr = G.reduce((t, row, i) => t + row[i], 0) / Math.max(1, K);
    for (let i = 0; i < K; i++) G[i][i] += tr * 1e-3;
    const inv = invert(G);
    this.read = inv.map((row) => {
      const r = new Float64Array(S);
      row.forEach((c, k) => {
        for (let j = 0; j < S; j++) r[j] += c * this.w[k][j];
      });
      return r;
    });
    this.keys = file.sliders.map((s) => s.name);
  }
  private readonly keys: string[];

  values(face: Record<string, number>): Record<string, number> {
    const d = this.names.map((n, i) => (face[n] ?? 0) - this.mean[i]);
    return Object.fromEntries(this.keys.map((k, i) => [k, Math.round(dot(this.read[i], d) * 1000) / 1000]));
  }

  apply(face: Record<string, number>, values: Record<string, number>): Record<string, number> {
    const now = this.values(face);
    const out = { ...face };
    this.keys.forEach((k, i) => {
      const dv = k in values ? values[k] - now[k] : 0;
      if (Math.abs(dv) < 1e-6) return;
      this.names.forEach((n, j) => (out[n] = (out[n] ?? 0) + dv * this.w[i][j]));
    });
    return out;
  }
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** Inverse of a small symmetric positive definite matrix (Gauss–Jordan). */
function invert(m: number[][]): number[][] {
  const n = m.length;
  const a = m.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c];
    for (let j = 0; j < 2 * n; j++) a[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r][c];
      if (f) for (let j = 0; j < 2 * n; j++) a[r][j] -= f * a[c][j];
    }
  }
  return a.map((row) => row.slice(n));
}

function gauss(random: () => number): number {
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

/**
 * A face from a population (MetaHumanSet.randomFace): mean + masculine·trend + Σ a_i·residual_i with
 * a_i ~ N(0, spread/√(n−1)), plus `noise`·spread of independent noise per slider (default 0.2); clamped to ±4,
 * rounded to 0.01.
 */
export function populationFace(
  sliders: readonly { name: string }[],
  pop: FacePopulation,
  spread: number,
  random: () => number,
  masculine = 0,
  noise = 0.2,
): Record<string, number> {
  const names = pop.names ?? sliders.map((sl) => sl.name);
  const v = pop.mean.map((m, i) => m + masculine * pop.masculine[i]);
  const n = pop.residuals.length;
  const s = spread / Math.sqrt(Math.max(1, n - 1));
  for (const row of pop.residuals) {
    const a = gauss(random) * s;
    for (let i = 0; i < v.length; i++) v[i] += a * row[i];
  }
  const at = new Map(names.map((name, i) => [name, v[i]]));
  const out: Record<string, number> = {};
  for (const sl of sliders) {
    const x = (at.get(sl.name) ?? 0) + (noise ? gauss(random) * noise * spread : 0); // a slider the population lacks: noise only
    out[sl.name] = Math.round(Math.max(-4, Math.min(4, x)) * 100) / 100;
  }
  return out;
}

/** Random slider values: normal with `spread` standard deviations, clamped to ±4, rounded to 0.01. */
export function randomSliders(sliders: readonly { name: string }[], spread: number, random: () => number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of sliders) {
    out[s.name] = Math.round(Math.max(-4, Math.min(4, gauss(random) * spread)) * 100) / 100;
  }
  return out;
}

/**
 * Variant weights for target control values, starting from a character's own values: moving a
 * control from `from` toward max blends in its "max" variant by the share of the template's way from
 * neutral to max (likewise toward min); controls at their own value add nothing.
 */
export function controlWeights<V extends { control: string; end: "min" | "max" }>(
  controls: MetaHumanControl[],
  variants: V[],
  target: Record<string, number>,
  from: Record<string, number>,
): { variant: V; w: number }[] {
  const out: { variant: V; w: number }[] = [];
  for (const c of controls) {
    const t = target[c.name];
    if (t === undefined) continue;
    const f = from[c.name] ?? c.neutral;
    const end = t >= f ? "max" : "min";
    const span = end === "max" ? c.max - c.neutral : c.neutral - c.min;
    const w = span > 0 ? Math.abs(t - f) / span : 0;
    const variant = variants.find((v) => v.control === c.name && v.end === end);
    if (variant && w > 1e-4) out.push({ variant, w });
  }
  return out;
}

/** Eyes (MetaHuman.setEyes). */
export interface MetaHumanEyes {
  /** An iris of the set's eye library (MetaHumanSet.eyeLibrary). */
  iris?: string;
  /** Recolours the iris, keeping its pattern (sRGB, e.g. "#3d6fa8"); null = its own colour. */
  colour?: string | null;
  /** The iris shines by itself: 0 = not at all, 1 = a bright glow (umbrals, drakeborn embers). */
  glow?: number;
  /** Pupil shape (default round). */
  pupil?: MetaHumanPupil;
}

/** A character made from parameters instead of a preset (MetaHuman.create). */
export interface MetaHumanSpec {
  /** Face slider values (MetaHumanSet.faceSliders), standard deviations of MetaHuman's own faces. */
  face?: Record<string, number>;
  /** Body control values (MetaHumanSet.controls). */
  body?: Record<string, number>;
  /** Grooms of the hair library per kind, with their colour. */
  hair?: Partial<Record<MetaHumanHairKind, MetaHumanHair>>;
  /** Library iris, an optional recolour (sRGB), glow and pupil shape. */
  eyes?: MetaHumanEyes;
  /** A skin: texture of the set's skin library (MetaHumanSet.skinLibrary) and tone. */
  skin?: Partial<MetaHumanSkin>;
  /** Wear MetaHuman Creator's default garment. Default true. */
  outfit?: boolean;
  /** A fantasy people's shape on top (proportions, pointed ears, face; see MetaHuman.setRace). */
  race?: MetaHumanRace;
}

export interface MetaHumanLoadOptions {
  /** Show the hair cards (scalp hair, brows, beard). Default true. */
  hair?: boolean;
  /** Load the character's outfit (MetaHuman Creator's default garment) and wear it. Default true. */
  outfit?: boolean;
}

interface Card {
  kind: MetaHumanHairKind;
  mesh: THREE.Mesh;
  /** The glTF material (coverage atlas), kept to recolour. */
  source: THREE.MeshStandardMaterial;
  rest: Float32Array;
  geo: Uint16Array;
  model: THREE.Matrix4;
  toLocal: THREE.Matrix3;
}

interface Deformable {
  mesh: THREE.Mesh;
  part: "body" | "face";
  rest: Float32Array; // local-space rest positions
  restNormal: Float32Array;
  baseFaceNormal: Float32Array; // welded normals of the unmorphed rest (local)
  geo: Uint16Array;
  toLocal: THREE.Matrix3; // model-space delta -> mesh-local delta
  toModel: THREE.Matrix4; // mesh-local rest position -> model space
  weld: Uint32Array; // vertex -> representative vertex (same position)
}

/** Where the Actors human pack's base mesh lies on the neutral MetaHuman (makehuman.json/.bin, for wear()). */
interface MakeHumanMap {
  count: number;
  /** Per base vertex 3 surface vertices: body vertex, or headBit + vertex of the neutral face. */
  surface: Uint16Array;
  barycentric: Float32Array;
  offset: Float32Array;
  /** Skin per base vertex: 4 indices into `joints` + weights. */
  skinJoints: Uint16Array;
  skinWeights: Float32Array;
  joints: string[];
  headBit: number;
  /** Per neutral body vertex: the nearest base body vertex (to hide the skin under a garment). */
  inverse: Uint16Array;
}

/** A garment of the Actors human pack worn by a MetaHuman (wear()). */
interface Worn {
  data: MeshData;
  mesh: THREE.SkinnedMesh;
}

const Y: Vec3 = [0, 1, 0];
/** Per point of `positions`: 1 if a point of `others` lies within about `cell` (the 27 grid cells round it). */
function nearPoints(positions: ArrayLike<number>, others: ArrayLike<number>[], cell: number): Uint8Array {
  const cells = new Set<string>();
  for (const p of others) for (let i = 0; i < p.length; i += 3) cells.add(`${Math.floor(p[i] / cell)},${Math.floor(p[i + 1] / cell)},${Math.floor(p[i + 2] / cell)}`);
  const out = new Uint8Array(positions.length / 3);
  for (let i = 0; i < out.length; i++) {
    const cx = Math.floor(positions[i * 3] / cell), cy = Math.floor(positions[i * 3 + 1] / cell), cz = Math.floor(positions[i * 3 + 2] / cell);
    search: for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) if (cells.has(`${cx + a},${cy + b},${cz + c}`)) {
      out[i] = 1;
      break search;
    }
  }
  return out;
}

/** Depth (metres) draped garments win over the skin by at least (see MetaHuman.garmentDepth). */
const DRAPED_DEPTH = 0.012;

/** How far skin may stand out through a garment at rest and still be hidden under it (coverSkin). */
const SKIN_POKE = 0.015;
/** The same for the head, whose ears stand out further (an ear's rim through a hood). */
const HEAD_POKE = 0.03;

/**
 * One MetaHuman: body, face and hair cards on one skeleton (the face's FACIAL_* joints hang from the
 * body's head), reshaped by MetaHuman Creator's body controls and animated by Actors clips.
 */
export class MetaHuman {
  readonly object = new THREE.Group();
  readonly bones = new Map<string, THREE.Bone>();
  private readonly skeletons: THREE.Skeleton[] = [];
  private readonly deformables: Deformable[] = [];
  private cards: Card[] = [];
  /** Rest pose in model space (relative to `object`), as loaded. */
  private readonly restModel = new Map<THREE.Object3D, THREE.Matrix4>();
  private readonly restLocal = new Map<THREE.Bone, { p: THREE.Vector3; q: THREE.Quaternion; s: THREE.Vector3 }>();
  /** Joint positions now (model space, after body controls). */
  private readonly jointRest = new Map<string, THREE.Vector3>();
  /** Joint positions as loaded: body-control deltas are always added to these (adding them to jointRest compounded). */
  private readonly jointBase = new Map<string, THREE.Vector3>();
  private shapeWeights: { variant: Variant; w: number }[] = [];
  private faceField?: Float32Array;
  private fitted!: FittedSkeleton;
  private fittedBones: THREE.Bone[] = [];
  private retargeter?: Retargeter;
  private clip?: Clip;
  private time = 0;
  private readonly pose = createPose(1);
  /**
   * Weapons and tools in the hands (see `hold`). The grip maths is @actors/core's, shared with the Engine side.
   */
  readonly holds: Holds = new Holds({
    object: this.object,
    bone: (n) => this.bones.get(n),
    restModel: (n) => {
      const b = this.bones.get(n);
      return b && this.restModel.get(b);
    },
    restLocal: (n) => {
      const b = this.bones.get(n);
      return b && this.restLocal.get(b)?.q;
    },
  });
  private headCards = new THREE.Group();
  /** The people's shape (setRace) and its map of the rest pose (null: none). */
  race?: MetaHumanRace;
  private raceMap: RaceMap | null = null;
  /** The race's face regions and ears as measured on the head (hair cards on the face follow them too). */
  private raceFaceEdit?: { regions: { mask: Float32Array; frames: RegionFrame[]; edit: RaceRegion }[]; mask?: Float32Array; frames: [EarFrame | undefined, EarFrame | undefined] };
  private raceJoints = new Map<THREE.Skeleton, Int32Array>();
  private bodyMesh!: THREE.SkinnedMesh;
  private readonly outfitMeshes: THREE.SkinnedMesh[] = [];
  private outfitOn = true;
  private bodyIndex?: Uint32Array | Uint16Array;
  /** Per body vertex: 1 where opaque worn garments cover the skin all round (not drawn; found when the shells bind). */
  private skinCovered?: Uint8Array;
  /** Head skin (per head mesh vertex) that the worn garments cover or that pokes through them (coverSkin). */
  private headCovered?: Map<THREE.Mesh, Uint8Array>;
  private readonly headIndex = new Map<THREE.Mesh, THREE.BufferAttribute>();
  /** Leg capsules that skirt-like garments are pushed out of (model space, updated every frame). */
  private readonly colliders = createColliderUniforms();
  private readonly worn = new Map<string, Worn>();
  private wearing?: { runtime: ActorRuntime; map: MakeHumanMap };
  private shellsOn = true;
  private shellToSkin = true;
  private shellReach = 3;
  private shellCap = true;
  private shellHold: [number, number, number] = [0.25, 0.6, 0];
  /** Worn garments as shells over the posed body (null: bind again before the next pose). */
  private shellBound: ShellGarment[] | null = null;
  private shellCache: ShellCache = {};
  private shellBody?: Float32Array;
  /** Fitted positions of the worn garments (the shells write the drawn ones every frame). */
  private readonly shellRest = new Map<string, Float32Array>();
  /** The makehuman map's joints, skinning the pack's base body on this skeleton (the shells' anchors). */
  private anchors?: THREE.Skeleton;
  /** `object`'s world matrix when the skeletons were last bound (rebind). */
  private readonly restWorld = new THREE.Matrix4();
  private baseTopology?: { runtime: ActorRuntime; triangles: Uint32Array; neighbours: { start: Uint32Array; list: Uint32Array } };
  private jointBuffers = new Map<THREE.Skeleton, Float64Array>();
  /** The garments' shared skeleton (the anchors) as dual quaternions, refilled each frame by the shells. */
  private garmentDq?: Float64Array;
  private depthBase = 0;
  body: Record<string, number>;
  /** Face slider values (MetaHumanSet.faceSliders; missing = the character's own). */
  face: Record<string, number>;
  /** Skin now (setSkin); undefined = the character's own textures. */
  skin?: MetaHumanSkin;
  /** Eyes now (setEyes): library iris and recolour. */
  eyes: MetaHumanEyes = {};
  private readonly eyeMaterials: THREE.MeshStandardMaterial[] = [];
  /** The skin pattern's uniforms, shared by every skin material of this character. */
  private readonly patternUniforms: SkinPatternUniforms = {
    uPattern: { value: new THREE.Vector4() },
    uAccent: { value: new THREE.Color() },
    uBind: { value: new THREE.Vector4(0, 1, 1.55, 0) },
    uSkinRef: { value: new THREE.Vector3(1, 1, 1) },
  };
  private eyeTexture?: THREE.Texture;
  private readonly irisUniforms: IrisUniforms = { colour: { value: new THREE.Color() }, amount: { value: 0 }, glow: { value: 0 }, pupil: { value: 0 } };
  /** Hair worn now, per kind (groom and colour). Change with setHair. */
  readonly hair: Partial<Record<MetaHumanHairKind, MetaHumanHair>>;

  private constructor(
    readonly set: MetaHumanSet,
    readonly look: MetaHumanLook,
  ) {
    this.body = { ...look.body };
    this.face = { ...look.face };
    this.hair = { ...look.hair };
    this.object.name = `MetaHuman ${look.id}`;
  }

  static async load(set: MetaHumanSet, id: string, options: MetaHumanLoadOptions = {}): Promise<MetaHuman> {
    const dir = `${set.baseUrl}${id}/`;
    const loader = new GLTFLoader();
    const look = await setFile(dir + "look.json").then((r) => r.json() as Promise<MetaHumanLook>);
    const wantHair = options.hair !== false && Object.keys(look.hair ?? {}).length > 0;
    const wantOutfit = options.outfit !== false && !!look.outfit?.length && !!look.cover;
    const [body, face, hair, outfit] = await Promise.all([
      loader.loadAsync(dir + "body.glb"),
      loader.loadAsync(dir + "face.glb"),
      wantHair ? loader.loadAsync(dir + "hair.glb") : undefined,
      wantOutfit ? loader.loadAsync(dir + "outfit.glb") : undefined,
    ]);
    const mh = new MetaHuman(set, look);
    mh.assemble(body.scene, face.scene, hair?.scene, outfit?.scene);
    return mh;
  }

  /**
   * A character from parameters: the set's Neutral character (MetaHuman Creator's blank template) with these face
   * sliders, body controls, library hair and eyes. Needs a set built with the Neutral character and face sliders.
   */
  static async create(set: MetaHumanSet, spec: MetaHumanSpec = {}): Promise<MetaHuman> {
    if (!set.characters.includes("Neutral")) throw new Error("this MetaHuman set has no Neutral character");
    const mh = await MetaHuman.load(set, "Neutral", { hair: false, outfit: spec.outfit !== false });
    Object.assign(mh.body, spec.body);
    Object.assign(mh.face, spec.face);
    mh.race = spec.race && structuredClone(spec.race);
    mh.shapeWeights = set.weights(mh.body, mh.look.body);
    mh.faceField = set.faceField(mh.raceFace(), mh.look.face);
    mh.applyShape();
    await Promise.all([
      ...Object.entries(spec.hair ?? {}).map(([kind, h]) => mh.setHair(kind as MetaHumanHairKind, h ?? null)),
      spec.eyes ? mh.setEyes(spec.eyes) : undefined,
      spec.skin ? mh.setSkin(spec.skin) : undefined,
    ]);
    return mh;
  }

  /** The parameters of this character as they are now (to save it, or to create it again). */
  get spec(): MetaHumanSpec {
    return { face: { ...this.face }, body: { ...this.body }, hair: structuredClone(this.hair), eyes: { ...this.eyes }, skin: this.skin && { ...this.skin }, outfit: this.outfitOn, ...(this.race ? { race: structuredClone(this.race) } : {}) };
  }

  // ------------------------------------------------------------------ assembly
  private assemble(body: THREE.Object3D, face: THREE.Object3D, hair?: THREE.Object3D, outfit?: THREE.Object3D): void {
    this.object.add(body);
    this.object.updateMatrixWorld(true);
    const bodyMesh = findSkinned(body);
    plainAttributes(bodyMesh.geometry);
    this.bodyMesh = bodyMesh;
    for (const b of bodyMesh.skeleton.bones) this.bones.set(b.name, b);
    // Face (and outfit): reuse the body's bones; hang the face-only joints (FACIAL_*) under the body's bones.
    const faceMeshes = this.adopt(face);
    if (outfit) this.outfitMeshes.push(...this.adopt(outfit));
    const all = [bodyMesh, ...faceMeshes, ...this.outfitMeshes];
    for (const m of all) {
      this.skeletons.push(m.skeleton);
      m.frustumCulled = false;
      m.castShadow = true;
      m.receiveShadow = true;
    }
    // Rest pose
    this.object.updateMatrixWorld(true);
    const inv = this.object.matrixWorld.clone().invert();
    for (const b of this.bones.values()) {
      this.restModel.set(b, inv.clone().multiply(b.matrixWorld));
      this.restLocal.set(b, { p: b.position.clone(), q: b.quaternion.clone(), s: b.scale.clone() });
      this.jointRest.set(b.name, new THREE.Vector3().setFromMatrixPosition(inv.clone().multiply(b.matrixWorld)));
      this.jointBase.set(b.name, this.jointRest.get(b.name)!.clone());
    }
    for (const m of all) this.deformables.push(...deformablesOf(m, faceMeshes.includes(m) ? "face" : "body", inv));
    // read into each Deformable's geo; as a vertex buffer it would only take one of the 8 WebGPU allows a draw
    for (const m of all) m.geometry.deleteAttribute("_mhgeo");
    this.materials(all);
    if (!this.set.lateral) {
      const lat = new Float32Array(this.set.faceCount);
      const v = new THREE.Vector3();
      for (const def of this.deformables) {
        if (def.part !== "face") continue;
        for (let i = 0; i < def.geo.length; i++) {
          v.fromArray(def.rest, i * 3).applyMatrix4(def.toModel);
          lat[def.geo[i]] = Math.tanh(v.x / 0.015); // +X = the character's left
        }
      }
      this.set.lateral = lat;
    }
    if (hair) this.attachHair(hair, inv);
    this.setOutfit(this.outfitMeshes.length > 0);
    this.buildFitted();
  }

  /** Expression weights now (setExpression). */
  readonly expression: Record<string, number> = {};

  /**
   * Blends the set's facial expressions (`set.expressions`: blink, mouthOpen, smile, laugh, sad, angry, surprise, fear,
   * disgust, pain, shout), 0..1 each, on the GPU (morph targets of the face, teeth and lashes); names not given go to 0.
   * They add up: { smile: 0.6, blink: 1 }. Does nothing for a set without expressions.json.
   */
  setExpression(weights: Record<string, number>): void {
    for (const k of Object.keys(this.expression)) delete this.expression[k];
    for (const [k, w] of Object.entries(weights)) if (w) this.expression[k] = w;
    if (Object.keys(this.expression).length && !this.expressionFields) this.buildExpressions();
    for (const m of [...this.deformables.map((d) => d.mesh), ...this.cards.map((c) => c.mesh)]) {
      if (!m.morphTargetDictionary || !m.morphTargetInfluences) continue;
      for (const [name, i] of Object.entries(m.morphTargetDictionary)) m.morphTargetInfluences[i] = this.expression[name] ?? 0;
    }
  }

  private expressionFields?: { names: string[]; fields: Float32Array[] };

  /** Brows, beards and moustaches follow the face's expressions (their cards' nearest face vertex, `geo`). */
  private morphCards(cards: Card[]): void {
    const E = this.expressionFields;
    if (!E) return;
    const v = new THREE.Vector3();
    for (const c of cards) {
      if (c.kind === "hair") continue; // scalp hair: brow raises move the forehead under it a little at most
      const n = c.geo.length;
      const pos = E.fields.map((f) => {
        const d = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) {
          const j = c.geo[i] * 3;
          v.set(f[j], f[j + 1], f[j + 2]).applyMatrix3(c.toLocal);
          d[i * 3] = v.x; d[i * 3 + 1] = v.y; d[i * 3 + 2] = v.z;
        }
        return new THREE.BufferAttribute(d, 3);
      });
      if (c.mesh.geometry.morphAttributes.position?.length) c.mesh.geometry.dispose();
      c.mesh.geometry.morphAttributes.position = pos;
      c.mesh.geometry.morphTargetsRelative = true;
      c.mesh.updateMorphTargets();
      c.mesh.morphTargetDictionary = Object.fromEntries(E.names.map((nm, i) => [nm, i]));
      c.mesh.morphTargetInfluences = E.names.map((nm) => this.expression[nm] ?? 0);
    }
  }

  /**
   * Each expression on this character's own face: the face joints posed by the expression's deltas (bind pose otherwise),
   * the face parts skinned on the CPU across all glTF skin sets (`JOINTS_0..N`/`WEIGHTS_0..N`, e.g. 12IPV), minus the
   * bind pose, plus any optional DNA corrective blendshapes (`expressions.bin`). Any residual self-folding creases on
   * the head skin are locally unfolded before the dense model-space field (by `_MHGEO`) is returned, so lids close on
   * this face's own eyes and brows and beards follow cleanly.
   */
  private poseExpressions(names: string[]): Float32Array[] {
    const faces = this.deformables.filter((d) => d.part === "face" && (d.mesh as THREE.SkinnedMesh).isSkinnedMesh);
    if (!faces.length) return [];
    const skeleton = (faces[0].mesh as THREE.SkinnedMesh).skeleton;
    const saved = skeleton.bones.map((b) => [b.position.clone(), b.quaternion.clone(), b.scale.clone()] as const);
    // the rest pose (what the face's shaped rest positions were bound in)
    const bind = (): void => {
      for (const b of skeleton.bones) {
        const r = this.restLocal.get(b);
        if (r) { b.position.copy(r.p); b.quaternion.copy(r.q); b.scale.copy(r.s); }
      }
      this.object.updateMatrixWorld(true);
    };
    const skinSets = faces.map((def) => skinInfluenceSets(def.mesh.geometry));
    const toModels = faces.map((def) => new THREE.Matrix3().setFromMatrix4(def.toModel));
    // Prebuild welded topology once for the head skin mesh so the anti-fold guard is cheap across all expressions.
    const headTopos: (FaceTopology | undefined)[] = faces.map((def) => {
      const mat = def.mesh.material as THREE.Material;
      const idx = this.headIndex.get(def.mesh)?.array ?? def.mesh.geometry.index?.array;
      if (mat.name !== "head" || !idx) return undefined;
      const pos = def.mesh.geometry.getAttribute("position").array as Float32Array;
      return buildFaceTopology(pos, idx, def.weld);
    });
    const skinned = (k: number, out: Float32Array): void => {
      const def = faces[k];
      const m = def.mesh as THREE.SkinnedMesh;
      const pos = m.geometry.getAttribute("position").array as Float32Array; // the shaped rest
      skinVerticesAllInfluences(m, pos, out, skinSets[k]);
    };
    bind();
    const base = faces.map((def, k) => { const a = new Float32Array(def.rest.length); skinned(k, a); return a; });
    const e = new THREE.Euler(0, 0, 0, "ZYX"), q = new THREE.Quaternion(), d = new THREE.Vector3();
    const fields = names.map((name) => {
      bind();
      for (const [joint, [tx, ty, tz, rx, ry, rz]] of Object.entries(this.set.expressionJoints(name) ?? {})) {
        const b = this.bones.get(joint);
        if (!b) continue;
        b.position.x += tx; b.position.y += ty; b.position.z += tz;
        b.quaternion.multiply(q.setFromEuler(e.set(THREE.MathUtils.degToRad(rx), THREE.MathUtils.degToRad(ry), THREE.MathUtils.degToRad(rz), "ZYX")));
      }
      this.object.updateMatrixWorld(true);
      const f = new Float32Array(this.set.faceCount * 3);
      faces.forEach((def, k) => {
        const now = new Float32Array(def.rest.length);
        skinned(k, now);
        const toModel = toModels[k];
        for (let i = 0; i < def.geo.length; i++) {
          d.set(now[i * 3] - base[k][i * 3], now[i * 3 + 1] - base[k][i * 3 + 1], now[i * 3 + 2] - base[k][i * 3 + 2]);
          if (d.lengthSq() < 1e-12) continue;
          d.applyMatrix3(toModel).toArray(f, def.geo[i] * 3);
        }
      });
      this.set.applyExpressionBlendshape(name, f);
      faces.forEach((def, k) => {
        const topo = headTopos[k];
        if (!topo) return;
        const pos = def.mesh.geometry.getAttribute("position").array as Float32Array;
        const idx = (this.headIndex.get(def.mesh) ?? def.mesh.geometry.index)!.array;
        const local = new Float32Array(def.geo.length * 3);
        for (let i = 0; i < def.geo.length; i++) {
          const j = def.geo[i] * 3;
          if (f[j] === 0 && f[j + 1] === 0 && f[j + 2] === 0) continue;
          d.set(f[j], f[j + 1], f[j + 2]).applyMatrix3(def.toLocal);
          local[i * 3] = d.x; local[i * 3 + 1] = d.y; local[i * 3 + 2] = d.z;
        }
        const res = unfoldExpressionField(pos, idx, local, undefined, topo);
        if (res.touched > 0) {
          const toModel = toModels[k];
          for (let i = 0; i < def.geo.length; i++) {
            d.set(local[i * 3], local[i * 3 + 1], local[i * 3 + 2]);
            if (d.lengthSq() < 1e-12) {
              const j = def.geo[i] * 3;
              f[j] = 0; f[j + 1] = 0; f[j + 2] = 0;
              continue;
            }
            d.applyMatrix3(toModel).toArray(f, def.geo[i] * 3);
          }
        }
      });
      return f;
    });
    skeleton.bones.forEach((b, i) => { b.position.copy(saved[i][0]); b.quaternion.copy(saved[i][1]); b.scale.copy(saved[i][2]); });
    this.object.updateMatrixWorld(true);
    return fields;
  }

  /**
   * Morph targets from the set's expressions on every face part they move (local deltas) and on brows
   * and beards. Made when an expression is first shown and again after a shape change; the game export calls it too.
   */
  buildExpressions(): void {
    const names = this.set.expressions.map((e) => e.name);
    if (!names.length) return;
    const fields = this.poseExpressions(names);
    this.expressionFields = { names, fields };
    this.morphCards(this.cards);
    const v = new THREE.Vector3();
    for (const def of this.deformables) {
      if (def.part !== "face") continue;
      const g = def.mesh.geometry;
      const n = def.geo.length;
      const pos: THREE.BufferAttribute[] = [];
      let moves = false;
      for (const f of fields) {
        const d = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) {
          const j = def.geo[i] * 3;
          if (f[j] === 0 && f[j + 1] === 0 && f[j + 2] === 0) continue;
          v.set(f[j], f[j + 1], f[j + 2]).applyMatrix3(def.toLocal);
          d[i * 3] = v.x; d[i * 3 + 1] = v.y; d[i * 3 + 2] = v.z;
          moves = true;
        }
        pos.push(new THREE.BufferAttribute(d, 3));
      }
      if (!moves) continue;
      if (g.morphAttributes.position?.length) g.dispose(); // three keeps a morph texture per geometry: drop the old one
      g.morphAttributes.position = pos; // positions only: morphed normals made the folds blotchy, the normal maps carry the detail
      g.morphTargetsRelative = true;
      def.mesh.updateMorphTargets();
      def.mesh.morphTargetDictionary = Object.fromEntries(names.map((nm, i) => [nm, i]));
      def.mesh.morphTargetInfluences = names.map((nm) => this.expression[nm] ?? 0);
    }
  }

  /** Skinned meshes of a glTF scene, rebound to this character's bones (joints it lacks are hung under their parent). */
  private adopt(scene: THREE.Object3D): THREE.SkinnedMesh[] {
    scene.updateMatrixWorld(true);
    const meshes: THREE.SkinnedMesh[] = [];
    scene.traverse((o) => { if ((o as THREE.SkinnedMesh).isSkinnedMesh) meshes.push(o as THREE.SkinnedMesh); });
    if (!meshes.length) return meshes;
    const skel = meshes[0].skeleton;
    for (const b of skel.bones) {
      if (this.bones.has(b.name)) continue;
      const parent = b.parent as THREE.Bone;
      if (parent && this.bones.has(parent.name) && parent !== this.bones.get(parent.name)) {
        const keep = b.matrixWorld.clone();
        const np = this.bones.get(parent.name)!;
        np.add(b);
        b.matrix.copy(np.matrixWorld.clone().invert().multiply(keep));
        b.matrix.decompose(b.position, b.quaternion, b.scale);
      }
    }
    for (const b of skel.bones) if (!this.bones.has(b.name)) this.bones.set(b.name, b);
    this.object.add(scene);
    this.object.updateMatrixWorld(true);
    for (const m of meshes) {
      plainAttributes(m.geometry);
      const bones = m.skeleton.bones.map((b) => this.bones.get(b.name)!);
      // Same bind as before (inverse binds stay valid: the bones sit where the scene's own ones did).
      const sk = new THREE.Skeleton(bones, m.skeleton.boneInverses.map((x) => x.clone()));
      m.bind(sk, m.bindMatrix);
    }
    // Drop the scene's now unused skeleton objects (its copies of body bones).
    const root = skel.bones.find((b) => !(b.parent as THREE.Bone)?.isBone);
    if (root && root !== this.bones.get(root.name)) root.parent?.remove(root);
    return meshes;
  }

  /** Whether this character has an outfit (outfit.glb loaded). */
  get hasOutfit(): boolean {
    return this.outfitMeshes.length > 0;
  }

  /** Wears the outfit, or not (then the whole body shows, in the underwear of its skin texture). */
  setOutfit(on: boolean): void {
    this.outfitOn = on;
    this.cover();
  }

  /**
   * The body's triangles to draw: MetaHuman Creator's outfit hides those under it (they go last in the index
   * buffer); Actors garments hide the skin their base vertices hide (MeshData.hidesBaseVertices).
   */
  private cover(): void {
    const g = this.bodyMesh.geometry;
    this.bodyIndex ??= g.index!.array.slice() as Uint32Array | Uint16Array;
    const outfit = this.outfitOn && this.hasOutfit && !!this.look.cover;
    for (const m of this.outfitMeshes) m.visible = outfit;
    this.applyHat();
    const hidden = new Set<number>();
    for (const { data } of this.worn.values()) for (const v of data.hidesBaseVertices ?? []) hidden.add(v);
    let index: Uint32Array | Uint16Array = this.bodyIndex;
    const skin = this.worn.size ? this.skinCovered : undefined;
    if ((hidden.size || skin || this.gloves.size) && this.wearing && !outfit) {
      const inv = this.wearing.map.inverse;
      const geo = this.deformables.find((d) => d.mesh === this.bodyMesh)?.geo;
      if (geo) {
        // a glove covers the hand up to its cuff
        const hands = [...this.worn.keys()].flatMap((n) => this.gloves.get(n) ?? []);
        const hid = (i: number) => hidden.has(inv[geo[i]]) || !!skin?.[i] || hands.some((h) => h[i] === 1);
        const keep: number[] = [];
        for (let t = 0; t < index.length; t += 3) if (!(hid(index[t]) && hid(index[t + 1]) && hid(index[t + 2]))) keep.push(index[t], index[t + 1], index[t + 2]);
        index = Uint32Array.from(keep);
      }
    }
    if (g.index!.array !== index) {
      g.setIndex(new THREE.BufferAttribute(index, 1));
    }
    g.setDrawRange(0, outfit ? this.look.cover!.covered : Infinity);
    // The head's skin under hoods and helmets (an ear through a hood).
    for (const def of this.deformables) {
      const hg = def.mesh.geometry;
      const own = this.headIndex.get(def.mesh);
      const covered = this.worn.size && !outfit ? this.headCovered?.get(def.mesh) : undefined;
      if (!covered) {
        if (own && hg.index !== own) hg.setIndex(own);
        continue;
      }
      if (!own) this.headIndex.set(def.mesh, hg.index!);
      const all = (own ?? hg.index!).array;
      const keep: number[] = [];
      for (let t = 0; t < all.length; t += 3) if (!(covered[all[t]] && covered[all[t + 1]] && covered[all[t + 2]])) keep.push(all[t], all[t + 1], all[t + 2]);
      hg.setIndex(new THREE.BufferAttribute(Uint32Array.from(keep), 1));
    }
  }

  /** Under a hood or helmet (a worn garment tagged covers:hair): no scalp hair, horns, leaf hair or crest. */
  private applyHat(): void {
    const outfit = this.outfitOn && this.hasOutfit && !!this.look.cover;
    const hat = !outfit && [...this.worn.values()].some(({ data }) => !!data.def.tags?.includes("covers:hair"));
    for (const c of this.cards) if (c.kind === "hair") c.mesh.visible = !hat;
    for (const m of this.partMeshes) if (/^(horns|leaves|crest)$/.test(m.name)) m.visible = !hat;
  }

  /** Card meshes of a hair glTF (this character's hair.glb or a library groom) onto the head, shaped like the rest. */
  private attachHair(hair: THREE.Object3D, inv: THREE.Matrix4): void {
    hair.updateMatrixWorld(true);
    const head = this.bones.get("head")!;
    head.add(this.headCards);
    const added: Card[] = [];
    hair.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const g = mesh.geometry;
      plainAttributes(g);
      const geoAttr = g.getAttribute("_mhgeo");
      const model = inv.clone().multiply(mesh.matrixWorld);
      const source = mesh.material as THREE.MeshStandardMaterial;
      const kind = source.name.split(":")[0] as MetaHumanHairKind;
      mesh.material = this.set.materials.hair(source, this.hair[kind], kind === "hair" ? 0.3 : 0.12);
      mesh.castShadow = true;
      added.push({
        kind,
        mesh,
        source,
        rest: (g.getAttribute("position").array as Float32Array).slice(),
        geo: geoAttr ? Uint16Array.from(geoAttr.array as ArrayLike<number>) : new Uint16Array(0),
        model,
        toLocal: new THREE.Matrix3().setFromMatrix4(model).invert(),
      });
    });
    for (const c of added) this.headCards.add(c.mesh);
    this.cards.push(...added);
    this.applyHat();
    this.shapeCards(added);
    this.morphCards(added);
    this.placeCards();
    this.updateScalp();
  }

  /**
   * Hair on the scalp: where scalp hair cards root (card points within a scale-aware radius of the head's skin,
   * see `scalpCoverageRadius`), the head's base colour turns toward a darkened hair colour, as MetaHuman's scalp
   * textures do; without it the skin shows bare between the cards. One float per head vertex (smoothed over the
   * mesh), read by the head material.
   */
  private updateScalp(): void {
    const heads = this.deformables.filter((d) => d.part === "face" && (d.mesh.material as THREE.Material).name === "head");
    if (!heads.length) return;
    // scalp hair only: brows and beards are fine hairs whose cards lie on the skin and read well without it
    const cards = this.cards.filter((c) => c.kind === "hair");
    const v = new THREE.Vector3();
    const chinMask = this.set.regionMask("chin");
    let topY = -Infinity;
    let chinY = Infinity;
    for (const def of heads) {
      const pos = def.mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(def.toModel);
        if (v.y > topY) topY = v.y;
        if (chinMask && def.geo.length && (chinMask[def.geo[i]] ?? 0) > 0.5 && v.y < chinY) chinY = v.y;
      }
    }
    const headRestY = this.jointRest.get("head")?.y;
    const headSpan =
      Number.isFinite(topY) && Number.isFinite(chinY) && topY - chinY > 0.05
        ? topY - chinY
        : Number.isFinite(topY) && headRestY !== undefined && topY > headRestY + 0.03
          ? (topY - headRestY) * 1.55
          : DEFAULT_HEAD_HEIGHT;
    const R = scalpCoverageRadius(headSpan);
    const grid = new Map<string, number[]>();
    const key = (x: number, y: number, z: number) => `${Math.floor(x / R)},${Math.floor(y / R)},${Math.floor(z / R)}`;
    for (const c of cards) {
      const pos = c.mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(c.model);
        const k = key(v.x, v.y, v.z);
        let cell = grid.get(k);
        if (!cell) grid.set(k, (cell = []));
        cell.push(v.x, v.y, v.z);
      }
    }
    const colour = cards.length ? (cards[0].mesh.material as THREE.MeshStandardMaterial).color.clone().multiplyScalar(0.55) : new THREE.Color(0, 0, 0);
    for (const def of heads) {
      const g = def.mesh.geometry;
      const pos = g.getAttribute("position") as THREE.BufferAttribute;
      const n = pos.count;
      const cover = new Float32Array(n);
      if (grid.size) {
        for (let i = 0; i < n; i++) {
          v.fromBufferAttribute(pos, i).applyMatrix4(def.toModel);
          const cx = Math.floor(v.x / R), cy = Math.floor(v.y / R), cz = Math.floor(v.z / R);
          let count = 0;
          for (let dx = -1; dx <= 1; dx++)
            for (let dy = -1; dy <= 1; dy++)
              for (let dz = -1; dz <= 1; dz++) {
                const cell = grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
                if (!cell) continue;
                for (let j = 0; j < cell.length; j += 3) {
                  const ex = cell[j] - v.x, ey = cell[j + 1] - v.y, ez = cell[j + 2] - v.z;
                  if (ex * ex + ey * ey + ez * ez < R * R) count++;
                }
              }
          cover[i] = scalpCoverFromCount(count);
        }
        smoothOver(g, cover, def.weld, 3);
      }
      g.setAttribute("hairCover", new THREE.BufferAttribute(cover, 1));
      ((def.mesh.material as THREE.MeshStandardMaterial).userData.scalp as { value: THREE.Color } | undefined)?.value.copy(colour);
    }
  }

  /**
   * Wears a groom of the set's hair library (MetaHumanSet.hairLibrary, fitted to the Neutral head) or recolours
   * the one worn; null takes that kind off. Colour: MetaHuman's melanin model (melanin 0..1, redness 0..1, white 0..1).
   */
  async setHair(kind: MetaHumanHairKind, hair: MetaHumanHair | null): Promise<void> {
    const worn = this.hair[kind];
    if (hair && worn && worn.groom === hair.groom && this.cards.some((c) => c.kind === kind)) {
      this.hair[kind] = { ...hair };
      for (const c of this.cards) {
        if (c.kind !== kind) continue;
        (c.mesh.material as THREE.Material).dispose();
        c.mesh.material = this.set.materials.hair(c.source, this.hair[kind], kind === "hair" ? 0.3 : 0.12);
      }
      this.updateScalp();
      return;
    }
    const scene = hair ? (await new GLTFLoader().loadAsync(`${this.set.baseUrl}hair/${hair.groom}.glb`)).scene : undefined;
    for (const c of this.cards.filter((c) => c.kind === kind)) {
      c.mesh.removeFromParent();
      c.mesh.geometry.dispose();
      (c.mesh.material as THREE.Material).dispose();
      c.source.map?.dispose();
      c.source.dispose();
    }
    this.cards = this.cards.filter((c) => c.kind !== kind);
    if (!hair || !scene) {
      delete this.hair[kind];
      this.updateScalp();
      return;
    }
    this.hair[kind] = { ...hair };
    this.attachHair(scene, new THREE.Matrix4());
  }

  private placeCards(): void {
    const headRest = this.restModel.get(this.bones.get("head")!)!;
    const inv = headRest.clone().invert();
    for (const c of this.cards) {
      c.mesh.matrixAutoUpdate = false;
      c.mesh.matrix.copy(inv).multiply(c.model);
      c.mesh.matrixWorldNeedsUpdate = true;
    }
  }

  private materials(meshes: THREE.SkinnedMesh[]): void {
    const kit = this.set.materials;
    for (const m of meshes) {
      const mats = (Array.isArray(m.material) ? m.material : [m.material]) as THREE.MeshStandardMaterial[];
      const made = mats.map((mat) => {
        if (/skin|head/.test(mat.name)) {
          mat.envMapIntensity = 0.6;
          mat.roughness = 1;
          skinGeometry(mat.name === "head", m.geometry);
          // Vertex tangents (the glTFs carry none): without them three derives a tangent frame per pixel, which
          // breaks at UV seams, and MetaHuman's normal maps then show a lit step there (forearm, ankle).
          const g = m.geometry;
          if (!g.getAttribute("tangent") && g.index && g.getAttribute("uv") && g.getAttribute("normal")) {
            g.computeTangents();
            mat.normalMapType = THREE.TangentSpaceNormalMap;
          }
          return kit.skin(mat, this.patternUniforms);
        }
        if (mat.name === "lashes") {
          mat.alphaToCoverage = true;
          mat.side = THREE.DoubleSide;
        }
        if (mat.name === "eyeL" || mat.name === "eyeR") {
          const eye = kit.iris(mat, this.irisUniforms) as THREE.MeshStandardMaterial;
          this.eyeMaterials.push(eye);
          return eye;
        }
        return mat;
      });
      m.material = Array.isArray(m.material) ? made : made[0];
    }
  }

  /**
   * Skin from MetaHuman Creator's skin system: `texture` = the person's skin detail (MetaHumanSet.skinLibrary),
   * `tone` 0 (light) .. 1 (dark), `undertone` 0 (warm, golden) .. 1 (rosy). Unset fields keep their value
   * (first call: texture "000", the Neutral's, at 0.5 / 0.5). Face: composed base colour + the texture's normal map;
   * body: its own texture tinted to the face's neck.
   */
  async setSkin(skin: Partial<MetaHumanSkin>): Promise<void> {
    const want: MetaHumanSkin = { texture: "000", tone: 0.5, undertone: 0.5, ...this.skin, ...skin };
    const token = ++this.skinToken;
    const [{ albedo, body, neck }, normal] = await Promise.all([
      this.set.skinAlbedo(want),
      this.skin?.texture === want.texture && this.skinNormal ? this.skinNormal : new THREE.TextureLoader().loadAsync(`${this.set.baseUrl}skins/${want.texture}_n.webp`),
    ]);
    if (token !== this.skinToken) return; // a later call won
    const pat = want.pattern;
    const u = this.patternUniforms;
    u.uPattern.value.set(pat ? SKIN_PATTERNS[pat.kind] ?? 0 : 0, pat ? Math.min(Math.max(pat.strength, 0), 1) : 0, pat?.seed ?? 0, pat?.glow ?? 0);
    if (pat) u.uAccent.value.setRGB(...srgbHexToLinear(pat.colour));
    u.uSkinRef.value.set(neck[0], neck[1], neck[2]);
    const map = new THREE.DataTexture(albedo.data, albedo.width, albedo.height, THREE.RGBAFormat, THREE.UnsignedByteType);
    map.colorSpace = THREE.SRGBColorSpace;
    map.flipY = false; // rows run with v, like the glTF maps
    map.generateMipmaps = true;
    map.minFilter = THREE.LinearMipmapLinearFilter;
    map.magFilter = THREE.LinearFilter;
    map.anisotropy = 4;
    map.needsUpdate = true;
    normal.flipY = false;
    normal.colorSpace = THREE.NoColorSpace;
    for (const def of this.deformables) {
      for (const mat of (Array.isArray(def.mesh.material) ? def.mesh.material : [def.mesh.material]) as THREE.MeshStandardMaterial[]) {
        if (mat.name === "head") {
          mat.map = map;
          mat.normalMap = normal;
          mat.needsUpdate = true;
        } else if (mat.name === "skin_body") {
          mat.color.setRGB(body[0], body[1], body[2]); // linear: a ratio multiplying the body's own map
        }
      }
    }
    if (this.skinMap) this.skinMap.dispose();
    if (this.skinNormal && this.skinNormal !== normal) this.skinNormal.dispose();
    this.skinMap = map;
    this.skinNormal = normal;
    this.skin = want;
  }
  /**
   * The skin and eyes as the game sees them, baked into textures: for the head and the body, the colour map times the
   * material colour with the people's skin pattern (racepatterns.ts) drawn in; for the eyes the iris colour and pupil
   * shape. Rendered in UV space (the scalp under hair cards left out: the game swaps hair; a glow is not baked). One
   * entry per material; texels no triangle covers keep the map's own colour. The body's outfit placeholder (grey in
   * the colour map, seams in the normal and roughness maps) is filled with skin (normalMap, roughnessMap: new maps).
   * The skin tone and a tint are already in the maps (setSkin). Needs WebGL (a browser).
   */
  bakeSkin(): { material: THREE.MeshStandardMaterial; texture: THREE.DataTexture; normalMap?: THREE.DataTexture; roughnessMap?: THREE.DataTexture }[] {
    const out: { material: THREE.MeshStandardMaterial; texture: THREE.DataTexture; normalMap?: THREE.DataTexture; roughnessMap?: THREE.DataTexture }[] = [];
    const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: false });
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const copy = new THREE.ShaderMaterial({
      uniforms: { t: { value: null } },
      vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }",
      // alpha 0: not drawn by the skin (the bake's texels are 1), so the seams can be grown over it
      fragmentShader: "uniform sampler2D t; varying vec2 vUv; void main() { gl_FragColor = vec4( texture2D( t, vUv ).rgb, 0.0 ); }",
      depthTest: false,
      depthWrite: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), copy);
    quad.frustumCulled = false;
    const BAKED = new Set(["metahuman-head", "metahuman-skin", "metahuman-iris"]);
    const meshes: THREE.Mesh[] = [];
    this.object.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
    });
    try {
      for (const source of meshes) {
        const list = (Array.isArray(source.material) ? source.material : [source.material]) as THREE.MeshStandardMaterial[];
        for (const [mi, mat] of list.entries()) {
          if (!BAKED.has(mat.customProgramCacheKey()) || !mat.map?.image || out.some((o) => o.material === mat)) continue;
          const def = { mesh: source };
          const img = mat.map.image as { width: number; height: number };
          const rt = new THREE.WebGLRenderTarget(img.width, img.height, { depthBuffer: false });
          // 1. the map as it is (raw bytes: no colour conversion either way)
          const raw = mat.map.clone();
          raw.colorSpace = THREE.NoColorSpace;
          raw.flipY = mat.map.flipY;
          raw.needsUpdate = true;
          copy.uniforms.t.value = raw;
          // a plane's uv runs bottom-up like the render target's rows
          renderer.setRenderTarget(rt);
          renderer.autoClear = false;
          renderer.clear();
          renderer.render(quad, camera);
          // MetaHuman's body colour map is a flat grey where its default outfit covers the skin (torso, thighs):
          // fill that from the skin around it, so a bare torso is skin (the normal map keeps its detail)
          let patched: THREE.DataTexture | undefined;
          let extraMaps: { normalMap?: THREE.DataTexture; roughnessMap?: THREE.DataTexture } | undefined;
          if (mat.customProgramCacheKey() === "metahuman-skin") {
            const src = new Uint8Array(img.width * img.height * 4);
            renderer.readRenderTargetPixels(rt, 0, 0, img.width, img.height, src);
            // the grey and a 4 texel seam around it, filled from the skin around (push-pull: means over ever larger
            // squares, the nearest skin carried in)
            const W = img.width, H = img.height;
            const hole = new Uint8Array(W * H);
            for (let i = 0; i < W * H; i++) hole[i] = src[i * 4] > 30 && src[i * 4] - src[i * 4 + 2] < 9 ? 1 : 0;
            for (let pass = 0; pass < 4; pass++) {
              const grow = hole.slice();
              for (let y = 0; y < H; y++)
                for (let x = 0; x < W; x++)
                  if (hole[y * W + x]) for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                    const xx = x + dx, yy = y + dy;
                    if (xx >= 0 && yy >= 0 && xx < W && yy < H) grow[yy * W + xx] = 1;
                  }
              hole.set(grow);
            }
            const filled = hole.reduce((a, h) => a + h, 0);
            if (filled) {
              fillHoles(src, hole, W, H);
              // the normal and roughness maps draw the outfit's seams there: flat skin and the roughness around
              for (const slot of ["normalMap", "roughnessMap"] as const) {
                const t = mat[slot];
                const ti = t?.image as { width: number; height: number } | undefined;
                if (!t || !ti?.width) continue;
                const w2 = ti.width, h2 = ti.height;
                const rt2 = new THREE.WebGLRenderTarget(w2, h2, { depthBuffer: false });
                const plain = t.clone();
                plain.colorSpace = THREE.NoColorSpace;
                plain.needsUpdate = true;
                copy.uniforms.t.value = plain;
                renderer.setRenderTarget(rt2);
                renderer.clear();
                renderer.render(quad, camera);
                const px2 = new Uint8Array(w2 * h2 * 4);
                renderer.readRenderTargetPixels(rt2, 0, 0, w2, h2, px2);
                for (let i = 3; i < px2.length; i += 4) px2[i] = 255;
                renderer.setRenderTarget(rt);
                plain.dispose();
                rt2.dispose();
                const hole2 = new Uint8Array(w2 * h2);
                for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) hole2[y * w2 + x] = hole[Math.floor((y * H) / h2) * W + Math.floor((x * W) / w2)];
                if (slot === "normalMap") {
                  for (let i = 0; i < w2 * h2; i++) if (hole2[i]) (px2[i * 4] = 128), (px2[i * 4 + 1] = 128), (px2[i * 4 + 2] = 255);
                } else fillHoles(px2, hole2, w2, h2);
                const d = new THREE.DataTexture(px2, w2, h2, THREE.RGBAFormat, THREE.UnsignedByteType);
                d.colorSpace = THREE.NoColorSpace;
                d.flipY = false;
                d.wrapS = t.wrapS;
                d.wrapT = t.wrapT;
                d.repeat.copy(t.repeat);
                d.offset.copy(t.offset);
                d.needsUpdate = true;
                (extraMaps ??= {})[slot] = d;
              }
            }
            if (filled) {
              patched = new THREE.DataTexture(src, img.width, img.height, THREE.RGBAFormat, THREE.UnsignedByteType);
              patched.colorSpace = mat.map.colorSpace;
              patched.flipY = false;
              patched.wrapS = mat.map.wrapS;
              patched.wrapT = mat.map.wrapT;
              patched.repeat.copy(mat.map.repeat);
              patched.offset.copy(mat.map.offset);
              patched.center.copy(mat.map.center);
              patched.rotation = mat.map.rotation;
              patched.channel = mat.map.channel;
              patched.generateMipmaps = true;
              patched.minFilter = THREE.LinearMipmapLinearFilter;
              patched.needsUpdate = true;
              const plain = patched.clone();
              plain.colorSpace = THREE.NoColorSpace;
              plain.needsUpdate = true;
              copy.uniforms.t.value = plain;
              renderer.clear();
              renderer.render(quad, camera);
              plain.dispose();
            }
          }
          // 2. the skin in UV space on top (the triangles the map is drawn with, uncovered: hidden skin too)
          const g = def.mesh.geometry.clone();
          g.morphAttributes = {};
          let full: ArrayLike<number> | undefined = def.mesh === this.bodyMesh ? this.bodyIndex : this.headIndex.get(def.mesh)?.array;
          if (Array.isArray(source.material) && g.groups.length) {
            // only this material's triangles (the groups index the drawn index)
            const at = g.index!.array, keep: number[] = [];
            for (const gr of g.groups) if ((gr.materialIndex ?? 0) === mi) for (let t = gr.start; t < Math.min(at.length, gr.start + gr.count); t++) keep.push(at[t]);
            full = keep;
          }
          if (full) g.setIndex(Array.from(full));
          g.clearGroups();
          g.setDrawRange(0, Infinity);
          const uv = g.getAttribute("uv") as THREE.BufferAttribute;
          mat.map.updateMatrix();
          let tu = Infinity, tv = Infinity;
          const q = new THREE.Vector3();
          for (let i = 0; i < uv.count; i++) {
            q.set(uv.getX(i), uv.getY(i), 1).applyMatrix3(mat.map.matrix);
            tu = Math.min(tu, q.x);
            tv = Math.min(tv, q.y);
          }
          const bake = mat.clone();
          if (patched) bake.map = patched;
          const own = mat.onBeforeCompile;
          const tile = { value: new THREE.Vector2(Math.floor(tu + 1e-4), Math.floor(tv + 1e-4)) };
          bake.onBeforeCompile = (sh, r) => {
            own.call(mat, sh, r);
            sh.uniforms.uTile = tile;
            sh.vertexShader = sh.vertexShader
              .replace("#include <common>", "#include <common>\nuniform vec2 uTile;")
              .replace("#include <project_vertex>", "#include <project_vertex>\ngl_Position = vec4( ( vMapUv - uTile ) * 2.0 - 1.0, 0.0, 1.0 );");
            sh.fragmentShader = sh.fragmentShader
              .replaceAll("diffuseColor.rgb = mix( diffuseColor.rgb, scalpColour, 0.85 * vHairCover );", "")
              .replace("#include <alphamap_fragment>", "gl_FragColor = vec4( sRGBTransferOETF( vec4( diffuseColor.rgb, 1.0 ) ).rgb, 1.0 );\nreturn;\n#include <alphamap_fragment>");
          };
          bake.customProgramCacheKey = () => `${mat.customProgramCacheKey()}|uv-bake`;
          bake.side = THREE.DoubleSide;
          bake.transparent = false;
          bake.blending = THREE.NoBlending;
          bake.depthTest = false;
          bake.depthWrite = false;
          const mesh = new THREE.Mesh(g, bake);
          mesh.frustumCulled = false;
          renderer.render(mesh, camera);
          const px = new Uint8Array(img.width * img.height * 4);
          renderer.readRenderTargetPixels(rt, 0, 0, img.width, img.height, px);
          renderer.setRenderTarget(null);
          growSeams(px, img.width, img.height, 8); // filtering across a UV seam must find baked colour, not the old map
          const texture = new THREE.DataTexture(px, img.width, img.height, THREE.RGBAFormat, THREE.UnsignedByteType);
          texture.colorSpace = THREE.SRGBColorSpace;
          texture.flipY = false;
          texture.wrapS = mat.map.wrapS;
          texture.wrapT = mat.map.wrapT;
          texture.repeat.copy(mat.map.repeat);
          texture.offset.copy(mat.map.offset);
          texture.needsUpdate = true;
          out.push({ material: mat, texture, ...extraMaps });
          g.dispose();
          bake.dispose();
          raw.dispose();
          patched?.dispose();
          rt.dispose();
        }
      }
    } finally {
      copy.dispose();
      quad.geometry.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    }
    return out;
  }

  /** The hair cards worn now, per kind and groom (to export each groom on its own). */
  get groomMeshes(): { kind: MetaHumanHairKind; groom: string; meshes: THREE.Mesh[] }[] {
    const out: { kind: MetaHumanHairKind; groom: string; meshes: THREE.Mesh[] }[] = [];
    for (const c of this.cards) {
      let e = out.find((o) => o.kind === c.kind);
      if (!e) out.push((e = { kind: c.kind, groom: this.hair[c.kind]?.groom ?? c.kind, meshes: [] }));
      e.meshes.push(c.mesh);
    }
    return out;
  }

  private skinToken = 0;
  private skinMap?: THREE.Texture;
  private skinNormal?: THREE.Texture;

  /**
   * Eyes: `iris` = an iris of the set's eye library (MetaHumanSet.eyeLibrary, the presets' irises); `colour`
   * recolours the iris (an sRGB colour such as "#3d6fa8": blue, green, grey...), keeping its pattern; null = its own.
   */
  async setEyes(eyes: MetaHumanEyes): Promise<void> {
    if (eyes.iris) {
      const tex = await new THREE.TextureLoader().loadAsync(`${this.set.baseUrl}eyes/${eyes.iris}.webp`);
      tex.flipY = false; // glTF UV convention, like the face's own maps
      tex.colorSpace = THREE.SRGBColorSpace;
      for (const m of this.eyeMaterials) {
        if (m.map && m.map !== this.eyeTexture) m.map.dispose();
        m.map = tex;
        m.needsUpdate = true;
      }
      this.eyeTexture?.dispose();
      this.eyeTexture = tex;
    }
    if (eyes.glow !== undefined) this.irisUniforms.glow.value = Math.max(0, eyes.glow);
    if (eyes.pupil !== undefined) this.irisUniforms.pupil.value = Math.max(0, METAHUMAN_PUPILS.indexOf(eyes.pupil));
    if (eyes.colour !== undefined) {
      this.irisUniforms.amount.value = eyes.colour ? 1 : 0;
      if (eyes.colour) this.irisUniforms.colour.value.set(eyes.colour); // hex: sRGB, converted to linear
    }
    this.eyes = { ...this.eyes, ...eyes };
  }

  // ------------------------------------------------------------------ body controls
  /** Controls of this set, with this character's own values. */
  get controls(): (MetaHumanControl & { value: number; own: number })[] {
    return this.set.controls.map((c) => ({ ...c, own: this.look.body[c.name] ?? c.neutral, value: this.body[c.name] ?? this.look.body[c.name] ?? c.neutral }));
  }

  /** Reshapes the body: target MetaHuman Creator measurements (cm, or -2..2 for Fat, Masculine/Feminine, Muscularity). */
  setBody(values: Record<string, number>): void {
    Object.assign(this.body, values);
    this.shapeWeights = this.set.weights(this.body, this.look.body);
    this.applyShape();
  }

  /** Reshapes the face: slider values in standard deviations of MetaHuman's own faces (MetaHumanSet.faceSliders). */
  setFace(values: Record<string, number>): void {
    Object.assign(this.face, values);
    this.faceField = this.set.faceField(this.raceFace(), this.look.face);
    this.applyShape();
  }

  /**
   * A fantasy people's shape on top of the body controls and face sliders (null: none, a plain MetaHuman):
   * per-bone proportions, the head's scale, pointed ears, face offsets and an overall scale (MetaHumanRace;
   * @actors/human metaHumanRace makes one for each of its races). Clips, hair, garments and shells follow.
   */
  setRace(race: MetaHumanRace | null): void {
    this.race = race ? structuredClone(race) : undefined;
    this.faceField = this.set.faceField(this.raceFace(), this.look.face);
    this.applyShape();
  }

  /** The face sliders with the race's offsets on the simple sliders. */
  private raceFace(): Record<string, number> {
    const off = this.race?.face;
    if (!off || !Object.keys(off).length || !this.set.simpleSliders.length) return this.face;
    const full = { ...this.look.face, ...this.face };
    const now = this.set.simpleValues(full);
    return this.set.withSimple(full, Object.fromEntries(Object.entries(off).map(([k, v]) => [k, (now[k] ?? 0) + v])));
  }

  /** The one place a character's shape is made: rest + body control deltas + face slider deltas, then joints and hair. */
  private applyShape(): void {
    const W = this.shapeWeights;
    const F = this.faceField;
    const d = new Float64Array(3);
    const v = new THREE.Vector3();
    for (const def of this.deformables) {
      const pos = def.mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
      const arr = pos.array as Float32Array;
      const n = def.geo.length;
      for (let i = 0; i < n; i++) {
        d[0] = d[1] = d[2] = 0;
        if (W.length) this.set.addDelta(def.part, W, def.geo[i], d);
        if (F && def.part === "face") addField(F, def.geo[i], d);
        v.set(d[0], d[1], d[2]).applyMatrix3(def.toLocal);
        arr[i * 3] = def.rest[i * 3] + v.x;
        arr[i * 3 + 1] = def.rest[i * 3 + 1] + v.y;
        arr[i * 3 + 2] = def.rest[i * 3 + 2] + v.z;
      }
    }
    // Joints: new rest positions (model space), rotations unchanged.
    const names = this.set.jointNames;
    const index = new Map(names.map((n, i) => [n, i]));
    const newModel = new Map<THREE.Bone, THREE.Matrix4>();
    const world = (b: THREE.Bone): THREE.Matrix4 => {
      let m = newModel.get(b);
      if (m) return m;
      const rest = this.restModel.get(b)!;
      const k = index.get(b.name);
      const p = this.jointBase.get(b.name)!.clone();
      if (k !== undefined && W.length) {
        d[0] = d[1] = d[2] = 0;
        this.set.addDelta("joints", W, k, d);
        p.x += d[0]; p.y += d[1]; p.z += d[2];
      }
      m = rest.clone().setPosition(p);
      newModel.set(b, m);
      return m;
    };
    for (const b of this.bones.values()) world(b);
    this.applyRace(newModel);
    for (const def of this.deformables) {
      (def.mesh.geometry.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
      reNormal(def);
      def.mesh.geometry.computeBoundingSphere();
    }
    this.patternSpace(newModel);
    // Locals from the new model-space rest; the root bone's parent chain is static.
    for (const b of this.bones.values()) {
      const parent = b.parent as THREE.Bone;
      const pm = parent?.isBone ? newModel.get(parent)! : this.parentModel(b);
      const local = pm.clone().invert().multiply(newModel.get(b)!);
      const r = this.restLocal.get(b)!;
      local.decompose(r.p, new THREE.Quaternion(), new THREE.Vector3());
    }
    for (const [b, m] of newModel) this.restModel.set(b, m);
    for (const b of this.bones.values()) this.jointRest.get(b.name)!.setFromMatrixPosition(this.restModel.get(b)!);
    this.fitWorn();
    this.buildParts();
    this.rebind();
    this.shapeCards(this.cards);
    this.placeCards();
    if (this.cards.length) this.updateScalp();
    this.expressionFields = undefined; // posed again for the new shape when an expression is next shown
    if (Object.keys(this.expression).length) this.buildExpressions();
    this.buildFitted();
  }

  /**
   * The race's shape passes on the shaped rest pose (model space): pointed ears on the face, then per-bone
   * proportions and the overall scale through the skin weights; joints move with them (newModel).
   */
  private applyRace(newModel: Map<THREE.Bone, THREE.Matrix4>): void {
    this.raceMap = null;
    this.raceFaceEdit = undefined;
    const race = this.race;
    if (!raceShapes(race)) return;
    const bones = [...this.bones.values()];
    const at = new Map(bones.map((b, i) => [b, i]));
    const heads = bones.map((b) => new THREE.Vector3().setFromMatrixPosition(newModel.get(b)!).toArray() as Vec3);
    const parents = bones.map((b) => at.get(b.parent as THREE.Bone) ?? -1);
    const names = bones.map((b) => b.name);
    let map = new RaceMap(names, parents, heads, { ...race!, scale: race!.height ? 1 : race!.scale });
    if (race!.height) {
      // a height in metres: the overall scale that makes the top of the head reach it
      const hd = this.deformables.find((d) => d.part === "face" && (d.mesh.material as THREE.Material).name === "head");
      const hi = at.get(this.bones.get("head")!);
      if (hd && hi !== undefined) {
        const arr = (hd.mesh.geometry.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;
        let top = -Infinity;
        const w = new THREE.Vector3();
        for (let i = 0; i < arr.length; i += 3) top = Math.max(top, w.fromArray(arr, i).applyMatrix4(hd.toModel).y);
        const headScale = race!.bones?.head?.len ?? 1;
        const now = map.joint(hi)[1] + (top - heads[hi][1]) * headScale;
        if (now > 0.1) map = new RaceMap(names, parents, heads, { ...race!, scale: race!.height / now });
      }
    }
    const frames: [EarFrame | undefined, EarFrame | undefined] = [undefined, undefined];
    const v = new THREE.Vector3();
    const model = (def: Deformable): Float32Array => {
      const arr = (def.mesh.geometry.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;
      const out = new Float32Array(arr.length);
      for (let i = 0; i < arr.length; i += 3) v.fromArray(arr, i).applyMatrix4(def.toModel).toArray(out, i);
      return out;
    };
    // face regions and ears: measured on the head mesh, applied to every face mesh alike
    const head = this.deformables.find((d) => d.part === "face" && (d.mesh.material as THREE.Material).name === "head");
    const regions: { mask: Float32Array; frames: RegionFrame[]; edit: RaceRegion }[] = [];
    if (head) {
      const hp = model(head);
      for (const [group, edit] of Object.entries(race!.regions ?? {})) {
        const m = this.set.regionMask(group);
        if (!m) continue;
        const frames = regionFrames(hp, (i) => m[head.geo[i]], head.geo.length);
        if (frames.length) regions.push({ mask: m, frames, edit });
      }
    }
    const mask = race!.ear && race!.ear.amount > 1e-5 ? this.set.regionMask("ears") : undefined;
    if (mask) {
      if (head) {
        const p = model(head);
        const q = [0, 0, 0];
        for (let i = 0; i < head.geo.length; i++) {
          q[0] = p[i * 3]; q[1] = p[i * 3 + 1]; q[2] = p[i * 3 + 2];
          for (const r of regions) regionEdit(q, r.mask[head.geo[i]], r.frames, r.edit);
          p[i * 3] = q[0]; p[i * 3 + 1] = q[1]; p[i * 3 + 2] = q[2];
        }
        for (const [k, side] of [[0, 1], [1, -1]] as const) {
          const d = race!.ear!.direction;
          frames[k] = earFrame(p, (i) => (Math.sign(p[i * 3]) === side ? mask[head.geo[i]] : 0), head.geo.length, side > 0 ? d : [-d[0], d[1], d[2]]);
        }
      }
    }
    const p = [0, 0, 0];
    for (const def of this.deformables) {
      const g = def.mesh.geometry;
      const arr = (g.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;
      const sets = skinInfluenceSets(g);
      const toJoint = this.raceJointsOf((def.mesh as THREE.SkinnedMesh).skeleton, map);
      const inv = def.toModel.clone().invert();
      const pm = model(def);
      const nInf = sets.length * 4;
      const joints = new Int32Array(nInf);
      const weights = new Float32Array(nInf);
      for (let i = 0; i < def.geo.length; i++) {
        p[0] = pm[i * 3]; p[1] = pm[i * 3 + 1]; p[2] = pm[i * 3 + 2];
        if (def.part === "face") for (const r of regions) regionEdit(p, r.mask[def.geo[i]], r.frames, r.edit);
        if (mask && def.part === "face") {
          const m = mask[def.geo[i]];
          const side = p[0] >= 0 ? 0 : 1;
          const f = frames[side];
          if (m > 0 && f) {
            const d = race!.ear!.direction;
            earTip(p, m, f, race!.ear!.amount, side === 0 ? d : [-d[0], d[1], d[2]]);
          }
        }
        for (let s = 0; s < sets.length; s++) {
          const { index: si, weight: sw } = sets[s];
          const base = s * 4;
          for (let k = 0; k < 4; k++) {
            const tj = toJoint[si.getComponent(i, k)];
            joints[base + k] = tj < 0 ? 0 : tj;
            weights[base + k] = tj < 0 ? 0 : sw.getComponent(i, k);
          }
        }
        map.point(p[0], p[1], p[2], joints, weights, p);
        v.set(p[0], p[1], p[2]).applyMatrix4(inv).toArray(arr, i * 3);
      }
    }
    for (const b of bones) newModel.get(b)!.setPosition(...map.joint(at.get(b)!));
    this.raceMap = map;
    this.raceFaceEdit = { regions, mask, frames };
  }

  // ------------------------------------------------------------------ parts
  private partsBuilder?: (body: MetaHumanPartsBody) => PartMesh[];
  private readonly partMeshes: THREE.SkinnedMesh[] = [];
  private partSkeleton?: THREE.Skeleton;
  private partBones: THREE.Bone[] = [];

  /**
   * Generated add-ons (horns, tusks, tails, leaf hair, crests): `build` makes them from the shaped body, e.g.
   * `mh.setParts((body) => buildParts(body, config))` with `@actors/human`'s builder, the same as the generated
   * humans use. It runs again whenever the shape changes (setBody, setFace, setRace). null removes them.
   */
  setParts(build: ((body: MetaHumanPartsBody) => PartMesh[]) | null): void {
    this.partsBuilder = build ?? undefined;
    this.buildParts();
    this.rebind();
  }

  /** The add-on meshes (by name: horns, tusks, tail, leaves, crest). */
  get parts(): ReadonlyMap<string, THREE.SkinnedMesh> {
    return new Map(this.partMeshes.map((m) => [m.name, m]));
  }

  /**
   * The shaped rest body as the part builders want it (model space, +Z forward, +X the character's left): head
   * and body skin merged, skinned to the joints by name (the face's FACIAL_ joints count as the head), eye centres,
   * the middle between the ears and the upper lip.
   */
  partsBody(): MetaHumanPartsBody | null {
    const skins = this.deformables.filter((d) => /^(head|skin_body)$/.test((d.mesh.material as THREE.Material).name));
    if (!skins.length) return null;
    const bones = [...this.bones.values()];
    const names = bones.map((b) => b.name);
    const at = new Map(names.map((n, i) => [n, i]));
    const headIndex = at.get("head") ?? 0;
    const heads = bones.map((b) => new THREE.Vector3().setFromMatrixPosition(this.restModel.get(b)!).toArray() as Vec3);
    const n = skins.reduce((k, d) => k + d.mesh.geometry.getAttribute("position").count, 0);
    const positions = new Float32Array(n * 3), normals = new Float32Array(n * 3), uvs = new Float32Array(n * 2);
    const joints = new Uint16Array(n * 4), weights = new Float32Array(n * 4);
    const tris: number[] = [];
    const v = new THREE.Vector3();
    const mouth = this.set.regionMask("mouth"), ears = this.set.regionMask("ears");
    const ear = [new THREE.Vector3(), new THREE.Vector3()], earN = [0, 0];
    let lipFront = -Infinity;
    const lips: number[] = [];
    let base = 0;
    for (const def of skins) {
      const g = def.mesh.geometry;
      const pos = g.getAttribute("position") as THREE.BufferAttribute, nrm = g.getAttribute("normal") as THREE.BufferAttribute;
      const uv = g.getAttribute("uv") as THREE.BufferAttribute | undefined;
      const si = g.getAttribute("skinIndex") as THREE.BufferAttribute, sw = g.getAttribute("skinWeight") as THREE.BufferAttribute;
      const sk = (def.mesh as THREE.SkinnedMesh).skeleton;
      const toJoint = sk.bones.map((b) => (b.name.startsWith("FACIAL_") ? headIndex : (at.get(b.name) ?? headIndex)));
      const nm = new THREE.Matrix3().getNormalMatrix(def.toModel);
      const face = def.part === "face" && (def.mesh.material as THREE.Material).name === "head";
      for (let i = 0; i < pos.count; i++) {
        const k = base + i;
        v.fromBufferAttribute(pos, i).applyMatrix4(def.toModel).toArray(positions, k * 3);
        v.fromBufferAttribute(nrm, i).applyMatrix3(nm).normalize().toArray(normals, k * 3);
        if (uv) { uvs[k * 2] = uv.getX(i); uvs[k * 2 + 1] = uv.getY(i); }
        // up to 4 influences, the FACIAL_ joints merged into the head
        const w = new Map<number, number>();
        for (let c = 0; c < 4; c++) {
          const wt = sw.getComponent(i, c);
          if (wt > 0) w.set(toJoint[si.getComponent(i, c)], (w.get(toJoint[si.getComponent(i, c)]) ?? 0) + wt);
        }
        [...w].sort((a, b) => b[1] - a[1]).slice(0, 4).forEach(([j, wt], c) => { joints[k * 4 + c] = j; weights[k * 4 + c] = wt; });
        if (face && def.geo.length) {
          const x = positions[k * 3], y = positions[k * 3 + 1], z = positions[k * 3 + 2];
          const e = ears?.[def.geo[i]] ?? 0;
          if (e > 0.5) { ear[x >= 0 ? 0 : 1].add(new THREE.Vector3(x, y, z)); earN[x >= 0 ? 0 : 1]++; }
          if ((mouth?.[def.geo[i]] ?? 0) > 0.5 && Math.abs(x) < 0.025) { lips.push(k); lipFront = Math.max(lipFront, z); }
        }
      }
      const index = g.index!;
      for (let i = 0; i < index.count; i++) tris.push(base + index.getX(i));
      base += pos.count;
    }
    // eye centres: the eyeballs' mean, per side
    const eye = [new THREE.Vector3(), new THREE.Vector3()], eyeN = [0, 0];
    for (const def of this.deformables) {
      const mats = (Array.isArray(def.mesh.material) ? def.mesh.material : [def.mesh.material]) as THREE.Material[];
      if (!mats.some((m) => m.name === "eyeL" || m.name === "eyeR")) continue;
      const pos = def.mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(def.toModel);
        eye[v.x >= 0 ? 0 : 1].add(v);
        eyeN[v.x >= 0 ? 0 : 1]++;
      }
    }
    if (!eyeN[0] || !eyeN[1]) return null;
    const eL = eye[0].divideScalar(eyeN[0]), eR = eye[1].divideScalar(eyeN[1]);
    const headJ = new THREE.Vector3(...heads[headIndex]);
    const earMid = earN[0] && earN[1] ? ear[0].divideScalar(earN[0]).add(ear[1].divideScalar(earN[1])).multiplyScalar(0.5) : headJ.clone().add(new THREE.Vector3(0, 0.06, 0));
    // the upper lip: the front of the lips at the midline (their middle is about the seam), a little above it
    const front = lips.filter((k) => positions[k * 3 + 2] > lipFront - 0.012);
    const mouthAt = front.length
      ? front.reduce((s, k) => s.add(new THREE.Vector3().fromArray(positions, k * 3)), new THREE.Vector3()).divideScalar(front.length).add(new THREE.Vector3(0, 0.004, 0))
      : eL.clone().add(eR).multiplyScalar(0.5).add(new THREE.Vector3(0, -0.07, 0.01));
    return {
      positions, normals, uvs, joints, weights,
      triangles: Uint32Array.from(tris),
      isBody: new Uint8Array(n).fill(1),
      skeleton: { names, heads },
      eyes: [eL.toArray() as Vec3, eR.toArray() as Vec3],
      earMid: earMid.toArray() as Vec3,
      mouth: mouthAt.toArray() as Vec3,
    };
  }

  /** (Re)builds the add-on meshes from the current shape; the caller rebinds. */
  private buildParts(): void {
    for (const m of this.partMeshes) {
      m.removeFromParent();
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    this.partMeshes.length = 0;
    for (const b of this.partBones) b.removeFromParent();
    this.partBones = [];
    if (this.partSkeleton) this.skeletons.splice(this.skeletons.indexOf(this.partSkeleton), 1);
    this.partSkeleton = undefined;
    const body = this.partsBuilder && this.partsBody();
    if (!body) return;
    const parts = this.partsBuilder!(body);
    if (!parts.length) return;
    // the skeleton: every joint by name, then the parts' own bones (a tail's chain), placed on the rest pose
    const bones = body.skeleton.names.map((name) => this.bones.get(name)!);
    const model = new Map<THREE.Bone, THREE.Matrix4>();
    for (const part of parts)
      for (const pb of part.bones ?? []) {
        const parent = this.bones.get(pb.parent) ?? this.partBones.find((b) => b.name === pb.parent);
        if (!parent) throw new Error(`Part ${part.name}: unknown parent bone ${pb.parent}`);
        const bone = new THREE.Bone();
        bone.name = pb.name;
        const pm = model.get(parent) ?? this.restModel.get(parent)!;
        const m = new THREE.Matrix4().makeTranslation(...pb.head);
        pm.clone().invert().multiply(m).decompose(bone.position, bone.quaternion, bone.scale);
        model.set(bone, m);
        parent.add(bone);
        this.partBones.push(bone);
      }
    this.partSkeleton = new THREE.Skeleton([...bones, ...this.partBones]);
    this.skeletons.push(this.partSkeleton);
    const neck = this.patternUniforms.uSkinRef.value;
    for (const part of parts) {
      const g = createPartGeometry(part);
      let material: THREE.Material;
      if (part.kind === "skin" || part.kind === "fin") {
        // skin-like parts (a tail, a crest): the skin's colour at the neck and its pattern
        const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(neck.x, neck.y, neck.z), roughness: 0.6, side: part.kind === "fin" ? THREE.DoubleSide : THREE.FrontSide });
        mat.name = "skin_part";
        skinGeometry(false, g);
        const pp = g.getAttribute("patternPos") as THREE.BufferAttribute;
        for (let i = 0; i < part.positions.length; i += 3) pp.setXYZ(i / 3, part.positions[i], part.positions[i + 1], -part.positions[i + 2]);
        material = this.set.materials.skin(mat, this.patternUniforms);
      } else material = this.set.materials.part(part);
      const mesh = new THREE.SkinnedMesh(g, material);
      mesh.name = part.name;
      mesh.userData.partKind = part.kind;
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      this.object.add(mesh);
      mesh.bind(this.partSkeleton, mesh.matrixWorld);
      this.partMeshes.push(mesh);
    }
    this.applyHat();
  }

  /**
   * Where the skin pattern is drawn: each skin vertex's place on the shaped rest pose (model space, +Z back as
   * racepatterns.ts wants), the head joint and the body's scale (patterns are sized for a 1.7 m body), and the
   * mouth region (lips stay bare).
   */
  private patternSpace(newModel: Map<THREE.Bone, THREE.Matrix4>): void {
    const v = new THREE.Vector3();
    const headBone = this.bones.get("head");
    const hj = headBone ? new THREE.Vector3().setFromMatrixPosition(newModel.get(headBone)!) : new THREE.Vector3(0, 1.55, 0);
    this.patternUniforms.uBind.value.set(0, Math.max(0.3, hj.y / 1.55), hj.y, -hj.z);
    const mouth = this.set.regionMask("mouth");
    for (const def of this.deformables) {
      const g = def.mesh.geometry;
      const pp = g.getAttribute("patternPos") as THREE.BufferAttribute | undefined;
      if (!pp) continue;
      const arr = (g.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;
      const out = pp.array as Float32Array;
      for (let i = 0, k = 0; i < arr.length; i += 3, k += 4) {
        v.fromArray(arr, i).applyMatrix4(def.toModel);
        out[k] = v.x; out[k + 1] = v.y; out[k + 2] = -v.z;
      }
      if (mouth && def.geo.length && def.part === "face" && (def.mesh.material as THREE.Material).name === "head") {
        for (let i = 0; i < def.geo.length; i++) out[i * 4 + 3] = mouth[def.geo[i]] ?? 0;
      }
      pp.needsUpdate = true;
    }
  }

  /** Per joint of a skeleton: its index in the race map (-1 if absent). */
  private raceJointsOf(skeleton: THREE.Skeleton, map: RaceMap): Int32Array {
    let out = this.raceJoints.get(skeleton);
    if (!out || out.length !== skeleton.bones.length) {
      out = Int32Array.from(skeleton.bones.map((b) => map.index.get(b.name) ?? -1));
      this.raceJoints.set(skeleton, out);
    }
    return out;
  }

  // ------------------------------------------------------------------ Actors wardrobe
  /** Names of the Actors pack garments worn (wear()). */
  get garments(): string[] {
    return [...this.worn.keys()];
  }

  /**
   * What an export needs (metahumanExport.ts), in rest pose: the body mesh with its full index (cover() leaves out
   * what garments hide), and each worn garment's mesh with the body vertices it hides (its pack cover, as cover()).
   */
  exportParts(): {
    body: THREE.SkinnedMesh;
    bodyIndex: Uint32Array | Uint16Array;
    garments: { name: string; mesh: THREE.SkinnedMesh; data: MeshData; hides: Uint32Array }[];
    /** All triangles of a head mesh (worn garments cut the neck under a collar; a game hides by body vertices only). */
    fullIndex: (mesh: THREE.Mesh) => ArrayLike<number> | undefined;
  } {
    this.stop();
    this.object.updateMatrixWorld(true);
    const g = this.bodyMesh.geometry;
    const bodyIndex = this.bodyIndex ?? (g.index!.array as Uint32Array | Uint16Array);
    const geo = this.deformables.find((d) => d.mesh === this.bodyMesh)?.geo;
    const inv = this.wearing?.map.inverse;
    const n = g.getAttribute("position").count;
    const def = this.deformables.find((d) => d.mesh === this.bodyMesh);
    const positions = new Float32Array(n * 3);
    const v = new THREE.Vector3();
    if (def) for (let i = 0; i < n; i++) v.fromBufferAttribute(g.getAttribute("position") as THREE.BufferAttribute, i).applyMatrix4(def.toModel).toArray(positions, i * 3);
    const seeThrough = (d: MeshData) => !!d.def.tags?.some((t) => t === "sheer" || t === "cutouts" || t === "fabric:lace" || t === "solid");
    const garments = [...this.worn].map(([name, { data, mesh }]) => {
      const hidden = new Set(data.hidesBaseVertices ?? []);
      const hide = new Uint8Array(n);
      if (geo && inv && hidden.size) for (let i = 0; i < n; i++) if (hidden.has(inv[geo[i]])) hide[i] = 1;
      // the hand's skin in a glove, and skin this garment alone covers all round at rest (or that pokes through it)
      const glove = this.gloves.get(name);
      if (glove) for (let i = 0; i < n; i++) if (glove[i]) hide[i] = 1;
      if (def && !seeThrough(data)) {
        const at = mesh.geometry.getAttribute("position").array as Float32Array;
        const covered = coveredVertices(positions, bodyIndex, n, new TriangleGrid([{ positions: at, indices: data.indices }]), def.weld, nearPoints(positions, [at], 0.03), SKIN_POKE);
        for (let i = 0; i < n; i++) if (covered[i]) hide[i] = 1;
      }
      const hides: number[] = [];
      for (let i = 0; i < n; i++) if (hide[i]) hides.push(i);
      return { name, mesh, data, hides: Uint32Array.from(hides) };
    });
    return { body: this.bodyMesh, bodyIndex, garments, fullIndex: (mesh) => this.headIndex.get(mesh)?.array };
  }

  /**
   * Wears garments of the Actors human pack (`runtime`, e.g. ActorRuntime.shared(".../human/manifest.json"); names
   * of its meshes with role "garment"), fitted to this MetaHuman's body as it is and as it changes, skinned to its
   * skeleton. Uses the set's makehuman map (the pack's base mesh on the neutral MetaHuman). Garments already worn and
   * not listed come off. Take MetaHuman Creator's own outfit off for them (setOutfit(false)).
   */
  async wear(runtime: ActorRuntime, names: string[]): Promise<void> {
    const map = await this.set.makehuman();
    this.wearing = { runtime, map };
    for (const [name, w] of this.worn) {
      if (names.includes(name)) continue;
      w.mesh.removeFromParent();
      w.mesh.geometry.dispose();
      (w.mesh.material as THREE.Material).dispose();
      this.worn.delete(name);
      // The shells name the garments they hold: bind again (a frame drawn while the new ones load must not pose them).
      this.shellBound = null;
    }
    const want = names.filter((n) => !this.worn.has(n));
    await runtime.loadMeshes(want.filter((n) => !runtime.isLoaded(n) && runtime.manifest.meshes.find((m) => m.name === n)?.blob));
    const datas = runtime.meshes.filter((m) => want.includes(m.def.name));
    const base = this.mappedBase(map);
    if (!this.anchors) {
      this.anchors = new THREE.Skeleton(map.joints.map((j) => this.bones.get(j) ?? this.bones.get("pelvis")!));
      this.skeletons.push(this.anchors);
    }
    for (const data of datas) {
      if (data.def.role !== "garment") continue;
      const mesh = this.garmentMesh(runtime, map, data, base);
      this.object.add(mesh);
      this.worn.set(data.def.name, { data, mesh });
    }
    // Layers in the order asked for (garments kept from before keep their place in it, not the one they were put on in).
    const order = [...this.worn].sort((a, b) => names.indexOf(a[0]) - names.indexOf(b[0]));
    this.worn.clear();
    for (const [n, w] of order) this.worn.set(n, w);
    this.restoreShells();
    this.measureLegs();
    this.cover();
    this.rebind();
  }

  /**
   * Whether the worn Actors garments are held to the posed body as shells (default on): every frame each garment
   * vertex is placed over its spot of the posed skin at its own height, and outer garments lie further out than inner
   * ones, so neither the skin nor an inner garment shows through. Off: garments are skinned on their own.
   */
  /**
   * Extra depth (metres) every worn garment wins over the skin by, on top of the layer depths (default 0). The shells
   * follow the pack's base body mapped onto this MetaHuman, and where the MetaHuman's own surface stands further out
   * (a broad neck under a crew collar) its skin came through the collar in steps: 0.016 hides that (Scale's hero).
   * Skin nearer the camera than that in front of a garment (a hand flat on the chest) is drawn behind it.
   */
  get garmentDepth(): number {
    return this.depthBase;
  }
  set garmentDepth(metres: number) {
    if (metres === this.depthBase) return;
    this.depthBase = metres;
    this.shellBound = null; // the depths are set when the shells bind
  }

  get garmentShells(): boolean {
    return this.shellsOn;
  }
  set garmentShells(on: boolean) {
    if (on === this.shellsOn) return;
    this.shellsOn = on;
    if (!on) this.restoreShells();
  }

  /**
   * Whether skin that opaque worn garments cover all round is left undrawn (default on; with the shells only), so a
   * limb that comes through a garment in a pose shows the garment behind it, never bare skin.
   */
  get garmentSkinCover(): boolean {
    return this.skinCoverOn;
  }
  set garmentSkinCover(on: boolean) {
    if (on === this.skinCoverOn) return;
    this.skinCoverOn = on;
    this.shellBound = null;
    if (!on && (this.skinCovered || this.headCovered)) ((this.skinCovered = this.headCovered = undefined), this.cover());
  }
  private skinCoverOn = true;

  /** Back to the fitted positions (the shells bind again before the next pose). */
  private restoreShells(): void {
    for (const [name, { mesh }] of this.worn) {
      let rest = this.shellRest.get(name);
      const attr = mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
      if (!rest || rest.length !== attr.array.length) this.shellRest.set(name, (rest = Float32Array.from(attr.array as Float32Array)));
      else (attr.array as Float32Array).set(rest), (attr.needsUpdate = true);
      const held = mesh.geometry.getAttribute("clothHeld") as THREE.BufferAttribute | undefined;
      if (held) ((held.array as Float32Array).fill(0), (held.needsUpdate = true));
    }
    for (const name of [...this.shellRest.keys()]) if (!this.worn.has(name)) this.shellRest.delete(name);
    // Every triangle again and no layer depth (the shells' cover cut and depths are made when they bind).
    for (const { data, mesh } of this.worn.values()) {
      if (mesh.geometry.index?.array !== data.indices) mesh.geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
      setClothLayerDepth(mesh.material as THREE.Material, 0);
    }
    this.shellBound = null;
    if (this.skinCovered || this.headCovered) ((this.skinCovered = this.headCovered = undefined), this.cover());
  }

  /** The pack's base body triangles (base vertex indices) and vertex neighbours. */
  private topology(runtime: ActorRuntime): { triangles: Uint32Array; neighbours: { start: Uint32Array; list: Uint32Array } } | null {
    if (this.baseTopology?.runtime === runtime) return this.baseTopology;
    const body = runtime.meshes.find((m) => m.def.role === "body" && m.def.source.kind === "base" && !m.stencil);
    if (!body) return null;
    const triangles = Uint32Array.from(body.indices, (i) => body.map[i]);
    this.baseTopology = { runtime, triangles, neighbours: vertexNeighbours(runtime.manifest.vertexCount, triangles) };
    return this.baseTopology;
  }

  /** Binds the worn garments as shells over the pack's base body as it lies on this MetaHuman now. */
  private bindShells(runtime: ActorRuntime, map: MakeHumanMap): ShellGarment[] {
    const topo = this.topology(runtime);
    if (!topo) return [];
    const base = this.mappedBase(map);
    const inputs: ShellInput[] = [];
    const under: ShellUnder[] = [];
    const rank = new Map<number, number>();
    let leg: Float32Array | undefined;
    for (const [name, { data, mesh }] of this.worn) {
      // Layers as ThreeActor.depthOrder: garment layer, then the order worn.
      const layer = garmentLayer(data.def);
      const r = rank.get(layer) ?? 0;
      rank.set(layer, r + 1);
      const order = layer + r * 0.25;
      const pos = mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
      const src = data.def.source;
      if (data.stencil || data.def.tags?.includes("rigid")) continue; // a rigid piece (a chest shell) hangs on its bones as one
      if (src.kind !== "proxy") {
        // Body-cut garments (tights, socks, briefs) lie on the skin under the held ones.
        under.push({ order, rest: pos.array as Float32Array, base: data.map });
        continue;
      }
      const binding = runtime.proxies.get(src.proxy);
      const rest = this.shellRest.get(name);
      if (!binding || !rest || rest.length !== pos.array.length) continue;
      let hold: Float32Array | null = null;
      if (mesh.geometry.getAttribute("clothHeld")) {
        leg ??= legShare(map.skinJoints, map.skinWeights, map.count, map.joints);
        hold = legHold(data.map, binding.refs, leg, topo.neighbours, ...this.shellHold);
      }
      const n = rest.length / 3;
      inputs.push({
        name,
        order,
        rest,
        map: data.map,
        refs: binding.refs,
        weights: binding.weights,
        weld: seamWeld(Uint32Array.from({ length: n }, (_, i) => i), rest),
        joints: mesh.geometry.getAttribute("skinIndex").array,
        skinWeights: mesh.geometry.getAttribute("skinWeight").array,
        positions: pos.array as Float32Array,
        hold,
        drape: data.def.tags?.includes("draped") ? drapeOf(rest, data.indices, seamWeld(Uint32Array.from({ length: n }, (_, i) => i), rest)) : null,
      });
    }
    this.shellBody = base;
    // Normals as the pack's own (core computeNormals over every base mesh, so the helper geometry has them too).
    const normals = computeNormals(base, map.count, runtime.meshes.filter((m) => m.def.source.kind === "base" && !m.stencil));
    // Without the pack's rest-pose layer fit, garments start further inside each other here: lift further, space wider.
    const bound = bindShells(inputs, bodySurface(base, normals, map.count, topo.triangles, topo.neighbours), under, { layerGap: 0.004, maxLift: 0.06, toSkin: this.shellToSkin, reachRings: this.shellReach, capInner: this.shellCap, standOff: 0.1 });
    // Loose garments: the parts held to the body are neither swung nor pushed by the leg colliders.
    for (const s of bound) {
      const held = s.hold && (this.worn.get(s.name)!.mesh.geometry.getAttribute("clothHeld") as THREE.BufferAttribute);
      if (held) ((held.array as Float32Array).set(s.hold!), (held.needsUpdate = true));
    }
    this.shellCache = {};
    // Loose skirt parts of inner garments under outer ones, at rest (the shells layer only the held parts): found on
    // the shells as drawn at rest, posed with nothing moved.
    const still: VertexAffine = (_j, _w, _at, out) => out.set([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
    poseShells(bound, still, base, map.skinJoints, map.skinWeights, map.count, {}, () => still);
    const seeThrough = (d: MeshData) => !!d.def.tags?.some((t) => t === "sheer" || t === "cutouts" || t === "fabric:lace" || t === "solid");
    tuckLoose(
      bound.map((s) => {
        const input = inputs.find((i) => i.name === s.name)!;
        const { data } = this.worn.get(s.name)!;
        return { shell: s, order: input.order, indices: data.indices, weld: input.weld, seeThrough: seeThrough(data) };
      }),
      topo.neighbours,
    );
    this.cutCovered(bound, base, map);
    return bound;
  }

  /**
   * Inner garments lose the triangles an opaque outer garment covers all round (as ThreeActor's layer fit): what is
   * not drawn cannot show through, even where a coarse outer triangle bends below a finer inner one. Found on the
   * shells at rest (each garment at its bound height), so it holds in every pose.
   */
  private cutCovered(bound: ShellGarment[], base: Float32Array, map: MakeHumanMap): void {
    // The shells at rest: posed with nothing moved (positions then hold the lifted rest shape until the next pose).
    const still: VertexAffine = (_j, _w, _at, out) => out.set([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
    poseShells(bound, still, base, map.skinJoints, map.skinWeights, map.count, {}, () => still);
    const rank = new Map<number, number>();
    const layers: { name: string; data: MeshData; positions: ArrayLike<number>; order: number }[] = [];
    for (const [name, { data, mesh }] of this.worn) {
      const layer = garmentLayer(data.def);
      const r = rank.get(layer) ?? 0;
      rank.set(layer, r + 1);
      layers.push({ name, data, positions: mesh.geometry.getAttribute("position").array, order: layer + r * 0.25 });
    }
    const seeThrough = (d: MeshData) => !!d.def.tags?.some((t) => t === "sheer" || t === "cutouts" || t === "fabric:lace" || t === "solid");
    const grids = new Map<string, TriangleGrid>();
    const gridOf = (l: (typeof layers)[number]) => {
      let g = grids.get(l.name);
      if (!g) grids.set(l.name, (g = new TriangleGrid([{ positions: l.positions, indices: l.data.indices }])));
      return g;
    };
    // Outer layers win the depth test over inner ones by a few millimetres per layer (what the cut leaves at its edges).
    // Draped garments are lifted evenly, not point by point (see shells.ts), so a broad neck can stand out of a collar.
    const extra = Math.max(this.depthBase, layers.some((l) => l.data.def.tags?.includes("draped")) ? DRAPED_DEPTH : 0);
    const depths = clothLayerDepths(layers.map((l) => l.order)).map((d) => d + extra);
    layers.forEach((l, i) => setClothLayerDepth(this.worn.get(l.name)!.mesh.material as THREE.Material, depths[i]));
    for (const l of layers) {
      const mesh = this.worn.get(l.name)!.mesh;
      const over = layers.filter((o) => o.order > l.order && !seeThrough(o.data));
      let indices: Uint32Array = l.data.indices;
      if (over.length && !l.data.def.tags?.includes("solid")) {
        const covered = coveredVertices(l.positions, l.data.indices, l.data.map.length, new RayTargets(over.map(gridOf)), seamWeld(Uint32Array.from({ length: l.data.map.length }, (_, i) => i), l.positions));
        const out = new Uint32Array(indices.length);
        let n = 0;
        for (let t = 0; t < indices.length; t += 3) {
          if (covered[indices[t]] && covered[indices[t + 1]] && covered[indices[t + 2]]) continue;
          (out[n++] = indices[t]), (out[n++] = indices[t + 1]), (out[n++] = indices[t + 2]);
        }
        if (n < indices.length) indices = out.slice(0, n);
      }
      if (mesh.geometry.index?.array !== indices) mesh.geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    }
    const opaque = layers.filter((l) => !seeThrough(l.data));
    this.coverSkin(opaque.map(gridOf), opaque.map((l) => l.data), map, opaque.map((l) => l.positions));
  }

  /**
   * Skin that opaque garments cover all round is not drawn (as ThreeActor's): a limb or a hip that comes through a
   * garment in a pose then shows the garment behind it, never bare skin. Found on the rest shells, only near the
   * garments' anchors (their base vertices, three rings wider), and kept until the shells bind again.
   */
  private coverSkin(grids: TriangleGrid[], datas: MeshData[], map: MakeHumanMap, points: ArrayLike<number>[]): void {
    const def = this.deformables.find((d) => d.mesh === this.bodyMesh);
    const topo = this.wearing && this.topology(this.wearing.runtime);
    this.skinCovered = this.headCovered = undefined;
    if (!def || !topo || !grids.length || !this.skinCoverOn) return void this.cover();
    const near = this.anchorsOf(datas, map.count, 3);
    if (!near) return void this.cover();
    const g = this.bodyMesh.geometry;
    const local = g.getAttribute("position").array as Float32Array;
    const n = local.length / 3;
    const positions = new Float32Array(n * 3);
    const v = new THREE.Vector3();
    for (let i = 0; i < n; i++) v.fromArray(local, i * 3).applyMatrix4(def.toModel).toArray(positions, i * 3);
    // Near the garments: by their anchors, or (anchors on the pack's helper meshes, as sleeves' are) within 3 cm of one.
    const only = nearPoints(positions, points, 0.03);
    for (let i = 0; i < n; i++) only[i] ||= near[map.inverse[def.geo[i]]];
    const index = this.bodyIndex ?? (g.index!.array as Uint32Array);
    // Skin that already pokes through a garment at rest (a MetaHuman wrist bone through a sleeve's end) is covered too.
    const covered = coveredVertices(positions, index, n, new RayTargets(grids), def.weld, only, SKIN_POKE);
    this.skinCovered = covered.some((c) => c) ? covered : undefined;
    // The head mesh likewise, near the garments only.
    this.headCovered = new Map();
    for (const hd of this.deformables) {
      if (hd.part !== "face" || (hd.mesh.material as THREE.Material).name !== "head") continue;
      const hl = hd.mesh.geometry.getAttribute("position").array as Float32Array;
      const hn = hl.length / 3;
      const hp = new Float32Array(hn * 3);
      for (let i = 0; i < hn; i++) v.fromArray(hl, i * 3).applyMatrix4(hd.toModel).toArray(hp, i * 3);
      const near = nearPoints(hp, points, 0.03);
      if (!near.some((x) => x)) continue;
      const hi = (this.headIndex.get(hd.mesh) ?? hd.mesh.geometry.index!).array;
      const hc = coveredVertices(hp, hi, hn, new RayTargets(grids), hd.weld, near, HEAD_POKE);
      if (hc.some((x) => x)) this.headCovered.set(hd.mesh, hc);
    }
    this.cover();
  }

  /** The MakeHuman base vertices the garments hang on (their proxy refs, weight 0.1 or more), grown by `rings`. */
  private anchorsOf(datas: MeshData[], count: number, rings: number): Uint8Array | undefined {
    const topo = this.wearing && this.topology(this.wearing.runtime);
    if (!topo) return undefined;
    let near = new Uint8Array(count);
    for (const d of datas) {
      const binding = this.bindingOf(d);
      if (!binding) continue;
      for (let i = 0; i < binding.refs.length; i++) if (binding.weights[i] >= 0.1) near[binding.refs[i]] = 1;
    }
    const nb = topo.neighbours;
    for (let r = 0; r < rings; r++) {
      const next = near.slice();
      for (let v = 0; v < count; v++) if (near[v]) for (let k = nb.start[v]; k < nb.start[v + 1]; k++) next[nb.list[k]] = 1;
      near = next;
    }
    return near;
  }

  private bindingOf(d: MeshData) {
    const src = d.def.source;
    return src.kind === "proxy" ? this.wearing?.runtime.proxies.get(src.proxy) : undefined;
  }

  /** Each frame: the worn garments over the posed body (see garmentShells). */
  private updateShells(): void {
    if (!this.shellsOn || !this.wearing || !this.worn.size || !this.anchors) return;
    const { runtime, map } = this.wearing;
    this.shellBound ??= this.bindShells(runtime, map);
    if (!this.shellBound.length) return;
    this.object.updateMatrixWorld(true);
    const now = this.object.matrixWorld.clone().invert().elements;
    const affine = (skeleton: THREE.Skeleton, bind: ArrayLike<number>, bindInverse: ArrayLike<number>): VertexAffine => {
      skeleton.update();
      const buf = jointAffines(skeleton.boneMatrices!, skeleton.bones.length, bind, bindInverse, this.jointBuffers.get(skeleton));
      this.jointBuffers.set(skeleton, buf);
      return lbsAffine(buf);
    };
    // The base body: model space at rest -> model space now (three's linear skinning, as the MetaHuman body).
    const body = affine(this.anchors, this.restWorld.elements, now);
    // Garments: dual-quaternion skinning (their cloth materials), in their own space (= model space).
    // (They share one skeleton, the anchors: its dual quaternions once.)
    const own = new Map<string, VertexAffine>();
    let dq: ReturnType<typeof boneDualQuats> | undefined;
    for (const s of this.shellBound) {
      const mesh = this.worn.get(s.name)!.mesh;
      if (!dq) {
        dq = boneDualQuats(mesh.skeleton.boneMatrices!, mesh.skeleton.bones.length, this.garmentDq);
        this.garmentDq = dq;
      }
      own.set(s.name, boundAffine(dqsAffine(dq), mesh.bindMatrix.elements, mesh.bindMatrixInverse.elements));
    }
    poseShells(this.shellBound, body, this.shellBody!, map.skinJoints, map.skinWeights, map.count, this.shellCache, (s) => own.get(s.name)!);
    for (const s of this.shellBound) (this.worn.get(s.name)!.mesh.geometry.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
  }

  /** The pack's base mesh on this MetaHuman now: per base vertex its surface point (+ offset), model space. */
  private mappedBase(map: MakeHumanMap): Float32Array {
    // current positions of the neutral body and head, from the drawn meshes (each vertex knows its neutral vertex)
    const bodyN = new Float32Array(this.set.bodyCount * 3), headN = new Float32Array(this.set.faceCount * 3);
    const v = new THREE.Vector3();
    for (const def of this.deformables) {
      const isBody = def.mesh === this.bodyMesh;
      const isHead = def.part === "face" && (def.mesh.material as THREE.Material).name === "head";
      if (!isBody && !isHead) continue;
      const out = isBody ? bodyN : headN;
      const arr = def.mesh.geometry.getAttribute("position").array as Float32Array;
      for (let i = 0; i < def.geo.length; i++) {
        v.set(arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2]).applyMatrix4(def.toModel);
        out.set([v.x, v.y, v.z], def.geo[i] * 3);
      }
    }
    const P = new Float32Array(map.count * 3);
    for (let i = 0; i < map.count; i++) {
      for (let k = 0; k < 3; k++) {
        const s = map.surface[i * 3 + k], w = map.barycentric[i * 3 + k];
        const src = s >= map.headBit ? headN : bodyN, j = (s >= map.headBit ? s - map.headBit : s) * 3;
        P[i * 3] += w * src[j];
        P[i * 3 + 1] += w * src[j + 1];
        P[i * 3 + 2] += w * src[j + 2];
      }
      P[i * 3] += map.offset[i * 3];
      P[i * 3 + 1] += map.offset[i * 3 + 1];
      P[i * 3 + 2] += map.offset[i * 3 + 2];
    }
    return P;
  }

  /**
   * Per render vertex of a garment: its source vertex positions (proxy fitted on `base`, or base vertices), pushed out
   * by the garment's thickness (`inflate`, as ThreeActor: a gambeson 14 mm, mail 24 mm, a surcoat over both 26 mm)
   * along a smoothed normal field, seams as one.
   */
  private garmentPositions(runtime: ActorRuntime, data: MeshData, base: Float32Array): Float32Array {
    const src = data.def.source;
    const from = src.kind === "proxy" ? fitProxy(runtime.proxies.get(src.proxy)!, base) : base;
    const n = data.map.length;
    const out = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) out.set(from.subarray(data.map[i] * 3, data.map[i] * 3 + 3), i * 3);
    if (src.kind === "proxy" && data.def.tags?.includes("draped")) {
      const pack = fitProxy(runtime.proxies.get(src.proxy)!, runtime.basePositions);
      const cut = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) cut.set(pack.subarray(data.map[i] * 3, data.map[i] * 3 + 3), i * 3);
      const onTorso = data.def.tags.includes("rigid") && this.wearing && /^(spine|clavicle)/.test(this.hangsOn(runtime, data)) ? this.partAffine(runtime, this.wearing.map, (j) => /^(spine_0[345]|clavicle_[lr])$/.test(j)) : null;
      if (onTorso) {
        // A hard piece round the chest keeps its shape, at this chest's size.
        // Never longer than it was made, measured from where it hangs: it has to end above the waist.
        const hangs = runtime.basePositions[runtime.proxies.get(src.proxy)!.refs[0] * 3 + 1];
        const less = Math.min(1, 1 / Math.hypot(onTorso[1], onTorso[5], onTorso[9]));
        for (let i = 0; i < n; i++) {
          const y = cut[i * 3 + 1] - hangs, at = hangs + (y < 0 ? y * less : y);
          for (let r = 0; r < 3; r++) out[i * 3 + r] = onTorso[r * 4] * cut[i * 3] + onTorso[r * 4 + 1] * at + onTorso[r * 4 + 2] * cut[i * 3 + 2] + onTorso[r * 4 + 3];
        }
      } else if (!data.def.tags.includes("rigid")) {
        const weld = seamWeld(Uint32Array.from({ length: n }, (_, i) => i), cut);
        carryDrape(cut, out, drapeOf(cut, data.indices, weld), weld);
      }
    }
    if (this.wearing && data.def.role === "garment" && src.kind === "proxy") this.fitHeadwear(runtime, data, out);
    if (this.wearing && data.def.role === "garment") this.wrapGlove(runtime, data, out);
    const inflate = data.def.inflate ?? 0;
    if (inflate <= 0 || data.def.role !== "garment") return out;
    let topo = INFLATE_TOPOLOGY.get(data);
    if (!topo) {
      const weld = seamWeld(Uint32Array.from({ length: n }, (_, i) => i), out);
      INFLATE_TOPOLOGY.set(data, (topo = { weld, neighbours: vertexNeighbours(n, Uint32Array.from(data.indices, (i) => (weld ? weld[i] : i))) }));
    }
    const push = smoothNormals(surfaceNormals(out, data.indices, n, topo.weld), topo.neighbours, n, topo.weld, Math.min(16, Math.round(inflate / 0.002)));
    for (let i = 0; i < n * 3; i++) out[i] += push[i] * inflate;
    return out;
  }

  /**
   * A glove (a garment that hides the base fingertips) takes the MetaHuman hand's shape: its points on the hand go
   * to a small height over the nearest skin of their own finger (handwrap.ts), blended out toward the cuff by how
   * much of each point is skinned to the hand.
   */
  private wrapGlove(runtime: ActorRuntime, data: MeshData, out: Float32Array): void {
    const map = this.wearing!.map;
    const parts = map.joints.map(handPart);
    const strongest = (joints: ArrayLike<number>, weights: ArrayLike<number>, v: number) => {
      let best = -1, w = 0;
      for (let k = 0; k < 4; k++) if (weights[v * 4 + k] > w) ((w = weights[v * 4 + k]), (best = joints[v * 4 + k]));
      return best;
    };
    // a glove hides most of the base vertices of the finger tips
    const hides = new Set(data.hidesBaseVertices ?? []);
    let tips = 0, hidden = 0;
    for (let v = 0; v < map.count; v++) {
      const j = strongest(map.skinJoints, map.skinWeights, v);
      if (j < 0 || !/^(thumb|index|middle|ring|pinky)_03_[lr]$/.test(map.joints[j])) continue;
      tips++;
      if (hides.has(v)) hidden++;
    }
    if (!tips || hidden < tips * 0.5) return;
    const src = data.def.source;
    const skin = src.kind === "proxy" ? proxySkin(runtime.proxies.get(src.proxy)!, map.skinJoints, map.skinWeights, map.joints) : { joints: map.skinJoints, weights: map.skinWeights };
    const n = data.map.length;
    const part = new Int16Array(n).fill(-1), amount = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const v = data.map[i];
      let best = -1, bw = 0, sum = 0;
      for (let k = 0; k < 4; k++) {
        const w = skin.weights[v * 4 + k], p = parts[skin.joints[v * 4 + k]];
        if (!(w > 0) || p < 0) continue;
        sum += w;
        if (w > bw) ((bw = w), (best = p));
      }
      part[i] = best;
      // all the way on the hand, fading out where the cuff leaves it
      amount[i] = THREE.MathUtils.smoothstep(sum, 0.35, 0.9);
    }
    const hand = this.handSkin();
    wrapHands(out, part, amount, hand, 0.0015);
    const wrists = (["l", "r"] as const).map((side) => {
      const h = this.jointRest.get(`hand_${side}`)!, a = this.jointRest.get(`lowerarm_${side}`)!;
      const d = h.clone().sub(a).normalize();
      return { at: [h.x, h.y, h.z] as [number, number, number], dir: [d.x, d.y, d.z] as [number, number, number] };
    });
    const weld = seamWeld(Uint32Array.from({ length: n }, (_, i) => i), out);
    this.gloves.set(data.def.name, gloveCovers(out, data.indices, weld, hand, wrists));
  }

  /**
   * Helmets, hats, hoods and masks keep their own shape: what of a garment hangs on the head is not bent point by
   * point onto the MetaHuman head (that crumpled a helmet's brim and folded a hood's opening over the face) but
   * carried over whole, by the one affine map that takes the pack's base head onto this head (least squares over the
   * head's base vertices), blended into the point-by-point fit where the garment leaves the head.
   */
  private fitHeadwear(runtime: ActorRuntime, data: MeshData, out: Float32Array): void {
    const map = this.wearing!.map;
    const src = data.def.source as { kind: "proxy"; proxy: string };
    const binding = runtime.proxies.get(src.proxy)!;
    const onHead = map.joints.map((j) => j === "head" || j.startsWith("FACIAL_"));
    const skin = proxySkin(binding, map.skinJoints, map.skinWeights, map.joints);
    const n = data.map.length;
    const amount = new Float32Array(n);
    let any = false;
    for (let i = 0; i < n; i++) {
      const v = data.map[i];
      let w = 0;
      for (let k = 0; k < 4; k++) if (onHead[skin.joints[v * 4 + k]]) w += skin.weights[v * 4 + k];
      amount[i] = THREE.MathUtils.smoothstep(w, 0.6, 0.95);
      any ||= amount[i] > 0;
    }
    if (!any) return;
    const A = this.headAffine(runtime, map);
    if (!A) return;
    const pack = fitProxy(binding, runtime.basePositions);
    for (let i = 0; i < n; i++) {
      const t = amount[i];
      if (!t) continue;
      const s = data.map[i] * 3, x = pack[s], y = pack[s + 1], z = pack[s + 2];
      for (let r = 0; r < 3; r++) {
        const fitted = A[r * 4] * x + A[r * 4 + 1] * y + A[r * 4 + 2] * z + A[r * 4 + 3];
        out[i * 3 + r] += (fitted - out[i * 3 + r]) * t;
      }
    }
    // A MetaHuman head is no affine copy of the base one: where it is larger (the skull, the ears), the headwear is
    // pushed out over its skin.
    for (const def of this.deformables) {
      if (def.part !== "face" || (def.mesh.material as THREE.Material).name !== "head") continue;
      const g = def.mesh.geometry;
      const local = g.getAttribute("position").array as Float32Array;
      const count = local.length / 3;
      const positions = new Float32Array(count * 3);
      const v = new THREE.Vector3();
      for (let i = 0; i < count; i++) v.fromArray(local, i * 3).applyMatrix4(def.toModel).toArray(positions, i * 3);
      const normals = surfaceNormals(positions, g.index!.array, count);
      pushOutside(out, amount, positions, normals, new Uint8Array(count).fill(1), 0.003);
    }
  }

  /** The joint the first point of a garment follows most (a rigid piece: all of it). */
  private hangsOn(runtime: ActorRuntime, data: MeshData): string {
    const map = this.wearing!.map;
    const skin = proxySkin(runtime.proxies.get((data.def.source as { proxy: string }).proxy)!, map.skinJoints, map.skinWeights, map.joints);
    let best = 0;
    for (let k = 1; k < 4; k++) if (skin.weights[k] > skin.weights[best]) best = k;
    return map.joints[skin.joints[best]];
  }

  /** The affine map (3 rows of 4) from the pack's base head to the base head as it lies on this MetaHuman now. */
  private headAffine(runtime: ActorRuntime, map: MakeHumanMap): Float64Array | null {
    return this.partAffine(runtime, map, (j) => j === "head" || j.startsWith("FACIAL_"));
  }

  /** As headAffine, for the skin that follows the joints `of` names. */
  private partAffine(runtime: ActorRuntime, map: MakeHumanMap, of: (joint: string) => boolean): Float64Array | null {
    const onHead = map.joints.map(of);
    const base = this.mappedBase(map);
    const P = runtime.basePositions;
    // the skin only (the base mesh's eyes, teeth and helpers are not on the MetaHuman's skin)
    const topo = this.topology(runtime);
    if (!topo) return null;
    const skin = new Uint8Array(map.count);
    for (const v of topo.triangles) skin[v] = 1;
    let pts: number[] = [];
    for (let v = 0; v < map.count; v++) {
      let w = 0;
      for (let k = 0; k < 4; k++) if (onHead[map.skinJoints[v * 4 + k]]) w += map.skinWeights[v * 4 + k];
      if (w >= 0.95 && skin[v]) pts.push(v);
    }
    const solve = (vs: number[]) => {
      const M = new Float64Array(16), B = new Float64Array(12);
      for (const v of vs) {
        const p = [P[v * 3], P[v * 3 + 1], P[v * 3 + 2], 1];
        for (let a = 0; a < 4; a++) {
          for (let b = 0; b < 4; b++) M[a * 4 + b] += p[a] * p[b];
          for (let r = 0; r < 3; r++) B[r * 4 + a] += p[a] * base[v * 3 + r];
        }
      }
      const inv = new THREE.Matrix4().fromArray(Array.from(M)).invert().toArray(); // M is symmetric: row or column order alike
      const A = new Float64Array(12);
      for (let r = 0; r < 3; r++) for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) A[r * 4 + a] += inv[a * 4 + b] * B[r * 4 + b];
      return A;
    };
    const error = (A: Float64Array, v: number) => {
      let d = 0;
      for (let r = 0; r < 3; r++) d += (A[r * 4] * P[v * 3] + A[r * 4 + 1] * P[v * 3 + 1] + A[r * 4 + 2] * P[v * 3 + 2] + A[r * 4 + 3] - base[v * 3 + r]) ** 2;
      return Math.sqrt(d);
    };
    // Least squares, twice more without the points it fits worst: a few base vertices lie nowhere near the head on
    // the MetaHuman (unmapped ones at the origin) and would tilt the whole fit.
    let A: Float64Array | null = null;
    for (let pass = 0; pass < 3; pass++) {
      if (pts.length < 12) return A;
      A = solve(pts);
      const errs = pts.map((v) => error(A!, v));
      const limit = Math.max(0.01, 3 * [...errs].sort((a, b) => a - b)[Math.floor(errs.length / 2)]);
      pts = pts.filter((_, i) => errs[i] <= limit);
    }
    return A;
  }

  /** Gloves worn (wrapGlove) and per body render vertex whether one covers it (the hand's skin under it is not drawn). */
  private readonly gloves = new Map<string, Uint8Array>();

  /** The hands' skin now (model space), for wrapGlove. */
  private handSkin(): HandSkin {
    const g = this.bodyMesh.geometry;
    const def = this.deformables.find((d) => d.mesh === this.bodyMesh)!;
    const pos = g.getAttribute("position") as THREE.BufferAttribute;
    const si = g.getAttribute("skinIndex"), sw = g.getAttribute("skinWeight");
    const names = this.bodyMesh.skeleton.bones.map((b) => handPart(b.name));
    const count = pos.count;
    const positions = new Float32Array(count * 3), part = new Int16Array(count).fill(-1);
    const v = new THREE.Vector3();
    for (let i = 0; i < count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(def.toModel).toArray(positions, i * 3);
      let best = -1, w = 0;
      for (let k = 0; k < 4; k++) if (sw.getComponent(i, k) > w) ((w = sw.getComponent(i, k)), (best = si.getComponent(i, k)));
      part[i] = best < 0 ? -1 : names[best];
    }
    // the whole body's triangles (this.bodyIndex: before any are hidden under garments)
    const normals = surfaceNormals(positions, this.bodyIndex ?? g.index!.array, count);
    return { positions, normals, part };
  }

  private garmentMesh(runtime: ActorRuntime, map: MakeHumanMap, data: MeshData, base: Float32Array): THREE.SkinnedMesh {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(this.garmentPositions(runtime, data, base), 3));
    g.setAttribute("uv", new THREE.BufferAttribute(data.uv, 2));
    g.setIndex(new THREE.BufferAttribute(data.indices, 1));
    // skin: the MetaHuman weights of the base vertices each vertex hangs from (with the pack's leg blending for skirts)
    const src = data.def.source;
    const skin = src.kind === "proxy" ? proxySkin(runtime.proxies.get(src.proxy)!, map.skinJoints, map.skinWeights, map.joints) : { joints: map.skinJoints, weights: map.skinWeights };
    // Every garment is skinned on the same skeleton (the map's joints, `anchors`): a skeleton of its own, sized by the
    // joints it uses, gave each garment its own shader (the bone array's length is part of it).
    const joints = new Uint16Array(data.map.length * 4), weights = new Float32Array(data.map.length * 4);
    for (let i = 0; i < data.map.length; i++) {
      const v = data.map[i];
      for (let k = 0; k < 4; k++) {
        const w = skin.weights[v * 4 + k];
        if (!(w > 0)) continue;
        joints[i * 4 + k] = skin.joints[v * 4 + k];
        weights[i * 4 + k] = w;
      }
    }
    g.setAttribute("skinIndex", new THREE.BufferAttribute(joints, 4));
    g.setAttribute("skinWeight", new THREE.BufferAttribute(weights, 4));
    // Loose garments: how far each vertex is held to the body (set when the shells bind; 0 = swings, pushed by the legs).
    if (src.kind === "proxy" && runtime.manifest.proxies.find((p) => p.name === src.proxy)?.legBlend) g.setAttribute("clothHeld", new THREE.BufferAttribute(new Float32Array(data.map.length), 1));
    g.computeVertexNormals();
    const mesh = new THREE.SkinnedMesh(g, this.garmentMaterial(runtime, data));
    mesh.name = `garment:${data.def.name}`;
    mesh.bind(this.anchors!, new THREE.Matrix4());
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return mesh;
  }

  private garmentMaterial(runtime: ActorRuntime, data: MeshData): THREE.Material {
    const def = data.def;
    const tex = (key: "color" | "normal" | "orm" | "glow", srgb: boolean) => {
      const file = def.textures?.[key];
      if (!file) return null;
      const url = runtime.url + file;
      const t = new THREE.TextureLoader().load(url, undefined, undefined, () => console.error(`Failed to load the texture ${url}`));
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      t.anisotropy = 4;
      return t;
    };
    const color = new THREE.Color(...(def.material.color ?? [0.8, 0.8, 0.8])); // pack colours of plain garments are linear
    const fabric = def.tags?.find((t) => t.startsWith("fabric:"))?.slice(7) ?? "smooth";
    const mean = def.textures?.color ? new THREE.Color().setRGB(...(def.material.color ?? [0.5, 0.5, 0.5]), THREE.SRGBColorSpace) : color;
    const meanLum = 0.2126 * mean.r + 0.7152 * mean.g + 0.0722 * mean.b;
    const kit = this.set.materials;
    if (def.material.kind === "glass") return kit.glass(color, def.material.roughness);
    const mat = kit.cloth(color, def.material.roughness ?? 0.7, fabric, garmentLayer(def), tex("color", true), tex("normal", false), meanLum);
    dressSurface(mat, tex("orm", false), tex("glow", true));
    if (def.tags?.includes("draped")) mat.polygonOffsetFactor = 0; // as ThreeActor.orderLayer: no slope bias on real folds
    const tint = this.tints.get(def.name);
    if (tint != null) tintCloth(mat, tint);
    // Skirt-skinned garments hang between the legs; leg capsules keep the legs from piercing them.
    const blended = def.source.kind === "proxy" && runtime.manifest.proxies.find((p) => p.name === (def.source as { proxy: string }).proxy)?.legBlend;
    return blended ? kit.colliders(mat, this.colliders, clothTent(def.tags)) : mat;
  }

  /** Leg capsules (thigh, calf) in model space; radius from the body's Thigh and Calf measurements. */
  private updateColliders(): void {
    if (!this.worn.size) return;
    this.object.updateMatrixWorld(true);
    const inv = this.object.matrixWorld.clone().invert();
    const pos = (name: string, out: THREE.Vector3) => {
      const b = this.bones.get(name);
      return b ? out.setFromMatrixPosition(b.matrixWorld).applyMatrix4(inv) : null;
    };
    pos("pelvis", this.colliders.uCenter.value);
    const a = new THREE.Vector3(), b = new THREE.Vector3();
    const legs: [string, string, string][] = [["thigh_l", "calf_l", "Thigh"], ["calf_l", "foot_l", "Calf"], ["thigh_r", "calf_r", "Thigh"], ["calf_r", "foot_r", "Calf"]];
    legs.slice(0, MAX_COLLIDERS).forEach(([bone, child, girth], i) => {
      const cap = this.colliders.uCapA.value[i];
      if (!pos(bone, a) || !pos(child, b)) return void (cap.w = 0);
      const bare = ((this.body[girth] ?? 50) / 100 / (2 * Math.PI)) * 0.95;
      const fit = this.legRadii.get(bone) ?? { skin: bare, standing: bare, raised: bare };
      const radius = poseLeg(a, b, bone.startsWith("thigh"), fit);
      cap.set(a.x, a.y, a.z, radius);
      this.colliders.uCapB.value[i].copy(b);
    });
  }

  /**
   * Capsule radius per leg bone, as ThreeActor's: how far the body surface sits from the bone (80th percentile of
   * the pack's base body as it lies on this MetaHuman, plus 12 mm). A thigh is no round tube round its bone: the
   * girth alone left the lap of a seated figure poking through robes.
   */
  private readonly legRadii = new Map<string, LegFit>();
  private measureLegs(): void {
    this.legRadii.clear();
    if (!this.wearing) return;
    const garments = [...this.worn.values()].sort((a, b) => garmentLayer(a.data.def) - garmentLayer(b.data.def));
    const first = garments.findIndex(g => g.mesh.geometry.hasAttribute("clothHeld"));
    if (first < 0) return;
    const inner = garments.slice(0, first);
    const { map } = this.wearing;
    const base = this.mappedBase(map);
    const a = new THREE.Vector3(), b = new THREE.Vector3(), p = new THREE.Vector3(), c = new THREE.Vector3();
    for (const [bone, child] of [["thigh_l", "calf_l"], ["calf_l", "foot_l"], ["thigh_r", "calf_r"], ["calf_r", "foot_r"]]) {
      const j = map.joints.indexOf(bone);
      const ra = this.jointRest.get(bone), rb = this.jointRest.get(child);
      if (j < 0 || !ra || !rb) continue;
      const seg = new THREE.Line3(a.copy(ra), b.copy(rb));
      const d: number[] = [];
      for (let v = 0; v < map.count; v++) {
        let w = 0;
        for (let k = 0; k < 4; k++) if (map.skinJoints[v * 4 + k] === j) w = map.skinWeights[v * 4 + k];
        if (w < 0.6) continue;
        p.set(base[v * 3], base[v * 3 + 1], base[v * 3 + 2]);
        d.push(p.distanceTo(seg.closestPointToPoint(p, true, c)));
      }
      d.sort((x, y) => x - y);
      if (d.length) {
        const skin = d[Math.floor(d.length * 0.8)] + 0.012;
        const layers = inner.map(({ mesh }) => ({ geometry: mesh.geometry, joint: mesh.skeleton.bones.indexOf(this.bones.get(bone)!) }));
        this.legRadii.set(bone, fitLeg(seg, skin, layers));
      }
    }
  }

  /** Refits the worn garments to the body as it is now (after a shape change). */
  private fitWorn(): void {
    if (!this.wearing || !this.worn.size) return;
    const base = this.mappedBase(this.wearing.map);
    for (const { data, mesh } of this.worn.values()) {
      const attr = mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
      const fitted = this.garmentPositions(this.wearing.runtime, data, base);
      (attr.array as Float32Array).set(fitted);
      this.shellRest.set(data.def.name, fitted);
      attr.needsUpdate = true;
      mesh.geometry.computeVertexNormals();
      mesh.geometry.computeBoundingSphere();
    }
    this.measureLegs();
    this.shellBound = null;
  }

  /** Hair cards follow the face: each card vertex moves with its neutral face vertex (_mhgeo). */
  private shapeCards(cards: Card[]): void {
    const W = this.shapeWeights;
    const F = this.faceField;
    const d = new Float64Array(3);
    const v = new THREE.Vector3();
    for (const c of cards) {
      const pos = c.mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
      const arr = pos.array as Float32Array;
      for (let i = 0; i < c.geo.length; i++) {
        d[0] = d[1] = d[2] = 0;
        if (W.length) this.set.addDelta("face", W, c.geo[i], d);
        if (F) addField(F, c.geo[i], d);
        v.set(d[0], d[1], d[2]).applyMatrix3(c.toLocal);
        arr[i * 3] = c.rest[i * 3] + v.x;
        arr[i * 3 + 1] = c.rest[i * 3 + 1] + v.y;
        arr[i * 3 + 2] = c.rest[i * 3 + 2] + v.z;
      }
      // a race's head scale and proportions: the cards move with the head joint
      const map = this.raceMap;
      const head = map?.index.get("head");
      if (map && head !== undefined) {
        const inv = c.model.clone().invert();
        const p = [0, 0, 0];
        const fe = this.raceFaceEdit;
        for (let i = 0; i < c.rest.length / 3; i++) {
          v.fromArray(arr, i * 3).applyMatrix4(c.model);
          p[0] = v.x; p[1] = v.y; p[2] = v.z;
          // brows and beards ride on the face's regions (card point = its face vertex). Ear tips are left out:
          // hair lying over an ear would be dragged into a long spike; the tip pokes through the hair instead.
          if (fe && c.geo.length) {
            const g = c.geo[i];
            for (const r of fe.regions) regionEdit(p, r.mask[g], r.frames, r.edit);
          }
          map.point(p[0], p[1], p[2], [head], [1], p);
          v.set(p[0], p[1], p[2]).applyMatrix4(inv).toArray(arr, i * 3);
        }
      }
      pos.needsUpdate = true;
      c.mesh.geometry.computeBoundingSphere();
    }
  }

  /** Model-space matrix of a bone's non-bone parent (static: the glTF nodes above the root joint). */
  private parentModel(b: THREE.Object3D): THREE.Matrix4 {
    const m = new THREE.Matrix4();
    const chain: THREE.Object3D[] = [];
    for (let p = b.parent; p && p !== this.object; p = p.parent) chain.unshift(p);
    for (const p of chain) {
      p.updateMatrix();
      m.multiply(p.matrix);
    }
    return m;
  }

  /** Sets every bone to the (new) rest pose and recomputes the inverse binds. */
  private rebind(): void {
    this.rebindBones();
    this.holds.refit();
  }

  private rebindBones(): void {
    const saved = new Map<THREE.Bone, [THREE.Vector3, THREE.Quaternion]>();
    for (const b of this.bones.values()) {
      saved.set(b, [b.position.clone(), b.quaternion.clone()]);
      const r = this.restLocal.get(b)!;
      b.position.copy(r.p);
      b.quaternion.copy(r.q);
      b.scale.copy(r.s);
    }
    this.object.updateMatrixWorld(true);
    this.restWorld.copy(this.object.matrixWorld);
    for (const s of this.skeletons) s.calculateInverses();
    this.object.traverse((o) => {
      const m = o as THREE.SkinnedMesh;
      if (m.isSkinnedMesh) m.bind(m.skeleton, m.matrixWorld);
    });
    for (const [b, [p, q]] of saved) {
      // the pelvis keeps its animated place while a clip plays (update() sets it); at rest it takes the new rest
      // place, else longer legs would reach below the floor
      if (b.name !== "pelvis" || !this.retargeter) b.position.copy(this.restLocal.get(b)!.p);
      else b.position.copy(p);
      b.quaternion.copy(q);
    }
  }

  // ------------------------------------------------------------------ games that pose the bones themselves
  /**
   * The body's skeleton: every joint clips and a game pose (the FACIAL_* joints of the face ride on `head`). Its
   * `boneInverses` are the bind pose in world space as it was at the last shape change (see `restMatrix` for the
   * rest pose in model space).
   */
  get skeleton(): THREE.Skeleton {
    return this.bodyMesh.skeleton;
  }

  /** A joint's rest pose in model space (relative to `object`, after body controls and race), or undefined. */
  restMatrix(name: string): THREE.Matrix4 | undefined {
    const b = this.bones.get(name);
    return b && this.restModel.get(b);
  }

  /**
   * The fitted skeleton clips are retargeted onto (Actors' convention; fingers and toes are named `own:<bone>` unless
   * `setClipFingers`). A new one after every shape change. Retarget with `METAHUMAN_RETARGET`.
   */
  get fittedSkeleton(): FittedSkeleton {
    return this.fitted;
  }

  /** The skinned meshes drawn now: body, face (head, eyes, teeth, lashes), hair cards, outfit, parts and worn garments. */
  get meshes(): THREE.SkinnedMesh[] {
    const out: THREE.SkinnedMesh[] = [];
    this.object.traverse((o) => {
      if ((o as THREE.SkinnedMesh).isSkinnedMesh) out.push(o as THREE.SkinnedMesh);
    });
    return out;
  }

  /**
   * Call after posing the bones without `play` (a game's own animation, ragdolls, IK): held weapons, the leg
   * capsules of skirts and the garment shells follow the pose, as `update` does for a clip.
   */
  posed(): void {
    this.holds.update();
    this.updateColliders();
    this.updateShells();
  }

  private readonly tints = new Map<string, THREE.ColorRepresentation | null>();

  /**
   * Recolours a worn Actors garment (sRGB hex or THREE.Color), keeping its texture's shading pattern, as
   * `ThreeActor.setGarmentColor` does; null restores its own colours. Also applies to garments worn later.
   */
  setGarmentColor(name: string, color: THREE.ColorRepresentation | null): void {
    this.tints.set(name, color);
    const mat = this.worn.get(name)?.mesh.material as THREE.Material | undefined;
    if (mat) tintCloth(mat, color);
  }

  // ------------------------------------------------------------------ animation
  /** Fitted skeleton (Actors' convention: model space, +Y along each bone) for the retargeter. */
  private buildFitted(): void {
    const bones = [...this.bones.values()].filter((b) => !b.name.startsWith("FACIAL_"));
    const idx = new Map(bones.map((b, i) => [b, i]));
    const heads: Vec3[] = bones.map((b) => this.jointRest.get(b.name)!.toArray() as Vec3);
    const childOf = (b: THREE.Bone): THREE.Bone | undefined => {
      const pref = TAIL_CHILD[b.name];
      const kids = b.children.filter((c) => (c as THREE.Bone).isBone && idx.has(c as THREE.Bone)) as THREE.Bone[];
      return (pref && kids.find((k) => k.name === pref)) || kids.find((k) => !/twist|corrective|_pec|latissimus|bicep|tricep/i.test(k.name)) || kids[0];
    };
    const tails: Vec3[] = bones.map((b, i) => {
      const c = childOf(b);
      if (c) return heads[idx.get(c)!];
      const p = b.parent as THREE.Bone;
      const ph = p && idx.has(p) ? heads[idx.get(p)!] : [heads[i][0], heads[i][1] - 0.05, heads[i][2]];
      const dir = [heads[i][0] - ph[0], heads[i][1] - ph[1], heads[i][2] - ph[2]];
      const l = Math.hypot(...dir) || 1;
      return [heads[i][0] + (dir[0] / l) * 0.05, heads[i][1] + (dir[1] / l) * 0.05, heads[i][2] + (dir[2] / l) * 0.05] as Vec3;
    });
    const worldQ: Quat[] = bones.map((_, i) => {
      const dir = [tails[i][0] - heads[i][0], tails[i][1] - heads[i][1], tails[i][2] - heads[i][2]];
      const l = Math.hypot(...dir);
      return l > 1e-6 ? quatFromTo(Y, [dir[0] / l, dir[1] / l, dir[2] / l]) : [0, 0, 0, 1];
    });
    const parents = Int32Array.from(bones.map((b) => (idx.has(b.parent as THREE.Bone) ? idx.get(b.parent as THREE.Bone)! : -1)));
    const conj = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];
    const localRotations = bones.map((_, i) => (parents[i] < 0 ? worldQ[i] : qmul(conj(worldQ[parents[i]]), worldQ[i])));
    const localPositions = bones.map((_, i) => {
      const p = parents[i];
      if (p < 0) return heads[i];
      const d: Vec3 = [heads[i][0] - heads[p][0], heads[i][1] - heads[p][1], heads[i][2] - heads[p][2]];
      return qrot(conj(worldQ[p]), d);
    });
    this.fitted = {
      // Fingers and toes are left out of retargeting (renamed, so no clip track reaches them): the Actors clips'
      // finger curls are made for MakeHuman hands and clench MetaHuman's into claws, and toe tracks splay the
      // toes. They keep the MetaHuman bind pose: open, relaxed hands and straight toes.
      names: bones.map((b) => (OWN_POSE.test(b.name) && !(this.clipFingers && FINGER.test(b.name)) ? `own:${b.name}` : b.name)),
      parents,
      heads,
      tails,
      worldRotations: worldQ.map(mat3FromQuat),
      localPositions,
      localRotations,
    };
    this.fittedBones = bones;
    this.fittedWorld = worldQ;
    if (this.clip) this.retargeter = new Retargeter(this.fitted, this.clip, METAHUMAN_RETARGET);
  }
  private fittedWorld: Quat[] = [];

  private clipFingers = false;

  /**
   * Whether clips move the fingers (default off: the hands keep MetaHuman's relaxed bind pose, because the human
   * pack's clips curl MetaHuman fingers into claws). Turn it on for clips captured with real hands, such as
   * Mixamo's, so a hand closes around a sword grip or a bow. Toes always keep the bind pose.
   */
  setClipFingers(on: boolean): void {
    if (on === this.clipFingers) return;
    this.clipFingers = on;
    if (!on)
      for (const b of this.bones.values()) {
        const r = this.restLocal.get(b);
        if (r && FINGER.test(b.name)) b.quaternion.copy(r.q);
      }
    this.buildFitted();
  }

  /**
   * Puts a weapon or tool in a hand: `object` (its own space in metres) is held at grip mark `mark`, the
   * fingers close around the handle by its thickness, and `options.second` brings the other hand to a
   * second grip by IK every frame (two-handers, staffs, bows). See docs/using-actors.md, "Weapons in the hand".
   */
  hold(object: THREE.Object3D, mark: GripMark, options?: HoldOptions): void {
    this.holds.hold(object, mark, options);
    this.holds.update();
  }

  /** Lets go of what a hand holds and returns it (not disposed). */
  release(hand: Side = "r"): THREE.Object3D | undefined {
    return this.holds.release(hand);
  }

  /** Plays a retargetable Actors clip (`ActorRuntime.loadClip`). */
  play(clip: Clip): void {
    this.clip = clip;
    this.time = 0;
    this.retargeter = new Retargeter(this.fitted, clip, METAHUMAN_RETARGET);
  }

  stop(): void {
    this.clip = undefined;
    this.retargeter = undefined;
    for (const b of this.bones.values()) {
      const r = this.restLocal.get(b)!;
      b.position.copy(r.p);
      b.quaternion.copy(r.q);
    }
  }

  update(dt: number): void {
    const rt = this.retargeter;
    if (!rt) {
      this.holds.update();
      return;
    }
    this.time += dt;
    const n = this.fitted.names.length;
    if (this.pose.rotations.length !== n * 4) Object.assign(this.pose, createPose(n));
    rt.sampleInto(this.time, this.pose);
    const R = this.pose.rotations;
    const W: Quat[] = new Array(n);
    const P = this.fitted.parents;
    const modelQ = new Array<THREE.Quaternion>(n);
    const tmp = new THREE.Quaternion();
    for (let i = 0; i < n; i++) {
      const r: Quat = [R[i * 4], R[i * 4 + 1], R[i * 4 + 2], R[i * 4 + 3]];
      W[i] = P[i] < 0 ? r : qmul(W[P[i]], r);
      // Change since bind in model space, applied to the three bone's own bind orientation.
      const B = this.fittedWorld[i];
      const D = qmul(W[i], [-B[0], -B[1], -B[2], B[3]]);
      const bone = this.fittedBones[i];
      const rest = this.restModel.get(bone)!;
      const restQ = tmp.setFromRotationMatrix(rest);
      modelQ[i] = new THREE.Quaternion(D[0], D[1], D[2], D[3]).multiply(restQ);
      const parentQ = P[i] >= 0 ? modelQ[P[i]] : new THREE.Quaternion().setFromRotationMatrix(this.parentModel(bone));
      bone.quaternion.copy(parentQ.clone().invert().multiply(modelQ[i]));
    }
    // Root motion bone (pelvis): model position from the pose, into its parent's frame.
    const ri = this.pose.rootIndex;
    const pi = P[ri];
    const rp: Vec3 = [this.pose.root[0], this.pose.root[1], this.pose.root[2]];
    const model = pi < 0 ? rp : add(this.fitted.heads[pi], qrot(W[pi], rp));
    const bone = this.fittedBones[ri];
    const parentM = pi >= 0 ? this.poseModel(pi, modelQ) : this.parentModel(bone);
    bone.position.copy(new THREE.Vector3(...model).applyMatrix4(parentM.clone().invert()));
    this.holds.update();
    this.updateColliders();
    this.updateShells();
  }

  /** Model matrix of fitted bone i in the current pose (rotation from modelQ, position from the chain). */
  private poseModel(i: number, modelQ: THREE.Quaternion[]): THREE.Matrix4 {
    const bone = this.fittedBones[i];
    this.object.updateMatrixWorld(true);
    const inv = this.object.matrixWorld.clone().invert();
    void modelQ;
    return inv.multiply(bone.matrixWorld);
  }

  dispose(): void {
    this.holds.release("r");
    this.holds.release("l");
    this.object.removeFromParent();
    this.object.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.geometry.dispose();
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
        for (const v of Object.values(mat)) if (v instanceof THREE.Texture) v.dispose();
        mat.dispose();
      }
    });
  }
}

/**
 * Retargeting options: feet take only the clip's change since its rest pose, not its rest direction. Both rigs
 * stand flat-footed at rest, but MetaHuman's ankle-to-ball bone slopes differently from the Actors foot bone, so
 * turning it onto the clip's direction pitched the toes into the floor.
 */
export const METAHUMAN_RETARGET: RetargetOptions = { inPlace: "drift", align: (b) => LIMB_BONES.test(b) && !/^foot_[lr]$/.test(b) };

/** MetaHuman finger and toe bones: not driven by Actors clips. */
const OWN_POSE = /^(thumb|index|middle|ring|pinky)_(metacarpal|0[1-3])_[lr]$|^(bigtoe|indextoe|middletoe|ringtoe|littletoe)_0[1-3]_[lr]$|^ball_[lr]$/;

/** MetaHuman finger bones (the part of OWN_POSE that `setClipFingers` hands to the clips). */
const FINGER = /^(thumb|index|middle|ring|pinky)_(metacarpal|0[1-3])_[lr]$/;

/** Preferred child that a bone points at (the retargeter aligns limb bones by this direction). */
const TAIL_CHILD: Record<string, string> = {
  pelvis: "spine_01", spine_01: "spine_02", spine_02: "spine_03", spine_03: "spine_04", spine_04: "spine_05", spine_05: "neck_01",
  neck_01: "neck_02", neck_02: "head",
  ...Object.fromEntries(["l", "r"].flatMap((s) => [
    [`clavicle_${s}`, `upperarm_${s}`], [`upperarm_${s}`, `lowerarm_${s}`], [`lowerarm_${s}`, `hand_${s}`], [`hand_${s}`, `middle_metacarpal_${s}`],
    [`thigh_${s}`, `calf_${s}`], [`calf_${s}`, `foot_${s}`], [`foot_${s}`, `ball_${s}`],
    ...["index", "middle", "ring", "pinky", "thumb"].flatMap((f) => [[`${f}_01_${s}`, `${f}_02_${s}`], [`${f}_02_${s}`, `${f}_03_${s}`]]),
  ])),
};

function addField(F: Float32Array, index: number, out: Float64Array): void {
  out[0] += F[index * 3];
  out[1] += F[index * 3 + 1];
  out[2] += F[index * 3 + 2];
}

/** Interleaved attributes -> plain ones (the shape code writes positions and normals in place). */
function plainAttributes(g: THREE.BufferGeometry): void {
  for (const [name, a] of Object.entries(g.attributes)) {
    if ((a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute) g.setAttribute(name, (a as THREE.InterleavedBufferAttribute).clone());
  }
}

function findSkinned(o: THREE.Object3D): THREE.SkinnedMesh {
  let out: THREE.SkinnedMesh | undefined;
  o.traverse((x) => { if (!out && (x as THREE.SkinnedMesh).isSkinnedMesh) out = x as THREE.SkinnedMesh; });
  if (!out) throw new Error("no skinned mesh");
  return out;
}

/** Per drawn mesh: rest data, the neutral-topology index and the model->local delta transform. */
function deformablesOf(m: THREE.SkinnedMesh, part: "body" | "face", inv: THREE.Matrix4): Deformable[] {
  const g = m.geometry;
  const geoAttr = g.getAttribute("_mhgeo");
  if (!geoAttr) return [];
  // Model position of a rest vertex: (object⁻¹ · bone0 · boneInverse0 · bindMatrix) · v.
  const L = inv.clone().multiply(m.skeleton.bones[0].matrixWorld).multiply(m.skeleton.boneInverses[0]).multiply(m.bindMatrix);
  const toLocal = new THREE.Matrix3().setFromMatrix4(L).invert();
  const pos = g.getAttribute("position").array as Float32Array;
  const def: Deformable = {
    mesh: m,
    part,
    rest: pos.slice(),
    restNormal: (g.getAttribute("normal").array as Float32Array).slice(),
    baseFaceNormal: new Float32Array(pos.length),
    geo: Uint16Array.from(geoAttr.array as ArrayLike<number>),
    toLocal,
    toModel: L,
    weld: weldMap(pos),
  };
  def.baseFaceNormal = weldedNormals(g.index!.array, pos, def.weld);
  return [def];
}

function weldMap(pos: Float32Array): Uint32Array {
  const n = pos.length / 3, out = new Uint32Array(n), seen = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const k = `${Math.round(pos[i * 3] * 1e5)},${Math.round(pos[i * 3 + 1] * 1e5)},${Math.round(pos[i * 3 + 2] * 1e5)}`;
    const j = seen.get(k);
    if (j === undefined) { seen.set(k, i); out[i] = i; } else out[i] = j;
  }
  return out;
}

function weldedNormals(index: ArrayLike<number>, pos: Float32Array, weld: Uint32Array): Float32Array {
  const n = new Float32Array(pos.length);
  for (let t = 0; t < index.length; t += 3) {
    const a = weld[index[t]], b = weld[index[t + 1]], c = weld[index[t + 2]];
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const ux = pos[b * 3] - ax, uy = pos[b * 3 + 1] - ay, uz = pos[b * 3 + 2] - az;
    const vx = pos[c * 3] - ax, vy = pos[c * 3 + 1] - ay, vz = pos[c * 3 + 2] - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const k of [a, b, c]) { n[k * 3] += nx; n[k * 3 + 1] += ny; n[k * 3 + 2] += nz; }
  }
  for (let i = 0; i < weld.length; i++) if (weld[i] !== i) { const j = weld[i]; n[i * 3] = n[j * 3]; n[i * 3 + 1] = n[j * 3 + 1]; n[i * 3 + 2] = n[j * 3 + 2]; }
  for (let i = 0; i < n.length; i += 3) { const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1; n[i] /= l; n[i + 1] /= l; n[i + 2] /= l; }
  return n;
}

/**
 * The least roughness skin shows. MetaHuman's roughness maps make lips and lower eyelids very glossy and are black
 * (a mirror) on the body's hands and feet; the viewer floors it in the skin shader, the game export in the map
 * (`exportMetaHumanForGame`), so engines without the skin shader see the same skin.
 */
export const SKIN_MIN_ROUGHNESS = 0.45;

/** Authored normals plus the change of the welded normals since the rest shape (keeps hard edges and baked detail). */
/**
 * Skin (head and body): MetaHuman's roughness map makes lips and the lower eyelids very glossy, which UE's dual-lobe
 * skin softens but one lobe shows as wet lips and tear streaks, so roughness is floored at 0.45. The head also takes
 * the scalp colour under hair cards (MetaHuman.updateScalp: attribute hairCover, uniform in userData.scalp).
 */
/** The vertex attributes the skin shaders read (both kits): pattern position, and on the head hair cover and mouth. */
function skinGeometry(head: boolean, g: THREE.BufferGeometry): void {
  if (head) {
    if (!g.getAttribute("hairCover")) g.setAttribute("hairCover", new THREE.BufferAttribute(new Float32Array(g.getAttribute("position").count), 1));
  }
  // xyz the pattern's bind-pose position, w the mouth region (head only): one buffer, as WebGPU allows 8 per draw
  if (!g.getAttribute("patternPos")) g.setAttribute("patternPos", new THREE.BufferAttribute(new Float32Array(g.getAttribute("position").count * 4), 4));
}

function skinShader(mat: THREE.MeshStandardMaterial, pattern: SkinPatternUniforms): void {
  const head = mat.name === "head";
  const scalp = { value: new THREE.Color() };
  if (head) mat.userData.scalp = scalp;
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, pattern);
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nattribute vec4 patternPos;\nvarying vec3 vBind;" + (head ? "\nattribute float hairCover;\nvarying float vHairCover;\nvarying float vMouth;" : ""))
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvBind = patternPos.xyz;" + (head ? "\nvHairCover = hairCover;\nvMouth = patternPos.w;" : ""));
    // Fantasy skin pattern (racepatterns.ts) on the colour; lips (redder than the neck, in the mouth region) stay bare.
    const lips = head
      ? "vMouth * smoothstep( 1.1, 1.3, ( diffuseColor.r / max( diffuseColor.g, 1e-4 ) ) / max( uSkinRef.x / max( uSkinRef.y, 1e-4 ), 1e-4 ) )"
      : "0.0";
    sh.fragmentShader = sh.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nuniform vec4 uPattern;\nuniform vec3 uAccent;\nuniform vec4 uBind;\nuniform vec3 uSkinRef;\nvarying vec3 vBind;\n" +
          (head ? "uniform vec3 scalpColour;\nvarying float vHairCover;\nvarying float vMouth;\n" : "") +
          GLSL_NOISE +
          GLSL_PATTERN,
      )
      .replace(
        "#include <map_fragment>",
        `#include <map_fragment>\nif ( uPattern.x > 0.5 ) diffuseColor.rgb = skinPattern( diffuseColor.rgb, ${lips}, 0.0 );` +
          (head ? "\ndiffuseColor.rgb = mix( diffuseColor.rgb, scalpColour, 0.85 * vHairCover );" : ""),
      )
      .replace("#include <roughnessmap_fragment>", `#include <roughnessmap_fragment>\nroughnessFactor = max( roughnessFactor, ${SKIN_MIN_ROUGHNESS.toFixed(3)} );\nif ( sp_rough >= 0.0 ) roughnessFactor = sp_rough;`)
      .replace("#include <normal_fragment_maps>", "#include <normal_fragment_maps>\nif ( sp_height != 0.0 ) normal = h_bumpNormal( -vViewPosition, normal, sp_height, gl_FrontFacing ? 1.0 : -1.0 );")
      .replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\ntotalEmissiveRadiance += sp_emit;");
    if (head) sh.uniforms.scalpColour = scalp;
  };
  mat.customProgramCacheKey = () => (head ? "metahuman-head" : "metahuman-skin");
}

/** The shaped body for the part builders (`@actors/human` PartsBody): see MetaHuman.partsBody. */
export interface MetaHumanPartsBody {
  positions: Float32Array;
  normals: Float32Array;
  triangles: Uint32Array;
  joints: Uint16Array;
  weights: Float32Array;
  uvs: Float32Array;
  isBody: Uint8Array;
  skeleton: { names: string[]; heads: Vec3[] };
  eyes: [Vec3, Vec3];
  earMid: Vec3;
  mouth: Vec3;
}

/** Uniforms of the skin pattern, shared by a character's head and body (racepatterns.ts GLSL_PATTERN). */
export interface SkinPatternUniforms {
  [name: string]: THREE.IUniform;
  /** x pattern id, y strength, z seed, w glow */
  uPattern: { value: THREE.Vector4 };
  /** the pattern's colour (linear) */
  uAccent: { value: THREE.Color };
  /** x ground offset, y body scale (1 = 1.7 m), z/w head joint height and depth (pattern space) */
  uBind: { value: THREE.Vector4 };
  /** the face's colour at the neck (linear), to tell lips by their redness */
  uSkinRef: { value: THREE.Vector3 };
}

/** Averages a per-vertex value with its mesh neighbours `times` times (welded seams count as one vertex). */
function smoothOver(g: THREE.BufferGeometry, val: Float32Array, weld: Uint32Array, times: number): void {
  const index = g.index?.array;
  if (!index) return;
  const n = val.length;
  for (let t = 0; t < times; t++) {
    const sum = new Float32Array(n), cnt = new Float32Array(n);
    for (let i = 0; i < index.length; i += 3) {
      const a = weld[index[i]], b = weld[index[i + 1]], c = weld[index[i + 2]];
      const m = (val[a] + val[b] + val[c]) / 3;
      sum[a] += m; sum[b] += m; sum[c] += m;
      cnt[a]++; cnt[b]++; cnt[c]++;
    }
    for (let i = 0; i < n; i++) {
      const r = weld[i];
      val[i] = cnt[r] ? sum[r] / cnt[r] : val[r];
    }
  }
}

function reNormal(def: Deformable): void {
  const g = def.mesh.geometry;
  const pos = g.getAttribute("position").array as Float32Array;
  const now = weldedNormals(g.index!.array, pos, def.weld);
  const nAttr = g.getAttribute("normal") as THREE.BufferAttribute;
  const out = nAttr.array as Float32Array;
  for (let i = 0; i < out.length; i += 3) {
    const x = def.restNormal[i] + now[i] - def.baseFaceNormal[i], y = def.restNormal[i + 1] + now[i + 1] - def.baseFaceNormal[i + 1], z = def.restNormal[i + 2] + now[i + 2] - def.baseFaceNormal[i + 2];
    const l = Math.hypot(x, y, z) || 1;
    out[i] = x / l; out[i + 1] = y / l; out[i + 2] = z / l;
  }
  nAttr.needsUpdate = true;
}

/** Linear albedo of a hair card from MetaHuman's melanin model (UE's absorption coefficients for eumelanin/pheomelanin). */
export function hairAlbedo(melanin: number, redness: number): [number, number, number] {
  const h = { melanin, redness };
  const mel = -Math.log(Math.max(1 - Math.min(Math.max(h.melanin, 0), 1), 1e-4));
  const eu = mel * (1 - h.redness), ph = mel * h.redness;
  const absorb = [eu * 0.506 + ph * 0.343, eu * 0.841 + ph * 0.733, eu * 1.653 + ph * 1.924];
  // Linear albedo after the light's way through the fibre (in and out, plus some scattering between
  // fibres: ~2.5 fibre widths). Light hair is translucent, so light crosses several fibres before it
  // leaves (the fibre's colour cubed) and keeps its colour; dark hair is lit at its surface, desaturated
  // 40% for the white specular a card can't show. Melanin 0.9 reads dark brown, 0.5 mid brown, 0.1 platinum.
  const fibre = absorb.map((a) => Math.exp(-a * 2.5));
  const lumaOf = (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const w = lumaOf(fibre);
  const lit = fibre.map((c) => (1 - w) * c + w * c ** 3);
  const luma = lumaOf(lit);
  // Soft knee d / (1 + 0.8d) so pale hair stays below paper white; floor 0.03: even jet-black hair keeps
  // some albedo (and greys among it must not stand out as white on void).
  return lit.map((c) => {
    const d = c + (luma - c) * 0.4 * (1 - w);
    return Math.max(0.03, d / (1 + 0.8 * d));
  }) as [number, number, number];
}

/**
 * Hair that has a colour (sRGB "#rrggbb", e.g. a people's palette): the melanin and redness of MetaHuman's model
 * that come closest; a colour no melanin makes (green leaves, violet, blue-silver) becomes a dye.
 */
export function hairFromColour(hex: string): Pick<MetaHumanHair, "melanin" | "redness" | "dye"> {
  const want = srgbHexToLinear(hex);
  const log = (c: number[]) => c.map((x) => Math.log(Math.max(x, 0.005)));
  const lw = log(want);
  // hue (red and blue over green, in stops) counts fully, brightness a quarter: the palettes' darks are darker
  // than any card albedo, and a dark brown must stay a brown, not become a dye
  let best = { melanin: 0.5, redness: 0.2, err: Infinity, hue: Infinity };
  for (let i = 0; i <= 50; i++) {
    for (let j = 0; j <= 30; j++) {
      const melanin = (i / 50) * 0.99, redness = j / 30;
      const l = log(hairAlbedo(melanin, redness));
      const hue = (l[0] - l[1] - (lw[0] - lw[1])) ** 2 + (l[2] - l[1] - (lw[2] - lw[1])) ** 2;
      const err = hue + 0.25 * (l[1] - lw[1]) ** 2;
      if (err < best.err) best = { melanin, redness, err, hue };
    }
  }
  // a hue no melanin makes (green leaves, violet, blue-silver): a dye
  return best.hue > 0.3 ? { melanin: best.melanin, redness: best.redness, dye: hex } : { melanin: best.melanin, redness: best.redness };
}

/**
 * Grows the texels with alpha > 0 (RGBA bytes, W × H) over their neighbours with alpha 0 by `passes` texels (the
 * mean of the grown neighbours), then makes every texel opaque.
 */
export function growSeams(px: Uint8Array, W: number, H: number, passes: number): void {
  const done = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) done[i] = px[i * 4 + 3] > 0 ? 1 : 0;
  for (let pass = 0; pass < passes; pass++) {
    const next = done.slice();
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (done[i]) continue;
        let r = 0, g = 0, b = 0, n = 0;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const j = yy * W + xx;
          if (!done[j]) continue;
          r += px[j * 4];
          g += px[j * 4 + 1];
          b += px[j * 4 + 2];
          n++;
        }
        if (!n) continue;
        px[i * 4] = r / n;
        px[i * 4 + 1] = g / n;
        px[i * 4 + 2] = b / n;
        next[i] = 1;
      }
    done.set(next);
  }
  for (let i = 0; i < W * H; i++) px[i * 4 + 3] = 255;
}

/**
 * Fills the texels marked in `hole` (RGBA bytes, W × H, alpha kept) from the others: push-pull, so each hole gets
 * the colours around it, smoothly blended over its size.
 */
export function fillHoles(px: Uint8Array, hole: Uint8Array, W: number, H: number): void {
  const levels: { w: number; h: number; c: Float32Array; a: Uint8Array }[] = [];
  let w = W, h = H;
  let c = new Float32Array(W * H * 3), a = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) {
    if (hole[i]) continue;
    c[i * 3] = px[i * 4];
    c[i * 3 + 1] = px[i * 4 + 1];
    c[i * 3 + 2] = px[i * 4 + 2];
    a[i] = 1;
  }
  levels.push({ w, h, c, a });
  while (w > 1 || h > 1) {
    const nw = Math.max(1, Math.ceil(w / 2)), nh = Math.max(1, Math.ceil(h / 2));
    const nc = new Float32Array(nw * nh * 3), na = new Uint8Array(nw * nh), n = new Float32Array(nw * nh);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (!a[i]) continue;
        const j = (y >> 1) * nw + (x >> 1);
        nc[j * 3] += c[i * 3];
        nc[j * 3 + 1] += c[i * 3 + 1];
        nc[j * 3 + 2] += c[i * 3 + 2];
        n[j]++;
      }
    for (let j = 0; j < nw * nh; j++)
      if (n[j]) {
        nc[j * 3] /= n[j];
        nc[j * 3 + 1] /= n[j];
        nc[j * 3 + 2] /= n[j];
        na[j] = 1;
      }
    w = nw;
    h = nh;
    c = nc;
    a = na;
    levels.push({ w, h, c, a });
  }
  for (let k = levels.length - 2; k >= 0; k--) {
    const L = levels[k], U = levels[k + 1];
    for (let y = 0; y < L.h; y++)
      for (let x = 0; x < L.w; x++) {
        const i = y * L.w + x;
        if (L.a[i]) continue;
        // bilinear in the coarser level (filled already)
        const fx = Math.min(U.w - 1, Math.max(0, (x + 0.5) / 2 - 0.5)), fy = Math.min(U.h - 1, Math.max(0, (y + 0.5) / 2 - 0.5));
        const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(U.w - 1, x0 + 1), y1 = Math.min(U.h - 1, y0 + 1);
        const tx = fx - x0, ty = fy - y0;
        for (let ch = 0; ch < 3; ch++) {
          const top = U.c[(y0 * U.w + x0) * 3 + ch] * (1 - tx) + U.c[(y0 * U.w + x1) * 3 + ch] * tx;
          const bottom = U.c[(y1 * U.w + x0) * 3 + ch] * (1 - tx) + U.c[(y1 * U.w + x1) * 3 + ch] * tx;
          L.c[i * 3 + ch] = top * (1 - ty) + bottom * ty;
        }
        L.a[i] = 1;
      }
  }
  const top = levels[0].c;
  for (let i = 0; i < W * H; i++) {
    if (!hole[i]) continue;
    px[i * 4] = top[i * 3];
    px[i * 4 + 1] = top[i * 3 + 1];
    px[i * 4 + 2] = top[i * 3 + 2];
  }
}

/**
 * Hair cards: coverage in the texture's alpha, colour from MetaHuman's melanin model (or a dye), per-strand
 * variation and grey strands from the atlas' seed channel (stored in red): seed strictly below `white`, since texels
 * with seed 0 lie along the strands' edges (with white 0 they turned grey and showed as light flecks).
 */
function hairMaterial(src: THREE.MeshStandardMaterial, hair: MetaHumanHair | undefined, alphaTest: number): THREE.MeshStandardMaterial {
  const h = hair ?? { melanin: 0.5, redness: 0.2, white: 0, roughness: 0.4, groom: "" };
  const colour = new THREE.Color(...(h.dye ? srgbHexToLinear(h.dye) : hairAlbedo(h.melanin, h.redness)));
  const mat = new THREE.MeshStandardMaterial({
    name: src.name,
    color: colour,
    alphaMap: null,
    roughness: Math.min(1, 0.35 + h.roughness * 0.5),
    metalness: 0,
    side: THREE.DoubleSide,
    alphaTest, // brows and beards are sparse fine hairs: their mipmapped coverage needs a lower cut
    alphaToCoverage: true,
    transparent: false,
  });
  const map = src.map;
  if (map) {
    map.colorSpace = THREE.NoColorSpace;
    mat.map = map;
    mat.onBeforeCompile = (s) => {
      s.uniforms.hairWhite = { value: h.white };
      s.fragmentShader = s.fragmentShader
        .replace("#include <common>", "#include <common>\nuniform float hairWhite;")
        .replace(
          "#include <map_fragment>",
          `vec4 hairTex = texture2D( map, vMapUv );
           float seed = hairTex.r;
           vec3 strand = diffuseColor.rgb * mix( 0.7, 1.35, seed ) * mix( 0.75, 1.0, hairTex.g );
           strand = mix( strand, vec3( 0.32 ) * mix( 0.8, 1.15, seed ), 1.0 - step( hairWhite * 0.85, seed ) );
           diffuseColor = vec4( strand, diffuseColor.a * hairTex.a );`,
        );
    };
    mat.customProgramCacheKey = () => "metahuman-hair";
  }
  return mat;
}

export interface IrisUniforms {
  colour: { value: THREE.Color };
  amount: { value: number };
  glow: { value: number };
  pupil: { value: number };
}

/** Pupil shapes (MetaHuman.setEyes): round, a cat's slit, a goat's bar, none (the whole eye iris). */
export const METAHUMAN_PUPILS = ["round", "slit", "goat", "none"] as const;
export type MetaHumanPupil = (typeof METAHUMAN_PUPILS)[number];

/**
 * Iris recolour on the eye material: inside the iris (the eye texture centres it at UV 0.5, radius ~0.205, as the
 * build's eyeMap makes it) the colour becomes the tint times the iris' own brightness pattern.
 */
function irisTint(mat: THREE.MeshStandardMaterial, uniforms: IrisUniforms): void {
  mat.onBeforeCompile = (s) => {
    s.uniforms.irisColour = uniforms.colour;
    s.uniforms.irisAmount = uniforms.amount;
    s.uniforms.irisGlow = uniforms.glow;
    s.uniforms.irisPupil = uniforms.pupil;
    s.fragmentShader = s.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform vec3 irisColour;\nuniform float irisAmount;\nuniform float irisGlow;\nuniform float irisPupil;\nvec3 irisLight;")
      .replace(
        "#include <map_fragment>",
        `#include <map_fragment>
         vec2 irisD = vMapUv - vec2( 0.5 );
         float irisR = length( irisD );
         float irisDisc = 1.0 - smoothstep( 0.19, 0.215, irisR );
         float irisIn = irisAmount * irisDisc * smoothstep( 0.05, 0.08, irisR );
         float irisL = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
         diffuseColor.rgb = mix( diffuseColor.rgb, irisColour * clamp( irisL * 9.0, 0.0, 1.6 ), irisIn );
         // pupil shapes (1 slit, 2 goat, 3 none): the round pupil becomes iris (its colour from a ring around it),
         // then the shape is cut dark again
         vec3 irisRing = texture2D( map, vec2( 0.5 ) + normalize( irisD + vec2( 1e-4 ) ) * 0.12 ).rgb;
         irisRing = mix( irisRing, irisColour * clamp( dot( irisRing, vec3( 0.2126, 0.7152, 0.0722 ) ) * 9.0, 0.0, 1.6 ), irisAmount );
         if ( irisPupil > 0.5 ) {
           float round = 1.0 - smoothstep( 0.075, 0.095, irisR );
           diffuseColor.rgb = mix( diffuseColor.rgb, irisRing * 0.85, round );
           float cut = 0.0;
           if ( irisPupil < 1.5 ) cut = 1.0 - smoothstep( 0.0, 0.006, length( vec2( irisD.x * 7.0, irisD.y ) ) - 0.13 );
           else if ( irisPupil < 2.5 ) cut = 1.0 - smoothstep( 0.0, 0.006, length( vec2( irisD.x, irisD.y * 3.2 ) ) - 0.11 );
           diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.01 ), cut * irisDisc );
           irisDisc *= 1.0 - cut;
         }
         irisLight = diffuseColor.rgb * irisDisc * smoothstep( 0.0, 0.04, irisR - ( irisPupil > 0.5 ? 0.0 : 0.07 ) );`,
      )
      .replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\ntotalEmissiveRadiance += irisLight * irisGlow * 6.0;");
  };
  mat.customProgramCacheKey = () => "metahuman-iris";
}

// ------------------------------------------------------------------ small quaternion helpers

/** Per garment (its mesh data): seams and neighbours of its render vertices, for pushing it out by its thickness. */
const INFLATE_TOPOLOGY = new WeakMap<MeshData, { weld: Uint32Array | null; neighbours: { start: Uint32Array; list: Uint32Array } }>();

/**
 * Unit normals averaged with their neighbours (`nb`, over welded vertices) `iterations` times, seam copies as one:
 * a field to push a wrinkled garment out along without folding its creases inside out.
 */
function smoothNormals(normals: Float32Array, nb: { start: Uint32Array; list: Uint32Array }, count: number, weld: Uint32Array | null, iterations: number): Float32Array {
  const rep = (i: number) => (weld ? weld[i] : i);
  let cur = Float32Array.from(normals);
  for (let it = 0; it < iterations; it++) {
    const next = new Float32Array(count * 3);
    for (let v = 0; v < count; v++) {
      if (rep(v) !== v) continue;
      let x = cur[v * 3], y = cur[v * 3 + 1], z = cur[v * 3 + 2];
      for (let k = nb.start[v]; k < nb.start[v + 1]; k++) {
        const u = nb.list[k] * 3;
        (x += cur[u]), (y += cur[u + 1]), (z += cur[u + 2]);
      }
      const l = Math.hypot(x, y, z) || 1;
      (next[v * 3] = x / l), (next[v * 3 + 1] = y / l), (next[v * 3 + 2] = z / l);
    }
    for (let v = 0; v < count; v++) if (rep(v) !== v) next.set(next.subarray(rep(v) * 3, rep(v) * 3 + 3), v * 3);
    cur = next;
  }
  return cur;
}

/** Sets a garment material's tint (`userData.tint`, both material kits); null takes it off. */
function tintCloth(mat: THREE.Material, color: THREE.ColorRepresentation | null): void {
  const u = mat.userData.tint as ClothTintUniforms | undefined;
  if (!u) return;
  u.uTintMix.value = color === null ? 0 : 1;
  if (color !== null) u.uTint.value.set(color);
}
