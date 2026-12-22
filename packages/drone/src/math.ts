/** What the drone needs beside `@actors/core`'s vectors and quaternions (no renderer types). */
import { type Quat, type Vec3, add, cross, dot, length as len, lerp3, mulberry32, normalize, quatApply as qRot, quatFromMat3, quatMul as qMul, scaleVec3 as mul, smoothstep, sub } from "@actors/core";

export { add, cross, dot, len, lerp3, mul, qMul, qRot, sub };
export type V3 = Vec3;
/** Quaternion [x, y, z, w]. */
export type Q4 = Quat;

export const norm = (a: V3): V3 => (len(a) > 1e-12 ? normalize(a) : [0, 1, 0]);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));
export const smooth = (t: number): number => smoothstep(0, 1, t);
/** sign(x)·|x|^p, the superellipse power. */
export const spow = (x: number, p: number): number => Math.sign(x) * Math.pow(Math.abs(x), p);
export const DEG = Math.PI / 180;

export const Q_ID: Q4 = [0, 0, 0, 1];
export function qAxis(axis: V3, angle: number): Q4 {
  const a = norm(axis);
  const s = Math.sin(angle / 2);
  return [a[0] * s, a[1] * s, a[2] * s, Math.cos(angle / 2)];
}
/** Rotation in three.js "XYZ" Euler order (radians). */
export const qEuler = (x: number, y: number, z: number): Q4 => qMul(qMul(qAxis([1, 0, 0], x), qAxis([0, 1, 0], y)), qAxis([0, 0, 1], z));
/** Rotation whose local axes map to the given orthonormal basis vectors. */
export function qBasis(x: V3, y: V3, z: V3): Q4 {
  const q = quatFromMat3(new Float64Array([...x, ...y, ...z]));
  const l = Math.hypot(...q);
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}
/** A frame with local +Y along `up` and local +Z as close to `forward` as possible. */
export function qFrame(up: V3, forward: V3 = [0, 0, 1]): Q4 {
  const y = norm(up);
  let z = sub(forward, mul(y, dot(forward, y)));
  if (len(z) < 1e-4) z = sub([1, 0, 0], mul(y, y[0]));
  z = norm(z);
  return qBasis(cross(y, z), y, z);
}

/** Seeded random numbers (mulberry32) with named sub-streams. */
export class Rng {
  /** The next number, 0 up to 1. */
  readonly next: () => number;
  constructor(readonly seed: number) {
    this.next = mulberry32(seed >>> 0 || 0x9e3779b9);
  }
  range(a: number, b: number): number {
    return a + (b - a) * this.next();
  }
  int(a: number, b: number): number {
    return Math.floor(this.range(a, b + 1));
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length) % items.length];
  }
  /** Picks a key by weight. */
  weighted<K extends string>(w: Partial<Record<K, number>>): K {
    const entries = Object.entries(w) as [K, number][];
    const total = entries.reduce((s, [, v]) => s + v, 0);
    let r = this.next() * total;
    for (const [k, v] of entries) if ((r -= v) < 0) return k;
    return entries[entries.length - 1][0];
  }
  /** An independent stream, so one block's choices don't shift when another block changes. */
  fork(label: string): Rng {
    let h = this.seed ^ 0x811c9dc5;
    for (let i = 0; i < label.length; i++) h = Math.imul(h ^ label.charCodeAt(i), 0x01000193);
    return new Rng(h >>> 0);
  }
}
