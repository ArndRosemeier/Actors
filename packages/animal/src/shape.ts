import type { BoneScale, ShapeOptions } from "@actors/core";

/** Missing parameters keep their preset defaults. Explicit non-finite values use the lower bound. */
export function clampShape<K extends string>(
  s: Partial<Record<K, number>>,
  defaults: Record<K, number>,
  ranges: Record<K, [number, number]>,
): Record<K, number> {
  const out = { ...defaults };
  for (const key of Object.keys(defaults) as K[]) {
    const v = s[key];
    if (v === undefined) continue;
    const [lo, hi] = ranges[key];
    out[key] = Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
  }
  return out;
}

/** Compose proportions multiplicatively. A rig can omit bones in the species recipe. */
export function boneScales(boneNames?: string[]) {
  const known = boneNames && new Set(boneNames);
  const bones: Record<string, BoneScale> = {};
  const put = (names: string[], scale: BoneScale) => {
    for (const n of names) {
      if (known && !known.has(n)) continue;
      bones[n] = {
        len: (bones[n]?.len ?? 1) * (scale.len ?? 1),
        girth: (bones[n]?.girth ?? 1) * (scale.girth ?? 1),
      };
    }
  };
  return { bones, put };
}

/** Cattle and horses use the same rig, with different species defaults and ranges. */
export function hoofedShapeOptions(
  s: { size: number; legs: number; bone: number; body: number; neck: number; head: number; ears: number; tail: number },
  boneNames?: string[],
): ShapeOptions {
  const { bones, put } = boneScales(boneNames);
  const each = (names: string[]) => names.flatMap((n) => [`${n}_l`, `${n}_r`]);
  // Leg length lives in the forearm, gaskin and cannons most; the upper bones follow a little.
  put(each(["front_leg_upper", "back_leg_lower"]), { len: s.legs ** 1.2, girth: s.bone });
  put(each(["front_leg_lower", "back_leg_ankle"]), { len: s.legs ** 1.3, girth: s.bone });
  put(each(["front_humerus", "back_leg_upper"]), { len: s.legs ** 0.6, girth: s.bone });
  put(each(["front_leg_ankle", "front_leg_foot", "back_leg_foot", "back_leg_toe"]), { len: s.legs ** 0.5, girth: s.bone });
  put(["spine_1", "spine_2"], { len: s.body });
  put(["spine_4", "spine_5", "spine_6"], { len: s.neck });
  put(["head", "nose", "head_leaf", "mouth", "mouth_tip"], { len: s.head, girth: s.head });
  put(each(["ear_1", "ear_2", "ear_leaf"]), { len: s.ears, girth: Math.sqrt(s.ears) });
  put(["tail_1", "tail_2", "tail_3", "tail_4", "tail_leaf"], { len: s.tail, girth: s.tail ** 0.3 });
  return { bones, scale: s.size };
}
