import * as THREE from "three";
import {
  type ActorRuntime,
  type ActorShape,
  type AxisClip,
  type Clip,
  type FaceRig,
  faceSpace,
  followsFace,
  type FingerCurl,
  type FittedSkeleton,
  type Pose,
  type LodDef,
  type MergedMesh,
  type MeshData,
  type PartMesh,
  Retargeter,
  type SurfaceDelta,
  bakeAxisClip,
  drawnAt,
  fistCurls,
  lodBoneMap,
  lodForDistance,
  lodIndices,
  lodLevels,
  mergeMeshes,
} from "@actors/core";
import { RayTargets, TriangleGrid, coveredVertices, surfaceNormals } from "./coverage";
import {
  type ClothTintUniforms,
  type EyeUniforms,
  IRIS_PRESETS,
  type SkinUniforms,
  clothLayerDepths,
  createClothMaterial,
  createGlassMaterial,
  dressSurface,
  setClothLayerDepth,
  createDepthMaterial,
  createEyeMaterial,
  createLashMaterial,
  createHairMaterial,
  createAlphaDepthMaterial,
  createSkinMaterial,
  createSkinUniforms,
  createWetMaterial,
  useClipAttribute,
} from "./materials";
import { SkinComposer } from "./skincompose";
import { fitLeg, poseLeg, type LegFit } from "./legFit";
import { type ColliderUniforms, MAX_COLLIDERS, clothTent, createColliderUniforms, useColliders } from "./colliders";
import { ClothSway } from "./sway";
import { createPartMaterial, createPartMesh } from "./parts";
import { addMorphAttributes, clearDeltas, morphArrays, morphsChanged, setDelta } from "./morphs";
import { BASE_SPACE, type FaceRigUniforms, createFaceRigUniforms, faceSlotsFor, releaseFaceRigTexture, setFaceRigTexture, setFaceSlots, useFaceRig } from "./faceRig";
import { createCrowdMaterial } from "./crowd";
import { scalpVertices } from "./scalp";
import { garmentLayer } from "./layers";
import { RootSkeleton, bindRoot } from "./rootSkeleton";
import { ScreenTexturePool, setScreenTexturePool, setScreenColor, updateScreen } from "./screens";
import { srgb } from "./color";
import { type ShellCache, type ShellGarment, type ShellInput, type ShellOptions, bindShells, bodySurface, boneDualQuats, dqsAffine, legHold, legShare, poseShells, seamWeld as seamWeldOf } from "./shells";

export * from "./materials";
export * from "./dqs";
export * from "./procedural";
export * from "./skincompose";
export * from "./colliders";
export * from "./sway";
export * from "./racepatterns";
export * from "./parts";
export * from "./morphs";
export * from "./faceRig";
export * from "./crowd";
export * from "./crowdFigure";
export * from "./crowdLibrary";
export * from "./fur";
export { srgb } from "./color";
export * from "./library";
export * from "./footing";
export * from "./footingRig";
export * from "./drone";
export * from "./exportBake";
export * from "./mount";
export * from "./hold";
export { RootSkeleton, bindRoot } from "./rootSkeleton";
export { screenPixels, SCREEN_TEXTURE_SIZE, ScreenTexturePool } from "./screens";

export interface MaterialFactory {
  (mesh: MeshData, actor: ThreeActor): THREE.Material;
}

/** Default materials from the pack's material hints. Swap in your own via the constructor. */
export const defaultMaterials: MaterialFactory = (data, actor) => {
  const { def } = data;
  const color = new THREE.Color(...(def.material.color ?? [0.8, 0.8, 0.8]));
  const tex = (key: "color" | "normal" | "orm" | "glow" | "maskA" | "maskB" | "maskC", srgb = false) => {
    const file = def.textures?.[key];
    if (!file) return null;
    return actor.texture(file, srgb);
  };
  switch (def.material.kind) {
    case "skin": {
      const u = actor.skin;
      u.uMaskA.value ??= tex("maskA");
      u.uMaskB.value ??= tex("maskB");
      u.uMaskC.value ??= tex("maskC");
      return createSkinMaterial(u);
    }
    case "eye":
      return createEyeMaterial(tex("color", true), actor.eye);
    case "teeth":
      return createWetMaterial(srgb(0.92, 0.89, 0.8), def.material.roughness ?? 0.25, tex("color", true), !!data.attributes?.color);
    case "mouth":
      return createWetMaterial(srgb(0.75, 0.38, 0.38), def.material.roughness ?? 0.4, tex("color", true), !!data.attributes?.color);
    case "hair":
      if (def.textures?.color) {
        const mat = createHairMaterial(tex("color", true), def.tags?.includes("brows"));
        mat.userData.meanColor = new THREE.Color().setRGB(...(def.material.color ?? [0.3, 0.2, 0.1]), THREE.SRGBColorSpace);
        return mat;
      }
      return createLashMaterial(new THREE.Color(0.05, 0.035, 0.03)); // linear: near black either way
    case "glass":
      return createGlassMaterial(color, def.material.roughness);
    case "cloth": {
      const fabric = def.tags?.find((t) => t.startsWith("fabric:"))?.slice(7) ?? "smooth";
      // Garments follow their own layer order: proxies (socks) over base garments (tights), outerwear over underwear.
      const layer = garmentLayer(def);
      // Textured garments store their texture's mean colour (sRGB); plain ones their linear colour.
      const mean = def.textures?.color ? new THREE.Color().setRGB(...(def.material.color ?? [0.5, 0.5, 0.5]), THREE.SRGBColorSpace) : color;
      const meanLum = 0.2126 * mean.r + 0.7152 * mean.g + 0.0722 * mean.b;
      let mat = createClothMaterial(color, def.material.roughness ?? 0.7, fabric, layer, tex("color", true), tex("normal"), meanLum, actor.screenTextures);
      dressSurface(mat, tex("orm"), tex("glow", true));
      if (data.clip) mat = useClipAttribute(mat);
      // Skirt-skinned garments hang between the legs; leg capsules keep the legs from piercing them.
      const blended = def.source.kind === "proxy" && actor.runtime.manifest.proxies.find((p) => p.name === (def.source as { proxy: string }).proxy)?.legBlend;
      return blended ? useColliders(mat, actor.colliders, clothTent(def.tags)) : mat;
    }
    default:
      return new THREE.MeshStandardMaterial({ color, roughness: def.material.roughness ?? 0.6 });
  }
};

/**
 * Everything renderer-specific about how an actor is drawn. `webglMaterials`
 * (the default) patches three's WebGL materials; `@actors/three/webgpu`
 * exports `nodeMaterials` for three's WebGPURenderer (node materials, both
 * of its backends).
 */
export interface ActorMaterialKit {
  /** Material for a pack mesh (body, eyes, hair, garments...). */
  mesh: MaterialFactory;
  /** Material for a generated add-on (horns, beards, tails...). */
  part(part: PartMesh, actor: ThreeActor): THREE.Material;
  /**
   * Shadow-map material for a mesh drawn with `material`, when the shadow pass
   * needs its own (WebGL: dual-quaternion skinning, hem cuts, alpha cards).
   * Null: the material casts its own shadow.
   */
  depth(material: THREE.Material, clip: boolean): THREE.Material | null;
  /** Shows a blend of photographic skins (same UV layout; loaded textures, weights summing to 1) as the skin's albedo. */
  blendSkins(actor: ThreeActor, layers: { texture: THREE.Texture; weight: number }[], renderer: unknown): void;
  /**
   * Material of a merged crowd mesh (see `LodDef.merge`): vertex colours for
   * garments (attribute `color`), the skin's tone or photo skin where the
   * float attribute `crowdSkin` is 1, cut away where the interpolated
   * `crowdClip` is below 0 (garment hems). Default: the WebGL one (`createCrowdMaterial`).
   */
  crowd?(actor: ThreeActor): THREE.Material;
  /** Face morphs as plain attributes its materials blend themselves (see morphs.ts), not three's morph targets. */
  attributeMorphs?: boolean;
  /** Makes a material blend the actor's face rig (see faceRig.ts) before skinning. Default: the WebGL patch. */
  faceRig?(material: THREE.Material, uniforms: FaceRigUniforms): void;
  /** Frees what the kit holds for an actor that is going away (e.g. its share of a composed skin). */
  release?(actor: ThreeActor): void;
}

const sharedDepth = new WeakMap<object, THREE.Material>();

/** Composed photo skins by blend (see webglMaterials.blendSkins), with the number of actors showing each. */
const composedSkins = new Map<string, { composer: SkinComposer; users: number }>();
function releaseSkin(key: string | undefined): void {
  const shared = key === undefined ? undefined : composedSkins.get(key);
  if (!shared || --shared.users > 0) return;
  shared.composer.dispose();
  composedSkins.delete(key!);
}

/** The WebGL kit: three's built-in materials with GLSL patches (see materials.ts). */
export const webglMaterials: ActorMaterialKit = {
  mesh: defaultMaterials,
  faceRig: (material, uniforms) => void useFaceRig(material, uniforms),
  part: (part, actor) => createPartMaterial(part, actor.skin),
  depth(material, clip) {
    const hairMap = material.userData.alphaShadow ? (material as THREE.MeshPhysicalMaterial).map : null;
    if (hairMap) return createAlphaDepthMaterial(hairMap);
    if (clip) return useClipAttribute(createDepthMaterial());
    let d = sharedDepth.get(webglMaterials);
    if (!d) sharedDepth.set(webglMaterials, (d = createDepthMaterial()));
    return d;
  },
  crowd: (actor) => createCrowdMaterial(actor.skin, actor.crowdHairMaps),
  blendSkins(actor, layers, renderer) {
    // Actors with (nearly) the same blend share one composed texture: a 2k render target each would add up fast.
    const key = layers.map((l) => `${l.texture.uuid}:${l.weight.toFixed(2)}`).join("|");
    const previous = actor.userData.skinBlend as string | undefined;
    if (previous === key) return;
    let shared = composedSkins.get(key);
    const own = previous === undefined ? undefined : composedSkins.get(previous);
    if (!shared && own?.users === 1) {
      // Nobody else shows the old blend (e.g. while an age slider moves): recompose in place.
      composedSkins.delete(previous!);
      own.composer.compose(renderer as THREE.WebGLRenderer, layers);
      composedSkins.set(key, own);
    } else {
      if (!shared) {
        shared = { composer: new SkinComposer(), users: 0 };
        shared.composer.compose(renderer as THREE.WebGLRenderer, layers);
        composedSkins.set(key, shared);
      }
      shared.users++;
      releaseSkin(previous);
    }
    shared ??= own!;
    actor.userData.skinBlend = key;
    actor.skin.uAlbedo.value = shared.composer.target.texture;
  },
  release(actor) {
    releaseSkin(actor.userData.skinBlend as string | undefined);
    delete actor.userData.skinBlend;
  },
};

/** Pack textures, shared by every actor on the page (by URL and colour space). */
const packTextures = new Map<string, THREE.Texture>();
/** Photographic skin sources (see setSkinTextures), shared the same way. */
const skinTextures = new Map<string, Promise<THREE.Texture>>();
const textureLoader = new THREE.TextureLoader();

export type PlayableClip = AxisClip | Clip;
const gripTurn = new THREE.Quaternion(), gripAxis = new THREE.Vector3();
const _eyeDir = new THREE.Vector3();
const isRetargetClip = (c: PlayableClip): c is Clip => "def" in c;

/**
 * three.js view of an ActorRuntime: one SkinnedMesh per pack mesh, all sharing
 * one skeleton. Call `applyShape()` whenever the shape changes; the skeleton
 * is re-fitted and meshes are re-bound in place, so animation keeps playing.
 *
 * Extras: dual-quaternion skinning on every material, retargeted mocap
 * playback, two GPU morph channels for the face ("expression" and "blink")
 * and slot-based visibility (only one mesh per slot is shown).
 */
/**
 * Flips a material's polygon offset for a reversed depth buffer (once per material: kits may share
 * materials between meshes and actors), so a negative offset still pulls toward the camera.
 */
/** Rings of body neighbours an inner garment's height is spread over before an outer one is lifted over it. */
const LIFT_RINGS = 2;
/** resolveCrossings: how far apart crossing surfaces are looked for, the gap left between them, the most a garment moves out, passes. */
const CLEAR_REACH = 0.04;
const CLEAR_GAP = 0.002;
const CLEAR_MAX = 0.04;
const CLEAR_PASSES = 3;
/** resolveCrossings: how far skin may sink under a garment's rim to clear it (m). */
const SKIN_SINK = 0.012;
/** At most this much lift for a fitted garment over the ones under it (m). */
const MAX_LIFT = 0.04;
/** Fitted garments under another count only this far out from the body (m): a flaring hem lifts nothing. */
const MAX_REACH = 0.05;

/**
 * Spreads a garment's lift over its body anchors: each anchor takes the most any of its vertices
 * needs, and each vertex the weighted mean of its anchors. A garment with an inside (a lined skirt,
 * a hem turned in) lifts its inside and outside together, so the lining never ends up outside.
 */
function evenLift(lift: Float32Array, refs: Uint32Array, weights: Float32Array, baseCount: number): Float32Array | null {
  const need = new Float32Array(baseCount);
  let any = false;
  for (let i = 0; i < lift.length; i++) {
    if (!lift[i]) continue;
    any = true;
    for (let k = 0; k < 3; k++) if (weights[i * 3 + k] > 0) need[refs[i * 3 + k]] = Math.max(need[refs[i * 3 + k]], lift[i]);
  }
  if (!any) return null;
  const out = new Float32Array(lift.length);
  for (let i = 0; i < lift.length; i++) {
    let sum = 0, wsum = 0;
    for (let k = 0; k < 3; k++) {
      const w = weights[i * 3 + k];
      if (w <= 0) continue;
      sum += w * need[refs[i * 3 + k]];
      wsum += w;
    }
    out[i] = wsum > 0 ? Math.max(lift[i], sum / wsum) : lift[i];
  }
  return out;
}

/**
 * A polygon offset for a reversed float depth buffer, from the one meant for a forward buffer (which pulls
 * with `factor` and `units`, negative toward the camera). The sign turns, and the slope-scaled part is
 * dropped: on a float depth buffer a slope's share is not millimetres but whole centimetres on a tilted
 * surface (a sleeve, a shoulder seen from the side), so a lower layer wins there and white shirts show
 * through coats in torn patches. Units alone grow with the distance in proportion to the depth's own
 * precision, which is what a layer's few millimetres of room need.
 */
export function reversedOffset(factor: number, units: number): { factor: number; units: number } {
  return { factor: 0, units: -(units * 50 + factor * 100) };
}

export function reverseOffsets(material: THREE.Material | THREE.Material[]): void {
  for (const m of Array.isArray(material) ? material : [material]) {
    if (!m.polygonOffset || m.userData.offsetReversed) continue;
    const { factor, units } = reversedOffset(m.polygonOffsetFactor, m.polygonOffsetUnits);
    m.polygonOffsetFactor = factor;
    m.polygonOffsetUnits = units;
    m.userData.offsetReversed = true;
  }
}

/** Base vertices hidden under the layers over a mesh (updateHiddenSkin). */
interface HiddenBase {
  readonly size: number;
  has(v: number): boolean;
}

/**
 * Seam welds per mesh: seams don't open or close with the body shape, so every character of a pack
 * shares them (each new crowd member rebuilt them, about 15 ms of main thread per person).
 */
const sharedWelds = new WeakMap<MeshData, Uint32Array | null>();
/** Base-mesh vertex neighbours per runtime (the topology is the pack's, not the character's). */
const sharedNeighbours = new WeakMap<ActorRuntime, { start: Uint32Array; list: Uint32Array }>();
/** Render-vertex neighbours per mesh (with its seams welded): the mesh's topology, the same for every character. */
const sharedRings = new WeakMap<MeshData, { start: Uint32Array; list: Uint32Array }>();
/** Whether a garment is modelled as several shells (see isShell): a property of the garment, found once per pack. */
const sharedShells = new WeakMap<MeshData, boolean>();
/**
 * Smoothed push directions (see smoothNormals) per shape's normals and mesh: the layer fit writes a garment's
 * positions several times per shape, each time smoothing the same normals again (a fifth of its cost).
 * `levels[k]` is the field after k smoothing steps (not normalized), `out[k]` the normalized result.
 */
/** The base body's surface normals per shape (garmentCover's skin test; the same for every outfit on that shape). */
const skinNormals = new WeakMap<Float32Array, Float32Array>();
const smoothedNormals = new WeakMap<Float32Array, Map<MeshData, { weld: Uint32Array | null; levels: Float32Array[]; out: Float32Array[] }>>();

export class ThreeActor {
  readonly object = new THREE.Group();
  readonly meshes = new Map<string, THREE.SkinnedMesh>();
  readonly bones: THREE.Bone[] = [];
  /** Shared skeleton: the pack's bones, then extra bones added by parts (tails). Replaced when parts add bones. */
  skeleton?: THREE.Skeleton;
  /** Number of pack bones at the start of `bones`. */
  private packBones = 0;
  /** Extra bones (from parts) and their bind-pose heads in model space. */
  private readonly extraHeads = new Map<THREE.Bone, THREE.Vector3>();
  /** Last face-morph deltas per channel (re-applied to parts built later). */
  private readonly lastDeltas = new Map<string, SurfaceDelta | null>();
  readonly mixer: THREE.AnimationMixer;
  readonly skin: SkinUniforms = createSkinUniforms();
  /** Leg capsules for skirt-like garments, updated every frame from the bones. */
  readonly colliders: ColliderUniforms = createColliderUniforms();
  private legRadii = new Map<string, LegFit>();
  readonly eye: EyeUniforms = { uIrisHue: { value: -1 }, uIrisSat: { value: 1 }, uIrisLight: { value: 1 }, uPupil: { value: new THREE.Vector4(0, 0.5, 0, 0) } };
  /** The face rig's texture, unit weights and switch, shared by the actor's materials (see `setFaceRig`). */
  readonly face: FaceRigUniforms = createFaceRigUniforms();
  /** Eye bones (see `enableEyes`): bind-pose centres, rest axes in the head's frame, the current aim. */
  private eyes: {
    bones: [THREE.Bone, THREE.Bone];
    heads: [THREE.Vector3, THREE.Vector3];
    fwd: THREE.Vector3;
    up: THREE.Vector3;
    side: THREE.Vector3;
    yaw: [number, number];
    pitch: [number, number];
  } | null = null;
  private rig: FaceRig | null = null;
  /** Morph channels for face animation (GPU-blended every frame). */
  static readonly MORPHS = ["expression", "blink"] as const;
  /** Play mocap in place (no root translation) by default, for previews. */
  inPlace = true;
  private fitted?: FittedSkeleton;
  private clip?: PlayableClip;
  private action?: THREE.AnimationAction;
  /** Actions fading out after a cross-fade, and the seconds until they are gone. */
  private fading: THREE.AnimationAction[] = [];
  private fadeLeft = 0;
  /** How closed each hand is (setGrip), the curls of a fist on the fitted skeleton, and the bones curled this frame with their poses before. */
  private readonly grips = { l: 0, r: 0 };
  private fists?: { fitted: FittedSkeleton; l: FingerCurl[]; r: FingerCurl[] };
  private readonly gripBones: THREE.Bone[] = [];
  private readonly gripBase: THREE.Quaternion[] = [];
  private gripped = 0;
  private lastShape?: ActorShape;
  private readonly data = new Map<string, MeshData>();
  /** Meshes that are drawn (internal helper meshes are skipped). */
  private readonly rendered: MeshData[];
  private readonly slotsSeen = new Set<string>();
  /** How this actor is drawn (see ActorMaterialKit). */
  readonly kit: ActorMaterialKit;
  /** Free for the kit (e.g. the WebGL skin compositor). */
  readonly userData: Record<string, unknown> = {};
  /**
   * The renderer uses a reversed depth buffer (WebGPURenderer `reversedDepthBuffer`): garment layers
   * are drawn over the skin by polygon offsets toward the camera, which then have the other sign and no slope part (see `reversedOffset`).
   */
  readonly reversedDepth: boolean;
  /** The pack's detail levels (see `setLod`). */
  readonly lods: LodDef[];
  /**
   * The levels this actor can be drawn at (constructor option `levels`; default all). Meshes drawn
   * only at other levels are never made, so an actor kept to the near levels holds no crowd mesh,
   * and one kept to the crowd level no subdivided body, lashes or teeth (each level's meshes are
   * several MB a person). `setLod` and `updateLod` pick the nearest of these.
   */
  readonly levels: readonly number[];
  private level = 0;
  /** Crowd level: body and garments merged into one mesh (see LodDef.merge). */
  private crowd?: { mesh: THREE.SkinnedMesh; merged: MergedMesh; scalp?: Uint32Array };
  /** Meshes that should be drawn at the current level (before crowd merging). */
  private readonly shown = new Set<string>();

  /** `materials`: a kit (`webglMaterials`, the default, or `nodeMaterials` from `@actors/three/webgpu`), or just a mesh material factory for WebGL. */
  constructor(
    readonly runtime: ActorRuntime,
    materials: MaterialFactory | ActorMaterialKit = webglMaterials,
    options: { screenTextures?: ScreenTexturePool | null; reversedDepth?: boolean; levels?: readonly number[] } = {},
  ) {
    this.screenPool = options.screenTextures ?? null;
    this.reversedDepth = options.reversedDepth ?? false;
    this.kit = typeof materials === "function" ? { ...webglMaterials, mesh: materials } : materials;
    this.lods = lodLevels(runtime.manifest);
    const allowed = [...new Set((options.levels ?? this.lods.map((_, i) => i)).filter((l) => l >= 0 && l < this.lods.length))].sort((a, b) => a - b);
    this.levels = allowed.length ? allowed : [0];
    this.level = this.levels[0];
    this.rendered = runtime.meshes.filter((m) => !m.def.internal);
    const skel = runtime.manifest.skeleton;
    if (skel) {
      for (const b of skel.bones) {
        const bone = new THREE.Bone();
        bone.name = b.name;
        this.bones.push(bone);
      }
      skel.bones.forEach((b, i) => (b.parent >= 0 ? this.bones[b.parent].add(this.bones[i]) : this.object.add(this.bones[i])));
      this.skeleton = new RootSkeleton(this.bones, this.object);
      this.packBones = this.bones.length;
    }
    const genitals = (runtime.manifest.extra?.human as { anatomy?: { genitalsUV: number[] } } | undefined)?.anatomy?.genitalsUV;
    if (genitals) this.skin.uGenitalBox.value.fromArray(genitals);

    this.addMeshes(this.rendered.splice(0));
    this.mixer = new THREE.AnimationMixer(this.object);
  }

  /**
   * Creates scene meshes for mesh data loaded after construction (see
   * `ActorRuntime.loadMeshes`). They start hidden if optional; apply a shape
   * that includes them (re-evaluate) before showing them.
   */
  /** The worn garments in outfit order (`setGarmentOrder`). */
  private garmentOrder: string[] = [];

  /**
   * The outfit's garments, inner first. Garments on the same layer (a chemise and a skirt, both cut
   * from the body) would otherwise share one polygon offset and cut through each other where they
   * overlap: each later one is drawn a quarter layer further out.
   */
  setGarmentOrder(names: readonly string[]): void {
    this.garmentOrder = [...names];
    this.depthMemo.clear();
    this.orderLayers();
    this.updateLifts(); // which fitted garment sits on which
  }

  private orderLayers(): void {
    for (const [name, mesh] of this.meshes) {
      const data = this.data.get(name);
      if (data) this.orderLayer(mesh, data);
    }
  }

  /** A garment's polygon offset for its layer and its place among the worn garments on that layer. */
  private orderLayer(mesh: THREE.Mesh, data: MeshData): void {
    if (data.def.material.kind !== "cloth") return;
    const mat = mesh.material as THREE.Material;
    if (!mat.polygonOffset) return;
    const layer = garmentLayer(data.def);
    let rank = 0;
    for (const name of this.garmentOrder) {
      if (name === data.def.name) break;
      const other = this.data.get(name);
      if (other?.def.material.kind === "cloth" && garmentLayer(other.def) === layer) rank++;
    }
    // Negative pulls toward the camera; a reversed depth buffer has the other sign and units only (see reversedOffset).
    // Beside a merged crowd mesh (one material, no offsets) a garment drawn on its own sits at its true
    // depth: its layer's pull would put it in front of everything merged over it (lapels on a skirted coat).
    const merged = !!this.lods[this.level]?.merge;
    const pull = merged ? 0 : -(layer + rank * 0.25);
    const slope = data.def.tags?.includes("draped") ? 0 : 2; // real folds take no slope bias: it pulls the edge-on sides of hidden ones to the front, as slits
    const { factor, units } = this.reversedDepth ? reversedOffset(slope * pull, 4 * pull) : { factor: slope * pull, units: 4 * pull };
    if (mat.polygonOffsetFactor === factor && mat.polygonOffsetUnits === units) return;
    mat.polygonOffsetFactor = factor;
    mat.polygonOffsetUnits = units;
  }

  /** Those of `list` this actor has no mesh for yet (e.g. loaded into a shared pack by another actor). */
  newMeshes(list: MeshData[]): MeshData[] {
    return list.filter((d) => !d.def.internal && !this.data.has(d.def.name));
  }

  addMeshes(list: MeshData[]): void {
    for (const data of list) {
      if (data.def.internal || this.data.has(data.def.name)) continue;
      this.rendered.push(data);
      this.data.set(data.def.name, data);
      this.depthMemo.clear();
      // Optional meshes start hidden; of several meshes in a slot, the first is shown.
      const slot = data.def.slot;
      const visible = !data.def.optional && !(slot && this.slotsSeen.has(slot));
      if (slot && visible) this.slotsSeen.add(slot);
      this.wanted.set(data.def.name, visible);
      // Scene meshes (and their buffers) are only made for what is shown: a garment or hairstyle
      // nobody wears costs nothing (see ensureMesh), nor a mesh of a level this actor is never drawn at.
      if (visible && this.drawnAtSome(data)) this.ensureMesh(data);
    }
    this.visDirty = true;
    if (this.level > 0) this.flushVisibility();
  }

  /** Whether a mesh is drawn at one of `levels` (eyes count at merging levels, see `crowdEyes`). */
  private drawnAtSome(data: MeshData): boolean {
    return this.levels.some((l) => drawnAt(data.def, l) || (data.def.role === "eyes" && this.eyesInCrowd && !!this.lods[l].merge));
  }

  /** The allowed level (see `levels`) nearest to `level`; of two as near, the finer. */
  private allowedLevel(level: number): number {
    let best = this.levels[0];
    for (const l of this.levels) if (Math.abs(l - level) < Math.abs(best - level)) best = l;
    return best;
  }

  /** Whether a shape includes the surface a mesh follows (garments are only fitted when needed, see `neededMeshes`). */
  private includes(shape: ActorShape, data: MeshData): boolean {
    if (data.stencil) return shape.meshes.has(data.def.name);
    return data.def.source.kind === "base" || shape.proxies.has(data.def.source.proxy);
  }

  /**
   * Names of the meshes a shape is needed for: everything that is or would be drawn (worn
   * garments, the chosen hair, the body and its stand-ins). Pass them to `Human.fit`.
   */
  neededMeshes(): string[] {
    const out = new Set<string>();
    for (const [n, d] of this.data) {
      if (!this.wanted.get(n)) continue;
      out.add(n);
      // Stand-ins drawn at other detail levels (the low body, the crowd body).
      for (const [m, e] of this.data) if (e.def.lodOf === n) out.add(m);
      if (d.def.lodOf) out.add(d.def.lodOf);
    }
    // Nothing for levels this actor is never drawn at (a crowd-only actor needs no subdivided body).
    return [...out].filter((n) => this.drawnAtSome(this.data.get(n)!));
  }

  /** The scene mesh of a mesh, made on first use (filled from the last shape when it includes it). */
  private ensureMesh(data: MeshData): THREE.SkinnedMesh {
    const existing = this.meshes.get(data.def.name);
    if (existing) return existing;
    const materials = this.kit.mesh;
    {
      const n = data.map.length;
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
      g.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
      g.setAttribute("uv", new THREE.BufferAttribute(data.uv, 2));
      if (data.joints && data.weights) {
        g.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(data.joints, 4));
        g.setAttribute("skinWeight", new THREE.BufferAttribute(data.weights, 4));
      }
      if (data.clip) g.setAttribute("clipValue", new THREE.BufferAttribute(data.clip.slice(), 1));
      // Extra per-vertex data from the pack (e.g. fur flow and coat regions), under its own name, all in
      // one interleaved buffer (WebGPU draws from at most 8 vertex buffers).
      const extras = Object.entries(data.attributes ?? {});
      if (extras.length) {
        const stride = extras.reduce((s, [, a]) => s + a.size, 0);
        const all = new Float32Array(n * stride);
        let at = 0;
        for (const [, attr] of extras) {
          for (let v = 0; v < n; v++) for (let c = 0; c < attr.size; c++) all[v * stride + at + c] = attr.array[v * attr.size + c];
          at += attr.size;
        }
        const buffer = new THREE.InterleavedBuffer(all, stride);
        at = 0;
        for (const [name, attr] of extras) {
          g.setAttribute(name, new THREE.InterleavedBufferAttribute(buffer, attr.size, at));
          at += attr.size;
        }
      }
      g.setIndex(new THREE.BufferAttribute(data.indices, 1));
      // Face morph channels only on meshes that follow the face (body, lashes, teeth, brows ...), not garments.
      // (Animals have no faces to animate: no channels, which also keeps a fur body under WebGPU's 16 vertex attributes.)
      const morphable = this.morphable(data);
      const attributeMorphs = morphable && !!this.kit.attributeMorphs;
      if (attributeMorphs) {
        addMorphAttributes(g, n, ThreeActor.MORPHS.length, true);
      } else if (morphable) {
        g.morphAttributes.position = ThreeActor.MORPHS.map(() => new THREE.BufferAttribute(new Float32Array(n * 3), 3));
        g.morphAttributes.normal = ThreeActor.MORPHS.map(() => new THREE.BufferAttribute(new Float32Array(n * 3), 3));
        g.morphTargetsRelative = true;
      }
      if (data.def.role === "garment" && this.usesColliders(data)) g.setAttribute("clothHeld", new THREE.BufferAttribute(new Float32Array(n), 1));
      const mesh = new THREE.SkinnedMesh(g, materials(data, this));
      if (this.reversedDepth) reverseOffsets(mesh.material);
      this.orderLayer(mesh, data);
      mesh.name = data.def.name;
      if (attributeMorphs) mesh.morphTargetInfluences = ThreeActor.MORPHS.map(() => 0);
      else if (morphable) mesh.updateMorphTargets();
      const transparent = (mesh.material as THREE.Material).transparent;
      mesh.castShadow = !transparent && (this.smallShadows || !isSmallPart(data));
      mesh.receiveShadow = true;
      const depth = transparent ? null : this.kit.depth(mesh.material as THREE.Material, !!data.clip);
      if (depth) mesh.customDepthMaterial = depth;
      mesh.frustumCulled = false; // until the next update gives it the actor's bounds (see frustumCulling)
      this.culled = undefined;
      mesh.visible = false;
      this.object.add(mesh);
      this.meshes.set(data.def.name, mesh);
      if (this.skeleton) bindRoot(mesh, this.skeleton);
      const tint = this.tints.get(data.def.name);
      if (tint !== undefined) this.setGarmentColor(data.def.name, tint);
      if (this.hairColor !== undefined && data.def.role === "hair") this.setHairColor(this.hairColor);
      if (this.lastShape && this.includes(this.lastShape, data)) this.writePositions(data, this.lastShape);
      if (morphable) for (const [channel, delta] of this.lastDeltas) this.fillMorph(mesh, data, ThreeActor.MORPHS.indexOf(channel as (typeof ThreeActor.MORPHS)[number]), delta);
      if (morphable && this.rig) this.applyFaceRig(mesh, faceSlotsFor(this.rig, faceSpace(data), data.map));
      if (this.eyes && data.def.role === "eyes" && this.lastShape) this.skinEyes(mesh, data);
      return mesh;
    }
  }

  /** Generated add-ons (horns, beards, tails...; see `Human.parts`), by name. */
  readonly parts = new Map<string, THREE.SkinnedMesh>();

  /**
   * Replaces the generated add-on meshes. Build them from the shape last given
   * to `applyShape`, so they match the skeleton's bind pose.
   */
  setParts(parts: PartMesh[]): void {
    for (const mesh of this.parts.values()) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
      mesh.dispatchEvent({ type: "dispose" } as never); // else the renderer's draws keep the mesh through a shared material
    }
    this.parts.clear();
    // Extra bones (tail chains): replace the previous ones, then rebuild the skeleton.
    const hadExtra = this.extraHeads.size > 0;
    for (const bone of this.extraHeads.keys()) bone.removeFromParent();
    this.extraHeads.clear();
    this.bones.length = this.packBones;
    for (const part of parts)
      for (const b of part.bones ?? []) {
        const parent = this.bones.find((x) => x.name === b.parent);
        if (!parent) throw new Error(`Part ${part.name}: unknown parent bone ${b.parent}`);
        const bone = new THREE.Bone();
        bone.name = b.name;
        parent.add(bone);
        this.bones.push(bone);
        this.extraHeads.set(bone, new THREE.Vector3(...b.head));
      }
    const skeletonChanged = hadExtra || this.extraHeads.size > 0;
    // Eye bones (see enableEyes) come last, after the part bones that parts index from the pack's end.
    if (this.eyes) {
      this.bones.push(...this.eyes.bones);
      this.reskinEyes();
    }
    if (skeletonChanged && this.skeleton) this.skeleton = new RootSkeleton(this.bones, this.object);
    for (const part of parts) {
      const material = this.kit.part(part, this);
      const mesh = createPartMesh(part, this.skin, material, this.kit.depth(material, false), !!this.kit.attributeMorphs);
      this.object.add(mesh);
      this.parts.set(part.name, mesh);
      this.culled = undefined;
      if (this.skeleton && !skeletonChanged) bindRoot(mesh, this.skeleton);
    }
    if (skeletonChanged && this.fitted) this.rebind(this.fitted);
    // Face morphs: parts that follow the skin get the current deltas and weights.
    for (const [channel, delta] of this.lastDeltas) this.setPartMorph(channel as (typeof ThreeActor.MORPHS)[number], delta);
    const body = [...this.meshes.values()].find((m) => m.morphTargetInfluences);
    for (const mesh of this.parts.values()) if (mesh.morphTargetInfluences && body) mesh.morphTargetInfluences.splice(0, 2, ...body.morphTargetInfluences!);
    if (this.rig) this.applyPartsRig(this.rig);
  }

  private setPartMorph(channel: (typeof ThreeActor.MORPHS)[number], delta: SurfaceDelta | null): void {
    const k = ThreeActor.MORPHS.indexOf(channel);
    for (const mesh of this.parts.values()) {
      const anchors = mesh.userData.anchors as Uint32Array | undefined;
      const g = mesh.geometry;
      const arrays = anchors && morphArrays(g, k);
      if (!arrays) continue;
      const mp = arrays.positions;
      clearDeltas(mp, anchors.length);
      if (delta)
        for (let i = 0; i < anchors.length; i++) {
          const a = anchors[i];
          if (a === 0xffffffff) continue;
          setDelta(mp, i, delta.positions[a * 3], delta.positions[a * 3 + 1], delta.positions[a * 3 + 2]);
        }
      morphsChanged(g, k);
    }
  }

  /** Colour (sRGB hex or THREE.Color) of the generated parts of the given kinds (e.g. ["hair", "leaf"] for the hair colour). */
  setPartColor(kinds: string[], color: THREE.ColorRepresentation): void {
    for (const mesh of this.parts.values()) {
      if (!kinds.includes(mesh.userData.partKind)) continue;
      const mat = mesh.material as THREE.MeshStandardMaterial;
      (mat.userData.emissiveTint ? mat.emissive : mat.color).set(color);
    }
  }

  /** Surface settings (metalness, roughness, clearcoat, emissiveIntensity...) of the generated parts of the given kinds. */
  setPartMaterial(kinds: string[], settings: Partial<Pick<THREE.MeshPhysicalMaterial, "metalness" | "roughness" | "clearcoat" | "clearcoatRoughness" | "emissiveIntensity">>): void {
    for (const mesh of this.parts.values()) if (kinds.includes(mesh.userData.partKind)) Object.assign(mesh.material as THREE.MeshPhysicalMaterial, settings);
  }

  /** Colour of one generated part, by its name (e.g. "cape"). */
  setPartColorByName(name: string, color: THREE.ColorRepresentation): void {
    const mesh = this.parts.get(name);
    if (mesh) (mesh.material as THREE.MeshStandardMaterial).color.set(color);
  }

  /** The texture of one generated part, by name (the chest emblem). */
  setPartMap(name: string, map: THREE.Texture | null): void {
    const mesh = this.parts.get(name);
    if (!mesh) return;
    const mat = mesh.material as THREE.MeshStandardMaterial;
    if (mat.map !== map) {
      mat.map = map;
      mat.needsUpdate = true;
    }
  }

  /**
   * Surface settings of a pack mesh or generated part, by name: a costume finish on a garment or
   * a cape. Settings a material does not have are skipped.
   */
  setMeshMaterial(name: string, settings: Partial<Record<"metalness" | "roughness" | "clearcoat" | "sheen", number>>): void {
    const target = this.parts.get(name) ?? this.meshes.get(name);
    if (!target) return;
    for (const mat of (Array.isArray(target.material) ? target.material : [target.material]) as unknown as Record<string, unknown>[])
      for (const [k, v] of Object.entries(settings)) if (typeof mat[k] === "number") mat[k] = v;
  }

  private packHidden: boolean | "body" = false;

  /**
   * Hides every pack mesh (body, eyes, hair, garments...), e.g. while generated robot parts stand
   * in for the body. "body" hides everything but the garments (a skeleton still wears its clothes).
   */
  hidePackMeshes(hidden: boolean | "body"): void {
    if (hidden === this.packHidden) return;
    this.packHidden = hidden;
    this.visDirty = true;
  }

  /** A texture shipped with the pack (loaded, decoded and uploaded once per page; every actor shares it). */
  texture(file: string, srgb = false): THREE.Texture {
    const key = `${srgb ? "srgb" : "raw"}|${this.runtime.url}${file}`;
    let t = packTextures.get(key);
    if (!t) {
      const url = this.runtime.url + file;
      t = textureLoader.load(url, undefined, undefined, () => console.error(`Failed to load the texture ${url}`));
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      t.anisotropy = 4;
      packTextures.set(key, t);
    }
    return t;
  }

  private readonly wanted = new Map<string, boolean>();

  /**
   * Shows or hides a mesh. Showing a mesh hides the other meshes in its slot.
   * Meshes tagged "anatomy" stay hidden while a garment tagged "covers:anatomy" is shown.
   */
  setVisible(name: string, visible: boolean): void {
    const data = this.data.get(name);
    if (!data) return;
    const slot = data.def.slot;
    if (visible && slot) for (const [n, d] of this.data) if (n !== name && d.def.slot === slot) this.wanted.set(n, false);
    this.wanted.set(name, visible);
    this.visDirty = true;
  }

  /** Whether the mesh was asked to be shown (it may still be covered, see setVisible). */
  isVisible(name: string): boolean {
    return this.wanted.get(name) ?? this.meshes.get(name)?.visible ?? false;
  }

  private readonly concealed = new Set<string>();

  /**
   * Keeps a shown mesh from being drawn, e.g. underwear fully covered by outer
   * clothes (so it can never peek through). It still counts as worn: a
   * concealed garment tagged "covers:anatomy" keeps the anatomy hidden.
   */
  setConcealed(name: string, concealed: boolean): void {
    if (concealed === this.concealed.has(name)) return;
    if (concealed) this.concealed.add(name);
    else this.concealed.delete(name);
    this.visDirty = true;
  }

  /** Visibility changes (setVisible, setConcealed, …) wait for the next update, shape or level change, so a whole outfit costs one pass. */
  private visDirty = false;

  /** Applies pending visibility changes now (they are otherwise applied by the next `update`, `applyShape` or `setLod`). */
  flushVisibility(): void {
    if (this.visDirty) this.updateVisibility();
  }

  private batching = 0;
  private visibilityDirty = false;
  private shownKey = "";

  /**
   * Runs `fn` (many setVisible/setConcealed calls, say) and updates what is
   * drawn once at the end, instead of after every call.
   */
  batch<T>(fn: () => T): T {
    this.batching++;
    try {
      return fn();
    } finally {
      if (--this.batching === 0 && this.visibilityDirty) this.updateVisibility();
    }
  }

  private updateVisibility(): void {
    if (this.batching > 0) {
      this.visibilityDirty = true;
      return;
    }
    this.visibilityDirty = false;
    this.visDirty = false;
    const level = this.level;
    const on = (n: string) => !!this.wanted.get(n) && !this.concealed.has(n);
    this.shown.clear();
    for (const [n, d] of this.data) {
      const { def } = d;
      if (!drawnAt(def, level) && !(this.eyesInCrowd && def.role === "eyes" && this.lods[level].merge)) continue;
      let show = on(n);
      // A stand-in (e.g. the low-poly body) is drawn where the mesh it stands in for is not.
      const target = def.lodOf ? this.data.get(def.lodOf) : undefined;
      if (!show && target && !drawnAt(target.def, level)) {
        const slot = target.def.slot;
        show = on(target.def.name) || (!!slot && [...this.data.values()].some((x) => x.def.slot === slot && on(x.def.name)));
      }
      if (show) this.shown.add(n);
    }
    const covered = [...this.data.values()].some((d) => d.def.tags?.includes("covers:anatomy") && this.wanted.get(d.def.name));
    if (covered) for (const d of this.data.values()) if (d.def.tags?.includes("anatomy")) this.shown.delete(d.def.name);
    if (this.packHidden === "body") {
      for (const n of [...this.shown]) if (this.data.get(n)!.def.role !== "garment") this.shown.delete(n);
    } else if (this.packHidden) this.shown.clear();
    // Not drawn until a shape includes it (a garment worn since the last shape waits for the next one).
    const shape = this.lastShape;
    if (shape) for (const n of [...this.shown]) if (!this.includes(shape, this.data.get(n)!)) this.shown.delete(n);
    for (const n of this.shown) this.ensureMesh(this.data.get(n)!);
    for (const [n, mesh] of this.meshes) mesh.visible = this.shown.has(n);
    // Parts merged into the crowd mesh stay hidden (else a part shown and hidden again before the next frame drew twice).
    if (this.lods[level].merge) for (const n of this.shown) if (this.mergeable(this.data.get(n)!) && !this.crowdOverflow.has(n)) this.meshes.get(n)!.visible = false;
    // Cutting the skin under garments is the slow part: only redo it when what is drawn changed, and
    // not before the first shape (a new character's look is set before its shape exists; applyShape
    // cuts it then; done here too it cost a crowd member 50-100 ms of main thread for nothing).
    if (!shape) return;
    const key = `${level}|${this.data.size}|${[...this.shown].sort().join(",")}`;
    if (key === this.shownKey) return;
    this.shownKey = key;
    this.restoreShells();
    this.shellBound = null;
    this.updateLifts();
    this.resolveCrossings(level);
    this.updateHiddenSkin();
    if (shape?.skeleton) this.measureLegs(shape);
  }

  /** The current detail level (index into `lods`). */
  get lod(): number {
    return this.level;
  }

  /**
   * Switches the detail level (0 = full detail, see `lods`). Instant: every
   * level draws from the shape already applied. Levels with `bones` animate
   * only those; levels with `merge` draw body and garments as one mesh.
   */
  setLod(level: number): void {
    level = this.allowedLevel(Math.max(0, Math.min(this.lods.length - 1, Math.round(level))));
    this.flushVisibility();
    if (level === this.level) return;
    const bonesBefore = this.lods[this.level].bones;
    const mergedBefore = !!this.lods[this.level].merge;
    this.level = level;
    this.wake();
    // Garments drawn beside a crowd mesh drop their layer offsets (see orderLayer).
    if (!!this.lods[level].merge !== mergedBefore) this.orderLayers();
    this.updateVisibility();
    if (this.crowdDirty) this.buildCrowd();
    if (this.lods[level].bones !== bonesBefore && this.clip) this.play(this.clip);
  }

  /**
   * Picks the detail level from the camera's distance (see `LodDef.distance`,
   * scaled for the camera's field of view).
   * `bias` > 1 keeps detail longer (e.g. for a narrow field of view). Call once a frame or less.
   */
  updateLod(camera: THREE.Camera, bias = 1): number {
    const a = new THREE.Vector3().setFromMatrixPosition(this.object.matrixWorld);
    const b = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
    // Switch distances are meant for a 50° vertical field of view; narrower views keep detail longer.
    const fov = (camera as THREE.PerspectiveCamera).isPerspectiveCamera ? (camera as THREE.PerspectiveCamera).getEffectiveFOV() : 50;
    const zoom = Math.tan(THREE.MathUtils.degToRad(25)) / Math.tan(THREE.MathUtils.degToRad(fov / 2));
    this.setLod(lodForDistance(this.lods, a.distanceTo(b), bias * zoom));
    return this.level;
  }

  private skinKey: string | undefined = "";

  private screenPool: ScreenTexturePool | null = null;
  /** Shared scene screen phases, or null for independent per-material animation. */
  get screenTextures(): ScreenTexturePool | null { return this.screenPool; }

  /** Also applies to screen garments created later. Advance the pool once per scene frame. */
  setScreenTexturePool(pool: ScreenTexturePool | null): void {
    this.screenPool = pool;
    for (const mesh of this.meshes.values()) setScreenTexturePool(mesh.material as THREE.Material, pool);
  }

  /** Frees what this actor holds besides its meshes (its share of a composed photo skin). */
  dispose(): void {
    this.kit.release?.(this);
  }

  /**
   * Photographic skin: blends the given pack textures (e.g. `Human.skinTextures()`)
   * on the GPU and uses the result as the skin's albedo. Null or an empty list
   * switches back to the procedural tone (`setSkinTone`).
   */
  async setSkinTextures(renderer: unknown, layers: { file: string; weight: number }[] | null): Promise<void> {
    const key = layers?.map((l) => `${l.file}:${l.weight.toFixed(3)}`).join("|") ?? "";
    if (key === this.skinKey) return;
    this.skinKey = key;
    if (!layers?.length) {
      this.skin.uAlbedoMix.value = 0;
      return;
    }
    const loading = Promise.all(
      layers.map((l) => {
        const url = this.runtime.url + l.file;
        let job = skinTextures.get(url);
        if (!job) {
          job = textureLoader.loadAsync(url).then((t) => {
            t.colorSpace = THREE.SRGBColorSpace;
            return t;
          });
          job.catch(() => skinTextures.delete(url));
          skinTextures.set(url, job);
        }
        return job;
      }),
    );
    const textures = await loading.catch((e: unknown) => {
      if (this.skinKey === key) this.skinKey = undefined; // not shown: the next request tries again
      throw e;
    });
    if (key !== this.skinKey) return; // a newer request won
    this.kit.blendSkins(this, layers.map((l, i) => ({ texture: textures[i], weight: l.weight })), renderer);
    this.skin.uAlbedoMix.value = 1;
  }

  /**
   * Hair colour (sRGB hex or THREE.Color), applied to every hair mesh relative
   * to its texture's own colour; null restores the texture's colour.
   */
  setHairColor(color: THREE.ColorRepresentation | null): void {
    this.hairColor = color;
    if (this.crowd?.merged.parts.some((p) => p.data.def.role === "hair")) this.colorCrowd();
    for (const mesh of this.meshes.values()) {
      const mat = mesh.material as THREE.Material;
      const u = mat.userData.hair as { uHairTint: { value: THREE.Color }; uHairMix: { value: number }; uHairMeanLum: { value: number } } | undefined;
      const mean = mat.userData.meanColor as THREE.Color | undefined;
      if (!u || !mean) continue;
      u.uHairMix.value = color === null ? 0 : 1;
      if (color !== null) u.uHairTint.value.set(color);
      u.uHairMeanLum.value = Math.max(0.01, 0.2126 * mean.r + 0.7152 * mean.g + 0.0722 * mean.b);
    }
  }

  private readonly tints = new Map<string, THREE.ColorRepresentation | null>();
  /** Last setHairColor (also given to hair meshes made later). */
  private hairColor?: THREE.ColorRepresentation | null;

  /**
   * Recolours a garment (sRGB hex or THREE.Color), keeping its texture's
   * shading pattern; null restores its own colours. Also applies to garments
   * loaded later.
   */
  setGarmentColor(name: string, color: THREE.ColorRepresentation | null): void {
    this.tints.set(name, color);
    if (this.crowd?.merged.parts.some((p) => p.data.def.name === name)) this.colorCrowd();
    const mat = this.meshes.get(name)?.material as THREE.Material | undefined;
    const u = mat?.userData.tint as ClothTintUniforms | undefined;
    if (mat) setScreenColor(mat, color);
    if (!u) return;
    u.uTintMix.value = color === null ? 0 : 1;
    if (color !== null) u.uTint.value.set(color);
  }

  /**
   * How much of a recoloured garment's texture pattern shows (1 all of it, the default): a costume
   * finish dyes a piece one colour with COSTUME_DYED_PATTERN.
   */
  setGarmentPattern(name: string, pattern: number): void {
    const u = (this.meshes.get(name)?.material as THREE.Material | undefined)?.userData.tint as ClothTintUniforms | undefined;
    if (u) u.uTintPattern.value = Math.min(1, Math.max(0, pattern));
  }

  /** Whether a mesh can be recoloured with setGarmentColor. */
  isTintable(name: string): boolean {
    return !!(this.meshes.get(name)?.material as THREE.Material | undefined)?.userData.tint;
  }

  /** Skin base colour (linear RGB). */
  setSkinTone(color: THREE.Color): void {
    this.skin.uTone.value.copy(color);
  }

  /** Writes a mesh's bind-pose positions and normals for a shape (garments pushed out by their thickness). */
  private writePositions(data: MeshData, shape: ActorShape): void {
    const mesh = this.meshes.get(data.def.name);
    if (!mesh) return; // made (and filled) on first use
    const src = this.source(shape, data);
    const pos = mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
    const nor = mesh.geometry.getAttribute("normal") as THREE.BufferAttribute;
    const p = pos.array as Float32Array, nn = nor.array as Float32Array;
    const map = data.map;
    const inflate = data.def.inflate ?? 0;
    const lift = this.liftOf(data, shape);
    // Covered parts sink in (see setTuck): skin 3 mm under its surface, body-cut garments onto the skin,
    // fitted ones most of the way to their body anchors.
    const tuck = this.tucks.get(data.def.name);
    const body = data.def.role === "body";
    const src0 = data.def.source;
    const binding = tuck && src0.kind === "proxy" && !data.stencil ? this.runtime.proxies.get(src0.proxy) : undefined;
    // Vertices at one spot (a garment's seams: split, or two panels sewn together) move out by the
    // same amount along the same normal, else inflating and lifting tear the seam open.
    const clear = this.clearance.get(data.def.name);
    const weld = inflate || lift || clear ? this.seamWeld(data, src.positions) : null;
    let wd: Float32Array | null = null;
    if (weld) {
      wd = new Float32Array(map.length);
      for (let i = 0; i < map.length; i++) wd[weld[i]] = Math.max(wd[weld[i]], lift ? lift[map[i]] : 0);
    }
    // Pushing a wrinkled garment out along its own normals folds it where they converge (a crease
    // turns inside out): push along a smoothed normal field instead; the drawn normals keep the wrinkles.
    let reach = inflate;
    if (lift) for (let i = 0; i < lift.length; i++) reach = Math.max(reach, inflate + lift[i]);
    if (clear) for (let i = 0; i < clear.length; i++) reach = Math.max(reach, inflate + clear[i]);
    const push = reach > 0.002 ? this.smoothNormals(data, src.normals, weld, Math.min(16, Math.round(reach / 0.002))) : null;
    for (let i = 0; i < map.length; i++) {
      const s = map[i] * 3;
      const nx = src.normals[s], ny = src.normals[s + 1], nz = src.normals[s + 2];
      let d = lift ? inflate + lift[map[i]] : inflate;
      if (weld) d = inflate + wd![weld[i]];
      if (clear) d += clear[i];
      const px = push ? push[i * 3] : nx, py = push ? push[i * 3 + 1] : ny, pz = push ? push[i * 3 + 2] : nz;
      const t = tuck ? tuck[i] : 0;
      if (t && !binding) d = body ? -0.003 : d * 0.15;
      p[i * 3] = src.positions[s] + px * d;
      p[i * 3 + 1] = src.positions[s + 1] + py * d;
      p[i * 3 + 2] = src.positions[s + 2] + pz * d;
      if (t && binding) {
        // Toward the body point the proxy vertex hangs from (its weighted anchors), keeping 1 mm.
        const P = shape.positions, N = shape.normals, r = binding.refs, w = binding.weights, v = map[i] * 3;
        for (let c = 0; c < 3; c++) {
          const a = w[v] * (P[r[v] * 3 + c] + N[r[v] * 3 + c] * 0.001) + w[v + 1] * (P[r[v + 1] * 3 + c] + N[r[v + 1] * 3 + c] * 0.001) + w[v + 2] * (P[r[v + 2] * 3 + c] + N[r[v + 2] * 3 + c] * 0.001);
          p[i * 3 + c] += (a - p[i * 3 + c]) * 0.85;
        }
      }
      nn[i * 3] = nx;
      nn[i * 3 + 1] = ny;
      nn[i * 3 + 2] = nz;
    }
    pos.needsUpdate = true;
    nor.needsUpdate = true;
    if (this.heldToBody(data)) {
      this.shellRest.set(data.def.name, Float32Array.from(p));
      this.shellBound = null;
    }
  }

  /**
   * Per render vertex: the source normals averaged over seams (`weld`) and smoothed `iterations`
   * times over the mesh's neighbours, normalized. Direction to push a garment out without folding it.
   */
  private smoothNormals(data: MeshData, normals: Float32Array, weld: Uint32Array | null, iterations: number): Float32Array {
    const map = data.map, n = map.length;
    let perShape = smoothedNormals.get(normals);
    if (!perShape) smoothedNormals.set(normals, (perShape = new Map()));
    let cached = perShape.get(data);
    if (!cached || cached.weld !== weld) {
      const first = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        const r = (weld ? weld[i] : i) * 3, s = map[i] * 3;
        first[r] += normals[s];
        first[r + 1] += normals[s + 1];
        first[r + 2] += normals[s + 2];
      }
      perShape.set(data, (cached = { weld, levels: [first], out: [] }));
    }
    const done = cached.out[iterations];
    if (done) return done;
    const { start, list } = this.renderRings(data, weld);
    const { levels } = cached;
    while (levels.length <= iterations) {
      const cur = levels[levels.length - 1];
      const next = new Float32Array(n * 3);
      for (let v = 0; v < n; v++) {
        if (start[v + 1] === start[v]) continue;
        let x = cur[v * 3], y = cur[v * 3 + 1], z = cur[v * 3 + 2];
        for (let k = start[v]; k < start[v + 1]; k++) {
          const u = list[k] * 3;
          x += cur[u];
          y += cur[u + 1];
          z += cur[u + 2];
        }
        const l = Math.hypot(x, y, z) || 1;
        next[v * 3] = x / l;
        next[v * 3 + 1] = y / l;
        next[v * 3 + 2] = z / l;
      }
      levels.push(next);
    }
    const cur = levels[iterations];
    const out = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const r = (weld ? weld[i] : i) * 3;
      const l = Math.hypot(cur[r], cur[r + 1], cur[r + 2]) || 1;
      out[i * 3] = cur[r] / l;
      out[i * 3 + 1] = cur[r + 1] / l;
      out[i * 3 + 2] = cur[r + 2] / l;
    }
    cached.out[iterations] = out;
    return out;
  }

  /** Render-vertex neighbours over the mesh's triangles (CSR), with welded seams as one vertex (the first of each group). */
  private renderRings(data: MeshData, weld: Uint32Array | null): { start: Uint32Array; list: Uint32Array } {
    let rings = sharedRings.get(data);
    if (rings) return rings;
    const n = data.map.length;
    const sets: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
    const g = (i: number) => (weld ? weld[i] : i);
    const idx = data.indices;
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const a = g(idx[t]), b = g(idx[t + 1]), c = g(idx[t + 2]);
      sets[a].add(b).add(c);
      sets[b].add(a).add(c);
      sets[c].add(a).add(b);
    }
    const start = new Uint32Array(n + 1);
    for (let i = 0; i < n; i++) start[i + 1] = start[i] + sets[i].size;
    const list = new Uint32Array(start[n]);
    for (let i = 0; i < n; i++) list.set([...sets[i]], start[i]);
    sharedRings.set(data, (rings = { start, list }));
    return rings;
  }

  /**
   * Per render vertex: the first render vertex at the same spot (0.1 mm: UV seams, and panels
   * sewn together), or null if no two share one. Found once, on the first shape (seams don't open or close with the body shape).
   */
  private seamWeld(data: MeshData, positions: Float32Array): Uint32Array | null {
    let weld = sharedWelds.get(data);
    if (weld !== undefined) return weld;
    weld = seamWeldOf(data.map, positions);
    sharedWelds.set(data, weld);
    return weld;
  }

  /** Shown garments cut from the body, as a key (fitted garments are lifted over them, see liftOf). */
  private liftKey = "";
  private readonly lifts = new Map<string, Float32Array | null>();

  /**
   * Extra lift per proxy vertex for fitted garments (proxies): where one lies over a shown garment
   * closer to the body than that garment's outer surface, it is pushed out to sit on top of it
   * instead of cutting into it. Under it are the body-cut garments (a T-shirt over jeans) and the
   * fitted ones worn further in (a skirt over a chemise, see `innerProxies`). Parts that hang
   * further out stay put.
   */
  private liftOf(data: MeshData, shape: ActorShape): Float32Array | null {
    const src = data.def.source;
    // Solid pieces (beads, plumes; tag "solid") keep their shape: a lift along each vertex normal would swell them.
    if (data.def.role !== "garment" || src.kind !== "proxy" || data.def.tags?.includes("tucked") || data.def.tags?.includes("solid")) return null;
    let lift = this.lifts.get(data.def.name);
    if (lift !== undefined) return lift;
    this.lifts.set(data.def.name, null); // no cycles (inner garments never reach back out)
    lift = null;
    const binding = this.runtime.proxies.get(src.proxy);
    const fitted = shape.proxies.get(src.proxy);
    const garmentOf = this.runtime.garmentVertexOf;
    const under = this.underThickness();
    const inner = this.innerHeights(data, shape);
    if (binding && fitted && ((garmentOf && under) || inner)) {
      const n = binding.def.vertexCount;
      lift = new Float32Array(n);
      const { refs, weights } = binding;
      const P = shape.positions, N = shape.normals;
      const own = data.def.inflate ?? 0;
      const top = [0, 0, 0];
      // How far the surface at `top` (weighted over `wsum`) lies outside the garment here, along the garment's normal.
      const gapTo = (i: number, wsum: number) => {
        let gap = 0;
        for (let c = 0; c < 3; c++) gap += (top[c] / wsum - fitted.positions[i * 3 + c]) * fitted.normals[i * 3 + c];
        return gap;
      };
      for (let i = 0; i < n; i++) {
        let best = -Infinity;
        if (garmentOf && under) {
          // The body-cut garment's outer surface under this vertex (weighted over its body anchors).
          let wsum = 0;
          top[0] = top[1] = top[2] = 0;
          for (let k = 0; k < 3; k++) {
            const g = garmentOf[refs[i * 3 + k]], w = weights[i * 3 + k];
            if (g === 0xffffffff || !under[g] || w <= 0) continue;
            wsum += w;
            for (let c = 0; c < 3; c++) top[c] += w * (P[g * 3 + c] + N[g * 3 + c] * under[g]);
          }
          if (wsum >= 0.5) best = gapTo(i, wsum);
        }
        if (inner) {
          // The outer surface of the fitted garments worn under it, over the same body anchors.
          let wsum = 0;
          top[0] = top[1] = top[2] = 0;
          for (let k = 0; k < 3; k++) {
            const b = refs[i * 3 + k], w = weights[i * 3 + k], h = inner[b];
            if (!h || w <= 0) continue;
            wsum += w;
            for (let c = 0; c < 3; c++) top[c] += w * (P[b * 3 + c] + N[b * 3 + c] * h);
          }
          if (wsum >= 0.5) best = Math.max(best, gapTo(i, wsum));
        }
        if (best > -Infinity) lift[i] = Math.min(MAX_LIFT, Math.max(0, best + 0.003 - own));
      }
      lift = evenLift(lift, refs, weights, this.runtime.manifest.vertexCount);
    }
    this.lifts.set(data.def.name, lift);
    return lift;
  }

  /**
   * Per base vertex: how far out the shown fitted garments worn under `data` reach there (along
   * the body's normal, with their own lift and thickness), 0 where none; null if none is shown.
   * "Under" is the drawing order: a lower layer, or the same layer earlier in the outfit.
   */
  private innerHeights(data: MeshData, shape: ActorShape): Float32Array | null {
    const mine = this.depthOrder(data);
    let heights: Float32Array | null = null;
    const done = new Set<string>([(data.def.source as { proxy: string }).proxy]);
    for (const other of this.rendered) {
      const { def } = other;
      if (def.role !== "garment" || def.source.kind !== "proxy" || !this.shown.has(def.name) || done.has(def.source.proxy)) continue;
      if (this.depthOrder(other) >= mine) continue;
      done.add(def.source.proxy);
      const binding = this.runtime.proxies.get(def.source.proxy), fitted = shape.proxies.get(def.source.proxy);
      if (!binding || !fitted) continue;
      const lift = this.liftOf(other, shape), own = def.inflate ?? 0;
      const { refs, weights } = binding;
      const P = shape.positions, N = shape.normals, F = fitted.positions, FN = fitted.normals;
      heights ??= new Float32Array(this.runtime.manifest.vertexCount);
      for (let i = 0; i < binding.def.vertexCount; i++) {
        const d = own + (lift ? lift[i] : 0);
        for (let k = 0; k < 3; k++) {
          // Only the anchors that carry the vertex: a far one would spread the garment's reach.
          if (weights[i * 3 + k] < 0.25) continue;
          const b = refs[i * 3 + k];
          let h = 0;
          for (let c = 0; c < 3; c++) h += (F[i * 3 + c] + FN[i * 3 + c] * d - P[b * 3 + c]) * N[b * 3 + c];
          if (h >= 0 && h <= MAX_REACH) heights[b] = Math.max(heights[b], h, 1e-6); // 0 is none: on the skin is still a garment
        }
      }
    }
    // An outer garment's triangle spans several body vertices: spread each height over its
    // neighbours, so the outer surface clears the inner one between its own vertices too.
    return heights && this.dilate(heights, LIFT_RINGS);
  }

  private neighbours?: { start: Uint32Array; list: Uint32Array };

  /** Base-vertex neighbours over the body's triangles (CSR), built once. */
  private baseNeighbours(): { start: Uint32Array; list: Uint32Array } {
    if (this.neighbours) return this.neighbours;
    const known = sharedNeighbours.get(this.runtime);
    if (known) return (this.neighbours = known);
    const n = this.runtime.manifest.vertexCount;
    const sets: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
    for (const data of this.runtime.meshes) {
      if (data.def.role !== "body" || data.def.source.kind !== "base" || data.stencil) continue;
      const { map, indices } = data;
      for (let t = 0; t + 2 < indices.length; t += 3) {
        const a = map[indices[t]], b = map[indices[t + 1]], c = map[indices[t + 2]];
        sets[a].add(b).add(c);
        sets[b].add(a).add(c);
        sets[c].add(a).add(b);
      }
    }
    const start = new Uint32Array(n + 1);
    for (let i = 0; i < n; i++) start[i + 1] = start[i] + sets[i].size;
    const list = new Uint32Array(start[n]);
    for (let i = 0; i < n; i++) list.set([...sets[i]], start[i]);
    this.neighbours = { start, list };
    sharedNeighbours.set(this.runtime, this.neighbours);
    return this.neighbours;
  }

  /** Max-filter of per-base-vertex heights over `rings` rings of body neighbours (0 stays "none" unless a neighbour has one). */
  private dilate(heights: Float32Array, rings: number): Float32Array {
    const { start, list } = this.baseNeighbours();
    let cur = heights;
    for (let r = 0; r < rings; r++) {
      const next = cur.slice();
      for (let v = 0; v < cur.length; v++) {
        const h = cur[v];
        if (!h) continue;
        for (let k = start[v]; k < start[v + 1]; k++) if (next[list[k]] < h) next[list[k]] = h;
      }
      cur = next;
    }
    return cur;
  }

  /** Where a garment is drawn among the worn ones, inner first: its layer, then its place in the outfit on that layer. */
  private depthOrder(data: MeshData): number {
    const known = this.depthMemo.get(data);
    if (known !== undefined) return known;
    const order = this.depthOrderOf(data);
    this.depthMemo.set(data, order);
    return order;
  }

  /** depthOrder per mesh, until the outfit order or the meshes change (the layer fit asks for it per vertex pair). */
  private readonly depthMemo = new Map<MeshData, number>();

  private depthOrderOf(data: MeshData): number {
    const layer = garmentLayer(data.def);
    const name = data.def.lodOf ?? data.def.name;
    let rank = 0;
    for (const n of this.garmentOrder) {
      if (n === name) break;
      const other = this.data.get(n);
      if (other && garmentLayer(other.def) === layer) rank++;
    }
    return layer + rank * 0.25;
  }

  private underCache?: Float32Array | null;

  /** Per base vertex: thickness (inflate) of the thickest shown body-cut garment there, null if none is shown. */
  private underThickness(): Float32Array | null {
    if (this.underCache !== undefined) return this.underCache;
    let under: Float32Array | null = null;
    for (const data of this.rendered) {
      const { def } = data;
      if (def.role !== "garment" || def.source.kind !== "base" || !this.shown.has(def.name) || !def.inflate) continue;
      under ??= new Float32Array(this.runtime.manifest.vertexCount);
      // Also just past a hem cut (those triangles are still partly drawn), fading out over 2 cm so the lift has no step.
      for (let i = 0; i < data.map.length; i++) {
        const t = data.clip ? Math.min(1, Math.max(0, 1 + data.clip[i] / 0.02)) : 1;
        under[data.map[i]] = Math.max(under[data.map[i]], def.inflate * t);
      }
    }
    return (this.underCache = under);
  }

  /** Re-lifts fitted garments when the shown body-cut garments change. */
  private updateLifts(): void {
    // By what is worn, not by mesh: a new detail level draws other meshes of the same garments.
    const worn = new Set<string>();
    for (const d of this.rendered)
      if (d.def.role === "garment" && this.shown.has(d.def.name)) worn.add(d.def.source.kind === "proxy" ? `p:${d.def.source.proxy}` : d.def.lodOf ?? d.def.name);
    const key = `${[...worn].sort().join(",")}|${this.garmentOrder.join(",")}`;
    if (key === this.liftKey) return;
    this.liftKey = key;
    this.lifts.clear();
    this.underCache = undefined;
    const shape = this.lastShape;
    if (shape) for (const data of this.rendered) if (data.def.role === "garment" && data.def.source.kind === "proxy" && this.includes(shape, data)) this.writePositions(data, shape);
  }

  /** Iris colour preset (see IRIS_PRESETS) or custom hue/saturation/lightness factors. */
  setIris(preset: keyof typeof IRIS_PRESETS | { hue: number; sat: number; light: number }): void {
    const p = typeof preset === "string" ? IRIS_PRESETS[preset] : preset;
    this.eye.uIrisHue.value = p.hue;
    this.eye.uIrisSat.value = p.sat;
    this.eye.uIrisLight.value = p.light;
  }

  /** Writes a new shape into the GPU buffers and re-binds the skeleton to it. */
  applyShape(shape: ActorShape): void {
    this.lastShape = shape;
    this.lifts.clear();
    // Meshes not made yet are filled when they are; meshes the shape doesn't include keep their last fit (and are not drawn).
    for (const data of this.rendered) if (this.meshes.has(data.def.name) && this.includes(shape, data)) this.writePositions(data, shape);
    // Which meshes the shape includes decides what is drawn; the skin cut is redone either way.
    this.shownKey = "";
    this.updateVisibility();
    this.measureEyes(shape);
    if (shape.skeleton && this.skeleton) this.rebind(shape.skeleton);
    if (this.crowdDirty) this.buildCrowd();
    else this.fillCrowd();
  }

  private static readonly LEGS: [string, string][] = [
    ["thigh_l", "calf_l"],
    ["calf_l", "foot_l"],
    ["thigh_r", "calf_r"],
    ["calf_r", "foot_r"],
  ];

  /** Capsule radius per leg bone: how far the body surface sits from the bone (80th percentile). */
  private measureLegs(shape: ActorShape): void {
    this.legRadii.clear();
    const sk = shape.skeleton!;
    const garments = this.rendered.filter(d => d.def.role === "garment" && this.shown.has(d.def.name));
    const loose = garments.filter(d => this.usesColliders(d));
    if (!loose.length) return;
    const first = Math.min(...loose.map(d => this.depthOrder(d)));
    const inner = garments.filter(d => this.depthOrder(d) < first && !this.usesColliders(d));
    const body = this.runtime.meshes.find((m) => m.def.role === "body" && !m.stencil && m.joints);
    if (!body?.joints || !body.weights) return;
    for (const [bone, child] of ThreeActor.LEGS) {
      const bi = sk.names.indexOf(bone), ci = sk.names.indexOf(child);
      if (bi < 0 || ci < 0) continue;
      const a = new THREE.Vector3(...sk.heads[bi]), b = new THREE.Vector3(...sk.heads[ci]);
      const seg = new THREE.Line3(a, b), p = new THREE.Vector3(), c = new THREE.Vector3();
      const d: number[] = [];
      for (let i = 0; i < body.map.length; i++) {
        let w = 0;
        for (let k = 0; k < 4; k++) if (body.joints[i * 4 + k] === bi) w = body.weights[i * 4 + k];
        if (w < 0.6) continue;
        const v = body.map[i] * 3;
        p.set(shape.positions[v], shape.positions[v + 1], shape.positions[v + 2]);
        seg.closestPointToPoint(p, true, c);
        d.push(p.distanceTo(c));
      }
      d.sort((x, y) => x - y);
      if (d.length) {
        const skin = d[Math.floor(d.length * 0.8)] + 0.012;
        this.legRadii.set(bone, fitLeg(seg, skin, inner.map(m => ({ geometry: this.meshes.get(m.def.name)!.geometry, joint: bi }))));
      }
    }
  }

  /**
   * Loose garments (skirts, dresses, robes, tunics: the ones hung between the legs) swing as the
   * character moves and turns (see ClothSway). On by default; off, they hang as skinned. Costs one
   * small spring per character on the CPU and a few instructions per loose-garment vertex.
   */
  get clothMotion(): boolean {
    return this.swaying;
  }
  set clothMotion(on: boolean) {
    this.swaying = on;
    if (!on) {
      this.clothSway.reset();
      this.colliders.uSway.value.set(0, 0, 0);
    }
  }
  private swaying = true;
  readonly clothSway = new ClothSway();

  private updateColliders(dt = 0): void {
    const { uCapA, uCapB } = this.colliders;
    this.object.updateMatrixWorld(true);
    const inv = new THREE.Matrix4().copy(this.object.matrixWorld).invert();
    const world = (name: string, out: THREE.Vector3) => {
      const bone = this.bones.find((b) => b.name === name);
      return bone ? out.setFromMatrixPosition(bone.matrixWorld) : null;
    };
    const pos = (name: string, out: THREE.Vector3) => (world(name, out) ? out.applyMatrix4(inv) : null);
    const a = new THREE.Vector3(), b = new THREE.Vector3();
    pos("pelvis", this.colliders.uCenter.value);
    if (this.swaying && world("thigh_l", a) && world("thigh_r", b)) {
      // The cloth hangs from between the hip joints; their line gives the hips' heading.
      const hips = a.clone().add(b).multiplyScalar(0.5);
      const sway = this.clothSway;
      sway.step(hips, Math.atan2(b.x - a.x, b.z - a.z), dt);
      this.colliders.uPivot.value.copy(hips).applyMatrix4(inv);
      // The tilt into model space (a direction: the actor's own rotation only).
      const q = this.object.getWorldQuaternion(new THREE.Quaternion()).invert();
      const t = new THREE.Vector3(sway.tilt.x, 0, sway.tilt.y).applyQuaternion(q);
      this.colliders.uSway.value.set(t.x, sway.twist, t.z);
    }
    ThreeActor.LEGS.slice(0, MAX_COLLIDERS).forEach(([bone, child], i) => {
      const fit = this.legRadii.get(bone);
      if (!fit || !pos(bone, a) || !pos(child, b)) {
        uCapA.value[i].w = 0;
        return;
      }
      const r = poseLeg(a, b, bone.startsWith("thigh"), fit);
      uCapA.value[i].set(a.x, a.y, a.z, r);
      uCapB.value[i].copy(b);
    });
  }

  private source(shape: ActorShape, data: MeshData) {
    if (data.stencil) return shape.meshes.get(data.def.name)!;
    return data.def.source.kind === "base" ? shape : shape.proxies.get(data.def.source.proxy)!;
  }

  /**
   * Loads deltas (from `Human.faceDelta` / `ActorRuntime.surfaceDelta`) into a
   * morph channel. Blend it every frame with `setMorphWeight`.
   * Recompute the delta after the shape changes.
   */
  setMorph(channel: (typeof ThreeActor.MORPHS)[number], delta: SurfaceDelta | null): void {
    const k = ThreeActor.MORPHS.indexOf(channel);
    for (const data of this.rendered) {
      const mesh = this.meshes.get(data.def.name);
      if (mesh) this.fillMorph(mesh, data, k, delta);
    }
    this.lastDeltas.set(channel, delta);
    this.setPartMorph(channel, delta);
  }

  /** Writes a face-morph delta into one mesh's morph channel `k` (zero for null, or a delta that lacks the mesh). */
  private fillMorph(mesh: THREE.SkinnedMesh, data: MeshData, k: number, delta: SurfaceDelta | null): void {
    const g = mesh.geometry;
    const arrays = morphArrays(g, k);
    if (!arrays) return;
    const mp = arrays.positions;
    const mn = arrays.normals!;
    const src = delta && (data.stencil || data.def.source.kind === "proxy" ? delta.meshes.get(data.def.name) : delta);
    const map = data.map;
    if (!src) {
      clearDeltas(mp, map.length);
      clearDeltas(mn, map.length);
    } else {
      for (let i = 0; i < map.length; i++) {
        const s = map[i] * 3;
        setDelta(mp, i, src.positions[s], src.positions[s + 1], src.positions[s + 2]);
        setDelta(mn, i, src.normals[s], src.normals[s + 1], src.normals[s + 2]);
      }
    }
    morphsChanged(g, k);
    // Keep the weights of the other channels (a new mesh starts at 0).
    const body = [...this.meshes.values()].find((m) => m !== mesh && m.morphTargetInfluences);
    if (mesh.morphTargetInfluences && body?.morphTargetInfluences) mesh.morphTargetInfluences.splice(0, body.morphTargetInfluences.length, ...body.morphTargetInfluences);
  }

  /**
   * Loads a face rig (from `Human.faceRig`, built on the current shape): every face unit as its
   * own GPU morph, blended with `setFaceUnits`. Null switches it off and frees its texture.
   * Rebuild it after the shape changes. Independent of the morph channels (`setMorph`).
   */
  setFaceRig(rig: FaceRig | null): void {
    setFaceRigTexture(this.face, rig);
    const had = !!this.rig;
    this.rig = rig;
    if (!rig && !had) return;
    for (const data of this.rendered) {
      const mesh = this.meshes.get(data.def.name);
      if (mesh && this.morphable(data)) this.applyFaceRig(mesh, rig ? faceSlotsFor(rig, faceSpace(data), data.map) : null);
    }
    this.applyPartsRig(rig);
  }

  /**
   * After `setFaceRig`: uploads the rig's texture to `renderer` now and frees its CPU copy (the
   * rig's `data` and the texture's image), about 7 MB a character. The slots stay. Returns whether
   * it did; do it again after the next `setFaceRig`.
   */
  releaseFaceRigData(renderer: unknown): boolean {
    if (!this.rig || !releaseFaceRigTexture(this.face, renderer)) return false;
    this.rig.data = new Uint16Array(0);
    return true;
  }

  /** Face slots for the parts that follow the skin (beards, tusks), from their base-vertex anchors. */
  private applyPartsRig(rig: FaceRig | null): void {
    for (const mesh of this.parts.values()) {
      const anchors = mesh.userData.anchors as Uint32Array | undefined;
      if (anchors) this.applyFaceRig(mesh, rig ? faceSlotsFor(rig, BASE_SPACE, anchors) : null);
    }
  }

  /** The loaded face rig's unit names, in weight order (empty without one). */
  faceUnits(): string[] {
    return this.rig?.units ?? [];
  }

  /**
   * Weights of the face rig's units, in `faceUnits` order, or by unit name (units left out are 0).
   * Cheap: it only sets uniforms, the GPU does the rest.
   */
  setFaceUnits(weights: ArrayLike<number> | Record<string, number>): void {
    const w = this.face.uFaceW.value;
    w.fill(0);
    const units = this.rig?.units ?? [];
    if (typeof (weights as ArrayLike<number>).length === "number") {
      const a = weights as ArrayLike<number>;
      for (let i = 0; i < Math.min(a.length, w.length); i++) w[i] = a[i];
    } else {
      const r = weights as Record<string, number>;
      for (let i = 0; i < Math.min(units.length, w.length); i++) w[i] = r[units[i]] ?? 0;
    }
  }

  private morphable(data: MeshData): boolean {
    return followsFace(data.def) && !this.runtime.manifest.extra?.animal;
  }

  /** Gives one mesh its face slots (null: none) and its material the rig shader. */
  private applyFaceRig(mesh: THREE.SkinnedMesh, slots: Float32Array | null): void {
    const changed = setFaceSlots(mesh.geometry, slots);
    const material = mesh.material as THREE.Material;
    if (slots && !material.userData.faceRig) (this.kit.faceRig ?? webglMaterials.faceRig)!(material, this.face);
    if (changed) {
      mesh.geometry.dispose(); // new vertex layout: rebuild the draw state
      material.needsUpdate = true;
    }
  }

  setMorphWeight(channel: (typeof ThreeActor.MORPHS)[number], weight: number): void {
    const k = ThreeActor.MORPHS.indexOf(channel);
    for (const mesh of this.meshes.values()) if (mesh.morphTargetInfluences) mesh.morphTargetInfluences[k] = weight;
    for (const mesh of this.parts.values()) if (mesh.morphTargetInfluences) mesh.morphTargetInfluences[k] = weight;
  }


  /**
   * Per mesh vertex, 1 where something drawn over it covers it (see `setTuck`), by mesh name; absent
   * or null where nothing does.
   */
  private readonly tucks = new Map<string, Uint8Array | null>();
  /**
   * Tucks covered surfaces in (`writePositions`): what lies under another garment sinks toward the
   * body, so the triangles along the covering edge, which are still drawn, slope in under it instead
   * of poking out (a T-shirt at the jeans' waist, socks in shoes, skin at every hem). On by default;
   * costs a position rewrite of the affected meshes when the outfit changes, nothing per frame.
   */
  get tuckCovered(): boolean {
    return this.tucking;
  }
  set tuckCovered(on: boolean) {
    if (on === this.tucking) return;
    this.tucking = on;
    this.shownKey = "";
    this.updateVisibility();
  }
  private tucking = true;

  private setTuck(data: MeshData, hide: HiddenBase, base: (i: number) => number): void {
    const name = data.def.name;
    const old = this.tucks.get(name) ?? null;
    let next: Uint8Array | null = null;
    if (this.tucking && hide.size) {
      next = new Uint8Array(data.map.length);
      let any = false;
      for (let i = 0; i < next.length; i++) if (hide.has(base(i))) (next[i] = 1), (any = true);
      if (!any) next = null;
    }
    if (old === next || (old && next && old.length === next.length && old.every((v, i) => v === next![i]))) return;
    this.tucks.set(name, next);
    if (this.lastShape && this.includes(this.lastShape, data)) this.writePositions(data, this.lastShape);
  }

  /**
   * Drops triangles hidden under visible garments to avoid poke-through: skin
   * under any garment (e.g. feet under socks), and body-following garments
   * (briefs, bra, tights, …) under a garment on a higher layer.
   */
  private updateHiddenSkin(): void {
    const level = this.level;
    const covers: { layer: number; verts: Uint32Array }[] = [];
    for (const data of this.rendered)
      if (data.hidesBaseVertices && this.shown.has(data.def.name)) covers.push({ layer: this.depthOrder(data), verts: data.hidesBaseVertices });
    const geometric = this.layerFit ? this.garmentCover(level) : new Map<string, Uint8Array>();
    // Base vertices covered by the layers over a given one, marked once per layer (a Set rebuilt per mesh cost ~10 ms a character).
    const hideOf = new Map<number, HiddenBase>();
    const vertexCount = this.runtime.manifest.vertexCount;
    const hideAt = (layer: number): HiddenBase => {
      let h = hideOf.get(layer);
      if (h) return h;
      const marks = new Uint8Array(vertexCount);
      let size = 0;
      for (const c of covers) if (c.layer > layer) for (const v of c.verts) if (!marks[v]) (marks[v] = 1), size++;
      hideOf.set(layer, (h = { size, has: (v: number) => marks[v] === 1 }));
      return h;
    };
    for (const data of this.rendered) {
      const { def } = data;
      const mesh = this.meshes.get(def.name);
      if (!mesh) continue;
      const isGarment = def.role === "garment" && def.source.kind === "base";
      // Fitted garments under a fitted one (trousers in boots, a chemise under a gown) lose the
      // triangles it covers, as body-cut ones do: else they poke through where the two cross.
      const fitted = def.role === "garment" && def.source.kind === "proxy" && !!data.dominant;
      if (def.role !== "body" && !isGarment && !fitted) {
        this.useIndices(mesh, data, level);
        continue;
      }
      if (fitted && !this.shown.has(def.name)) continue;
      // Hidden garments keep their last index list; it is rebuilt when they are shown.
      if (isGarment && !this.shown.has(def.name)) continue;
      // Covered by what is drawn over it: a higher layer, or the same layer later in the outfit (shoes over socks).
      const hide = hideAt(this.depthOrder(data));
      const { map, dominant } = data;
      const indices = lodIndices(data, level);
      const base = (i: number) => (dominant ? dominant[map[i]] : map[i]);
      this.setTuck(data, hide, base);
      // Garments with a hem cut fade out around covered vertices per pixel instead of losing whole triangles.
      if (isGarment && data.clip) {
        this.useIndices(mesh, data, level);
        const attr = mesh.geometry.getAttribute("clipValue") as THREE.BufferAttribute;
        const values = attr.array as Float32Array;
        // Barely below zero: the cut sits right at the covered vertices, so no gap opens below the covering hem.
        for (let i = 0; i < map.length; i++) values[i] = hide.has(map[i]) ? -0.002 : data.clip[i];
        attr.needsUpdate = true;
        continue;
      }
      const out = new Uint32Array(indices.length);
      const inside = geometric.get(def.name);
      let n = 0;
      for (let t = 0; t < indices.length; t += 3) {
        if (hide.size && hide.has(base(indices[t])) && hide.has(base(indices[t + 1])) && hide.has(base(indices[t + 2]))) continue;
        if (inside && inside[indices[t]] && inside[indices[t + 1]] && inside[indices[t + 2]]) continue;
        out[n++] = indices[t];
        out[n++] = indices[t + 1];
        out[n++] = indices[t + 2];
      }
      if (n === indices.length) this.useIndices(mesh, data, level); // nothing covered: the shared list
      else mesh.geometry.setIndex(new THREE.BufferAttribute(out.slice(0, n), 1));
    }
    if (this.lods[level].merge) {
      // Merged into the crowd mesh: hide the parts now, rebuild the merged mesh before the next frame.
      for (const data of this.rendered) if (this.mergeable(data) && this.shown.has(data.def.name)) this.meshes.get(data.def.name)!.visible = false;
      this.crowdDirty = true;
    } else if (this.crowd) this.dropCrowd();
  }

  /**
   * Whether worn layers are fitted to each other (on by default): inner garments lose what outer ones
   * cover all round, and crossing layers are pulled in or pushed out until they clear (resolveCrossings).
   * Off only to measure what the fit does (scripts/penetration.mjs NOFIX=1). Takes effect on the next wear.
   */
  layerFit = true;

  /**
   * Fitted garments held to the posed body every frame (on by default, see shells.ts): each layer stays
   * over the skin and over the layers under it whatever the pose. Costs some CPU per frame (the body's
   * skinning at the garments' anchors, and each garment vertex). Loose garments (robes, skirts) keep the
   * leg colliders instead. Off: garments are skinned on their own, as before.
   */
  get garmentShells(): boolean {
    return this.shellsOn;
  }
  set garmentShells(on: boolean) {
    if (on === this.shellsOn) return;
    this.shellsOn = on;
    this.shellBound = null;
    if (!on) this.restoreShells();
  }
  private shellsOn = true;
  /** Layer spacing for the shells (the rest-pose layer fit has already cleared most crossings here). */
  private shellOptions: ShellOptions = {};
  /** Rest (bind-pose) positions of shell garments, as writePositions last wrote them. */
  private readonly shellRest = new Map<string, Float32Array>();
  private shellBound: ShellGarment[] | null = null;
  private shellCache: ShellCache = {};
  private shellDq?: Float64Array;
  private shellBody?: Float32Array;

  /** The rest body as drawn: the base shape with the skin sunk where resolveCrossings sank it under a garment. */
  private sunkBody(shape: ActorShape): Float32Array {
    const P = Float32Array.from(shape.positions), N = shape.normals;
    const sink = new Float32Array(this.runtime.manifest.vertexCount);
    for (const d of this.rendered) {
      const clear = d.def.role === "body" ? this.clearance.get(d.def.name) : undefined;
      if (!clear) continue;
      for (let i = 0; i < clear.length; i++) {
        const b = d.dominant ? d.dominant[d.map[i]] : d.map[i];
        if (clear[i] < sink[b]) sink[b] = clear[i];
      }
    }
    for (let b = 0; b < sink.length; b++) if (sink[b]) for (let c = 0; c < 3; c++) P[b * 3 + c] += N[b * 3 + c] * sink[b];
    return P;
  }

  /** Proxy garments: the ones held to the body as shells (loose ones only off the legs, see holdOf). */
  private heldToBody(data: MeshData): boolean {
    return data.def.role === "garment" && data.def.source.kind === "proxy" && !data.stencil;
  }

  /**
   * Per render vertex of a loose garment, how far it is held to the body: 1 where it hangs from the torso
   * or arms, 0 on the legs (there it swings and the leg colliders push it).
   */
  private holdOf(data: MeshData, refs: Uint32Array): Float32Array | null {
    if (!this.usesColliders(data)) return null;
    const skin = this.bodySkin();
    const names = this.runtime.manifest.skeleton?.bones.map((b) => b.name) ?? [];
    return legHold(data.map, refs, legShare(skin?.joints ?? [], skin?.weights ?? [], skin ? this.runtime.manifest.vertexCount : 0, names), this.baseNeighbours());
  }

  /** A loose garment's per-vertex clothHeld attribute (colliders.ts); null clears it to 0 (all free). */
  private setClothHeld(name: string, hold: Float32Array | null): void {
    const g = this.meshes.get(name)?.geometry;
    if (!g) return;
    let attr = g.getAttribute("clothHeld") as THREE.BufferAttribute | undefined;
    const n = g.getAttribute("position").count;
    if (!attr || attr.count !== n) g.setAttribute("clothHeld", (attr = new THREE.BufferAttribute(new Float32Array(n), 1)));
    const a = attr.array as Float32Array;
    if (hold && hold.length === n) a.set(hold);
    else a.fill(0);
    attr.needsUpdate = true;
  }

  /** Puts the rest positions back into the shell garments' geometry (before anything reads them as rest). */
  private restoreShells(): void {
    for (const s of this.shellBound ?? []) if (s.hold) this.setClothHeld(s.name, null);
    for (const mesh of this.meshes.values()) setClothLayerDepth(mesh.material as THREE.Material, 0);
    for (const [name, rest] of this.shellRest) {
      const pos = this.meshes.get(name)?.geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
      if (!pos || pos.array.length !== rest.length) continue;
      (pos.array as Float32Array).set(rest);
      pos.needsUpdate = true;
    }
  }

  /** The body's skinning per base vertex, null if none. */
  private bodySkin(): { joints: Uint16Array; weights: Float32Array } | null {
    const { baseJoints, baseWeights } = this.runtime;
    return baseJoints && baseWeights ? { joints: baseJoints, weights: baseWeights } : null;
  }

  /** Holds the shown shell garments to the posed body (see garmentShells). */
  private updateShells(): void {
    const shape = this.lastShape;
    const skin = this.bodySkin();
    if (!shape || !skin || !this.skeleton || this.lods[this.level].merge) return;
    if (!this.shellBound) {
      const inputs: ShellInput[] = [];
      for (const data of this.rendered) {
        const name = data.def.name;
        const rest = this.shellRest.get(name);
        const mesh = this.meshes.get(name);
        if (!rest || !mesh || !this.shown.has(name) || !this.heldToBody(data)) continue;
        const binding = this.runtime.proxies.get((data.def.source as { proxy: string }).proxy);
        const pos = mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
        if (!binding || pos.array.length !== rest.length) continue;
        inputs.push({
          name,
          order: this.depthOrder(data),
          rest,
          map: data.map,
          refs: binding.refs,
          weights: binding.weights,
          weld: this.seamWeld(data, this.source(shape, data).positions),
          joints: mesh.geometry.getAttribute("skinIndex").array,
          skinWeights: mesh.geometry.getAttribute("skinWeight").array,
          positions: pos.array as Float32Array,
          hold: this.holdOf(data, binding.refs),
          tucked: this.tucks.get(name) ?? null,
        });
      }
      // Body-cut garments (tights, socks, briefs) lie on the skin under the held ones.
      const under = this.rendered
        .filter((d) => d.def.role === "garment" && d.def.source.kind === "base" && this.shown.has(d.def.name) && this.meshes.has(d.def.name))
        .map((d) => ({ order: this.depthOrder(d), rest: this.meshes.get(d.def.name)!.geometry.getAttribute("position").array as Float32Array, base: d.map }));
      const tris = this.baseBody();
      if (!tris) return;
      this.shellBody = this.sunkBody(shape);
      this.shellBound = bindShells(inputs, bodySurface(this.shellBody, shape.normals, this.runtime.manifest.vertexCount, tris, this.baseNeighbours()), under, this.shellOptions);
      // Loose garments: the parts held to the body are neither swung nor pushed by the leg colliders.
      for (const s of this.shellBound) if (s.hold) this.setClothHeld(s.name, s.hold);
      // Outer layers win the depth test over inner ones by a few millimetres per layer.
      const cloth = this.rendered.filter((d) => d.def.role === "garment" && this.shown.has(d.def.name) && this.meshes.has(d.def.name));
      const depths = clothLayerDepths(cloth.map((d) => this.depthOrder(d)));
      cloth.forEach((d, i) => setClothLayerDepth(this.meshes.get(d.def.name)!.material as THREE.Material, this.lods[this.level].merge ? 0 : depths[i]));
      this.shellCache = {};
    }
    if (!this.shellBound.length) return;
    this.object.updateMatrixWorld(true);
    this.skeleton.update();
    const bones = this.skeleton.bones.length;
    this.shellDq = boneDualQuats(this.skeleton.boneMatrices!, bones, this.shellDq);
    const affine = dqsAffine(this.shellDq);
    poseShells(this.shellBound, affine, this.shellBody ?? shape.positions, skin.joints, skin.weights, this.runtime.manifest.vertexCount, this.shellCache, () => affine);
    for (const s of this.shellBound) (this.meshes.get(s.name)!.geometry.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
  }

  /** Extra push-out per render vertex of a fitted garment (negative: pulled in), so layers clear each other (see resolveCrossings). */
  private readonly clearance = new Map<string, Float32Array>();

  /**
   * True for a garment modelled as several shells (a shoe with its lining and sole): most of its
   * vertices see the mesh itself again within a centimetre. Such a mesh can't be pushed out piece by
   * piece without tearing its shells apart, so resolveCrossings moves what is under it instead.
   */
  private isShell(data: MeshData, positions: ArrayLike<number>, indices: ArrayLike<number>): boolean {
    let shell = sharedShells.get(data);
    if (shell !== undefined) return shell;
    const n = data.map.length;
    const N = surfaceNormals(positions, indices, n);
    const grid = new TriangleGrid([{ positions, indices }]);
    let seen = 0, hits = 0;
    for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 2000))) {
      if (!N[i * 3] && !N[i * 3 + 1] && !N[i * 3 + 2]) continue;
      seen++;
      const e = 1e-4;
      if (grid.ray(positions[i * 3] + N[i * 3] * e, positions[i * 3 + 1] + N[i * 3 + 1] * e, positions[i * 3 + 2] + N[i * 3 + 2] * e, N[i * 3], N[i * 3 + 1], N[i * 3 + 2], 0.01) >= 0) hits++;
    }
    shell = seen > 0 && hits / seen > 0.3;
    sharedShells.set(data, shell);
    return shell;
  }

  /**
   * Makes each shown fitted garment clear the ones worn under it, on the fitted surfaces themselves
   * (the lifts in liftOf only see heights over the body's vertices, which miss creases, the sag
   * between vertices and stacks thicker than their reach). Inner garments first. Where a vertex of a
   * garment under this one lies outside it (a ray in from it meets this garment), that vertex is
   * pulled in under it: it is hidden there anyway, so the outer garment, the one that is seen, keeps
   * its shape. What the pull can't fix (it would go into the skin) moves the outer triangle out, as
   * does a vertex of this garment that lies under an inner one. Only where both points hang from
   * nearby skin under this garment, and the surfaces face the same way (not a sleeve beside the chest,
   * not a hand beside a skirt). Pushes spread over two rings and are welded at seams; a few passes,
   * as moving out can uncover the next crossing. Garments of several shells are never pushed.
   */
  private resolveCrossings(level: number): void {
    const shape = this.lastShape;
    const had = [...this.clearance.keys()];
    this.clearance.clear();
    if (!shape || !this.layerFit) return;
    for (const n of had) {
      const d = this.data.get(n);
      if (d && this.includes(shape, d)) this.writePositions(d, shape);
    }
    // Fitted garments, garments cut from the body, and the skin itself (innermost, never moved out).
    const worn = this.rendered
      .filter(
        (d) =>
          (d.def.role === "garment" || d.def.role === "body") &&
          (d.def.source.kind === "base" || !!d.dominant) &&
          this.shown.has(d.def.name) &&
          this.meshes.has(d.def.name) &&
          this.includes(shape, d) &&
          !seeThrough(d),
      )
      .map((d) => ({ d, order: d.def.role === "body" ? -Infinity : this.depthOrder(d) }))
      .sort((a, b) => a.order - b.order);
    if (worn.filter((w) => w.d.def.role === "garment").length < 1 || worn.length < 2) return;
    /** The base vertex a render vertex of `d` hangs from. */
    const anchorOf = (d: MeshData, i: number) => (d.dominant ? d.dominant[d.map[i]] : d.map[i]);
    const nb = this.baseNeighbours();
    const P = shape.positions, BN = shape.normals;
    const positionsOf = (d: MeshData) => this.meshes.get(d.def.name)!.geometry.getAttribute("position").array as Float32Array;
    // Surface normals per worn mesh, until its positions are written again (inner garments are met by every outer one, each pass).
    const normalsOf = new Map<MeshData, Float32Array>();
    const normals = (d: MeshData, P: Float32Array, idx: Uint32Array, w: Uint32Array | null) => {
      let N = normalsOf.get(d);
      if (!N) normalsOf.set(d, (N = surfaceNormals(P, idx, d.map.length, w)));
      return N;
    };
    const write = (d: MeshData) => {
      this.writePositions(d, shape);
      normalsOf.delete(d);
    };
    const clearOf = (d: MeshData) => {
      let c = this.clearance.get(d.def.name);
      if (!c) this.clearance.set(d.def.name, (c = new Float32Array(d.map.length)));
      return c;
    };
    for (const { d: outer, order } of worn) {
      if (outer.def.role !== "garment") continue;
      // Loose garments (hung between the legs, pushed out of the leg colliders) are not fitted to the skin:
      // the legs move under them, and only the skin they cover all round is cut (garmentCover).
      const loose = this.usesColliders(outer);
      const inners = worn.filter((w) => w.order < order && !(loose && w.d.def.role === "body")).map((w) => w.d);
      const fitted = outer.def.source.kind === "proxy";
      const binding = fitted ? this.runtime.proxies.get((outer.def.source as { proxy: string }).proxy) : undefined;
      if (!inners.length || (fitted && !binding)) continue;
      const idxO = lodIndices(outer, level);
      const nO = outer.map.length;
      const movable = !outer.def.tags?.includes("solid") && !outer.def.tags?.includes("tucked") && !this.isShell(outer, positionsOf(outer), idxO);
      // The body this garment covers: its main anchors (a cut garment: the body under what of it is drawn), less one ring (its hems and openings).
      const anchors = new Uint8Array(this.runtime.manifest.vertexCount);
      if (binding) {
        for (let i = 0; i < binding.refs.length; i++) if (binding.weights[i] >= 0.25) anchors[binding.refs[i]] = 1;
      } else for (const i of idxO) if (!outer.clip || outer.clip[i] >= 0) anchors[outer.map[i]] = 1;
      const cover = anchors.slice();
      for (let v = 0; v < anchors.length; v++)
        if (anchors[v])
          for (let k = nb.start[v]; k < nb.start[v + 1]; k++)
            if (!anchors[nb.list[k]]) {
              cover[v] = 0;
              break;
            }
      // Only the inner garments that reach under this one's cover.
      const under = inners.filter((d) => {
        for (let i = 0; i < d.map.length; i++) if (cover[anchorOf(d, i)]) return true;
        return false;
      });
      if (!under.length) continue;
      const weld = this.seamWeld(outer, this.source(shape, outer).positions);
      const rings = this.renderRings(outer, weld);
      // Only its triangles over its anchors can be met (a garment that is not moved keeps one grid).
      const nearCover = (t: number) => !anchors[anchorOf(outer, idxO[t * 3])] && !anchors[anchorOf(outer, idxO[t * 3 + 1])] && !anchors[anchorOf(outer, idxO[t * 3 + 2])];
      let fixedGrid: TriangleGrid | null = null;
      for (let pass = 0; pass < (movable ? CLEAR_PASSES : 1); pass++) {
        const PO = positionsOf(outer);
        const NO = normals(outer, PO, idxO, weld);
        const gridO = movable ? new TriangleGrid([{ positions: PO, indices: idxO, skip: nearCover }]) : (fixedGrid ??= new TriangleGrid([{ positions: PO, indices: idxO, skip: nearCover }]));
        const need = new Float32Array(nO);
        let pushed = false;
        const parts = under.map((d) => {
          const PI = positionsOf(d), idx = lodIndices(d, level);
          const src = d.def.source as { proxy?: string };
          const pullable = d.def.role === "body" || (!d.def.tags?.includes("solid") && !this.isShell(d, PI, idx));
          const w = this.seamWeld(d, this.source(shape, d).positions);
          return { d, P: PI, idx, N: normals(d, PI, idx, w), bind: src.proxy ? this.runtime.proxies.get(src.proxy) : undefined, pullable, weld: w };
        });
        // Inner vertices outside this garment: pulled in under it, or else it moves out past them.
        for (const part of parts) {
          const { d, P: PI, idx, N, bind } = part;
          const seen = new Uint8Array(d.map.length);
          let pull: Float32Array | null = null;
          for (let t = 0; t < idx.length; t++) {
            const u = idx[t];
            if (seen[u]) continue;
            seen[u] = 1;
            const au = anchorOf(d, u);
            if (!cover[au]) continue;
            const s = gridO.ray(PI[u * 3], PI[u * 3 + 1], PI[u * 3 + 2], -N[u * 3], -N[u * 3 + 1], -N[u * 3 + 2], CLEAR_REACH);
            if (s <= 0) continue;
            const hit = gridO.hit;
            const f = gridO.normal(hit);
            if (f[0] * N[u * 3] + f[1] * N[u * 3 + 1] + f[2] * N[u * 3 + 2] < 0.5) continue;
            let left = s + CLEAR_GAP;
            if (part.pullable) {
              // Room to go in: a fitted garment down to 1 mm over the skin it hangs from, a cut one onto
              // the skin, the skin itself (under a garment's rim: unseen) up to SKIN_SINK.
              let room = d.def.role === "body" ? SKIN_SINK : Math.max(0, (d.def.inflate ?? 0) - 0.001);
              if (bind) {
                const v = d.map[u] * 3;
                room = 0;
                for (let c = 0; c < 3; c++) {
                  let a = 0;
                  for (let k = 0; k < 3; k++) {
                    const r = bind.refs[v + k];
                    a += bind.weights[v + k] * (P[r * 3 + c] + BN[r * 3 + c] * 0.001);
                  }
                  room += (PI[u * 3 + c] - a) * N[u * 3 + c];
                }
              }
              const take = Math.max(0, Math.min(left, room));
              if (take > 0) {
                pull ??= new Float32Array(d.map.length);
                pull[u] = Math.max(pull[u], take);
                left -= take;
              }
            }
            if (left > 0.0005 && movable)
              for (let k = 0; k < 3; k++) {
                const v = idxO[hit * 3 + k];
                need[v] = Math.max(need[v], left);
                pushed = true;
              }
          }
          if (pull) {
            // Same pull at a seam's vertices, so the seam stays shut.
            const w = part.weld;
            if (w) {
              for (let i = 0; i < pull.length; i++) pull[w[i]] = Math.max(pull[w[i]], pull[i]);
              for (let i = 0; i < pull.length; i++) pull[i] = pull[w[i]];
            }
            const c = clearOf(d);
            for (let i = 0; i < pull.length; i++) c[i] -= pull[i];
            write(d);
          }
        }
        // This garment's vertices under an inner one: out past it.
        if (movable) {
          const gridI = new TriangleGrid(parts.map(({ d, P: PI, idx }) => ({ positions: PI, indices: idx, skip: (t: number) => !cover[anchorOf(d, idx[t * 3])] })));
          const firstTri: number[] = [];
          let count = 0;
          for (const { idx } of parts) firstTri.push((count += idx.length / 3));
          const seen = new Uint8Array(nO);
          for (let t = 0; t < idxO.length; t++) {
            const v = idxO[t];
            if (seen[v]) continue;
            seen[v] = 1;
            const av = anchorOf(outer, v);
            if (!cover[av]) continue;
            const s = gridI.ray(PO[v * 3], PO[v * 3 + 1], PO[v * 3 + 2], NO[v * 3], NO[v * 3 + 1], NO[v * 3 + 2], CLEAR_REACH);
            if (s < 0) continue;
            const f = gridI.normal(gridI.hit);
            if (f[0] * NO[v * 3] + f[1] * NO[v * 3 + 1] + f[2] * NO[v * 3 + 2] < 0.5) continue;
            let p = 0;
            while (gridI.hit >= firstTri[p]) p++;
            const { d, idx } = parts[p];
            const local = gridI.hit - (p ? firstTri[p - 1] : 0);
            const ai = anchorOf(d, idx[local * 3]);
            if (!cover[ai]) continue;
            need[v] = Math.max(need[v], s + CLEAR_GAP);
            pushed = true;
          }
        }
        if (!pushed) {
          if (!this.clearance.has(outer.def.name)) break;
          continue;
        }
        // One value per welded group, then spread over two rings (half as much each ring) so no spike stands out.
        if (weld) {
          for (let i = 0; i < nO; i++) need[weld[i]] = Math.max(need[weld[i]], need[i]);
          for (let i = 0; i < nO; i++) need[i] = need[weld[i]];
        }
        let cur = need;
        for (let r = 0; r < 2; r++) {
          const next = cur.slice();
          for (let v = 0; v < nO; v++) {
            const h = cur[v] * 0.5;
            if (!h) continue;
            for (let k = rings.start[v]; k < rings.start[v + 1]; k++) if (next[rings.list[k]] < h) next[rings.list[k]] = h;
          }
          cur = next;
        }
        const extra = clearOf(outer);
        for (let i = 0; i < nO; i++) extra[i] = Math.min(CLEAR_MAX, extra[i] + cur[weld ? weld[i] : i]);
        write(outer);
      }
    }
  }

  /**
   * Fitted garments under other shown garments: per render vertex, 1 where the garments over it cover it
   * all round (rays on the fitted surfaces, see coverage.ts). Their fully covered triangles are not drawn,
   * so a mail shirt under a surcoat can't poke through it, whatever the garments' own hide lists say.
   */
  private garmentCover(level: number): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    const worn = this.rendered.filter(
      (d) => d.def.role === "garment" && d.def.source.kind === "proxy" && this.shown.has(d.def.name) && this.meshes.has(d.def.name),
    );
    if (!worn.length) return out;
    const order = new Map(worn.map((d) => [d, this.depthOrder(d)]));
    const grids = new Map<MeshData, TriangleGrid>();
    const gridOf = (d: MeshData) => {
      let g = grids.get(d);
      if (!g) grids.set(d, (g = new TriangleGrid([{ positions: this.meshes.get(d.def.name)!.geometry.getAttribute("position").array, indices: lodIndices(d, level) }])));
      return g;
    };
    const shape = this.lastShape;
    for (const data of worn) {
      if (!data.dominant || data.def.tags?.includes("solid")) continue;
      const over = worn.filter((d) => order.get(d)! > order.get(data)! && !seeThrough(d));
      if (!over.length) continue;
      const positions = this.meshes.get(data.def.name)!.geometry.getAttribute("position").array;
      const weld = shape && this.includes(shape, data) ? this.seamWeld(data, this.source(shape, data).positions) : undefined;
      const covered = coveredVertices(positions, lodIndices(data, level), data.map.length, new RayTargets(over.map(gridOf)), weld);
      if (covered.some((v) => v)) out.set(data.def.name, covered);
    }
    // Skin that garments cover all round is not drawn either, so a limb that comes through a garment
    // in motion shows the garment behind it, never bare skin. Garments one can see through (sheer, lace,
    // texture cut-outs) don't count. Found once on the base body (its vertices under some garment) and used by every body mesh.
    const opaque = worn.filter((d) => !seeThrough(d) && !d.def.tags?.includes("solid"));
    const skin = this.baseBody();
    if (opaque.length && shape && skin) {
      const under = new Uint8Array(this.runtime.manifest.vertexCount);
      for (const d of opaque) {
        const binding = this.runtime.proxies.get((d.def.source as { proxy: string }).proxy);
        if (!binding) continue;
        for (let i = 0; i < binding.refs.length; i++) if (binding.weights[i] >= 0.1) under[binding.refs[i]] = 1;
      }
      const near = this.dilate(Float32Array.from(under), 3);
      const only = Uint8Array.from(near, (h) => (h ? 1 : 0));
      const count = this.runtime.manifest.vertexCount;
      let normals = skinNormals.get(shape.positions);
      if (!normals) skinNormals.set(shape.positions, (normals = surfaceNormals(shape.positions, skin, count)));
      const covered = coveredVertices(shape.positions, skin, count, new RayTargets(opaque.map(gridOf)), undefined, only, 0, normals);
      for (const data of this.rendered) {
        if (data.def.role !== "body" || !data.dominant && data.def.source.kind !== "base") continue;
        const flags = new Uint8Array(data.map.length);
        let any = false;
        for (let i = 0; i < flags.length; i++) if ((flags[i] = covered[data.dominant ? data.dominant[data.map[i]] : data.map[i]])) any = true;
        if (any) out.set(data.def.name, flags);
      }
    }
    return out;
  }

  private baseTris?: Uint32Array | null;

  /** The base body's triangles in base vertex numbers (its unsubdivided body mesh), null if none. */
  private baseBody(): Uint32Array | null {
    if (this.baseTris !== undefined) return this.baseTris;
    const body = this.runtime.meshes.find((m) => m.def.role === "body" && m.def.source.kind === "base" && !m.stencil);
    if (!body) return (this.baseTris = null);
    return (this.baseTris = Uint32Array.from(body.indices, (i) => body.map[i]));
  }

  private readonly indexCache = new WeakMap<Uint32Array, THREE.BufferAttribute>();

  /** Gives a mesh its triangle list for a level (index attributes are cached, so switching levels uploads nothing new). */
  private useIndices(mesh: THREE.SkinnedMesh, data: MeshData, level: number): void {
    const indices = lodIndices(data, level);
    if (mesh.geometry.index?.array === indices) return;
    let attr = this.indexCache.get(indices);
    if (!attr) this.indexCache.set(indices, (attr = new THREE.BufferAttribute(indices, 1)));
    mesh.geometry.setIndex(attr);
  }

  /**
   * Body, garments and textured hair (scalp hair, beards: cut by their texture's alpha) are merged
   * at crowd levels; eyes, lashes and add-ons stay separate, and so do skirt-skinned garments
   * (they need the leg colliders).
   */
  private mergeable(data: MeshData): boolean {
    const role = data.def.role;
    if (role === "hair") return this.mergeHair && !!data.def.textures?.color;
    return (role === "body" || role === "garment") && (this.mergeSkirts || !this.usesColliders(data));
  }

  /**
   * Whether crowd levels merge skirt-skinned garments (coat tails, skirts) into the crowd mesh too
   * (default false: they keep their own mesh with the leg colliders, so legs never pierce them).
   * True makes every outfit one draw; the legs may show through a skirt in a stride. Crowd figures
   * (`crowdPieces`) bake with it on.
   */
  get crowdSkirts(): boolean {
    return this.mergeSkirts;
  }

  set crowdSkirts(on: boolean) {
    if (on === this.mergeSkirts) return;
    this.mergeSkirts = on;
    this.shownKey = "";
    this.updateVisibility();
  }

  private mergeSkirts = false;

  /**
   * Whether crowd levels merge hair into the one crowd mesh (default true: a far person is one
   * draw and one shadow). False keeps hair its own mesh with its own material (finer, one more draw).
   */
  get crowdHair(): boolean {
    return this.mergeHair;
  }

  set crowdHair(on: boolean) {
    if (on === this.mergeHair) return;
    this.mergeHair = on;
    this.shownKey = "";
    this.updateVisibility();
  }

  private mergeHair = true;

  /**
   * Whether crowd levels (`merge`) draw the eyes too (default true). The packs leave them to the near
   * levels, but the crowd body has open sockets: without eyes a face looks out of two pale holes, which
   * shows wherever a game uses the crowd level near the camera (MasterWorld gives it to every townsperson
   * but the few nearest). One small draw more per person, no shadow (`smallPartShadows`).
   */
  get crowdEyes(): boolean {
    return this.eyesInCrowd;
  }

  set crowdEyes(on: boolean) {
    if (on === this.eyesInCrowd) return;
    this.eyesInCrowd = on;
    this.shownKey = "";
    this.updateVisibility();
  }

  private eyesInCrowd = true;

  /**
   * Whether eyes, teeth, tongue, lashes and brows cast shadows (default false: each is one more
   * shadow draw, and their shadows fall inside the head or are too small to see).
   */
  get smallPartShadows(): boolean {
    return this.smallShadows;
  }

  set smallPartShadows(on: boolean) {
    this.smallShadows = on;
    for (const [n, mesh] of this.meshes) {
      const data = this.data.get(n)!;
      if (isSmallPart(data)) mesh.castShadow = on && !(mesh.material as THREE.Material).transparent;
    }
  }

  private smallShadows = false;

  /**
   * Hair textures of the crowd mesh, by the value of its `crowdHair` attribute minus 1 (scalp
   * hair and a beard). Materials made by `ActorMaterialKit.crowd` read them every draw.
   */
  readonly crowdHairMaps: (THREE.Texture | null)[] = [null, null];

  private readonly colliderUse = new WeakMap<MeshData, boolean>();

  private usesColliders(data: MeshData): boolean {
    let use = this.colliderUse.get(data);
    if (use === undefined) {
      const src = data.def.source;
      use = src.kind === "proxy" && !!this.runtime.manifest.proxies.find((p) => p.name === src.proxy)?.legBlend;
      this.colliderUse.set(data, use);
    }
    return use;
  }

  private crowdDirty = false;
  /** Mergeable parts the crowd mesh had no room for (a third hair texture): drawn on their own. */
  private readonly crowdOverflow = new Set<string>();

  /** Builds the crowd level's merged mesh from the shown body and garments (with their current hidden-skin cuts). */
  private buildCrowd(): void {
    this.crowdDirty = false;
    const lod = this.lods[this.level];
    if (!lod.merge || !this.lastShape) return;
    const shape = this.lastShape;
    const parts: { data: MeshData; indices: Uint32Array }[] = [];
    let hairMaps = 0;
    const hair: number[] = [];
    this.crowdOverflow.clear();
    for (const data of this.rendered) {
      if (!this.mergeable(data) || !this.shown.has(data.def.name)) continue;
      if (data.def.role === "hair") {
        // Two hair textures at most (hair and beard); any other stays its own mesh.
        if (hairMaps >= this.crowdHairMaps.length) {
          this.crowdOverflow.add(data.def.name);
          this.meshes.get(data.def.name)!.visible = true;
          continue;
        }
        this.crowdHairMaps[hairMaps++] = this.texture(data.def.textures!.color!, true);
        hair[parts.length] = hairMaps;
      }
      // Not fitted yet (loaded after the last shape): joins once the next shape includes it.
      if (data.def.source.kind === "proxy" && !shape.proxies.has(data.def.source.proxy)) continue;
      if (data.stencil && !shape.meshes.has(data.def.name)) continue;
      const g = this.meshes.get(data.def.name)!.geometry;
      const indices = g.index!.array as Uint32Array;
      // Hem cuts as they are now (including skin hidden under higher layers), still cut per pixel.
      const clip = data.clip ? ((g.getAttribute("clipValue") as THREE.BufferAttribute).array as Float32Array) : undefined;
      // Hair cards are seen from both sides: their triangles go in twice, the second time turned round.
      parts.push({ data: clip ? { ...data, clip } : data, indices: data.def.role === "hair" ? twoSided(indices) : indices });
    }
    const skel = this.runtime.manifest.skeleton;
    for (let i = hairMaps; i < this.crowdHairMaps.length; i++) this.crowdHairMaps[i] = null;
    const merged = mergeMeshes(parts, skel ? lodBoneMap(skel, lod) : null);
    const n = merged.vertexCount;
    // Per vertex: 0, or 1 + the index into crowdHairMaps whose alpha cuts it (hair cards).
    const hairOf = new Float32Array(n);
    merged.parts.forEach((p, k) => hair[k] && hairOf.fill(hair[k], p.offset, p.offset + p.count));
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("uv", new THREE.BufferAttribute(merged.uv, 2));
    g.setAttribute("color", new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    // Skin flag, hem value and hair map in one interleaved buffer: WebGPU allows 8 vertex buffers.
    const info = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      info[i * 3 + 1] = merged.clip ? merged.clip[i] : 1;
      info[i * 3 + 2] = hairOf[i];
    }
    const infoBuffer = new THREE.InterleavedBuffer(info, 3);
    g.setAttribute("crowdSkin", new THREE.InterleavedBufferAttribute(infoBuffer, 1, 0));
    g.setAttribute("crowdClip", new THREE.InterleavedBufferAttribute(infoBuffer, 1, 1));
    g.setAttribute("crowdHair", new THREE.InterleavedBufferAttribute(infoBuffer, 1, 2));
    if (merged.joints && merged.weights) {
      g.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(merged.joints, 4));
      g.setAttribute("skinWeight", new THREE.BufferAttribute(merged.weights, 4));
    }
    g.setIndex(new THREE.BufferAttribute(merged.indices, 1));
    const material = this.crowd?.mesh.material ?? (this.kit.crowd ?? webglMaterials.crowd!)(this);
    const mesh = new THREE.SkinnedMesh(g, material);
    mesh.name = "crowd";
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    this.culled = undefined;
    if (this.crowd) this.dropCrowd(false);
    this.object.add(mesh);
    if (this.skeleton) bindRoot(mesh, this.skeleton);
    this.crowd = { mesh, merged };
    this.colorCrowd();
    this.fillCrowd();
  }

  /**
   * The crowd level's merged mesh (body and garments in one draw call) and which vertex range
   * came from which mesh, or null when the actor is not drawn at a merging level. For tools that
   * bake it, e.g. into vertex-animation textures.
   */
  crowdMesh(): { mesh: THREE.SkinnedMesh; parts: { name: string; role: string; offset: number; count: number }[] } | null {
    this.flushVisibility();
    if (this.crowdDirty) this.buildCrowd();
    if (!this.crowd) return null;
    return { mesh: this.crowd.mesh, parts: this.crowd.merged.parts.map((p) => ({ name: p.data.def.name, role: p.data.def.role, offset: p.offset, count: p.count })) };
  }

  private dropCrowd(disposeMaterial = true): void {
    if (!this.crowd) return;
    this.crowd.mesh.removeFromParent();
    this.crowd.mesh.geometry.dispose();
    if (disposeMaterial) (this.crowd.mesh.material as THREE.Material).dispose();
    // Else the renderer's draws keep the dropped mesh (and its arrays) through the shared crowd material:
    // about 3 geometries a re-dressing in MasterWorld.
    this.crowd.mesh.dispatchEvent({ type: "dispose" } as never);
    this.crowd = undefined;
  }

  private fillCrowd(): void {
    if (!this.crowd || !this.lastShape) return;
    const g = this.crowd.mesh.geometry;
    const pos = g.getAttribute("position") as THREE.BufferAttribute, nor = g.getAttribute("normal") as THREE.BufferAttribute;
    // Compact indices refer to the original render vertices, including seam
    // splits. Copy the fitted bind pose instead of rebuilding from raw shape
    // plus inflate, which loses tucks, layer lifts and crossing clearances.
    for (const { data, offset } of this.crowd.merged.parts) {
      const source = this.meshes.get(data.def.name)!.geometry;
      const p = source.getAttribute("position"), n = source.getAttribute("normal");
      // Independently simplified surfaces can cut across each other.
      // Give only already tucked points a little room under the shell,
      // without changing the open edge or the full-detail mesh.
      const tucked = this.tucks.get(data.def.name);
      const inset = data.def.role === "body" ? 0.008 : data.def.source.kind === "base" ? 0.005 : 0;
      for (let i = 0; i < data.vertices.length; i++) {
        const v = data.vertices[i];
        const d = tucked?.[v] ? inset : 0;
        pos.setXYZ(offset + i, p.getX(v) - d * n.getX(v), p.getY(v) - d * n.getY(v), p.getZ(v) - d * n.getZ(v));
        nor.setXYZ(offset + i, n.getX(v), n.getY(v), n.getZ(v));
      }
    }
    pos.needsUpdate = true;
    nor.needsUpdate = true;
    // The scalp under the hair follows the shape: which vertices it is, and its colour, are redone.
    const { parts } = this.crowd.merged;
    const range = (p: (typeof parts)[number]) => ({ offset: p.offset, count: p.count });
    const hair = parts.filter((p) => p.data.def.role === "hair" && p.data.def.slot === "hair").map(range);
    this.crowd.scalp = hair.length ? scalpVertices(pos.array, nor.array, parts.filter((p) => p.data.def.role === "body").map(range), hair) : new Uint32Array(0);
    if (this.crowd.scalp.length) this.colorCrowd();
  }

  /** Crowd mesh colours: skin where the body is, each garment's tint (or its texture's mean colour). */
  private colorCrowd(): void {
    if (!this.crowd) return;
    const g = this.crowd.mesh.geometry;
    const color = g.getAttribute("color") as THREE.BufferAttribute, skin = g.getAttribute("crowdSkin") as THREE.InterleavedBufferAttribute;
    const c = new THREE.Color();
    let scalp: THREE.Color | undefined;
    for (const { data, offset, count } of this.crowd.merged.parts) {
      const { def } = data;
      const isSkin = def.role === "body" ? 1 : 0;
      const tint = def.role === "hair" ? this.hairColor : this.tints.get(def.name);
      if (tint !== undefined && tint !== null) c.set(tint);
      else {
        const rgb = def.material.color ?? [0.5, 0.5, 0.5];
        // Textured garments store their texture's mean colour (sRGB), plain ones a linear colour.
        if (def.textures?.color) c.setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace);
        else c.setRGB(rgb[0], rgb[1], rgb[2]);
      }
      for (let i = offset; i < offset + count; i++) {
        color.setXYZ(i, c.r, c.g, c.b);
        skin.setX(i, isSkin);
      }
      if (def.role === "hair" && def.slot === "hair") scalp ??= c.clone();
    }
    // Skin under the hair shows through the holes of the reduced hair cards: it takes the hair's colour.
    if (scalp && this.crowd.scalp) {
      for (const i of this.crowd.scalp) {
        color.setXYZ(i, scalp.r, scalp.g, scalp.b);
        skin.setX(i, 0);
      }
    }
    color.needsUpdate = true;
    skin.needsUpdate = true;
  }

  private rebind(fitted: FittedSkeleton): void {
    this.wake();
    this.ungrip();
    this.fitted = fitted;
    fitted.names.forEach((_, i) => {
      const bone = this.bones[i];
      bone.position.fromArray(fitted.localPositions[i]);
      bone.quaternion.fromArray(fitted.localRotations[i]);
      bone.scale.set(1, 1, 1);
    });
    // Every matrix from the same frame: with its ancestors too (updateWorldMatrix, not updateMatrixWorld), as
    // placeExtraBones' world reads (getWorldQuaternion, worldToLocal) recompute the head's chain from them. A
    // host that detaches the actor's parent (MasterWorld dresses people off the scene) left that parent's world
    // matrix from the scene: the limbs were bound in the scene's frame and the head's chain in the parent's own,
    // and the crowd body (which skins the limbs from these inverses) stretched kilometres away from its hands.
    this.object.updateWorldMatrix(true, true);
    this.placeExtraBones();
    const rootInv = this.object.matrixWorld.clone().invert();
    this.skeleton!.boneInverses = this.bones.map((b) => new THREE.Matrix4().multiplyMatrices(rootInv, b.matrixWorld).invert());
    for (const mesh of this.meshes.values()) bindSkeleton(mesh, this.skeleton!);
    for (const mesh of this.parts.values()) bindSkeleton(mesh, this.skeleton!);
    if (this.crowd) bindSkeleton(this.crowd.mesh, this.skeleton!);
    // Joint positions moved, so rebuild the clip against the new bind pose.
    if (this.clip) this.play(this.clip);
  }

  /**
   * Plays a clip (looping): retargeted mocap from the pack (`runtime.loadClip`) or a procedural clip. Null = bind pose.
   * `fade` (seconds) cross-fades from the clip playing now, the new one starting at the same phase of its loop
   * (a walk blends into a jog step for step); 0 (the default) cuts, keeping the time.
   */
  play(clip: PlayableClip | null, options: { fade?: number } = {}): void {
    this.wake();
    this.ungrip();
    const prev = this.action;
    const time = prev?.time ?? 0;
    const fade = clip && prev && this.fitted ? (options.fade ?? 0) : 0;
    this.endFades();
    if (fade > 0) {
      this.fading = [prev!];
      this.fadeLeft = fade;
    } else {
      this.mixer.stopAllAction();
      if (prev) this.mixer.uncacheClip(prev.getClip());
    }
    this.action = undefined;
    this.clip = clip ?? undefined;
    if (!clip || !this.fitted) {
      if (this.fitted) this.restPose();
      return;
    }
    const three = this.toThreeClip(clip);
    // Levels with fewer bones animate only those (the others keep their pose and drive no visible vertex).
    const keep = this.lods[this.level].bones;
    if (keep) {
      const kept = new Set(keep);
      const pack = new Set(this.bones.slice(0, this.packBones).map((b) => b.name));
      three.tracks = three.tracks.filter((t) => {
        const bone = t.name.slice(0, t.name.lastIndexOf("."));
        return kept.has(bone) || !pack.has(bone);
      });
    }
    this.action = this.mixer.clipAction(three);
    this.action.play();
    if (fade > 0) {
      const from = prev!.getClip().duration;
      this.action.time = from > 0 ? ((time % from) / from) * three.duration : 0;
      this.action.crossFadeFrom(prev!, fade, false);
    } else {
      this.action.time = time % three.duration;
    }
  }

  /**
   * Closes a hand round what it holds, over whatever the clip does with the fingers: 0 leaves the clip's
   * fingers, 1 is a fist (`side`: "l" or "r").
   */
  setGrip(side: "l" | "r", amount: number): void {
    this.grips[side] = Math.min(1, Math.max(0, amount));
  }

  /** The fingers back as the clip (or the bind pose) left them, before this frame's mixer. */
  private ungrip(): void {
    for (let i = 0; i < this.gripped; i++) this.gripBones[i].quaternion.copy(this.gripBase[i]);
    this.gripped = 0;
  }

  /** The fingers curled toward the palm, after the mixer posed them. */
  private applyGrip(): void {
    const f = this.fitted;
    if (!f || (!this.grips.l && !this.grips.r)) return;
    if (this.fists?.fitted !== f) this.fists = { fitted: f, l: fistCurls(f, "l"), r: fistCurls(f, "r") };
    for (const side of ["l", "r"] as const) {
      const amount = this.grips[side];
      if (!amount) continue;
      for (const c of this.fists[side]) {
        const bone = this.bones[c.bone];
        if (!bone) continue;
        const i = this.gripped++;
        this.gripBones[i] = bone;
        (this.gripBase[i] ??= new THREE.Quaternion()).copy(bone.quaternion);
        bone.quaternion.multiply(gripTurn.setFromAxisAngle(gripAxis.fromArray(c.axis), c.angle * amount));
      }
    }
  }

  /** Stops and forgets the actions still fading out. */
  private endFades(): void {
    for (const a of this.fading) {
      a.stop();
      this.mixer.uncacheClip(a.getClip());
    }
    this.fading = [];
    this.fadeLeft = 0;
  }

  private restPose(): void {
    const f = this.fitted!;
    f.names.forEach((_, i) => {
      this.bones[i].quaternion.fromArray(f.localRotations[i]);
      this.bones[i].position.fromArray(f.localPositions[i]);
    });
    for (const bone of this.extraHeads.keys()) bone.quaternion.identity();
    for (const bone of this.eyes?.bones ?? []) bone.quaternion.identity();
  }

  /** Puts extra (part) bones at their bind-pose heads, unrotated relative to their parents. Pack bones must be in the bind pose. */
  private placeExtraBones(): void {
    const sway = new THREE.Quaternion();
    if (this.eyes) {
      const e = this.eyes, head = e.bones[0].parent as THREE.Bone;
      // Forward (+Z) and up (+Y) of the body, in the head's frame at bind: the eyes' rest direction.
      const inv = head.getWorldQuaternion(sway).invert().multiply(this.object.getWorldQuaternion(new THREE.Quaternion()));
      e.fwd.set(0, 0, 1).applyQuaternion(inv);
      e.up.set(0, 1, 0).applyQuaternion(inv);
      e.side.crossVectors(e.up, e.fwd);
      e.bones.forEach((bone, i) => {
        bone.quaternion.identity();
        bone.position.copy(head.worldToLocal(this.object.localToWorld(e.heads[i].clone())));
        bone.updateMatrixWorld(true);
      });
    }
    for (const [bone, head] of this.extraHeads) {
      bone.quaternion.identity();
      bone.position.copy(bone.parent!.worldToLocal(this.object.localToWorld(head.clone())));
      bone.updateMatrixWorld(true);
      if (bone.parent && !this.extraHeads.has(bone.parent as THREE.Bone)) {
        // Sway axes of the chain, in its root's frame (the chain is unrotated, so they hold for every bone).
        const inv = (bone.parent as THREE.Bone).getWorldQuaternion(sway).invert().multiply(this.object.getWorldQuaternion(new THREE.Quaternion()));
        bone.userData.yaw = new THREE.Vector3(0, 1, 0).applyQuaternion(inv);
        bone.userData.pitch = new THREE.Vector3(1, 0, 0).applyQuaternion(inv);
      }
    }
  }

  /**
   * Idle sway for tail chains, as tracks over `duration` seconds (whole cycles,
   * so looping clips stay seamless). Baked into every clip, so it also exports.
   */
  private swayTracks(duration: number): THREE.KeyframeTrack[] {
    const tracks: THREE.KeyframeTrack[] = [];
    const roots = [...this.extraHeads.keys()].filter((b) => !this.extraHeads.has(b.parent as THREE.Bone));
    for (const root of roots) {
      const chain: THREE.Bone[] = [root];
      for (let b = root; ; ) {
        const next = b.children.find((c) => this.extraHeads.has(c as THREE.Bone)) as THREE.Bone | undefined;
        if (!next) break;
        chain.push(next);
        b = next;
      }
      const yaw = root.userData.yaw as THREE.Vector3, pitch = root.userData.pitch as THREE.Vector3;
      if (!yaw || !pitch) continue;
      const cycles = Math.max(1, Math.round(duration / 1.8));
      const steps = Math.max(12, cycles * 24);
      const times = Array.from({ length: steps + 1 }, (_, i) => (i / steps) * duration);
      const q = new THREE.Quaternion(), qp = new THREE.Quaternion();
      // A cape (see @actors/human costume.ts) mostly billows; a tail mostly swings.
      const cape = root.name.startsWith("cape_");
      const [ya, pa] = cape ? [0.025, 0.05] : [0.09, 0.03];
      chain.forEach((bone, k) => {
        const values: number[] = [];
        for (const t of times) {
          const ph = (t / duration) * cycles * Math.PI * 2;
          // A wave travelling to the tip, stronger toward it; a slight lift and fall.
          q.setFromAxisAngle(yaw, ya * (0.4 + k * 0.25) * Math.sin(ph - k * 0.7));
          qp.setFromAxisAngle(pitch, pa * (cape ? 0.5 + k * 0.2 : 1) * Math.sin(ph * 2 - k * 0.5));
          q.multiply(qp);
          values.push(q.x, q.y, q.z, q.w);
        }
        tracks.push(new THREE.QuaternionKeyframeTrack(`${bone.name}.quaternion`, times, values));
      });
    }
    return tracks;
  }

  /** Converts a clip into a regular three.js AnimationClip for the current skeleton (e.g. for glTF export). */
  toThreeClip(clip: PlayableClip): THREE.AnimationClip {
    if (!this.fitted) throw new Error("No shape applied yet");
    if (isRetargetClip(clip)) {
      const baked = new Retargeter(this.fitted, clip, { inPlace: this.inPlace }).bake(clip.def.fps);
      const tracks: THREE.KeyframeTrack[] = this.fitted.names.map((n, i) => new THREE.QuaternionKeyframeTrack(`${n}.quaternion`, baked.times, baked.rotations[i]));
      tracks.push(new THREE.VectorKeyframeTrack(`${baked.rootBone}.position`, baked.times, baked.rootPositions));
      const duration = baked.times[baked.times.length - 1];
      tracks.push(...this.swayTracks(duration));
      return new THREE.AnimationClip(clip.def.name, duration, tracks);
    }
    const { times, tracks } = bakeAxisClip(this.fitted, clip);
    const out: THREE.KeyframeTrack[] = [...tracks].map(([bone, values]) => new THREE.QuaternionKeyframeTrack(`${bone}.quaternion`, times, values));
    out.push(...this.swayTracks(clip.duration));
    return new THREE.AnimationClip(clip.name, clip.duration, out);
  }

  /** The skeleton as fitted to the current shape (bind pose), for sampling clips or blending poses yourself. Replaced on every shape change. */
  get fittedSkeleton(): FittedSkeleton | undefined {
    return this.fitted;
  }

  /**
   * Puts a pose (from `Retargeter.sampleInto`, a `PoseMixer` or a `Locomotion`) on the pack
   * bones. Stop any playing clip first (`play(null)`), or the mixer overwrites it next update.
   */
  setPose(pose: Pose): void {
    this.wake();
    const n = Math.min(this.packBones, pose.rotations.length / 4);
    for (let i = 0; i < n; i++) this.bones[i].quaternion.fromArray(pose.rotations, i * 4);
    this.bones[pose.rootIndex]?.position.fromArray(pose.root);
  }

  /** The running clip's action, if any (for seeking or syncing other mixers). */
  get currentAction(): THREE.AnimationAction | undefined {
    return this.action;
  }

  /**
   * Animation rate per detail level: at level i the clip, grips and bone uploads advance on every
   * `animationSteps[i]`-th `update` only, by the time gathered since (no time is lost; the pose just
   * moves in bigger steps). Undefined (the default): every frame, but every 2nd at a last level
   * that merges (the crowd level). Missing entries count as 1, so `[]` animates every frame.
   */
  animationSteps?: number[];

  /** Animation rate while off screen (see `setOnScreen`): every `offscreenStep`-th update. Default 4. */
  offscreenStep = 4;

  /**
   * Cull the actor's meshes against the camera (and each shadow camera) with a generous sphere
   * around the body (see `bounds`), instead of drawing them wherever they are. Default true;
   * skinned meshes are never culled while clips play with root motion (`inPlace` false), as the
   * body then walks away from the object.
   */
  frustumCulling = true;

  private readonly sphere = new THREE.Sphere();
  private sphereOf?: ActorShape;
  private culled?: boolean;

  /**
   * A sphere in the actor's own space that holds the body in any pose: the current shape's bounds
   * plus room for limbs swung out. Used for frustum culling and `inView`.
   */
  bounds(): THREE.Sphere {
    const shape = this.lastShape;
    if (shape && shape !== this.sphereOf) {
      this.sphereOf = shape;
      const body = this.runtime.meshes.find((m) => m.def.role === "body" && !m.stencil);
      const p = shape.positions;
      const box = new THREE.Box3();
      const v = new THREE.Vector3();
      if (body) for (const i of body.map) box.expandByPoint(v.fromArray(p, i * 3));
      if (box.isEmpty()) this.sphere.set(new THREE.Vector3(0, 1, 0), 2);
      else {
        const size = box.getSize(v).length();
        box.getCenter(this.sphere.center);
        // Half the diagonal holds the bind pose; the rest is for arms, legs and tails moved by clips.
        this.sphere.radius = size * 0.6 + 0.5;
      }
      this.culled = undefined;
    } else if (!shape && this.sphere.radius <= 0) this.sphere.set(new THREE.Vector3(0, 1, 0), 2);
    return this.sphere;
  }

  private readonly frustum = new THREE.Frustum();
  private readonly viewSphere = new THREE.Sphere();
  private readonly viewMatrix = new THREE.Matrix4();

  /** Whether the actor's bounds (see `bounds`) are in the camera's view. */
  inView(camera: THREE.Camera): boolean {
    this.viewMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.viewMatrix, camera.coordinateSystem, (camera as { reversedDepth?: boolean }).reversedDepth);
    this.viewSphere.copy(this.bounds()).applyMatrix4(this.object.matrixWorld);
    return this.frustum.intersectsSphere(this.viewSphere);
  }

  /** Gives every mesh the shared bounds and turns culling on or off (when the shape, the option or root motion changed). */
  private updateCulling(): void {
    const sphere = this.bounds();
    const cull = this.frustumCulling && this.inPlace;
    if (cull === this.culled) return;
    this.culled = cull;
    const meshes = [...this.meshes.values(), ...this.parts.values()];
    if (this.crowd) meshes.push(this.crowd.mesh);
    for (const mesh of meshes) {
      mesh.boundingSphere = (mesh.boundingSphere ?? new THREE.Sphere()).copy(sphere); // own copy: three may recompute it in place
      mesh.frustumCulled = cull;
    }
  }

  private onScreen = true;
  private tick = 0;
  private gathered = 0;

  /** Tells the actor whether it is in view (Character does this from its `lodCamera`); off screen it animates at `offscreenStep`. */
  setOnScreen(onScreen: boolean): void {
    if (onScreen && !this.onScreen) this.wake();
    this.onScreen = onScreen;
  }

  /** The current animation step (1 = every update), from the level and whether the actor is in view. */
  get animationStep(): number {
    const steps = this.animationSteps;
    const level = steps ? steps[this.level] ?? 1 : this.level > 0 && this.level === this.lods.length - 1 && this.lods[this.level].merge ? 2 : 1;
    return Math.max(1, Math.round(this.onScreen ? level : Math.max(level, this.offscreenStep)));
  }

  /** Makes the next `update` animate (after a pose, clip, level or shape change). */
  private wake(): void {
    this.tick = Number.MAX_SAFE_INTEGER;
    if (this.skeleton instanceof RootSkeleton) this.skeleton.frozen = false;
  }

  update(dt: number): void {
    this.flushVisibility();
    if (this.crowdDirty) this.buildCrowd();
    this.updateCulling();
    this.gathered += dt;
    const frozen = dt > 0 && ++this.tick < this.animationStep;
    if (this.skeleton instanceof RootSkeleton) this.skeleton.frozen = frozen;
    if (frozen) return;
    this.tick = 0;
    dt = this.gathered;
    this.gathered = 0;
    this.ungrip();
    this.mixer.update(dt);
    if (this.fading.length && (this.fadeLeft -= dt) <= 0) this.endFades();
    this.applyGrip();
    for (const mesh of this.meshes.values()) if (mesh.visible) updateScreen(mesh.material as THREE.Material, dt);
    if (this.shellsOn) this.updateShells();
    // Leg colliders only matter while a skirt-skinned garment is drawn.
    if ([...this.shown].some((n) => this.usesColliders(this.data.get(n)!))) this.updateColliders(dt);
    else this.clothSway.reset();
  }

  /**
   * Expression wrinkle depth (forehead, frown, smile; 0..1 each, see `wrinkleWeights` in
   * `@actors/human`) drawn by the skin shader; all 0 (the default) costs nothing. Needs a pack with
   * wrinkle masks (0.26.0 and later).
   */
  setWrinkles(forehead: number, frown: number, smile: number): void {
    this.skin.uWrinkle.value.set(forehead, frown, smile);
  }

  /** Limits of the eyes' turn from straight ahead, in radians. */
  static readonly EYE_LIMITS = { yaw: 0.6, up: 0.35, down: 0.5 };

  /**
   * Gives the eyes their own bones (children of the head), so they can turn: `aimEyes`. Off until
   * called (it adds two bones to the skeleton and a little work per frame). False when the pack
   * has no eyes mesh or no head bone.
   */
  enableEyes(): boolean {
    if (this.eyes) return true;
    const head = this.bones.find((b) => b.name === "head");
    const data = [...this.data.values()].find((d) => d.def.role === "eyes");
    if (!head || !data || !this.skeleton) return false;
    const bones = ["eye_l", "eye_r"].map((name) => {
      const b = new THREE.Bone();
      b.name = name;
      head.add(b);
      return b;
    }) as [THREE.Bone, THREE.Bone];
    this.eyes = { bones, heads: [new THREE.Vector3(), new THREE.Vector3()], fwd: new THREE.Vector3(0, 0, 1), up: new THREE.Vector3(0, 1, 0), side: new THREE.Vector3(1, 0, 0), yaw: [0, 0], pitch: [0, 0] };
    // Last in the skeleton: part bones (tails) are indexed from the end of the pack's.
    this.bones.push(...bones);
    this.skeleton = new RootSkeleton(this.bones, this.object);
    this.reskinEyes();
    if (this.lastShape) this.measureEyes(this.lastShape);
    if (this.fitted) this.rebind(this.fitted);
    else for (const m of [...this.meshes.values(), ...this.parts.values()]) bindRoot(m, this.skeleton);
    return true;
  }

  /** True once `enableEyes` gave the eyes their bones. */
  get eyesEnabled(): boolean {
    return this.eyes !== null;
  }

  private reskinEyes(): void {
    const data = [...this.data.values()].find((d) => d.def.role === "eyes");
    const mesh = data && this.meshes.get(data.def.name);
    if (data && mesh && this.lastShape) this.skinEyes(mesh, data);
  }

  /** Each eye's vertices on its own bone (left eye: +X, from the current shape). */
  private skinEyes(mesh: THREE.SkinnedMesh, data: MeshData): void {
    if (!this.eyes || !this.lastShape) return;
    const n = data.map.length;
    const src = this.source(this.lastShape, data);
    if (!src) return;
    const l = this.bones.indexOf(this.eyes.bones[0]), r = this.bones.indexOf(this.eyes.bones[1]);
    const joints = new Uint16Array(n * 4), weights = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      joints[i * 4] = src.positions[data.map[i] * 3] >= 0 ? l : r;
      weights[i * 4] = 1;
    }
    mesh.geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(joints, 4));
    mesh.geometry.setAttribute("skinWeight", new THREE.BufferAttribute(weights, 4));
    mesh.userData.eyesSkinned = true;
  }

  /**
   * Eyeball centres for a shape (bind pose). The eye mesh is the front of a sphere: the middle of each
   * eye's box across, and in depth the mean depth of its four outermost points (they lie on the equator).
   */
  private measureEyes(shape: ActorShape): void {
    const e = this.eyes;
    if (!e) return;
    const data = [...this.data.values()].find((d) => d.def.role === "eyes");
    if (!data) return;
    const src = this.source(shape, data);
    if (!src) return;
    const p = src.positions;
    for (let s = 0; s < 2; s++) {
      // Per side: min x, max x, min y, max y, each with the depth of the point that reached it.
      const ext = [Infinity, -Infinity, Infinity, -Infinity], z = [0, 0, 0, 0];
      for (const i of data.map) {
        const x = p[i * 3], y = p[i * 3 + 1];
        if ((x >= 0 ? 0 : 1) !== s) continue;
        if (x < ext[0]) (ext[0] = x), (z[0] = p[i * 3 + 2]);
        if (x > ext[1]) (ext[1] = x), (z[1] = p[i * 3 + 2]);
        if (y < ext[2]) (ext[2] = y), (z[2] = p[i * 3 + 2]);
        if (y > ext[3]) (ext[3] = y), (z[3] = p[i * 3 + 2]);
      }
      if (ext[0] === Infinity) continue;
      e.heads[s].set((ext[0] + ext[1]) / 2, (ext[2] + ext[3]) / 2, (z[0] + z[1] + z[2] + z[3]) / 4);
    }
    const mesh = this.meshes.get(data.def.name);
    if (mesh && !mesh.userData.eyesSkinned) this.skinEyes(mesh, data);
  }

  /**
   * Turns the eyes toward a point in world space (null: straight ahead), plus offsets in radians
   * (saccades, glances), within `EYE_LIMITS`. Each eye aims on its own, so near points converge.
   * `dt` > 0 eases the turn (eyes jump fast but not in one frame); 0 sets it at once. Call after
   * `update`. Returns the mean pitch (up positive) and yaw, for lids to follow. Needs `enableEyes`.
   */
  aimEyes(target: THREE.Vector3 | null, yawOffset = 0, pitchOffset = 0, dt = 0): { yaw: number; pitch: number } {
    const e = this.eyes;
    if (!e) return { yaw: 0, pitch: 0 };
    const L = ThreeActor.EYE_LIMITS;
    const d = _eyeDir;
    let my = 0, mp = 0;
    e.bones.forEach((bone, i) => {
      let yaw = 0, pitch = 0;
      if (target) {
        const head = bone.parent as THREE.Bone;
        head.worldToLocal(d.copy(target)).sub(bone.position);
        const f = d.dot(e.fwd), s = d.dot(e.side), u = d.dot(e.up);
        yaw = Math.atan2(s, f);
        pitch = Math.atan2(u, Math.hypot(f, s));
        if (f < 0) yaw = Math.sign(s || 1) * L.yaw; // behind the head: as far round as the eyes go
      }
      yaw = Math.max(-L.yaw, Math.min(L.yaw, yaw + yawOffset));
      pitch = Math.max(-L.down, Math.min(L.up, pitch + pitchOffset));
      const k = dt > 0 ? 1 - Math.exp(-dt * 35) : 1;
      e.yaw[i] += (yaw - e.yaw[i]) * k;
      e.pitch[i] += (pitch - e.pitch[i]) * k;
      const cy = Math.cos(e.yaw[i]), sy = Math.sin(e.yaw[i]), cp = Math.cos(e.pitch[i]), sp = Math.sin(e.pitch[i]);
      d.copy(e.fwd).multiplyScalar(cp * cy).addScaledVector(e.side, cp * sy).addScaledVector(e.up, sp);
      bone.quaternion.setFromUnitVectors(e.fwd, d);
      my += e.yaw[i] / 2;
      mp += e.pitch[i] / 2;
    });
    return { yaw: my, pitch: mp };
  }

  /** Height of the current body shape (lowest to highest point), in meters. */
  height(): number {
    const p = this.lastShape?.positions;
    const body = this.runtime.meshes.find((m) => m.def.role === "body" && !m.stencil);
    if (!p || !body) return 0;
    let min = Infinity, max = -Infinity;
    for (const v of body.map) {
      min = Math.min(min, p[v * 3 + 1]);
      max = Math.max(max, p[v * 3 + 1]);
    }
    return max - min;
  }

  /** The lowest point of the current shape (for standing the actor on the ground). */
  groundOffset(): number {
    const p = this.lastShape?.positions;
    const body = this.runtime.meshes.find((m) => m.def.role === "body" && !m.stencil);
    if (!p || !body) return 0;
    let min = Infinity;
    for (const v of body.map) min = Math.min(min, p[v * 3 + 1]);
    return -min;
  }
}

/** Eyes, teeth, tongue, lashes, brows: parts whose shadow nobody sees (see ThreeActor.smallPartShadows). */
/** Garments one can see through somewhere (sheer, lace, texture cut-outs): they hide nothing by rays. */
function seeThrough(data: MeshData): boolean {
  return !!data.def.tags?.some((t) => t === "sheer" || t === "cutouts" || t === "fabric:lace");
}

function isSmallPart(data: MeshData): boolean {
  const { def } = data;
  return def.role === "eyes" || def.material.kind === "teeth" || def.material.kind === "mouth" || !!def.tags?.some((t) => t === "lashes" || t === "brows");
}

/** A triangle list followed by the same triangles in reverse winding (two-sided in one front-face draw). */
function twoSided(indices: Uint32Array): Uint32Array {
  const out = new Uint32Array(indices.length * 2);
  out.set(indices);
  for (let t = 0, n = indices.length; t < n; t += 3) {
    out[n + t] = indices[t];
    out[n + t + 1] = indices[t + 2];
    out[n + t + 2] = indices[t + 1];
  }
  return out;
}

/**
 * Binds `mesh` to `skeleton`. When the bone count changes (a tail's bones come
 * or go), three's node renderer must rebuild the mesh's draws: it sizes their
 * bone buffer by the bone count but does not notice the change itself, and
 * WebGPU then rejects the larger bone upload. The mesh's `dispose` event drops
 * those draws (every pass, shadows included); the WebGL renderer ignores it.
 */
function bindSkeleton(mesh: THREE.SkinnedMesh, skeleton: THREE.Skeleton): void {
  const before = mesh.skeleton?.bones.length;
  bindRoot(mesh, skeleton);
  if (before !== undefined && before !== skeleton.bones.length) mesh.dispatchEvent({ type: "dispose" } as never);
}
export * from "./metahuman";
export * from "./metahumanExpressions";
export * from "./metahumanExport";
export * from "./metahumanHair";
export * from "./metahumanRace";
