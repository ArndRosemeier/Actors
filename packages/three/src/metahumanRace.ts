/**
 * Fantasy peoples on a MetaHuman (MetaHuman.setRace): the shape passes that MetaHuman Creator cannot make, applied
 * after its body controls and face sliders. Plain data in, so the race tables can live elsewhere (@actors/human
 * metaHumanRace makes one from a RaceSettings):
 *
 * - per-bone length and girth (a dwarf's short legs, a goblin's long arms), the head scaled with all of its joints,
 * - pointed ears (the ear region pulled out into a tip, up and back for elves, out to the side for goblins),
 * - offsets on the simple face sliders (MetaHumanSet.simpleSliders: an orc's jaw, a goblin's nose),
 * - a uniform scale of the whole character (the ground stays under its feet).
 */
import { ease } from "@actors/core";
import type { BoneScale, Vec3 } from "@actors/core";

export interface MetaHumanRace {
  /** Display name (also kept in saved characters). */
  name?: string;
  /**
   * Length (along the bone) and girth (across it) by joint name, for MetaHuman's main joints (pelvis, spine_01..05,
   * neck_01/02, head, clavicle_l, upperarm_l, lowerarm_l, hand_l, fingers, thigh_l, calf_l, foot_l, ball_l...). Their
   * helper joints (twist, corrective, FACIAL_*) follow; `head` scales the head with everything on it.
   */
  bones?: Record<string, BoneScale>;
  /** Uniform scale of the whole character (1 = as made). */
  scale?: number;
  /** Instead of `scale`: the height in metres the top of the head reaches (the scale that makes it so). */
  height?: number;
  /** Pointed ears: tip growth in metres and its direction on the character's left ear (+X left, +Y up, +Z forward). */
  ear?: { amount: number; direction: Vec3 };
  /** Offsets added to the simple face sliders (MetaHumanSet.simpleSliders names, 1 = the far end of real faces). */
  face?: Record<string, number>;
  /**
   * Face regions past what real faces do (a goblin's nose, an orc's jaw), by face slider group (MetaHumanSet.faceGroups:
   * "nose", "jaw", "chin", "brows", "ears", "cheekbones"...): each scaled about a pivot and moved, blended into the face
   * as MetaHuman blends its own regions. Regions on both sides (ears, cheekbones) are mirrored.
   */
  regions?: Record<string, RaceRegion>;
}

/**
 * One face region's change. Axes: x outward (away from the face's middle; across for middle regions), y up, z forward.
 */
export interface RaceRegion {
  /** Scale per axis (1 = unchanged). */
  scale?: Vec3;
  /** Where it scales about, in half sizes of the region from its middle ([0, 0, -1] = its back, [-1, 0, 0] its inner side). */
  pivot?: Vec3;
  /** Move in metres (before the race's overall scale). */
  move?: Vec3;
}

/** A face region measured on the head: its middle and half sizes; `side` +1 left, -1 right, 0 across the middle. */
export interface RegionFrame {
  centre: Vec3;
  half: Vec3;
  side: 1 | -1 | 0;
}

/** The region's frames on a head (positions model space, mask per point): one across the middle, or one per side. */
export function regionFrames(positions: ArrayLike<number>, mask: (i: number) => number, count: number): RegionFrame[] {
  const measure = (side: 1 | -1 | 0): RegionFrame | undefined => {
    let cx = 0, cy = 0, cz = 0, sw = 0;
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < count; i++) {
      const m = mask(i);
      if (m <= 0.5) continue;
      const x = positions[i * 3];
      if (side && Math.sign(x) !== side) continue;
      cx += x * m; cy += positions[i * 3 + 1] * m; cz += positions[i * 3 + 2] * m; sw += m;
      for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], positions[i * 3 + k]); hi[k] = Math.max(hi[k], positions[i * 3 + k]); }
    }
    if (!sw) return undefined;
    return { centre: [cx / sw, cy / sw, cz / sw], half: [0, 1, 2].map((k) => Math.max(0.004, (hi[k] - lo[k]) / 2)) as Vec3, side };
  };
  const all = measure(0);
  if (!all) return [];
  // a region on both sides (ears, cheekbones) has its weight off the middle: measure each side
  const left = measure(1);
  if (left && Math.abs(left.centre[0]) > 0.02 && Math.abs(all.centre[0]) < 0.01) return [left, measure(-1)!].filter(Boolean);
  return [all];
}

/** Moves one point by a region's change (m = its mask), in place. */
export function regionEdit(p: number[] | Float64Array, m: number, frames: RegionFrame[], edit: RaceRegion): void {
  if (m <= 1e-4) return;
  const f = frames.length === 1 ? frames[0] : frames[p[0] >= 0 ? 0 : 1];
  const sx = f.side || 1; // outward on a side region
  const s = edit.scale ?? [1, 1, 1], pv = edit.pivot ?? [0, 0, 0], mv = edit.move ?? [0, 0, 0];
  const w = Math.min(1, m);
  for (let k = 0; k < 3; k++) {
    const flip = k === 0 ? sx : 1;
    const pivot = f.centre[k] + pv[k] * flip * f.half[k];
    p[k] += w * ((s[k] - 1) * (p[k] - pivot) + mv[k] * flip);
  }
}

/** True if the race changes the shape at all (an absent race or a plain human does not). */
export function raceShapes(r: MetaHumanRace | undefined): boolean {
  if (!r) return false;
  if (r.scale !== undefined && Math.abs(r.scale - 1) > 1e-5) return true;
  if (r.height) return true;
  if (r.ear && r.ear.amount > 1e-5) return true;
  if (Object.keys(r.regions ?? {}).length) return true;
  return Object.values(r.bones ?? {}).some((b) => Math.abs((b.len ?? 1) - 1) > 1e-5 || Math.abs((b.girth ?? 1) - 1) > 1e-5);
}

/** MetaHuman's main joints: every other joint (twist, corrective, bulge, FACIAL_*) moves with its nearest main ancestor. */
const MAIN = /^(root|pelvis|spine_0[1-5]|neck_0[12]|head|(clavicle|upperarm|lowerarm|hand|thigh|calf|foot|ball)_[lr]|(thumb|index|middle|ring|pinky)_(0[1-3]|metacarpal)_[lr])$/;

/** Which joint each main joint's length runs to. */
const TAIL: Record<string, string> = {
  pelvis: "spine_01", spine_01: "spine_02", spine_02: "spine_03", spine_03: "spine_04", spine_04: "spine_05", spine_05: "neck_01",
  neck_01: "neck_02", neck_02: "head",
  ...Object.fromEntries(["l", "r"].flatMap((s) => [
    [`clavicle_${s}`, `upperarm_${s}`], [`upperarm_${s}`, `lowerarm_${s}`], [`lowerarm_${s}`, `hand_${s}`], [`hand_${s}`, `middle_metacarpal_${s}`],
    [`thigh_${s}`, `calf_${s}`], [`calf_${s}`, `foot_${s}`], [`foot_${s}`, `ball_${s}`],
    ...["index", "middle", "ring", "pinky", "thumb"].flatMap((f) => [[`${f}_metacarpal_${s}`, `${f}_01_${s}`], [`${f}_01_${s}`, `${f}_02_${s}`], [`${f}_02_${s}`, `${f}_03_${s}`]]),
  ])),
};

/**
 * The race's map of the rest pose (model space): every joint's new place and per joint a linear map
 * girth·I + (len − girth)·d·dᵀ about it (d = the main joint's direction), then a uniform scale and a lift that keeps
 * the feet on the ground. A point skinned to joints moves as Σ w·(moved(j) + M(j)·(p − head(j))).
 */
export class RaceMap {
  /** 9 numbers per joint (row-major), the scale folded in. */
  private readonly M: Float64Array;
  /** New joint places (model space), 3 per joint. */
  readonly moved: Float64Array;
  private readonly heads: Float64Array;
  readonly index: Map<string, number>;

  constructor(names: readonly string[], parents: readonly number[], heads: readonly Vec3[], race: MetaHumanRace) {
    const B = names.length;
    this.index = new Map(names.map((n, i) => [n, i]));
    this.heads = new Float64Array(B * 3);
    heads.forEach((h, i) => this.heads.set(h, i * 3));
    const s = race.scale ?? 1;
    // main joint of each joint
    const main = new Int32Array(B).fill(-1);
    const mainOf = (i: number): number => {
      if (main[i] >= 0) return main[i];
      main[i] = MAIN.test(names[i]) || parents[i] < 0 ? i : mainOf(parents[i]);
      return main[i];
    };
    for (let i = 0; i < B; i++) mainOf(i);
    const M = (this.M = new Float64Array(B * 9));
    for (let i = 0; i < B; i++) {
      const m = main[i];
      const sc = race.bones?.[names[m]];
      const len = sc?.len ?? 1, girth = sc?.girth ?? 1;
      let d: Vec3 = [0, 1, 0];
      const tail = this.index.get(TAIL[names[m]] ?? "");
      if (tail !== undefined) {
        const h = heads[m], t = heads[tail];
        const l = Math.hypot(t[0] - h[0], t[1] - h[1], t[2] - h[2]);
        if (l > 1e-6) d = [(t[0] - h[0]) / l, (t[1] - h[1]) / l, (t[2] - h[2]) / l];
      } else if (parents[m] >= 0) {
        // last joint of a chain (finger tips, ball): along the way from its parent
        const h = heads[parents[m]], t = heads[m];
        const l = Math.hypot(t[0] - h[0], t[1] - h[1], t[2] - h[2]);
        if (l > 1e-6) d = [(t[0] - h[0]) / l, (t[1] - h[1]) / l, (t[2] - h[2]) / l];
      }
      const k = len - girth, o = i * 9;
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) M[o + r * 3 + c] = s * ((r === c ? girth : 0) + k * d[r] * d[c]);
    }
    // joints down the hierarchy (parents come first or are placed on demand)
    const moved = (this.moved = new Float64Array(B * 3));
    const done = new Uint8Array(B);
    const place = (i: number): void => {
      if (done[i]) return;
      const p = parents[i];
      if (p < 0) for (let c = 0; c < 3; c++) moved[i * 3 + c] = this.heads[i * 3 + c] * s;
      else {
        place(p);
        const dx = this.heads[i * 3] - this.heads[p * 3], dy = this.heads[i * 3 + 1] - this.heads[p * 3 + 1], dz = this.heads[i * 3 + 2] - this.heads[p * 3 + 2];
        const o = p * 9;
        moved[i * 3] = moved[p * 3] + M[o] * dx + M[o + 1] * dy + M[o + 2] * dz;
        moved[i * 3 + 1] = moved[p * 3 + 1] + M[o + 3] * dx + M[o + 4] * dy + M[o + 5] * dz;
        moved[i * 3 + 2] = moved[p * 3 + 2] + M[o + 6] * dx + M[o + 7] * dy + M[o + 8] * dz;
      }
      done[i] = 1;
    };
    for (let i = 0; i < B; i++) place(i);
    // feet on the ground: lift everything but the root by what the feet lost
    const feet = ["foot_l", "foot_r", "ball_l", "ball_r"].map((n) => this.index.get(n)).filter((i): i is number => i !== undefined);
    if (feet.length) {
      const before = Math.min(...feet.map((i) => this.heads[i * 3 + 1])) * s;
      const after = Math.min(...feet.map((i) => moved[i * 3 + 1]));
      const lift = before - after;
      for (let i = 0; i < B; i++) if (parents[i] >= 0) moved[i * 3 + 1] += lift;
    }
  }

  /** Maps a rest point skinned to `joints` (indices of this map) with `weights`; writes into out. */
  point(x: number, y: number, z: number, joints: ArrayLike<number>, weights: ArrayLike<number>, out: number[] | Float64Array): void {
    let ox = 0, oy = 0, oz = 0, sw = 0;
    const M = this.M, H = this.heads, P = this.moved;
    for (let k = 0; k < joints.length; k++) {
      const w = weights[k];
      if (!w) continue;
      const b = joints[k], o = b * 9;
      const dx = x - H[b * 3], dy = y - H[b * 3 + 1], dz = z - H[b * 3 + 2];
      ox += w * (P[b * 3] + M[o] * dx + M[o + 1] * dy + M[o + 2] * dz);
      oy += w * (P[b * 3 + 1] + M[o + 3] * dx + M[o + 4] * dy + M[o + 5] * dz);
      oz += w * (P[b * 3 + 2] + M[o + 6] * dx + M[o + 7] * dy + M[o + 8] * dz);
      sw += w;
    }
    if (sw < 1e-6) {
      out[0] = x; out[1] = y; out[2] = z;
      return;
    }
    out[0] = ox / sw; out[1] = oy / sw; out[2] = oz / sw;
  }

  /** New place of joint i. */
  joint(i: number): Vec3 {
    return [this.moved[i * 3], this.moved[i * 3 + 1], this.moved[i * 3 + 2]];
  }
}

/**
 * Pointed ears: per ear, the ear region (mask 0..1 per point, model space) is pulled out along `direction`, the more
 * the farther a point lies that way from the ear's middle (as core's applyTip, with the ear measured once on the head
 * so every mesh around it moves alike). `side` +1 = the character's left (+X), −1 = the right (direction mirrored).
 */
export interface EarFrame {
  centre: Vec3;
  /** How far the ear reaches from its middle along the tip's direction (m). */
  half: number;
}

export function earFrame(positions: ArrayLike<number>, mask: (i: number) => number, count: number, direction: Vec3): EarFrame | undefined {
  let cx = 0, cy = 0, cz = 0, sw = 0;
  for (let i = 0; i < count; i++) {
    const m = mask(i);
    if (m <= 0.5) continue; // the ear itself, not the falloff around it
    cx += positions[i * 3] * m;
    cy += positions[i * 3 + 1] * m;
    cz += positions[i * 3 + 2] * m;
    sw += m;
  }
  if (!sw) return undefined;
  const c: Vec3 = [cx / sw, cy / sw, cz / sw];
  // how far the ear reaches the tip's way from its middle (up for an elf, out for a goblin)
  const l = Math.hypot(...direction) || 1;
  let far = 0;
  for (let i = 0; i < count; i++) {
    if (mask(i) <= 0.5) continue;
    far = Math.max(far, ((positions[i * 3] - c[0]) * direction[0] + (positions[i * 3 + 1] - c[1]) * direction[1] + (positions[i * 3 + 2] - c[2]) * direction[2]) / l);
  }
  return { centre: c, half: Math.max(0.01, far) };
}

/** Moves one point by the ear tip (see EarFrame); `m` = its mask, writes into p. */
export function earTip(p: number[] | Float64Array, m: number, frame: EarFrame, amount: number, direction: Vec3): void {
  if (m <= 0 || amount <= 1e-5) return;
  const l = Math.hypot(...direction) || 1;
  const ux = direction[0] / l, uy = direction[1] / l, uz = direction[2] / l;
  const along = ((p[0] - frame.centre[0]) * ux + (p[1] - frame.centre[1]) * uy + (p[2] - frame.centre[2]) * uz) / frame.half;
  const t = Math.min(1.4, along - 0.05);
  if (t <= 0) return;
  // the ear itself (mask near 1), not the scalp above it in the falloff, which lies even farther up
  const own = ease(Math.min(1, Math.max(0, (m - 0.35) / 0.5)));
  const k = Math.pow(t, 2.2) * own * amount;
  p[0] += ux * k;
  p[1] += uy * k;
  p[2] += uz * k;
}
