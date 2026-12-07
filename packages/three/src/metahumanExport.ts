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

async function glb(root: THREE.Object3D, animations: THREE.AnimationClip[] = []): Promise<ArrayBuffer> {
  return (await new GLTFExporter().parseAsync(root, { binary: true, onlyVisible: true, animations })) as ArrayBuffer;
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
