/**
 * Retargetable clips from any humanoid rig in a glTF (Mixamo's, say, converted from FBX): the same
 * anchoring as the Quaternius import (per target bone, the model-space rotation change since the
 * source's rest pose plus the bone's rest direction; root motion in hip heights), but with
 * - the rest pose read from the skin's bind matrices when there are any (Mixamo files store the
 *   character's T-pose there; the node defaults may be any frame),
 * - each bone's rest direction measured towards its child joint (no bone-axis convention assumed),
 * - scaled nodes allowed (FBX conversions put the centimetre-to-metre scale on the armature).
 * A bone map turns the rig's names into the game_engine/Unreal names Actors clips use.
 */
import { type ClipDef, type Quat, type Vec3, normalize, quatConjugate, quatMul } from "@actors/core";
import { type Gltf, type GltfAnimation, sampleChannel } from "./gltf";

type Mat = Float64Array; // 4x4, column-major

const identity = (): Mat => Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function mul(a: Mat, b: Mat): Mat {
  const o = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}

function trs(t: ArrayLike<number>, q: ArrayLike<number>, s: ArrayLike<number>): Mat {
  const [x, y, z, w] = [q[0], q[1], q[2], q[3]];
  const m = new Float64Array(16);
  m[0] = (1 - 2 * (y * y + z * z)) * s[0];
  m[1] = 2 * (x * y + z * w) * s[0];
  m[2] = 2 * (x * z - y * w) * s[0];
  m[4] = 2 * (x * y - z * w) * s[1];
  m[5] = (1 - 2 * (x * x + z * z)) * s[1];
  m[6] = 2 * (y * z + x * w) * s[1];
  m[8] = 2 * (x * z + y * w) * s[2];
  m[9] = 2 * (y * z - x * w) * s[2];
  m[10] = (1 - 2 * (x * x + y * y)) * s[2];
  m[12] = t[0];
  m[13] = t[1];
  m[14] = t[2];
  m[15] = 1;
  return m;
}

function invert(m: Mat): Mat {
  // General 4x4 inverse (cofactors).
  const inv = new Float64Array(16);
  inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
  inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
  inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
  inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
  inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
  inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
  inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
  inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
  inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
  inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
  inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
  inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
  inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
  inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
  inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
  inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
  const det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
  if (Math.abs(det) < 1e-12) throw new Error("singular matrix");
  for (let i = 0; i < 16; i++) inv[i] /= det;
  return inv;
}

/** Rotation of a matrix that may carry a scale (columns normalized first). */
function rotationOf(m: Mat): Quat {
  const c = [0, 1, 2].map((k) => {
    const l = Math.hypot(m[k * 4], m[k * 4 + 1], m[k * 4 + 2]) || 1;
    return [m[k * 4] / l, m[k * 4 + 1] / l, m[k * 4 + 2] / l];
  });
  const [m00, m10, m20] = c[0], [m01, m11, m21] = c[1], [m02, m12, m22] = c[2];
  const tr = m00 + m11 + m22;
  let q: Quat;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    q = [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, s / 4];
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = [s / 4, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = [(m01 + m10) / s, s / 4, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = [(m02 + m20) / s, (m12 + m21) / s, s / 4, (m10 - m01) / s];
  }
  const l = Math.hypot(...q);
  return q.map((v) => v / l) as Quat;
}

const position = (m: Mat): Vec3 => [m[12], m[13], m[14]];

interface Local {
  t: number[];
  r: number[];
  s: number[];
}

/** World matrices of every node for the given local transforms. */
function worldMatrices(g: Gltf, local: Local[]): Mat[] {
  const out: Mat[] = new Array(g.nodes.length);
  const visit = (i: number): Mat => {
    if (out[i]) return out[i];
    const m = trs(local[i].t, local[i].r, local[i].s);
    const p = g.parents[i];
    return (out[i] = p < 0 ? m : mul(visit(p), m));
  };
  g.nodes.forEach((_, i) => visit(i));
  return out;
}

/** Node-default locals, with the joints' rest taken from the bind matrices when the skin has them. */
export function bindLocals(g: Gltf): Local[] {
  const local: Local[] = g.nodes.map((n) => ({ t: [...n.translation], r: [...n.rotation], s: [...(n.scale ?? [1, 1, 1])] }));
  const ibm = g.inverseBindMatrices;
  if (!ibm) return local;
  const world = worldMatrices(g, local);
  const bind = new Map<number, Mat>();
  g.joints.forEach((j, k) => bind.set(j, invert(Float64Array.from(ibm.subarray(k * 16, k * 16 + 16)))));
  // A joint's bind matrix is in the skinned mesh's space; Mixamo/FBX2glTF meshes sit at the scene root
  // without a transform, so that is model space. Non-joint parents (the armature) keep their defaults.
  const worldOf = (i: number): Mat => bind.get(i) ?? world[i];
  for (const j of g.joints) {
    const p = g.parents[j];
    const rel = p < 0 ? worldOf(j) : mul(invert(worldOf(p)), worldOf(j));
    const r = rotationOf(rel);
    local[j] = { t: position(rel), r, s: [0, 1, 2].map((k) => Math.hypot(rel[k * 4], rel[k * 4 + 1], rel[k * 4 + 2])) };
  }
  return local;
}

function animLocals(rest: Local[], anim: GltfAnimation, t: number): Local[] {
  const local = rest.map((l) => ({ t: l.t, r: l.r, s: l.s }));
  for (const ch of anim.channels) {
    if (ch.path === "rotation") local[ch.node] = { ...local[ch.node], r: sampleChannel(ch, t) };
    else if (ch.path === "translation") local[ch.node] = { ...local[ch.node], t: sampleChannel(ch, t) };
  }
  return local;
}

/** Mixamo bone name (any `mixamorig<n>:` prefix) to the game_engine/Unreal name, or undefined to skip. */
export function mixamoBone(source: string): string | undefined {
  const n = source.replace(/^.*?mixamorig\d*[:_]/, "");
  const center: Record<string, string> = { Hips: "pelvis", Spine: "spine_01", Spine1: "spine_02", Spine2: "spine_03", Neck: "neck_01", Head: "head" };
  if (center[n]) return center[n];
  const side = n.match(/^(Left|Right)(.+)$/);
  if (!side) return undefined;
  const s = side[1] === "Left" ? "l" : "r";
  const limb: Record<string, string> = { Shoulder: "clavicle", Arm: "upperarm", ForeArm: "lowerarm", Hand: "hand", UpLeg: "thigh", Leg: "calf", Foot: "foot", ToeBase: "ball" };
  if (limb[side[2]]) return `${limb[side[2]]}_${s}`;
  const finger = side[2].match(/^Hand(Thumb|Index|Middle|Ring|Pinky)([1-3])$/);
  return finger ? `${finger[1].toLowerCase()}_0${finger[2]}_${s}` : undefined;
}

/** The child joint a bone points at (Actors names), for the rest direction. */
const TAIL: Record<string, string> = {
  pelvis: "spine_01", spine_01: "spine_02", spine_02: "spine_03", spine_03: "neck_01", neck_01: "head",
  ...Object.fromEntries(["l", "r"].flatMap((s) => [
    [`clavicle_${s}`, `upperarm_${s}`], [`upperarm_${s}`, `lowerarm_${s}`], [`lowerarm_${s}`, `hand_${s}`], [`hand_${s}`, `middle_01_${s}`],
    [`thigh_${s}`, `calf_${s}`], [`calf_${s}`, `foot_${s}`], [`foot_${s}`, `ball_${s}`],
    ...["index", "middle", "ring", "pinky", "thumb"].flatMap((f) => [[`${f}_01_${s}`, `${f}_02_${s}`], [`${f}_02_${s}`, `${f}_03_${s}`]]),
  ])),
};

export interface RigClipSpec {
  /** Our clip name. */
  name: string;
  /** Animation in the file (default: the first). */
  animation?: string;
  loop: boolean;
  category?: string;
  description?: string;
  /** Seconds to keep, [from, to] (default: all). */
  trim?: [number, number];
}

const FPS = 30;

/** One animation of a rig's glTF as a retargetable Actors clip. */
export function importRigClip(spec: RigClipSpec, g: Gltf, source: string, boneMap: (name: string) => string | undefined = mixamoBone): { def: ClipDef; data: Float32Array } {
  const anim = spec.animation ? g.animations.find((a) => a.name === spec.animation) : g.animations[0];
  if (!anim) throw new Error(`${source} has no animation ${spec.animation ?? ""}`);
  // Animation-only files (Mixamo "without skin") have no skin: every node the bone map knows is a joint.
  const candidates = g.joints.length ? g.joints : g.nodes.map((_, i) => i);
  const joints = candidates.filter((j) => boneMap(g.nodes[j].name));
  const bones = joints.map((j) => boneMap(g.nodes[j].name)!);
  if (new Set(bones).size !== bones.length) throw new Error(`${source}: two joints map to the same bone`);
  const hips = joints[bones.indexOf("pelvis")];
  if (hips === undefined) throw new Error(`${source}: no hips`);

  const rest = bindLocals(g);
  const restWorld = worldMatrices(g, rest);
  const restRot = joints.map((j) => rotationOf(restWorld[j]));
  const restPos = (j: number) => position(restWorld[j]);
  const jointOf = new Map(bones.map((b, k) => [b, joints[k]]));
  const refDirs = joints.flatMap((j, k) => {
    const tail = jointOf.get(TAIL[bones[k]]);
    const p = g.parents[j];
    const from = tail !== undefined ? restPos(j) : p >= 0 ? restPos(p) : [0, 0, 0];
    const to = tail !== undefined ? restPos(tail) : restPos(j);
    const d: Vec3 = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
    return Math.hypot(...d) > 1e-6 ? normalize(d) : [0, 1, 0];
  });
  const restInv = restRot.map(quatConjugate);
  const feet = ["ball_l", "ball_r", "foot_l", "foot_r"].map((b) => jointOf.get(b)).filter((j): j is number => j !== undefined);
  const footY = Math.min(...feet.map((j) => restPos(j)[1]));
  const hipHeight = restPos(hips)[1] - footY;
  if (!(hipHeight > 0)) throw new Error(`${source}: hips not above the feet at rest`);

  const [t0, t1] = spec.trim ?? [0, anim.duration];
  const duration = Math.max(1e-3, Math.min(anim.duration, t1) - Math.max(0, t0));
  const start = Math.max(0, t0);
  const frameCount = Math.max(2, Math.round(duration * FPS) + 1);
  const first = position(worldMatrices(g, animLocals(rest, anim, start))[hips]);
  const stride = joints.length * 4 + 3;
  const data = new Float32Array(frameCount * stride);
  for (let f = 0; f < frameCount; f++) {
    const world = worldMatrices(g, animLocals(rest, anim, start + (f / (frameCount - 1)) * duration));
    joints.forEach((j, k) => {
      const q = quatMul(rotationOf(world[j]), restInv[k]);
      if (f > 0) {
        const o = (f - 1) * stride + k * 4;
        if (q[0] * data[o] + q[1] * data[o + 1] + q[2] * data[o + 2] + q[3] * data[o + 3] < 0) q.forEach((v, c) => (q[c] = -v));
      }
      data.set(q, f * stride + k * 4);
    });
    const p = position(world[hips]);
    data.set([(p[0] - first[0]) / hipHeight, (p[1] - restPos(hips)[1]) / hipHeight, (p[2] - first[2]) / hipHeight], f * stride + joints.length * 4);
  }

  return {
    def: {
      name: spec.name,
      file: `clips/${spec.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.bin`,
      fps: (frameCount - 1) / duration,
      frameCount,
      loop: spec.loop,
      bones,
      refDirs,
      rootBone: "pelvis",
      source: `${source}${spec.animation ? `: ${spec.animation}` : ""}`,
      ...(spec.category ? { category: spec.category } : {}),
      ...(spec.description ? { description: spec.description } : {}),
    },
    data,
  };
}
