// MetaHumans out to glTF for game engines: the character (body, face, hair, eyes, parts, skeleton, baked clips)
// and each worn Actors garment as its own skinned glb on the same skeleton, with the body vertices it hides and how
// to recolour it. A game draws the character, adds the garments it equips as skinned meshes bound to the
// character's joints by name, and leaves out body triangles whose three vertices a worn garment hides.
import { ease } from "@actors/core";
import * as THREE from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import type { Clip } from "@actors/core";
import { SKIN_MIN_ROUGHNESS, type MetaHuman } from "./metahuman";
import { skinInfluenceSets } from "./metahumanExpressions";
import {
  HAIR_TEXTURE_MAX_SIZE,
  NEUTRAL_HAIR_BASE_HEX,
  type HairRgbaImage,
  type LongHairJoints,
  dilateAndResizeHairRgba,
  encodeRgbaPng,
  longHairSkinWeights,
} from "./metahumanHair";
import { garmentLayer } from "./layers";

export { NEUTRAL_HAIR_BASE_HEX };

/** Sidecar of a garment glb (`garments/<id>.json`). */
export interface GarmentExportInfo {
  id: string;
  /** Drawing order: higher layers are worn over lower ones (pack `layer:<n>` tags, else by thickness). */
  layer: number;
  /**
   * Recolouring as Actors does it (ThreeActor.setGarmentColor): keep the texture's brightness pattern and scale it so
   * its mean (`meanLum`, linear luminance of the texture or plain colour) becomes the tint's. The whole garment takes
   * the tint (`mask` null); `colour` is the pack's own (sRGB hex), the look with no tint.
   */
  tint: { colour: string; meanLum: number; mask: null };
  /** Vertices of the character glb's mesh "body" this garment hides (hide a triangle when all three are hidden). */
  hidesBodyVertices: number[];
  /** Vertex count of that body mesh, so a game can tell a stale file from a matching one. */
  bodyVertexCount: number;
  /** Joint names the garment is skinned to (all on the character's skeleton). */
  joints: string[];
}

export interface MetaHumanExportOptions {
  /** Clips to bake onto the character's skeleton (e.g. idle, walk, jog), sampled at `fps` (default 30). */
  clips?: { name: string; clip: Clip }[];
  fps?: number;
}

/** The root bone of the MetaHuman's skeleton (the one whose parent is not a bone). */
function rootBone(mh: MetaHuman): THREE.Bone {
  const root = [...mh.bones.values()].find((b) => !(b.parent as THREE.Bone | null)?.isBone);
  if (!root) throw new Error("MetaHuman has no skeleton");
  return root;
}

/** Samples a clip played on the MetaHuman into keyframe tracks of its bones (quaternions; pelvis also position). */
function bakeClip(mh: MetaHuman, name: string, clip: Clip, fps: number): THREE.AnimationClip {
  const bones = [...mh.bones.values()].filter((b) => !b.name.startsWith("FACIAL_"));
  const frames = Math.max(2, Math.round((clip.def.frameCount / clip.def.fps) * fps) + 1);
  const times = new Float32Array(frames);
  const quats = bones.map(() => new Float32Array(frames * 4));
  const pelvis = new Float32Array(frames * 3);
  const pelvisBone = mh.bones.get("pelvis");
  mh.play(clip);
  for (let f = 0; f < frames; f++) {
    mh.update(f === 0 ? 1e-6 : 1 / fps);
    times[f] = f / fps;
    bones.forEach((b, i) => b.quaternion.toArray(quats[i], f * 4));
    pelvisBone?.position.toArray(pelvis, f * 3);
  }
  mh.stop();
  const tracks: THREE.KeyframeTrack[] = bones.map((b, i) => new THREE.QuaternionKeyframeTrack(`${b.name}.quaternion`, times, quats[i]));
  if (pelvisBone) tracks.push(new THREE.VectorKeyframeTrack(`${pelvisBone.name}.position`, times, pelvis));
  return new THREE.AnimationClip(name, (frames - 1) / fps, tracks);
}

/** A texture whose image a canvas can draw (DataTexture pixels copied onto a canvas); others as they are. */
function drawable(t: THREE.Texture): THREE.Texture {
  const img = t.image as { data?: ArrayLike<number>; width: number; height: number } | undefined;
  if (!img?.data || typeof document === "undefined") return t;
  const canvas = document.createElement("canvas");
  canvas.width = img.width;
  canvas.height = img.height;
  const px = new Uint8ClampedArray(img.width * img.height * 4);
  const channels = img.data.length / (img.width * img.height);
  for (let i = 0; i < img.width * img.height; i++)
    for (let c = 0; c < 4; c++) px[i * 4 + c] = c < channels ? img.data[i * channels + c] : 255;
  canvas.getContext("2d")!.putImageData(new ImageData(px, img.width, img.height), 0, 0);
  const out = new THREE.CanvasTexture(canvas);
  out.wrapS = t.wrapS;
  out.wrapT = t.wrapT;
  out.repeat.copy(t.repeat);
  out.colorSpace = t.colorSpace;
  out.flipY = t.flipY;
  return out;
}

/**
 * A copy of a roughness map (glTF: roughness in green) whose roughness is at least `min`, as a canvas texture. Pixels
 * come from the texture's data or, for an image, by drawing it.
 */
function flooredRoughness(t: THREE.Texture, min: number): THREE.Texture {
  const img = t.image as { data?: ArrayLike<number>; width: number; height: number } | undefined;
  if (!img?.width || typeof document === "undefined") throw new Error("skin roughness: the map has no pixels to floor");
  const canvas = document.createElement("canvas");
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext("2d")!;
  let px: Uint8ClampedArray;
  if (img.data) {
    px = new Uint8ClampedArray(img.width * img.height * 4);
    const channels = img.data.length / (img.width * img.height);
    for (let i = 0; i < img.width * img.height; i++)
      for (let c = 0; c < 4; c++) px[i * 4 + c] = c < channels ? img.data[i * channels + c] : 255;
  } else {
    ctx.drawImage(t.image as CanvasImageSource, 0, 0);
    px = ctx.getImageData(0, 0, img.width, img.height).data;
  }
  const floor = Math.round(min * 255);
  for (let i = 0; i < px.length; i += 4) {
    px[i + 1] = Math.max(px[i + 1], floor);
    px[i + 3] = 255;
  }
  ctx.putImageData(new ImageData(px, img.width, img.height), 0, 0);
  const out = new THREE.CanvasTexture(canvas);
  out.wrapS = t.wrapS;
  out.wrapT = t.wrapT;
  out.repeat.copy(t.repeat);
  out.colorSpace = THREE.NoColorSpace;
  out.flipY = t.flipY;
  return out;
}

const SLOTS = ["map", "normalMap", "roughnessMap", "metalnessMap", "aoMap", "emissiveMap", "alphaMap"] as const;

/**
 * Makes the materials under `root` plain glTF for engines that read only PNG and JPEG and want numbers: images
 * written as JPEG (PNG for the colour maps of materials with alpha: hair, lashes, lace) instead of the WebP the
 * MetaHuman files bring, and a missing roughness or metalness as a number. Returns the undo.
 */
function plainMaterials(root: THREE.Object3D): () => void {
  const undo: (() => void)[] = [];
  const seen = new Set<THREE.Material>();
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible) return;
    for (const m of ([] as THREE.Material[]).concat(mesh.material)) {
      if (seen.has(m)) continue;
      seen.add(m);
      const mat = m as THREE.MeshStandardMaterial;
      const alpha = mat.transparent || mat.alphaTest > 0 || !!mat.alphaMap;
      for (const slot of SLOTS) {
        const t = mat[slot] as THREE.Texture | null | undefined;
        if (!t) continue;
        const was = t.userData.mimeType;
        t.userData.mimeType = slot === "map" && alpha ? "image/png" : "image/jpeg";
        undo.push(() => (t.userData.mimeType = was));
      }
      for (const key of ["roughness", "metalness"] as const) {
        const v = mat[key];
        if (Number.isFinite(v)) continue;
        mat[key] = key === "roughness" ? 0.5 : 0;
        undo.push(() => (mat[key] = v));
      }
    }
  });
  return () => undo.forEach((u) => u());
}

/**
 * Replaces the encoded PNG bufferViews of named materials' baseColorTextures inside a GLB with
 * straight-alpha PNG bytes so Canvas 2D's premultiplied alpha backing store cannot zero out
 * dilated RGB on `A == 0` pixels.
 */
function replaceGlbMaterialPngs(file: ArrayBuffer, pngByMaterial: Map<string, Uint8Array>): ArrayBuffer {
  if (!pngByMaterial.size) return file;
  const dv = new DataView(file);
  const jsonLen = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 20, jsonLen)));
  const binStart = 20 + jsonLen + 8;
  const views: { byteOffset?: number; byteLength: number; byteStride?: number; target?: number; buffer: number }[] = json.bufferViews ?? [];
  const replaceView = new Map<number, Uint8Array>();
  for (const mat of json.materials ?? []) {
    const png = typeof mat.name === "string" ? pngByMaterial.get(mat.name) : undefined;
    const texIdx = mat.pbrMetallicRoughness?.baseColorTexture?.index;
    if (!png || texIdx === undefined) continue;
    const imgIdx = json.textures?.[texIdx]?.source;
    const img = imgIdx !== undefined ? json.images?.[imgIdx] : undefined;
    if (!img || img.bufferView === undefined) continue;
    img.mimeType = "image/png";
    replaceView.set(img.bufferView, png);
  }
  if (!replaceView.size) return file;

  const chunks: Uint8Array[] = [];
  let length = 0;
  const add = (bytes: Uint8Array): number => {
    const pad = (4 - (length % 4)) % 4;
    if (pad) (chunks.push(new Uint8Array(pad)), (length += pad));
    const at = length;
    chunks.push(bytes);
    length += bytes.length;
    return at;
  };
  for (let i = 0; i < views.length; i++) {
    const v = views[i];
    const bytes = replaceView.get(i) ?? new Uint8Array(file, binStart + (v.byteOffset ?? 0), v.byteLength);
    v.byteOffset = add(bytes);
    v.byteLength = bytes.byteLength;
  }
  json.buffers = [{ byteLength: length + ((4 - (length % 4)) % 4) }];
  const bin = new Uint8Array(json.buffers[0].byteLength);
  let o = 0;
  for (const c of chunks) (bin.set(c, o), (o += c.length));
  let text = new TextEncoder().encode(JSON.stringify(json));
  const jpad = (4 - (text.length % 4)) % 4;
  if (jpad) text = new Uint8Array([...text, ...new Array(jpad).fill(0x20)]);
  const total = 12 + 8 + text.length + 8 + bin.length;
  const out = new ArrayBuffer(total);
  const w = new DataView(out);
  w.setUint32(0, 0x46546c67, true);
  w.setUint32(4, 2, true);
  w.setUint32(8, total, true);
  w.setUint32(12, text.length, true);
  w.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(out, 20, text.length).set(text);
  w.setUint32(20 + text.length, bin.length, true);
  w.setUint32(24 + text.length, 0x004e4942, true);
  new Uint8Array(out, 28 + text.length).set(bin);
  return out;
}

async function glb(root: THREE.Object3D, animations: THREE.AnimationClip[] = []): Promise<ArrayBuffer> {
  const restore = plainMaterials(root);
  const straightPngs = new Map<string, Uint8Array>();
  const pending: Promise<void>[] = [];
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible) return;
    for (const m of ([] as THREE.Material[]).concat(mesh.material)) {
      const mat = m as THREE.MeshStandardMaterial;
      const raw = mat.map?.userData?.straightAlphaRgba as HairRgbaImage | undefined;
      if (!raw || !mat.name || straightPngs.has(mat.name)) continue;
      const name = mat.name;
      pending.push(encodeRgbaPng(raw.data, raw.width, raw.height).then((png) => void straightPngs.set(name, png)));
    }
  });
  try {
    const [exported] = await Promise.all([
      new GLTFExporter().parseAsync(root, { binary: true, onlyVisible: true, animations }) as Promise<ArrayBuffer>,
      Promise.all(pending),
    ]);
    return sparseMorphs(replaceGlbMaterialPngs(exported, straightPngs));
  } finally {
    restore();
  }
}

/**
 * Rewrites a GLB's morph target accessors as sparse accessors (only the vertices a target moves: a face expression
 * moves the face, not the body), and packs the binary chunk again without the dense arrays. Other data is unchanged.
 */
export function sparseMorphs(file: ArrayBuffer): ArrayBuffer {
  const dv = new DataView(file);
  const jsonLen = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 20, jsonLen)));
  const binStart = 20 + jsonLen + 8;
  const targets = new Set<number>();
  for (const m of json.meshes ?? []) for (const p of m.primitives ?? []) for (const t of p.targets ?? []) for (const a of Object.values(t)) targets.add(a as number);
  if (!targets.size) return file;
  const views: { byteOffset?: number; byteLength: number; byteStride?: number; target?: number; buffer: number }[] = json.bufferViews;
  const chunks: Uint8Array[] = [];
  let length = 0;
  const add = (bytes: Uint8Array): number => {
    const pad = (4 - (length % 4)) % 4;
    if (pad) (chunks.push(new Uint8Array(pad)), (length += pad));
    const at = length;
    chunks.push(bytes);
    length += bytes.length;
    return at;
  };
  const newViews: typeof views = [];
  const remap = new Map<number, number>();
  const keepView = (i: number): number => {
    let j = remap.get(i);
    if (j === undefined) {
      const v = views[i];
      const at = add(new Uint8Array(file, binStart + (v.byteOffset ?? 0), v.byteLength));
      j = newViews.push({ ...v, byteOffset: at }) - 1;
      remap.set(i, j);
    }
    return j;
  };
  const morphViews = new Set<number>([...targets].map((a) => json.accessors[a].bufferView));
  json.accessors.forEach((a: { bufferView?: number; byteOffset?: number; count: number; type: string; componentType: number; sparse?: unknown }, i: number) => {
    if (!targets.has(i) || a.type !== "VEC3" || a.componentType !== 5126 || a.bufferView === undefined) {
      if (a.bufferView !== undefined) a.bufferView = keepView(a.bufferView);
      return;
    }
    const v = views[a.bufferView];
    const stride = v.byteStride ?? 12;
    const base = binStart + (v.byteOffset ?? 0) + (a.byteOffset ?? 0);
    const idx: number[] = [], val: number[] = [];
    for (let k = 0; k < a.count; k++) {
      const x = dv.getFloat32(base + k * stride, true), y = dv.getFloat32(base + k * stride + 4, true), z = dv.getFloat32(base + k * stride + 8, true);
      if (Math.abs(x) + Math.abs(y) + Math.abs(z) < 1e-7) continue;
      idx.push(k);
      val.push(x, y, z);
    }
    delete a.bufferView;
    delete a.byteOffset;
    // all zeros: one zero entry, because readers such as Rust's gltf crate refuse an accessor with neither a
    // bufferView nor sparse data (valid glTF, but sparse.count must be at least 1)
    if (!idx.length) (idx.push(0), val.push(0, 0, 0));
    const iv = newViews.push({ buffer: 0, byteOffset: add(new Uint8Array(new Uint32Array(idx).buffer)), byteLength: idx.length * 4 }) - 1;
    const vv = newViews.push({ buffer: 0, byteOffset: add(new Uint8Array(new Float32Array(val).buffer)), byteLength: val.length * 4 }) - 1;
    a.sparse = { count: idx.length, indices: { bufferView: iv, componentType: 5125 }, values: { bufferView: vv } };
  });
  // views only images (or other users) still reference
  for (const img of json.images ?? []) if (img.bufferView !== undefined) img.bufferView = keepView(img.bufferView);
  for (const [i] of views.entries()) if (!remap.has(i) && !morphViews.has(i)) keepView(i); // nothing else is dropped
  json.bufferViews = newViews;
  json.buffers = [{ byteLength: length + ((4 - (length % 4)) % 4) }];
  const bin = new Uint8Array(json.buffers[0].byteLength);
  let o = 0;
  for (const c of chunks) (bin.set(c, o), (o += c.length));
  let text = new TextEncoder().encode(JSON.stringify(json));
  const jpad = (4 - (text.length % 4)) % 4;
  if (jpad) text = new Uint8Array([...text, ...new Array(jpad).fill(0x20)]);
  const total = 12 + 8 + text.length + 8 + bin.length;
  const out = new ArrayBuffer(total);
  const w = new DataView(out);
  w.setUint32(0, 0x46546c67, true);
  w.setUint32(4, 2, true);
  w.setUint32(8, total, true);
  w.setUint32(12, text.length, true);
  w.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(out, 20, text.length).set(text);
  w.setUint32(20 + text.length, bin.length, true);
  w.setUint32(24 + text.length, 0x004e4942, true);
  new Uint8Array(out, 28 + text.length).set(bin);
  return out;
}

/**
 * The character without its Actors garments: body (all of it: a game hides what garments cover), face, hair, eyes,
 * parts and the skeleton in rest pose, plus the given clips baked onto it. The body mesh is named "body".
 */
export async function exportMetaHumanCharacter(mh: MetaHuman, options: MetaHumanExportOptions = {}): Promise<ArrayBuffer> {
  const { body, bodyIndex, garments } = mh.exportParts();
  const animations = (options.clips ?? []).map(({ name, clip }) => bakeClip(mh, name, clip, options.fps ?? 30));
  mh.stop();
  mh.object.updateMatrixWorld(true);
  const g = body.geometry;
  const index = g.index, range = { ...g.drawRange }, name = body.name;
  const shown = garments.map((x) => x.mesh.visible);
  g.setIndex(new THREE.BufferAttribute(bodyIndex, 1));
  g.setDrawRange(0, Infinity);
  body.name = "body";
  for (const x of garments) x.mesh.visible = false;
  // Hair cards hang under the head bone by a matrix of their own (shaped, not a plain place): bake it into the
  // points, glTF nodes only carry translation, rotation and scale.
  const baked: [THREE.Mesh, THREE.BufferGeometry, THREE.Matrix4][] = [];
  mh.object.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || (m as THREE.SkinnedMesh).isSkinnedMesh || m.matrixAutoUpdate) return;
    baked.push([m, m.geometry, m.matrix.clone()]);
    m.geometry = m.geometry.clone().applyMatrix4(m.matrix);
    m.matrix.identity();
  });
  try {
    return await glb(mh.object, animations);
  } finally {
    for (const [m, geometry, matrix] of baked) {
      m.geometry.dispose();
      m.geometry = geometry;
      m.matrix.copy(matrix);
    }
    g.setIndex(index);
    g.setDrawRange(range.start, range.count);
    body.name = name;
    garments.forEach((x, i) => (x.mesh.visible = shown[i]));
  }
}

/**
 * Each worn garment as a glb of its own: the skeleton's bones (same names and rest pose as the character's) and one
 * skinned mesh named after the garment, in rest pose, with its full triangles (no cut for the outfit it was worn
 * in), plus its sidecar info.
 */
export async function exportMetaHumanGarments(mh: MetaHuman): Promise<{ id: string; glb: ArrayBuffer; info: GarmentExportInfo }[]> {
  const { body, garments } = mh.exportParts();
  const root = rootBone(mh);
  const parentWorld = root.parent ? root.parent.matrixWorld.clone() : new THREE.Matrix4();
  const toModel = mh.object.matrixWorld.clone().invert().multiply(parentWorld);
  const out: { id: string; glb: ArrayBuffer; info: GarmentExportInfo }[] = [];
  for (const { name, mesh, data, hides } of garments) {
    // a copy of the skeleton, bones only, placed as the original sits in the MetaHuman's model space
    const holder = new THREE.Group();
    holder.name = "skeleton";
    toModel.decompose(holder.position, holder.quaternion, holder.scale);
    const bones = new Map<string, THREE.Bone>();
    const copy = (b: THREE.Bone): THREE.Bone => {
      const c = new THREE.Bone();
      c.name = b.name;
      c.position.copy(b.position);
      c.quaternion.copy(b.quaternion);
      c.scale.copy(b.scale);
      bones.set(b.name, c);
      for (const child of b.children) if ((child as THREE.Bone).isBone) c.add(copy(child as THREE.Bone));
      return c;
    };
    holder.add(copy(root));
    const src = mesh.geometry;
    const geometry = new THREE.BufferGeometry();
    for (const a of ["position", "normal", "uv", "skinIndex", "skinWeight"]) {
      const attr = src.getAttribute(a);
      if (attr) geometry.setAttribute(a, (attr as THREE.BufferAttribute).clone());
    }
    geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(data.indices), 1));
    const material = (mesh.material as THREE.MeshStandardMaterial).clone();
    material.polygonOffset = false;
    material.userData = {}; // the tint uniforms are live state, not data (the json says how to tint)
    // GLTFExporter draws a normal map onto a canvas, which a DataTexture (the generated fabric weaves) is not
    if (material.normalMap) material.normalMap = drawable(material.normalMap);
    material.name = name;
    const skinned = new THREE.SkinnedMesh(geometry, material);
    skinned.name = name;
    const scene = new THREE.Group();
    scene.add(holder, skinned);
    scene.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton(
      mesh.skeleton.bones.map((b) => bones.get(b.name)!),
      mesh.skeleton.boneInverses.map((m) => m.clone()),
    );
    skinned.bind(skeleton, mesh.bindMatrix.clone());
    const tint = (mesh.material as THREE.Material).userData.tint as { uTintMeanLum: { value: number } } | undefined;
    const own = data.def.material.color ?? [0.8, 0.8, 0.8];
    const colour = data.def.textures?.color ? new THREE.Color().setRGB(own[0], own[1], own[2], THREE.SRGBColorSpace) : new THREE.Color(own[0], own[1], own[2]);
    out.push({
      id: name,
      glb: await glb(scene),
      info: {
        id: name,
        layer: garmentLayer(data.def),
        tint: { colour: `#${colour.getHexString(THREE.SRGBColorSpace)}`, meanLum: tint?.uTintMeanLum.value ?? 0.2, mask: null },
        hidesBodyVertices: [...hides],
        bodyVertexCount: body.geometry.getAttribute("position").count,
        joints: mesh.skeleton.bones.map((b) => b.name),
      },
    });
    material.dispose();
    geometry.dispose();
  }
  return out;
}

// ------------------------------------------------------------------ game variant: one small skeleton

/**
 * Joints a game keeps (`exportMetaHumanForGame`): UE's main body joints, fingers with metacarpals, the twist joints,
 * jaw and eyes; with the joints above them 84 in all. Every other joint (face rig, correctives, finger
 * bulges, toes) is folded into the nearest kept joint above it: its vertices follow that one.
 */
export const GAME_JOINTS =
  /^(root|pelvis|spine_0[1-5]|neck_0[12]|head|clavicle_[lr]|upperarm_[lr]|lowerarm_[lr]|hand_[lr]|(thumb|index|middle|ring|pinky)_0[123]_[lr]|(index|middle|ring|pinky)_metacarpal_[lr]|thigh_[lr]|calf_[lr]|foot_[lr]|ball_[lr]|(upperarm|lowerarm|thigh|calf)_twist_0[12]_[lr]|FACIAL_C_Jaw|FACIAL_[LR]_Eye)$/;

interface GameRig {
  holder: THREE.Group;
  /** Kept joints, in skin order. */
  list: THREE.Bone[];
  /** Original bone -> index in `list` of the nearest kept joint at or above it. */
  target(bone: THREE.Object3D): number;
  /** MetaHuman model space from world (rest). */
  toModel: THREE.Matrix4;
}

function gameRig(mh: MetaHuman, keep: (name: string) => boolean): GameRig {
  mh.object.updateMatrixWorld(true);
  const toModel = mh.object.matrixWorld.clone().invert();
  const kept = new Set<string>();
  for (const b of mh.bones.values()) {
    if (!keep(b.name)) continue;
    for (let o: THREE.Object3D | null = b; o && (o as THREE.Bone).isBone; o = o.parent) kept.add(o.name);
  }
  const holder = new THREE.Group();
  holder.name = "skeleton";
  const list: THREE.Bone[] = [];
  const index = new Map<string, number>();
  const model = (o: THREE.Object3D) => toModel.clone().multiply(o.matrixWorld);
  const walk = (b: THREE.Object3D, parent: THREE.Object3D, parentModel: THREE.Matrix4) => {
    let next = parent, nextModel = parentModel;
    if ((b as THREE.Bone).isBone && kept.has(b.name)) {
      const m = model(b);
      const c = new THREE.Bone();
      c.name = b.name;
      parentModel.clone().invert().multiply(m).decompose(c.position, c.quaternion, c.scale);
      parent.add(c);
      index.set(b.name, list.length);
      list.push(c);
      (next = c), (nextModel = m);
    }
    for (const child of b.children) if ((child as THREE.Bone).isBone) walk(child, next, nextModel);
  };
  // the armature's own place (MetaHuman's Z-up to Y-up turn) stays on the holder, so the root joint keeps its own
  // rest (at the origin, unturned) and the baked clips, which hold each joint's local turn, apply as they are
  const root = rootBone(mh);
  const armature = root.parent ? model(root.parent) : new THREE.Matrix4();
  armature.decompose(holder.position, holder.quaternion, holder.scale);
  walk(root, holder, armature);
  const cache = new Map<THREE.Object3D, number>();
  const target = (bone: THREE.Object3D): number => {
    let t = cache.get(bone);
    if (t !== undefined) return t;
    let o: THREE.Object3D | null = bone;
    while (o && !index.has(o.name)) o = o.parent;
    t = o ? index.get(o.name)! : 0;
    cache.set(bone, t);
    return t;
  };
  return { holder, list, target, toModel };
}

function resolveHairRig(rig: GameRig): { headY: number; neck1Y?: number; spineY?: number; joints: LongHairJoints } | null {
  rig.holder.updateMatrixWorld(true);
  const byName = new Map<string, number>();
  rig.list.forEach((b, i) => byName.set(b.name, i));
  const head = byName.get("head");
  if (head === undefined) return null;
  const yOf = (i: number | undefined): number | undefined =>
    i === undefined ? undefined : new THREE.Vector3().setFromMatrixPosition(rig.list[i].matrixWorld).y;
  const headY = yOf(head)!;
  const neck2 = byName.get("neck_02");
  const neck1 = byName.get("neck_01");
  const spine = byName.get("spine_05") ?? byName.get("spine_04") ?? byName.get("spine_03");
  const neck2Y = yOf(neck2);
  const neck1Y = yOf(neck1);
  const spineY = yOf(spine);
  return {
    headY,
    neck1Y,
    spineY,
    joints: { head, neck2, neck1, spine, neck2Y, neck1Y },
  };
}

/**
 * One skinned mesh on the rig from several meshes of the MetaHuman at rest (first one first, so its vertex numbers
 * stay): points in model space, skin moved onto the kept joints (four strongest), one material group per source
 * material. A plain mesh under a bone (hair cards) follows that bone, with hanging scalp hair (`longHair`) blended
 * down through neck and upper-spine bones via `longHairSkinWeights`.
 */
function mergedMesh(
  rig: GameRig,
  sources: { mesh: THREE.Mesh; index?: ArrayLike<number>; longHair?: boolean }[],
  name: string,
  extra?: ExtraMorphs,
): THREE.SkinnedMesh {
  const pos: number[] = [], nor: number[] = [], uv: number[] = [], ji: number[] = [], jw: number[] = [], idx: number[] = [];
  const materials: THREE.Material[] = [];
  const groups: [number, number, number][] = [];
  const v = new THREE.Vector3();
  const hairRig = sources.some((s) => s.longHair) ? resolveHairRig(rig) : null;
  // morph targets (facial expressions) of any source, by name; sources without one add zeros
  const morphNames = [...new Set(sources.flatMap(({ mesh }) => [...Object.keys(mesh.morphTargetDictionary ?? {}), ...(extra?.get(mesh)?.keys() ?? [])]))];
  const morphs = morphNames.map(() => [] as number[]);
  for (const { mesh, index, longHair } of sources) {
    const g = mesh.geometry;
    const base = pos.length / 3;
    const m = rig.toModel.clone().multiply(mesh.matrixWorld);
    const nm = new THREE.Matrix3().getNormalMatrix(m);
    const dm = new THREE.Matrix3().setFromMatrix4(m);
    morphNames.forEach((name, k) => {
      const at = mesh.morphTargetDictionary?.[name];
      const D = at === undefined ? undefined : g.morphAttributes.position?.[at];
      const n = g.getAttribute("position").count;
      const E = extra?.get(mesh)?.get(name); // already in model space
      if (E) {
        for (let i = 0; i < n * 3; i++) morphs[k].push(E[i]);
        return;
      }
      for (let i = 0; i < n; i++) {
        if (D) v.fromBufferAttribute(D, i).applyMatrix3(dm);
        else v.set(0, 0, 0);
        morphs[k].push(v.x, v.y, v.z);
      }
    });
    const P = g.getAttribute("position"), N = g.getAttribute("normal"), U = g.getAttribute("uv");
    const skinned = (mesh as THREE.SkinnedMesh).isSkinnedMesh ? (mesh as THREE.SkinnedMesh) : null;
    const skinSets = skinned ? skinInfluenceSets(g) : [];
    let owner: THREE.Object3D | null = mesh.parent;
    while (owner && !(owner as THREE.Bone).isBone) owner = owner.parent;
    const fixed = owner ? rig.target(owner) : 0;
    for (let i = 0; i < P.count; i++) {
      v.fromBufferAttribute(P, i).applyMatrix4(m);
      const vy = v.y;
      pos.push(v.x, v.y, v.z);
      if (N) v.fromBufferAttribute(N, i).applyMatrix3(nm).normalize();
      else v.set(0, 1, 0);
      nor.push(v.x, v.y, v.z);
      uv.push(U ? U.getX(i) : 0, U ? U.getY(i) : 0);
      const w = new Map<number, number>();
      if (skinSets.length) {
        for (let s = 0; s < skinSets.length; s++) {
          const { index: SI, weight: SW } = skinSets[s];
          for (let k = 0; k < 4; k++) {
            const wt = SW.getComponent(i, k);
            if (!(wt > 0)) continue;
            const bone = skinned!.skeleton.bones[SI.getComponent(i, k)];
            if (!bone) continue;
            const t = rig.target(bone);
            w.set(t, (w.get(t) ?? 0) + wt);
          }
        }
      }
      if (!w.size) {
        if (longHair && hairRig) {
          for (const bw of longHairSkinWeights(vy, hairRig.headY, hairRig.neck1Y, hairRig.spineY, hairRig.joints)) {
            w.set(bw.index, (w.get(bw.index) ?? 0) + bw.weight);
          }
        } else {
          w.set(fixed, 1);
        }
      }
      const top = [...w].sort((a, b) => b[1] - a[1]).slice(0, 4);
      const sum = top.reduce((s, [, x]) => s + x, 0);
      for (let k = 0; k < 4; k++) (ji.push(top[k]?.[0] ?? 0), jw.push(top[k] ? top[k][1] / sum : 0));
    }
    const src = index ?? (g.index ? g.index.array : Array.from({ length: P.count }, (_, i) => i));
    const mats = ([] as THREE.Material[]).concat(mesh.material);
    const parts = Array.isArray(mesh.material) && g.groups.length ? g.groups : [{ start: 0, count: src.length, materialIndex: 0 }];
    for (const part of parts) {
      const start = idx.length;
      const end = Math.min(src.length, part.start + part.count);
      for (let t = part.start; t < end; t++) idx.push(src[t] + base);
      groups.push([start, idx.length - start, materials.length + (part.materialIndex ?? 0)]);
    }
    materials.push(...mats);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(ji, 4));
  geometry.setAttribute("skinWeight", new THREE.Float32BufferAttribute(jw, 4));
  geometry.setIndex(idx);
  for (const [start, count, mi] of groups) if (count) geometry.addGroup(start, count, mi);
  if (morphNames.length) {
    geometry.morphAttributes.position = morphs.map((a) => new THREE.Float32BufferAttribute(a, 3));
    geometry.morphTargetsRelative = true;
  }
  const out = new THREE.SkinnedMesh(geometry, materials);
  out.name = name;
  if (morphNames.length) {
    out.updateMorphTargets();
    out.morphTargetDictionary = Object.fromEntries(morphNames.map((n, i) => [n, i]));
    out.morphTargetInfluences = morphNames.map(() => 0);
  }
  return out;
}

/** Morph targets to add to meshes, by name: model-space deltas, xyz per vertex. */
type ExtraMorphs = Map<THREE.Mesh, Map<string, Float32Array>>;

/** Prefix of the face slider morph targets ("face:nose.size"). */
export const FACE_MORPH_PREFIX = "face:";

/**
 * The simple face sliders (MetaHumanSet.simpleSliders) as morph targets: for each, the character shaped with that
 * slider one step up (through its people's shape, MetaHuman.setRace) minus the character as it is, for every mesh
 * `collect` returns (in model space). The face is put back afterwards. Parts are made again by a reshape, so the
 * deltas are matched to the meshes by their order in `collect` (same order, same vertex counts).
 */
function faceSliderMorphs(mh: MetaHuman, rig: GameRig, collect: () => THREE.Mesh[]): { names: string[]; morphs: (list: THREE.Mesh[]) => ExtraMorphs } {
  const sliders = mh.set.simpleSliders.map((s) => s.name);
  const v = new THREE.Vector3();
  const capture = (): Float32Array[] => {
    mh.object.updateMatrixWorld(true);
    return collect().map((mesh) => {
      const P = mesh.geometry.getAttribute("position");
      const m = rig.toModel.clone().multiply(mesh.matrixWorld);
      const out = new Float32Array(P.count * 3);
      for (let i = 0; i < P.count; i++) v.fromBufferAttribute(P, i).applyMatrix4(m).toArray(out, i * 3);
      return out;
    });
  };
  const face = { ...mh.face };
  const now = mh.set.simpleValues(face);
  const base = capture();
  const deltas: Float32Array[][] = [];
  try {
    for (const name of sliders) {
      mh.setFace(mh.set.withSimple(face, { [name]: (now[name] ?? 0) + 1 }));
      const shaped = capture();
      deltas.push(
        base.map((b, k) => {
          const d = new Float32Array(b.length);
          const s = shaped[k];
          if (!s || s.length !== b.length) return d;
          for (let i = 0; i < b.length; i += 3) {
            const x = s[i] - b[i], y = s[i + 1] - b[i + 1], z = s[i + 2] - b[i + 2];
            if (Math.abs(x) + Math.abs(y) + Math.abs(z) < 2e-5) continue; // 0.02 mm: left out of the sparse target
            d[i] = x;
            d[i + 1] = y;
            d[i + 2] = z;
          }
          return d;
        }),
      );
    }
  } finally {
    mh.setFace(face);
  }
  return {
    names: sliders.map((n) => FACE_MORPH_PREFIX + n),
    morphs: (list) => {
      const out: ExtraMorphs = new Map();
      list.forEach((mesh, k) => {
        const count = mesh.geometry.getAttribute("position").count * 3;
        if (base[k]?.length !== count) return;
        out.set(mesh, new Map(sliders.map((n, j) => [FACE_MORPH_PREFIX + n, deltas[j][k]])));
      });
      return out;
    },
  };
}

/** Pixels of a render target as a texture the exporter can write (sRGB bytes, rows as rendered). */
function readHairTexture(
  renderer: THREE.WebGLRenderer,
  rt: THREE.WebGLRenderTarget,
  like: THREE.Texture,
  cutoff: number,
): THREE.Texture {
  const { width, height } = rt;
  const px = new Uint8Array(width * height * 4);
  renderer.readRenderTargetPixels(rt, 0, 0, width, height, px);
  const resized = dilateAndResizeHairRgba(px, width, height, HAIR_TEXTURE_MAX_SIZE, cutoff);
  const t = new THREE.DataTexture(resized.data, resized.width, resized.height, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = THREE.SRGBColorSpace;
  t.flipY = false;
  t.wrapS = like.wrapS;
  t.wrapT = like.wrapT;
  t.repeat.copy(like.repeat);
  t.offset.copy(like.offset);
  const out = drawable(t);
  // Keep exact straight-alpha dilated pixels so glb() writes a straight-alpha PNG without Canvas 2D premultiply.
  out.userData.straightAlphaRgba = resized;
  return out;
}

/**
 * A groom's card texture (coverage atlas: strand seed in red, shade in green, coverage in alpha; MetaHuman's hair
 * material makes the colour in its shader) as a plain colour map: the strands' light and dark in grey (sRGB bytes)
 * with edge-dilated RGB and coverage-preserved alpha downsampled to `<= 512×512`, so the colour is the material's
 * base colour factor alone (and a game recolours by it).
 */
function hairColourMap(map: THREE.Texture, cutoff = 0.3): THREE.Texture {
  const img = map.image as { width: number; height: number };
  const renderer = new THREE.WebGLRenderer({ antialias: false });
  const rt = new THREE.WebGLRenderTarget(img.width, img.height, { depthBuffer: false });
  const raw = map.clone();
  raw.colorSpace = THREE.NoColorSpace;
  raw.needsUpdate = true;
  const mat = new THREE.ShaderMaterial({
    uniforms: { t: { value: raw } },
    vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }",
    // the strand shade of hairMaterial (metahuman.ts) over its brightest, 1.35
    fragmentShader: `uniform sampler2D t; varying vec2 vUv;
      float enc( float c ) { return c <= 0.0031308 ? c * 12.92 : 1.055 * pow( c, 1.0 / 2.4 ) - 0.055; }
      void main() {
        vec4 h = texture2D( t, vUv );
        float l = mix( 0.7, 1.35, h.r ) * mix( 0.75, 1.0, h.g ) / 1.35;
        gl_FragColor = vec4( vec3( enc( l ) ), h.a );
      }`,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  try {
    renderer.setRenderTarget(rt);
    renderer.render(quad, new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1));
    return readHairTexture(renderer, rt, map, cutoff);
  } finally {
    renderer.setRenderTarget(null);
    mat.dispose();
    raw.dispose();
    quad.geometry.dispose();
    rt.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  }
}

/** A groom exported on its own (exportMetaHumanGrooms). */
export interface GroomExport {
  kind: "hair" | "eyebrows" | "beard" | "mustache";
  /** The hair library groom (MetaHumanSet.hairLibrary). */
  groom: string;
  glb: ArrayBuffer;
  /** The colour it was exported in (sRGB hex); the glb's base colour factor is `factor` (linear). */
  colour: string;
  /** Base colour factor for that colour: linear colour × 1.35 (the map is the strands' shade over its brightest). */
  factor: [number, number, number];
}

/** Base colour factor for a hair colour on a groom from exportMetaHumanGrooms (sRGB hex in, linear rgb out). */
export function hairColourFactor(hex: string): [number, number, number] {
  const c = new THREE.Color(hex); // sRGB hex: Color keeps it linear
  return [Math.min(1, c.r * 1.35), Math.min(1, c.g * 1.35), Math.min(1, c.b * 1.35)];
}

/** What goes out as grooms: the hair cards worn, and the people's hair made as a part (leaves, crest) as "hair". */
function groomPieces(mh: MetaHuman): { kind: GroomExport["kind"]; groom: string; meshes: THREE.Mesh[] }[] {
  const out = mh.groomMeshes;
  for (const [name, mesh] of mh.parts) if (name === "leaves" || name === "crest") out.push({ kind: "hair", groom: name, meshes: [mesh] });
  return out;
}

/**
 * The scalp under scalp hair as a cap of its own (MetaHuman darkens the head's colour where hair cards root; the
 * game swaps hair, so the head's texture can't carry it): the head's triangles under the hair (attribute hairCover,
 * MetaHuman.updateScalp), 0.4 mm out, skinned like the head, with its expression morphs and, from `extra`, its face
 * slider morphs; uv.x = the cover (0..1), for an alpha ramp.
 */
function scalpCap(mh: MetaHuman, rig: GameRig, extra?: ExtraMorphs): THREE.SkinnedMesh | undefined {
  let head: THREE.SkinnedMesh | undefined;
  mh.object.traverse((o) => {
    const m = o as THREE.SkinnedMesh;
    if (m.isSkinnedMesh && m.geometry.getAttribute("hairCover") && ([] as THREE.Material[]).concat(m.material)[0]?.name === "head") head = m;
  });
  if (!head) return undefined;
  const g = head.geometry;
  const C = g.getAttribute("hairCover");
  const index = mh.exportParts().fullIndex(head) ?? g.index!.array;
  const tris: number[] = [];
  for (let t = 0; t < index.length; t += 3) if (Math.max(C.getX(index[t]), C.getX(index[t + 1]), C.getX(index[t + 2])) > 0.02) tris.push(index[t], index[t + 1], index[t + 2]);
  if (!tris.length) return undefined;
  const map = new Map<number, number>();
  for (const v of tris) if (!map.has(v)) map.set(v, map.size);
  const used = [...map.keys()];
  const P = g.getAttribute("position"), N = g.getAttribute("normal"), SI = g.getAttribute("skinIndex"), SW = g.getAttribute("skinWeight");
  head.updateMatrixWorld(true);
  const scale = new THREE.Vector3().setFromMatrixScale(rig.toModel.clone().multiply(head.matrixWorld)).x || 1;
  const out = (n: number) => new Float32Array(used.length * n);
  const pos = out(3), nor = out(3), uv = out(2), sw = out(4), si = new Uint16Array(used.length * 4);
  used.forEach((v, i) => {
    for (let c = 0; c < 3; c++) {
      nor[i * 3 + c] = N.getComponent(v, c);
      pos[i * 3 + c] = P.getComponent(v, c) + nor[i * 3 + c] * (0.0004 / scale);
    }
    for (let c = 0; c < 4; c++) (si[i * 4 + c] = SI.getComponent(v, c)), (sw[i * 4 + c] = SW.getComponent(v, c));
    uv[i * 2] = Math.min(1, C.getX(v));
    uv[i * 2 + 1] = 0.5;
  });
  const cg = new THREE.BufferGeometry();
  cg.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  cg.setAttribute("normal", new THREE.BufferAttribute(nor, 3));
  cg.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  cg.setAttribute("skinIndex", new THREE.BufferAttribute(si, 4));
  cg.setAttribute("skinWeight", new THREE.BufferAttribute(sw, 4));
  cg.setIndex(tris.map((v) => map.get(v)!));
  const D = g.morphAttributes.position;
  if (D?.length) {
    cg.morphAttributes.position = D.map((a) => {
      const m = new Float32Array(used.length * 3);
      used.forEach((v, i) => {
        for (let c = 0; c < 3; c++) m[i * 3 + c] = a.getComponent(v, c);
      });
      return new THREE.BufferAttribute(m, 3);
    });
    cg.morphTargetsRelative = g.morphTargetsRelative;
  }
  const cap = new THREE.SkinnedMesh(cg, new THREE.MeshStandardMaterial());
  if (D?.length) {
    cap.updateMorphTargets();
    cap.morphTargetDictionary = { ...head.morphTargetDictionary };
  }
  cap.bind(head.skeleton, head.bindMatrix);
  cap.matrixAutoUpdate = false;
  cap.matrixWorld.copy(head.matrixWorld);
  const faces = extra?.get(head);
  if (faces && extra) {
    const sub = new Map<string, Float32Array>();
    for (const [name, a] of faces) {
      const m = new Float32Array(used.length * 3);
      used.forEach((v, i) => m.set(a.subarray(v * 3, v * 3 + 3), i * 3));
      sub.set(name, m);
    }
    extra.set(cap, sub);
  }
  return cap;
}

/** An alpha ramp along u (0 up to 0.15, 0.8 at the right), white: the scalp cap's cover as alpha (glTF BLEND). */
function rampTexture(): THREE.Texture {
  const w = 64;
  const px = new Uint8Array(w * 4 * 4);
  for (let y = 0; y < 4; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      px[i] = px[i + 1] = px[i + 2] = 255;
      // MetaHuman mixes the scalp shade in up to 0.85 by the cover; a little less here, and none where only a few
      // cards lie on the skin (long hair over the forehead), so a lit forehead keeps clear of smudges
      const u = ease(Math.min(1, Math.max(0, (x / (w - 1) - 0.15) / 0.7)));
      px[i + 3] = Math.round(0.8 * u * 255);
    }
  const t = new THREE.DataTexture(px, w, 4, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  return drawable(t);
}

async function groomGlbs(mh: MetaHuman, rig: GameRig, extra?: ExtraMorphs): Promise<GroomExport[]> {
  const out: GroomExport[] = [];
  const maps = new Map<string, THREE.Texture>();
  for (const { kind, groom, meshes } of groomPieces(mh)) {
    const shown = meshes.map((m) => m.visible);
    meshes.forEach((m) => (m.visible = true)); // under a hood the hair is hidden; the game decides
    // scalp hair cards bring the scalp's shade under them (material "scalp") and blend hanging tips down neck/spine
    const isScalpHair = kind === "hair" && groom.includes("_");
    const cap = isScalpHair ? scalpCap(mh, rig, extra) : undefined;
    const merged = mergedMesh(
      rig,
      [...meshes.map((mesh) => ({ mesh, longHair: isScalpHair })), ...(cap ? [{ mesh: cap as THREE.Mesh }] : [])],
      kind,
      extra,
    );
    meshes.forEach((m, i) => (m.visible = shown[i]));
    const source = ([] as THREE.Material[]).concat(meshes[0].material)[0] as THREE.MeshStandardMaterial;
    const colour = source.color.clone();
    if (source.customProgramCacheKey() !== "metahuman-hair") {
      // a part (leaves, crest): its own material and colour
      const material = source.clone();
      material.name = groom;
      merged.material = [material];
      const g = merged.geometry;
      g.clearGroups();
      g.addGroup(0, g.index!.count, 0);
      out.push({ kind, groom, glb: await glb(rigScene(rig, merged)), colour: `#${colour.getHexString(THREE.SRGBColorSpace)}`, factor: [colour.r, colour.g, colour.b] });
      g.dispose();
      material.dispose();
      continue;
    }
    const factor: [number, number, number] = [Math.min(1, colour.r * 1.35), Math.min(1, colour.g * 1.35), Math.min(1, colour.b * 1.35)];
    const cutoff = source.alphaTest > 0 ? source.alphaTest : 0.3;
    const mapKey = source.map ? `${source.map.uuid}:${cutoff}` : "";
    let map = source.map ? maps.get(mapKey) : undefined;
    if (source.map && !map) maps.set(mapKey, (map = hairColourMap(source.map, cutoff)));
    const material = new THREE.MeshStandardMaterial({
      name: kind,
      color: new THREE.Color(factor[0], factor[1], factor[2]), // linear, like the factor
      map: map ?? null,
      roughness: source.roughness,
      metalness: 0,
      side: THREE.DoubleSide,
      alphaTest: source.alphaTest,
    });
    // every card of a groom uses the same atlas: one material (and the scalp cap, last, its own)
    const g = merged.geometry;
    const capGroup = cap ? g.groups[g.groups.length - 1] : undefined;
    g.clearGroups();
    merged.material = [material];
    let scalp: THREE.MeshStandardMaterial | undefined;
    if (capGroup) {
      g.addGroup(0, capGroup.start, 0);
      // MetaHuman's scalp shade: the hair colour darkened (0.55), mixed in up to 0.85 by the cover
      const k = 0.55 / 1.35;
      scalp = new THREE.MeshStandardMaterial({ name: "scalp", color: new THREE.Color(factor[0] * k, factor[1] * k, factor[2] * k), map: rampTexture(), roughness: 0.6, metalness: 0, transparent: true, depthWrite: false });
      merged.material.push(scalp);
      g.addGroup(capGroup.start, capGroup.count, 1);
      extra?.delete(cap!);
      cap!.geometry.dispose();
      (cap!.material as THREE.Material).dispose();
    } else g.addGroup(0, g.index!.count, 0);
    out.push({ kind, groom, glb: await glb(rigScene(rig, merged)), colour: `#${colour.getHexString(THREE.SRGBColorSpace)}`, factor });
    g.dispose();
    material.dispose();
    scalp?.map?.dispose();
    scalp?.dispose();
  }
  for (const t of maps.values()) t.dispose();
  return out;
}

/**
 * The grooms worn now (hair, eyebrows, beard, moustache; a people's leaf hair or crest as "hair"), each as a glb of its own on the game skeleton
 * (GAME_JOINTS, the same rig as exportMetaHumanForGame's character): one skinned mesh named after its kind, with
 * the face's expressions (brows and beards follow them) and, with `faceMorphs`, the face slider targets, so the
 * groom follows the face a game shapes. Its colour is the base colour factor (see GroomExport).
 */
export async function exportMetaHumanGrooms(mh: MetaHuman, options: { keep?: (name: string) => boolean; faceMorphs?: boolean } = {}): Promise<GroomExport[]> {
  const rig = gameRig(mh, options.keep ?? ((n: string) => GAME_JOINTS.test(n)));
  mh.stop();
  // the head too: the scalp cap under scalp hair follows its face slider targets
  const heads = () => {
    const out: THREE.Mesh[] = [];
    mh.object.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && m.geometry.getAttribute("hairCover")) out.push(m);
    });
    return out;
  };
  const collect = () => [...groomPieces(mh).flatMap((g) => g.meshes), ...heads()];
  const face = options.faceMorphs ? faceSliderMorphs(mh, rig, collect) : undefined;
  mh.buildExpressions();
  mh.object.updateMatrixWorld(true);
  return groomGlbs(mh, rig, face?.morphs(collect()));
}

function usedJoints(rig: GameRig, mesh: THREE.SkinnedMesh): string[] {
  const ji = mesh.geometry.getAttribute("skinIndex").array as ArrayLike<number>, jw = mesh.geometry.getAttribute("skinWeight").array as ArrayLike<number>;
  const used = new Set<string>();
  for (let i = 0; i < ji.length; i++) if (jw[i] > 0) used.add(rig.list[ji[i]].name);
  return [...used];
}

/** A scene of the rig and one merged mesh, bound at rest, ready for the exporter. */
function rigScene(rig: GameRig, mesh: THREE.SkinnedMesh): THREE.Group {
  const scene = new THREE.Group();
  const holder = rig.holder.clone(true);
  scene.add(holder, mesh);
  scene.updateMatrixWorld(true);
  const bones: THREE.Bone[] = [];
  const byName = new Map<string, THREE.Bone>();
  holder.traverse((o) => { if ((o as THREE.Bone).isBone) byName.set(o.name, o as THREE.Bone); });
  for (const b of rig.list) bones.push(byName.get(b.name)!);
  mesh.bind(new THREE.Skeleton(bones), new THREE.Matrix4());
  return scene;
}

export interface GameExportOptions extends MetaHumanExportOptions {
  /** Joints to keep (default GAME_JOINTS); the joints above them are kept too. */
  keep?: (name: string) => boolean;
  /** Bake the skin (tone, tint, the people's pattern) and the eyes (iris colour, pupil) into their textures (default true). */
  bakeSkin?: boolean;
  /** Add the simple face sliders as morph targets "face:<slider>" (one step up, through the people's shape). */
  faceMorphs?: boolean;
  /** "merged" (default): the worn grooms are part of "body"; "separate": each its own glb (result `grooms`). */
  grooms?: "merged" | "separate";
  /** false: only the garments (no character glb; for exporting more outfits of the same character). */
  character?: boolean;
}

/** What exportMetaHumanForGame gives. */
export interface GameExport {
  character: ArrayBuffer | null;
  joints: string[];
  garments: { id: string; glb: ArrayBuffer; info: GarmentExportInfo }[];
  /** With grooms "separate": the worn grooms. */
  grooms: GroomExport[];
  /** The morph targets of "body", in order (expressions, then "face:<slider>"). */
  morphs: string[];
}

/**
 * The MetaHuman for a game engine with a small joint palette: one skinned mesh named "body" (the body's vertices
 * first, so garments' `hidesBodyVertices` index it; then face, eyes, teeth, lashes, hair cards and parts, one
 * material each) on one skin of 84 joints (GAME_JOINTS), the clips baked on those joints, and every worn
 * garment on the same joints. No face rig: the set's facial expressions (blink, mouthOpen, smile, laugh, sad, angry,
 * surprise, fear, disgust, pain, shout) are morph targets of "body", named so, posed on this character's own face.
 */
export async function exportMetaHumanForGame(mh: MetaHuman, options: GameExportOptions = {}): Promise<GameExport> {
  const keep = options.keep ?? ((n: string) => GAME_JOINTS.test(n));
  const separate = options.grooms === "separate";
  const wantCharacter = options.character !== false;
  const fps = options.fps ?? 30;
  mh.stop();
  const rig = gameRig(mh, keep);
  // the meshes of "body", in order: the body, then the rest drawn (not garments; not grooms if they go separately)
  const pieces = (): { body: THREE.SkinnedMesh; others: THREE.Mesh[]; worn: Set<THREE.Object3D> } => {
    const parts = mh.exportParts();
    const worn = new Set<THREE.Object3D>(parts.garments.map((g) => g.mesh));
    const cards = new Set<THREE.Object3D>(separate ? groomPieces(mh).flatMap((g) => g.meshes) : []);
    const others: THREE.Mesh[] = [];
    mh.object.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || m === parts.body || worn.has(m) || cards.has(m)) return;
      for (let p: THREE.Object3D | null = m; p; p = p.parent) if (!p.visible) return;
      others.push(m);
    });
    return { body: parts.body, others, worn };
  };
  const groomList = () => (separate ? groomPieces(mh).flatMap((g) => g.meshes) : []);
  const collect = () => {
    const p = pieces();
    return [p.body, ...p.others, ...groomList()];
  };
  const face = wantCharacter && options.faceMorphs ? faceSliderMorphs(mh, rig, collect) : undefined;
  mh.buildExpressions(); // the face's expressions as morph targets (none if the set has no expressions.json)
  const { body, bodyIndex, garments, fullIndex } = mh.exportParts();
  const keptNames = new Set(rig.list.map((b) => b.name));
  const animations = (options.clips ?? []).map(({ name, clip }) => {
    const baked = bakeClip(mh, name, clip, fps);
    baked.tracks = baked.tracks.filter((t) => keptNames.has(t.name.split(".")[0]));
    return baked;
  });
  mh.stop();
  mh.object.updateMatrixWorld(true);
  const { others } = pieces();
  const extra = face?.morphs([body, ...others, ...groomList()]);
  let character: ArrayBuffer | null = null;
  let morphs: string[] = [];
  let grooms: GroomExport[] = [];
  if (wantCharacter) {
    const scalpHair = new Set<THREE.Object3D>(
      separate ? [] : groomPieces(mh).filter((g) => g.kind === "hair" && g.groom.includes("_")).flatMap((g) => g.meshes),
    );
    const characterMesh = mergedMesh(
      rig,
      [{ mesh: body, index: bodyIndex }, ...others.map((mesh) => ({ mesh, index: fullIndex(mesh), longHair: scalpHair.has(mesh) }))],
      "body",
      extra,
    );
    morphs = Object.keys(characterMesh.morphTargetDictionary ?? {});
    const swapped: THREE.Material[] = [];
    if (options.bakeSkin !== false) {
      // the skin and eyes as drawn: one baked colour map each, the colour factor white (it is in the map)
      const baked = mh.bakeSkin();
      const mats = characterMesh.material as THREE.Material[];
      for (const { material, texture, normalMap, roughnessMap } of baked) {
        const copy = material.clone();
        copy.map = drawable(texture);
        copy.color.set(0xffffff);
        if (normalMap) copy.normalMap = drawable(normalMap);
        else if (copy.normalMap) copy.normalMap = drawable(copy.normalMap);
        if (roughnessMap) {
          const shared = copy.metalnessMap === copy.roughnessMap;
          copy.roughnessMap = drawable(roughnessMap);
          if (shared) copy.metalnessMap = copy.roughnessMap;
        }
        mats.forEach((m, i) => m === material && (mats[i] = copy));
        swapped.push(copy);
        texture.dispose();
      }
    }
    // Skin as the viewer's skin shader draws it: no part glossier than SKIN_MIN_ROUGHNESS (MetaHuman's body map is
    // black, a mirror, on the hands and feet; engines read the map as it is).
    const all = characterMesh.material as THREE.Material[];
    all.forEach((m, i) => {
      const std = m as THREE.MeshStandardMaterial;
      // (by name: a clone does not keep the skin shader's program key)
      if ((std.name !== "skin_body" && std.name !== "head") || !std.roughnessMap) return;
      const copy = swapped.includes(std) ? std : std.clone();
      const shared = copy.metalnessMap === copy.roughnessMap;
      copy.roughnessMap = flooredRoughness(std.roughnessMap!, SKIN_MIN_ROUGHNESS);
      if (shared) copy.metalnessMap = copy.roughnessMap;
      copy.roughness = Math.max(copy.roughness, SKIN_MIN_ROUGHNESS);
      if (copy !== std) (all[i] = copy), swapped.push(copy);
    });
    character = await glb(rigScene(rig, characterMesh), animations);
    for (const m of swapped) ((m as THREE.MeshStandardMaterial).map?.dispose(), m.dispose());
    characterMesh.geometry.dispose();
    if (separate) grooms = await groomGlbs(mh, rig, extra);
  }
  const bodyVertexCount = body.geometry.getAttribute("position").count;
  const out: { id: string; glb: ArrayBuffer; info: GarmentExportInfo }[] = [];
  for (const { name, mesh, data, hides } of garments) {
    const material = (mesh.material as THREE.MeshStandardMaterial).clone();
    material.polygonOffset = false;
    material.userData = {};
    material.name = name;
    if (material.normalMap) material.normalMap = drawable(material.normalMap);
    const merged = mergedMesh(rig, [{ mesh, index: data.indices }], name);
    merged.material = [material];
    const tint = (mesh.material as THREE.Material).userData.tint as { uTintMeanLum: { value: number } } | undefined;
    const own = data.def.material.color ?? [0.8, 0.8, 0.8];
    const colour = data.def.textures?.color ? new THREE.Color().setRGB(own[0], own[1], own[2], THREE.SRGBColorSpace) : new THREE.Color(own[0], own[1], own[2]);
    out.push({
      id: name,
      glb: await glb(rigScene(rig, merged)),
      info: {
        id: name,
        layer: garmentLayer(data.def),
        tint: { colour: `#${colour.getHexString(THREE.SRGBColorSpace)}`, meanLum: tint?.uTintMeanLum.value ?? 0.2, mask: null },
        hidesBodyVertices: [...hides],
        bodyVertexCount,
        joints: usedJoints(rig, merged),
      },
    });
    merged.geometry.dispose();
    material.dispose();
  }
  return { character, joints: rig.list.map((b) => b.name), garments: out, grooms, morphs };
}
