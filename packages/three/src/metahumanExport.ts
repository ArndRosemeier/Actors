// MetaHumans out to glTF for game engines: the character (body, face, hair, eyes, parts, skeleton, baked clips)
// and each worn Actors garment as its own skinned glb on the same skeleton, with the body vertices it hides and how
// to recolour it. A game draws the character, adds the garments it equips as skinned meshes bound to the
// character's joints by name, and leaves out body triangles whose three vertices a worn garment hides.
import * as THREE from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import type { Clip } from "@actors/core";
import type { MetaHuman } from "./metahuman";
import { garmentLayer } from "./layers";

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

async function glb(root: THREE.Object3D, animations: THREE.AnimationClip[] = []): Promise<ArrayBuffer> {
  const restore = plainMaterials(root);
  try {
    return sparseMorphs((await new GLTFExporter().parseAsync(root, { binary: true, onlyVisible: true, animations })) as ArrayBuffer);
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
    if (!idx.length) return; // all zeros: an accessor without data reads as zeros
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

/**
 * One skinned mesh on the rig from several meshes of the MetaHuman at rest (first one first, so its vertex numbers
 * stay): points in model space, skin moved onto the kept joints (four strongest), one material group per source
 * material. A plain mesh under a bone (hair cards) follows that bone.
 */
function mergedMesh(rig: GameRig, sources: { mesh: THREE.Mesh; index?: ArrayLike<number> }[], name: string): THREE.SkinnedMesh {
  const pos: number[] = [], nor: number[] = [], uv: number[] = [], ji: number[] = [], jw: number[] = [], idx: number[] = [];
  const materials: THREE.Material[] = [];
  const groups: [number, number, number][] = [];
  const v = new THREE.Vector3();
  // morph targets (facial expressions) of any source, by name; sources without one add zeros
  const morphNames = [...new Set(sources.flatMap(({ mesh }) => Object.keys(mesh.morphTargetDictionary ?? {})))];
  const morphs = morphNames.map(() => [] as number[]);
  for (const { mesh, index } of sources) {
    const g = mesh.geometry;
    const base = pos.length / 3;
    const m = rig.toModel.clone().multiply(mesh.matrixWorld);
    const nm = new THREE.Matrix3().getNormalMatrix(m);
    const dm = new THREE.Matrix3().setFromMatrix4(m);
    morphNames.forEach((name, k) => {
      const at = mesh.morphTargetDictionary?.[name];
      const D = at === undefined ? undefined : g.morphAttributes.position?.[at];
      const n = g.getAttribute("position").count;
      for (let i = 0; i < n; i++) {
        if (D) v.fromBufferAttribute(D, i).applyMatrix3(dm);
        else v.set(0, 0, 0);
        morphs[k].push(v.x, v.y, v.z);
      }
    });
    const P = g.getAttribute("position"), N = g.getAttribute("normal"), U = g.getAttribute("uv");
    const skinned = (mesh as THREE.SkinnedMesh).isSkinnedMesh ? (mesh as THREE.SkinnedMesh) : null;
    const SI = skinned && g.getAttribute("skinIndex"), SW = skinned && g.getAttribute("skinWeight");
    let owner: THREE.Object3D | null = mesh.parent;
    while (owner && !(owner as THREE.Bone).isBone) owner = owner.parent;
    const fixed = owner ? rig.target(owner) : 0;
    for (let i = 0; i < P.count; i++) {
      v.fromBufferAttribute(P, i).applyMatrix4(m);
      pos.push(v.x, v.y, v.z);
      if (N) v.fromBufferAttribute(N, i).applyMatrix3(nm).normalize();
      else v.set(0, 1, 0);
      nor.push(v.x, v.y, v.z);
      uv.push(U ? U.getX(i) : 0, U ? U.getY(i) : 0);
      const w = new Map<number, number>();
      if (SI && SW) {
        for (let k = 0; k < 4; k++) {
          const wt = SW.getComponent(i, k);
          if (!(wt > 0)) continue;
          const t = rig.target(skinned!.skeleton.bones[SI.getComponent(i, k)]);
          w.set(t, (w.get(t) ?? 0) + wt);
        }
      }
      if (!w.size) w.set(fixed, 1);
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
}

/**
 * The MetaHuman for a game engine with a small joint palette: one skinned mesh named "body" (the body's vertices
 * first, so garments' `hidesBodyVertices` index it; then face, eyes, teeth, lashes, hair cards and parts, one
 * material each) on one skin of 84 joints (GAME_JOINTS), the clips baked on those joints, and every worn
 * garment on the same joints. No face rig: the set's facial expressions (blink, mouthOpen, smile, laugh, sad, angry,
 * surprise, fear, disgust, pain, shout) are morph targets of "body", named so, posed on this character's own face.
 */
export async function exportMetaHumanForGame(
  mh: MetaHuman,
  options: GameExportOptions = {},
): Promise<{ character: ArrayBuffer; joints: string[]; garments: { id: string; glb: ArrayBuffer; info: GarmentExportInfo }[] }> {
  const keep = options.keep ?? ((n: string) => GAME_JOINTS.test(n));
  mh.buildExpressions(); // the face's expressions as morph targets (none if the set has no expressions.json)
  const { body, bodyIndex, garments } = mh.exportParts();
  const fps = options.fps ?? 30;
  const rig = gameRig(mh, keep);
  const keptNames = new Set(rig.list.map((b) => b.name));
  const animations = (options.clips ?? []).map(({ name, clip }) => {
    const baked = bakeClip(mh, name, clip, fps);
    baked.tracks = baked.tracks.filter((t) => keptNames.has(t.name.split(".")[0]));
    return baked;
  });
  mh.stop();
  mh.object.updateMatrixWorld(true);
  const worn = new Set<THREE.Object3D>(garments.map((g) => g.mesh));
  const others: THREE.Mesh[] = [];
  mh.object.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || m === body || worn.has(m)) return;
    for (let p: THREE.Object3D | null = m; p; p = p.parent) if (!p.visible) return;
    others.push(m);
  });
  const characterMesh = mergedMesh(rig, [{ mesh: body, index: bodyIndex }, ...others.map((mesh) => ({ mesh }))], "body");
  const character = await glb(rigScene(rig, characterMesh), animations);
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
  characterMesh.geometry.dispose();
  return { character, joints: rig.list.map((b) => b.name), garments: out };
}
