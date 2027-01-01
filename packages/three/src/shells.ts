/**
 * Garment shells: fitted garments rebuilt every frame from the posed body, so they cannot cross it or
 * each other.
 *
 * Skinning moves each garment with the skeleton on its own: a garment vertex and the skin under it follow
 * slightly different blends of bones, so in a bend the skin, or an inner layer, comes through. Here a
 * garment vertex is instead held to the body point it hangs from (its proxy binding: three body vertices
 * and weights) at a fixed height along that point's normal, plus a small sideways offset that turns with
 * the body there. Heights are set once, at rest, so that the skin is under every garment (by `GAP`) and each
 * garment is above the garments under it (by `LAYER_GAP`), wherever they hang from the same body vertices.
 * Posed, every layer is then the same body surface pushed out by its height: the order holds by construction,
 * except where the body surface folds into itself (the back of a deeply bent knee, an armpit).
 *
 * The posed point is written back into the garment's bind-pose positions through the inverse of the
 * garment's own skinning, so the GPU skinning of the garment lands exactly on it: the materials, shadows
 * and skinning stay as they are. ThreeActor skins body and garments with dual quaternions; a MetaHuman's
 * body (the anchors) moves by three's linear skinning and its Actors garments by dual quaternions.
 */

import { smoothstep } from "@actors/core";
import { TriangleGrid, surfaceNormals } from "./coverage";

/** Space between the skin and the first garment, and between garment layers, in metres. */
export const GAP = 0.002;

/** How layers are spaced when binding (bindShells). */
export interface ShellOptions {
  /** Space between garment layers, in metres (default `LAYER_GAP`). */
  layerGap?: number;
  /**
   * How far a point may be lifted at most, in metres (default 0.02): one further inside is a fold or a lining and
   * stays where it is.
   */
  maxLift?: number;
  /**
   * Bind points hung from geometry that is no skin (MakeHuman's helpers: the tights and skirt many garments are
   * bound to) over the skin itself, found from the nearest skin vertex (default: over the helper surface).
   */
  toSkin?: boolean;
  /**
   * How many rings of body vertices a garment's height spreads over for the layers above it (default 1): more lifts
   * outer layers clear of an inner one that stands off the body (pleated trousers under a coat).
   */
  reachRings?: number;
  /** Also pull points of inner garments that stand out past a layer over them back under it (default off). */
  capInner?: boolean;
  /**
   * How far off the body a garment point still counts as lying on it, in metres (default 0.05): a layer under others
   * that reaches further is taken for a brim or a flap. Garments made thick (armour over padding over mail) need more.
   */
  standOff?: number;
}

/** Default space between garment layers. */
export const LAYER_GAP = 0.002;

/** How many rings of body vertices around a binding's anchors are searched for the spot a garment vertex lies over. */
const RINGS = 3;

/** Per bone, from a bone matrix (column-major, root space): rotation r (4), dual part d (4), scale k. */
export function boneDualQuats(boneMatrices: Float32Array | ArrayLike<number>, count: number, out?: Float64Array): Float64Array {
  const dq = out && out.length >= count * 9 ? out : new Float64Array(count * 9);
  for (let b = 0; b < count; b++) {
    const e = (i: number) => boneMatrices[b * 16 + i];
    const k = Math.hypot(e(0), e(1), e(2));
    // m[c][r] = column c, row r (GLSL order), scale taken out.
    const m = (c: number, r: number) => e(c * 4 + r) / k;
    let x: number, y: number, z: number, w: number;
    const tr = m(0, 0) + m(1, 1) + m(2, 2);
    if (tr > 0) {
      const s = Math.sqrt(tr + 1) * 2;
      (x = (m(1, 2) - m(2, 1)) / s), (y = (m(2, 0) - m(0, 2)) / s), (z = (m(0, 1) - m(1, 0)) / s), (w = 0.25 * s);
    } else if (m(0, 0) > m(1, 1) && m(0, 0) > m(2, 2)) {
      const s = Math.sqrt(1 + m(0, 0) - m(1, 1) - m(2, 2)) * 2;
      (x = 0.25 * s), (y = (m(1, 0) + m(0, 1)) / s), (z = (m(2, 0) + m(0, 2)) / s), (w = (m(1, 2) - m(2, 1)) / s);
    } else if (m(1, 1) > m(2, 2)) {
      const s = Math.sqrt(1 + m(1, 1) - m(0, 0) - m(2, 2)) * 2;
      (x = (m(1, 0) + m(0, 1)) / s), (y = 0.25 * s), (z = (m(2, 1) + m(1, 2)) / s), (w = (m(2, 0) - m(0, 2)) / s);
    } else {
      const s = Math.sqrt(1 + m(2, 2) - m(0, 0) - m(1, 1)) * 2;
      (x = (m(2, 0) + m(0, 2)) / s), (y = (m(2, 1) + m(1, 2)) / s), (z = 0.25 * s), (w = (m(0, 1) - m(1, 0)) / s);
    }
    const l = Math.hypot(x, y, z, w);
    (x /= l), (y /= l), (z /= l), (w /= l);
    // d = 0.5 * (t, 0) * r
    const tx = e(12), ty = e(13), tz = e(14);
    const o = b * 9;
    dq[o] = x;
    dq[o + 1] = y;
    dq[o + 2] = z;
    dq[o + 3] = w;
    dq[o + 4] = 0.5 * (w * tx + (ty * z - tz * y));
    dq[o + 5] = 0.5 * (w * ty + (tz * x - tx * z));
    dq[o + 6] = 0.5 * (w * tz + (tx * y - ty * x));
    dq[o + 7] = 0.5 * -(tx * x + ty * y + tz * z);
    dq[o + 8] = k;
  }
  return dq;
}

/**
 * The blended skinning of one vertex, as the shader does it: unit rotation (out[0..3]), translation
 * (out[4..6]) and scale (out[7]). Posed point = k * rotate(r, p) + t.
 */
export function blendDualQuat(dq: Float64Array, joints: ArrayLike<number>, weights: ArrayLike<number>, at: number, out: Float64Array): void {
  const j0 = joints[at] * 9;
  let rx = 0, ry = 0, rz = 0, rw = 0, dx = 0, dy = 0, dz = 0, dw = 0, k = 0;
  for (let n = 0; n < 4; n++) {
    const w = weights[at + n];
    if (!w) continue;
    const j = joints[at + n] * 9;
    const s = dq[j0] * dq[j] + dq[j0 + 1] * dq[j + 1] + dq[j0 + 2] * dq[j + 2] + dq[j0 + 3] * dq[j + 3] < 0 ? -w : w;
    rx += s * dq[j];
    ry += s * dq[j + 1];
    rz += s * dq[j + 2];
    rw += s * dq[j + 3];
    dx += s * dq[j + 4];
    dy += s * dq[j + 5];
    dz += s * dq[j + 6];
    dw += s * dq[j + 7];
    k += w * dq[j + 8];
  }
  const l = Math.hypot(rx, ry, rz, rw) || 1;
  (rx /= l), (ry /= l), (rz /= l), (rw /= l), (dx /= l), (dy /= l), (dz /= l), (dw /= l);
  out[0] = rx;
  out[1] = ry;
  out[2] = rz;
  out[3] = rw;
  // t = 2 * (r.w * d.xyz - d.w * r.xyz + cross(r.xyz, d.xyz))
  out[4] = 2 * (rw * dx - dw * rx + (ry * dz - rz * dy));
  out[5] = 2 * (rw * dy - dw * ry + (rz * dx - rx * dz));
  out[6] = 2 * (rw * dz - dw * rz + (rx * dy - ry * dx));
  out[7] = k;
}

/** Rotates v (3 values at vo) by the unit quaternion at q[qo..qo+3]; `sign` -1 rotates the other way. */
export function rotate(q: ArrayLike<number>, qo: number, v: ArrayLike<number>, vo: number, out: Float64Array | Float32Array, oo: number, sign = 1): void {
  const x = q[qo] * sign, y = q[qo + 1] * sign, z = q[qo + 2] * sign, w = q[qo + 3];
  const vx = v[vo], vy = v[vo + 1], vz = v[vo + 2];
  // v + 2 * cross(q.xyz, cross(q.xyz, v) + w * v)
  const cx = y * vz - z * vy + w * vx, cy = z * vx - x * vz + w * vy, cz = x * vy - y * vx + w * vz;
  out[oo] = vx + 2 * (y * cz - z * cy);
  out[oo + 1] = vy + 2 * (z * cx - x * cz);
  out[oo + 2] = vz + 2 * (x * cy - y * cx);
}

/** One garment held to the body: per render vertex its three body anchors, weights and rest offset. */
export interface ShellGarment {
  name: string;
  /** Per render vertex × 3: base (body) vertices it hangs from. */
  refs: Uint32Array;
  /** Per render vertex × 3: their weights (sum 1). */
  weights: Float32Array;
  /** Per render vertex × 3: offset from the anchor point at rest, in root space. */
  offsets: Float32Array;
  /** The garment's own skinning (render vertex × 4), as the GPU reads it. */
  joints: ArrayLike<number>;
  skinWeights: ArrayLike<number>;
  /** Bind-pose positions the GPU skins (written every frame). */
  positions: Float32Array;
  /** Rest positions, and per render vertex how far it is held to the body (1) or left to its own skinning (0); null: all held. */
  rest: Float32Array;
  hold: Float32Array | null;
}

/** A layer that is not held to the body but lies under the ones that are (a body-cut garment): its height per base vertex counts. */
export interface ShellUnder {
  order: number;
  /** Rest positions (render vertices). */
  rest: Float32Array;
  /** Base vertex of each render vertex. */
  base: Uint32Array;
}

export interface ShellInput {
  name: string;
  /** Depth order: higher is further out. */
  order: number;
  /** Rest positions (render vertices). */
  rest: Float32Array;
  /** Proxy vertex of each render vertex. */
  map: Uint32Array;
  /** Proxy binding: per proxy vertex × 3, body vertices and weights. */
  refs: Uint32Array;
  weights: Float32Array;
  /** Render vertices at the same spot share the first one's result (seams stay closed). */
  weld: Uint32Array | null;
  joints: ArrayLike<number>;
  skinWeights: ArrayLike<number>;
  positions: Float32Array;
  /** See ShellGarment.hold. */
  hold?: Float32Array | null;
  /** Per render vertex, non-zero where it is tucked under an outer garment on purpose (not lifted). */
  tucked?: ArrayLike<number> | null;
  /**
   * Draped cloth with folds of its own (see drapeOf): it is lifted evenly, not point by point, so the folds keep
   * their shape, and what is sewn on it (a belt, pockets) goes where the cloth under it goes.
   */
  drape?: Drape | null;
}

/** How a draped garment hangs together: its points' neighbours, and per point of a sewn-on piece the cloth point under it (-1: cloth). */
export interface Drape {
  neighbours: { start: Uint32Array; list: Uint32Array };
  on: Int32Array;
}

/** Finds a garment's loose pieces: those smaller than half the largest are sewn on, and ride on the nearest cloth point. */
export function drapeOf(positions: ArrayLike<number>, indices: ArrayLike<number>, weld: Uint32Array | null): Drape {
  const n = positions.length / 3;
  const neighbours = vertexNeighbours(n, weld ? Uint32Array.from(indices, (i) => weld[i]) : indices);
  const piece = new Int32Array(n).fill(-1);
  const sizes: number[] = [];
  const stack: number[] = [];
  for (let v = 0; v < n; v++) {
    if (piece[v] >= 0 || (weld && weld[v] !== v)) continue;
    piece[v] = sizes.length;
    stack.push(v);
    let size = 0;
    while (stack.length) {
      const q = stack.pop()!;
      size++;
      for (let k = neighbours.start[q]; k < neighbours.start[q + 1]; k++) {
        const c = neighbours.list[k];
        if (piece[c] < 0) (piece[c] = sizes.length), stack.push(c);
      }
    }
    sizes.push(size);
  }
  const half = Math.max(...sizes) / 2;
  const on = new Int32Array(n).fill(-1);
  const CELL = 0.03;
  const cell = (v: number, x = 0, y = 0, z = 0) =>
    `${Math.floor(positions[v * 3] / CELL) + x},${Math.floor(positions[v * 3 + 1] / CELL) + y},${Math.floor(positions[v * 3 + 2] / CELL) + z}`;
  const cloth = new Map<string, number[]>();
  for (let v = 0; v < n; v++) if (piece[v] >= 0 && sizes[piece[v]] >= half) (cloth.get(cell(v)) ?? cloth.set(cell(v), []).get(cell(v))!).push(v);
  for (let v = 0; v < n; v++) {
    if (piece[v] < 0 || sizes[piece[v]] >= half) continue;
    let best = Infinity;
    for (let x = -1; x <= 1; x++)
      for (let y = -1; y <= 1; y++)
        for (let z = -1; z <= 1; z++)
          for (const c of cloth.get(cell(v, x, y, z)) ?? []) {
            const d = (positions[c * 3] - positions[v * 3]) ** 2 + (positions[c * 3 + 1] - positions[v * 3 + 1]) ** 2 + (positions[c * 3 + 2] - positions[v * 3 + 2]) ** 2;
            if (d < best) (best = d), (on[v] = c);
          }
  }
  return { neighbours, on };
}

/**
 * Moves a draped garment's rest shape onto another body: `fitted` is where each point would go by itself, `rest` the
 * garment as it was cut. How far the points go is evened out over the cloth, so every fold arrives as it was; sewn-on
 * pieces go with the cloth under them. Writes into `fitted`.
 */
export function carryDrape(rest: ArrayLike<number>, fitted: Float32Array, { neighbours, on }: Drape, weld: Uint32Array | null, rounds = 24): void {
  const n = fitted.length / 3;
  let move = new Float32Array(n * 3);
  for (let i = 0; i < n * 3; i++) move[i] = fitted[i] - rest[i];
  for (let r = 0; r < rounds; r++) {
    const next = Float32Array.from(move);
    for (let v = 0; v < n; v++) {
      const a = neighbours.start[v], b = neighbours.start[v + 1];
      if (a === b || on[v] >= 0) continue;
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let k = a; k < b; k++) sum += move[neighbours.list[k] * 3 + c];
        next[v * 3 + c] = 0.4 * move[v * 3 + c] + (0.6 * sum) / (b - a);
      }
    }
    move = next;
  }
  ride(move, 3, neighbours, on);
  for (let v = 0; v < n; v++) {
    const s = weld ? weld[v] : v;
    for (let c = 0; c < 3; c++) fitted[v * 3 + c] = rest[s * 3 + c] + move[s * 3 + c];
  }
}

/** Gives sewn-on points the value (`size` numbers) of the cloth point under them, evened out over their own piece. */
function ride(values: Float32Array, size: number, neighbours: Drape["neighbours"], on: Int32Array, rounds = 12): void {
  const sewn: number[] = [];
  for (let v = 0; v < on.length; v++) if (on[v] >= 0) sewn.push(v);
  for (const v of sewn) for (let c = 0; c < size; c++) values[v * size + c] = values[on[v] * size + c];
  const next = new Float32Array(sewn.length * size);
  for (let r = 0; r < rounds; r++) {
    sewn.forEach((v, i) => {
      const a = neighbours.start[v], b = neighbours.start[v + 1];
      for (let c = 0; c < size; c++) {
        let sum = values[v * size + c];
        for (let k = a; k < b; k++) sum += values[neighbours.list[k] * size + c];
        next[i * size + c] = sum / (b - a + 1);
      }
    });
    sewn.forEach((v, i) => {
      for (let c = 0; c < size; c++) values[v * size + c] = next[i * size + c];
    });
  }
}

/** What is sewn on draped cloth is drawn this far further out (metres): another body pulls the two a little apart. */
const SEWN_ON = 0.0025;

/** Lifts spread to the points around them and evened out over the cloth; sewn-on pieces take the lift of the cloth under them. */
function evenDrape(lift: Float32Array, { neighbours, on }: Drape): Float32Array {
  const n = lift.length;
  const pass = (from: Float32Array, widest: boolean) => {
    const to = Float32Array.from(from);
    for (let v = 0; v < n; v++) {
      const a = neighbours.start[v], b = neighbours.start[v + 1];
      if (a === b || on[v] >= 0) continue;
      let most = from[v], sum = from[v];
      for (let k = a; k < b; k++) (most = Math.max(most, from[neighbours.list[k]])), (sum += from[neighbours.list[k]]);
      to[v] = widest ? most : sum / (b - a + 1);
    }
    return to;
  };
  let out = lift;
  for (let r = 0; r < 2; r++) out = pass(out, true);
  for (let r = 0; r < 6; r++) out = pass(out, false);
  ride(out, 1, neighbours, on);
  return out;
}

/** The rest body the shells are bound to: per base vertex positions and normals, its triangles, and their neighbourhoods. */
export interface BodySurface {
  positions: Float32Array;
  normals: Float32Array;
  vertexCount: number;
  /** Triangles in base vertex numbers. */
  triangles: Uint32Array;
  /** Per base vertex, the triangles at it (CSR). */
  vertexTris: { start: Uint32Array; list: Uint32Array };
  /** Per base vertex, the vertices next to it (CSR). */
  neighbours: { start: Uint32Array; list: Uint32Array };
  /**
   * Per base vertex, where its search for the body surface starts: itself on the body, else the nearest body vertex
   * (MakeHuman's helper geometry, the tights and skirt that many garments are bound to, is no part of the skin).
   */
  seed: Uint32Array;
}

export function bodySurface(positions: Float32Array, normals: Float32Array, vertexCount: number, triangles: Uint32Array, neighbours: { start: Uint32Array; list: Uint32Array }): BodySurface {
  const count = new Uint32Array(vertexCount + 1);
  for (let t = 0; t < triangles.length; t++) count[triangles[t] + 1]++;
  for (let v = 0; v < vertexCount; v++) count[v + 1] += count[v];
  const list = new Uint32Array(triangles.length), fill = count.slice(0, vertexCount);
  for (let t = 0; t < triangles.length; t++) list[fill[triangles[t]]++] = Math.floor(t / 3);
  return { positions, normals, vertexCount, triangles, vertexTris: { start: count, list }, neighbours, seed: nearestOnBody(positions, vertexCount, count) };
}

/** Per vertex: itself if it has triangles (`start` CSR), else the nearest vertex that has (uniform grid, 4 cm cells). */
function nearestOnBody(P: Float32Array, vertexCount: number, start: Uint32Array): Uint32Array {
  const seed = new Uint32Array(vertexCount);
  const C = 0.04, cells = new Map<string, number[]>();
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  for (let v = 0; v < vertexCount; v++) {
    seed[v] = v;
    if (start[v + 1] === start[v]) continue;
    const k = key(Math.floor(P[v * 3] / C), Math.floor(P[v * 3 + 1] / C), Math.floor(P[v * 3 + 2] / C));
    const cell = cells.get(k);
    if (cell) cell.push(v);
    else cells.set(k, [v]);
  }
  for (let v = 0; v < vertexCount; v++) {
    if (start[v + 1] > start[v]) continue;
    const cx = Math.floor(P[v * 3] / C), cy = Math.floor(P[v * 3 + 1] / C), cz = Math.floor(P[v * 3 + 2] / C);
    let best = -1, bd = Infinity;
    // Rings of cells outward, until one finds a vertex nearer than the next ring can hold.
    for (let r = 0; r <= 8 && !(best >= 0 && bd <= ((r - 1) * C) ** 2); r++)
      for (let x = cx - r; x <= cx + r; x++)
        for (let y = cy - r; y <= cy + r; y++)
          for (let z = cz - r; z <= cz + r; z++) {
            if (Math.max(Math.abs(x - cx), Math.abs(y - cy), Math.abs(z - cz)) !== r) continue;
            for (const u of cells.get(key(x, y, z)) ?? []) {
              const d = (P[u * 3] - P[v * 3]) ** 2 + (P[u * 3 + 1] - P[v * 3 + 1]) ** 2 + (P[u * 3 + 2] - P[v * 3 + 2]) ** 2;
              if (d < bd) (bd = d), (best = u);
            }
          }
    if (best >= 0) seed[v] = best;
  }
  return seed;
}

/** Closest point on triangle abc to p: barycentric weights into out[0..2], squared distance returned (Ericson). */
function closestOnTriangle(P: Float32Array, a: number, b: number, c: number, px: number, py: number, pz: number, out: Float64Array): number {
  const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
  const abx = P[b * 3] - ax, aby = P[b * 3 + 1] - ay, abz = P[b * 3 + 2] - az;
  const acx = P[c * 3] - ax, acy = P[c * 3 + 1] - ay, acz = P[c * 3 + 2] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let u = 1, v = 0, w = 0;
  if (d1 <= 0 && d2 <= 0) (u = 1), (v = 0), (w = 0);
  else {
    const bpx = px - P[b * 3], bpy = py - P[b * 3 + 1], bpz = pz - P[b * 3 + 2];
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = px - P[c * 3], cpy = py - P[c * 3 + 1], cpz = pz - P[c * 3 + 2];
    const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) (u = 0), (v = 1), (w = 0);
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      const t = d1 / (d1 - d3);
      (u = 1 - t), (v = t), (w = 0);
    } else if (d6 >= 0 && d5 <= d6) (u = 0), (v = 0), (w = 1);
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      const t = d2 / (d2 - d6);
      (u = 1 - t), (v = 0), (w = t);
    } else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      const t = (d4 - d3) / (d4 - d3 + (d5 - d6));
      (u = 0), (v = 1 - t), (w = t);
    } else {
      const den = 1 / (va + vb + vc);
      v = vb * den;
      w = vc * den;
      u = 1 - v - w;
    }
  }
  out[0] = u;
  out[1] = v;
  out[2] = w;
  const qx = ax + abx * v + acx * w - px, qy = ay + aby * v + acy * w - py, qz = az + abz * v + acz * w - pz;
  return qx * qx + qy * qy + qz * qz;
}

/**
 * Binds garments to the body at rest. Each garment vertex is anchored at the nearest body point among the
 * triangles around its proxy binding's anchors (so it never jumps to another limb), which every layer at
 * that spot shares: a point on a body triangle, and a height along the body's normal there. Heights are
 * raised so that the skin is under every garment and each garment is above the ones under it (see the
 * file comment). `under`: body-cut garments, which count as layers but are not held.
 */
export function bindShells(inputs: ShellInput[], body: BodySurface, under: ShellUnder[] = [], options: ShellOptions = {}): ShellGarment[] {
  const layerGap = options.layerGap ?? LAYER_GAP, maxLift = options.maxLift ?? 0.02;
  const seed = options.toSkin ? body.seed : null;
  const reachRings = options.reachRings ?? 1;
  const standOff = options.standOff ?? 0.05;
  const { positions: BP, normals: BN, vertexCount, triangles: T, vertexTris, neighbours } = body;
  const sorted = [...inputs].sort((a, b) => a.order - b.order);
  const unders = [...under].sort((a, b) => a.order - b.order);
  let u = 0;
  // Per base vertex: how high the garments bound so far reach over it (-1: none).
  const top = new Float32Array(vertexCount).fill(-1);
  const out: ShellGarment[] = [];
  const inputOf: ShellInput[] = [];
  const stampV = new Int32Array(vertexCount).fill(-1), stampT = new Int32Array(T.length / 3).fill(-1);
  const bary = new Float64Array(3), best = new Float64Array(3);
  const ring: number[] = [];
  let stamp = 0;
  let i = 0;
  while (i < sorted.length) {
    // Garments of one depth order are one layer: none raises another.
    const layer: ShellInput[] = [];
    const order = sorted[i].order;
    while (i < sorted.length && sorted[i].order === order) layer.push(sorted[i++]);
    // Body-cut garments under this layer: their height over the body vertex they are cut from.
    for (; u < unders.length && unders[u].order < order; u++) {
      const { rest, base } = unders[u];
      for (let v = 0; v < base.length; v++) {
        const s = seed ? seed[base[v]] : base[v], b = s * 3;
        const h = (rest[v * 3] - BP[b]) * BN[b] + (rest[v * 3 + 1] - BP[b + 1]) * BN[b + 1] + (rest[v * 3 + 2] - BP[b + 2]) * BN[b + 2];
        if (h > top[s] && h < standOff) top[s] = h;
      }
    }
    const reach = new Float32Array(vertexCount).fill(-1);
    for (const g of layer) {
      const n = g.map.length;
      const refs = new Uint32Array(n * 3), weights = new Float32Array(n * 3), offsets = new Float32Array(n * 3);
      let rest = g.rest;
      const lifts = g.drape ? new Float32Array(n) : null, ups = g.drape ? new Float32Array(n * 3) : null;
      for (let v = 0; v < n; v++) {
        const src = g.weld ? g.weld[v] : v;
        if (src !== v) {
          refs.set(refs.subarray(src * 3, src * 3 + 3), v * 3);
          weights.set(weights.subarray(src * 3, src * 3 + 3), v * 3);
          offsets.set(offsets.subarray(src * 3, src * 3 + 3), v * 3);
          continue;
        }
        const px = g.rest[v * 3], py = g.rest[v * 3 + 1], pz = g.rest[v * 3 + 2];
        // Candidate triangles: those at the binding's anchors and the vertices next to them.
        // Three rings out from the anchors: far enough to find the body spot the vertex really lies over
        // (a binding's anchors can sit a little way off), near enough never to reach another limb.
        stamp++;
        let bestD = Infinity, bestT = -1;
        const p = g.map[v] * 3;
        ring.length = 0;
        for (let k = 0; k < 3; k++) {
          const r = seed ? seed[g.refs[p + k]] : g.refs[p + k];
          if (stampV[r] !== stamp) (stampV[r] = stamp), ring.push(r);
        }
        for (let step = 0, from = 0; step < RINGS; step++) {
          const to = ring.length;
          for (let q = from; q < to; q++) {
            const r = ring[q];
            for (let e = neighbours.start[r]; e < neighbours.start[r + 1]; e++) {
              const c = neighbours.list[e];
              if (stampV[c] !== stamp) (stampV[c] = stamp), ring.push(c);
            }
          }
          from = to;
        }
        for (const c of ring) {
          for (let e = vertexTris.start[c]; e < vertexTris.start[c + 1]; e++) {
            const t = vertexTris.list[e];
            if (stampT[t] === stamp) continue;
            stampT[t] = stamp;
            const d = closestOnTriangle(BP, T[t * 3], T[t * 3 + 1], T[t * 3 + 2], px, py, pz, bary);
            if (d < bestD) (bestD = d), (bestT = t), best.set(bary);
          }
        }
        let ax = 0, ay = 0, az = 0, nx = 0, ny = 0, nz = 0;
        let below = -1, all = true, interp = 0;
        for (let k = 0; k < 3; k++) {
          const r = bestT >= 0 ? T[bestT * 3 + k] : g.refs[p + k];
          const w = bestT >= 0 ? best[k] : g.weights[p + k];
          refs[v * 3 + k] = r;
          weights[v * 3 + k] = w;
          ax += w * BP[r * 3];
          ay += w * BP[r * 3 + 1];
          az += w * BP[r * 3 + 2];
          nx += w * BN[r * 3];
          ny += w * BN[r * 3 + 1];
          nz += w * BN[r * 3 + 2];
          if (top[r] >= 0) below = Math.max(below, top[r]);
          else all = false;
          interp += w * top[r];
        }
        const nl = Math.hypot(nx, ny, nz) || 1;
        (nx /= nl), (ny /= nl), (nz /= nl);
        // The layers under it, at this point: their heights blended over the triangle (the highest where they end).
        const floor = below < 0 ? GAP : (all ? interp : below) + layerGap;
        let ox = px - ax, oy = py - ay, oz = pz - az;
        const h = ox * nx + oy * ny + oz * nz;
        // Loose cloth over the legs is not held, so it is not lifted either; nor a point far inside (a fold).
        // (A draped one is: its lift moves the cloth as it hangs, see below.)
        const held = (!g.hold || lifts || g.hold[v] > 0.5) && h > -0.05 && !(g.tucked && g.tucked[v]);
        // Lifted along the body's normal only near the body: a part standing off it (a hood's rim) would be pushed sideways.
        if (held && h < floor && floor - h < maxLift) {
          const lift = floor - h;
          if (lifts) lifts[v] = lift;
          else (ox += nx * lift), (oy += ny * lift), (oz += nz * lift);
        }
        if (ups) (ups[v * 3] = nx), (ups[v * 3 + 1] = ny), (ups[v * 3 + 2] = nz);
        offsets[v * 3] = ox;
        offsets[v * 3 + 1] = oy;
        offsets[v * 3 + 2] = oz;
        // What this garment covers, for the layers over it (not a brim or a flap standing off the body).
        const hh = Math.max(h, held ? floor : h);
        if (held && hh < standOff) for (let k = 0; k < 3; k++) if (weights[v * 3 + k] > 0.2) reach[refs[v * 3 + k]] = Math.max(reach[refs[v * 3 + k]], hh);
      }
      if (lifts && ups) {
        const even = evenDrape(lifts, g.drape!);
        if (g.hold) rest = Float32Array.from(g.rest); // the loose parts are drawn from here
        for (let v = 0; v < n; v++) {
          const s = g.weld ? g.weld[v] : v;
          for (let e = 0; e < 3; e++) {
            const d = ups[s * 3 + e] * (even[s] + (g.drape!.on[s] >= 0 ? SEWN_ON : 0));
            offsets[v * 3 + e] += d;
            if (g.hold) rest[v * 3 + e] += d;
          }
          if (s !== v) continue;
          const h = offsets[v * 3] * ups[v * 3] + offsets[v * 3 + 1] * ups[v * 3 + 1] + offsets[v * 3 + 2] * ups[v * 3 + 2];
          if ((!g.hold || g.hold[v] > 0.5) && h > -0.05 && h < standOff) for (let k = 0; k < 3; k++) if (weights[v * 3 + k] > 0.2) reach[refs[v * 3 + k]] = Math.max(reach[refs[v * 3 + k]], h);
        }
      }
      out.push({ name: g.name, refs, weights, offsets, joints: g.joints, skinWeights: g.skinWeights, positions: g.positions, rest, hold: g.hold ?? null });
      inputOf.push(g);
    }
    // Spread a ring over the body: a layer over this one may sit on the next triangle.
    let cur = reach;
    for (let r = 0; r < reachRings; r++) {
      const next = Float32Array.from(cur);
      for (let v = 0; v < vertexCount; v++) {
        if (cur[v] < 0) continue;
        for (let k = neighbours.start[v]; k < neighbours.start[v + 1]; k++) if (cur[v] > next[neighbours.list[k]]) next[neighbours.list[k]] = cur[v];
      }
      cur = next;
    }
    for (let v = 0; v < vertexCount; v++) if (cur[v] > top[v]) top[v] = cur[v];
  }
  if (options.capInner) capInner(out, inputOf, body, layerGap, standOff + 0.03);
  return out;
}

/**
 * The other half of the layer order: from the outermost layer in, a held point of an inner garment that stands out
 * past a layer over it (a waistband, a buckle, a pleat further out than lifting could clear) is pulled in under it.
 * Only where the outer layer covers that body spot all round (its anchors there and on every neighbour).
 */
function capInner(out: ShellGarment[], inputs: ShellInput[], body: BodySurface, layerGap: number, standOff: number): void {
  const { normals: BN, vertexCount, neighbours } = body;
  // Per base vertex: the lowest height of the layers done so far over it (Infinity: none).
  const low = new Float32Array(vertexCount).fill(Infinity);
  const heightOf = (s: ShellGarment, v: number, n: Float64Array) => {
    let nx = 0, ny = 0, nz = 0;
    for (let k = 0; k < 3; k++) {
      const r = s.refs[v * 3 + k], w = s.weights[v * 3 + k];
      (nx += w * BN[r * 3]), (ny += w * BN[r * 3 + 1]), (nz += w * BN[r * 3 + 2]);
    }
    const l = Math.hypot(nx, ny, nz) || 1;
    (n[0] = nx / l), (n[1] = ny / l), (n[2] = nz / l);
    return s.offsets[v * 3] * n[0] + s.offsets[v * 3 + 1] * n[1] + s.offsets[v * 3 + 2] * n[2];
  };
  const n = new Float64Array(3);
  let j = out.length - 1;
  while (j >= 0) {
    const order = inputs[j].order;
    let first = j;
    while (first > 0 && inputs[first - 1].order === order) first--;
    // Covered all round: the vertex and all its neighbours lie under the layers above.
    const cap = Float32Array.from(low);
    for (let v = 0; v < vertexCount; v++) {
      if (low[v] === Infinity) continue;
      for (let k = neighbours.start[v]; k < neighbours.start[v + 1]; k++) {
        const o = low[neighbours.list[k]];
        if (o === Infinity) {
          cap[v] = Infinity;
          break;
        }
        if (o < cap[v]) cap[v] = o;
      }
    }
    for (let g = first; g <= j; g++) {
      const s = out[g], input = inputs[g];
      const count = s.offsets.length / 3;
      for (let v = 0; v < count; v++) {
        if (input.weld && input.weld[v] !== v) continue;
        const h = heightOf(s, v, n);
        // This layer's own heights, for the layers under it (held parts near the body only).
        const held = (!s.hold || s.hold[v] > 0.5) && !(input.tucked && input.tucked[v]) && h > -0.05 && h < standOff;
        let c = Infinity;
        for (let k = 0; k < 3; k++) if (s.weights[v * 3 + k] > 0.05) c = Math.min(c, cap[s.refs[v * 3 + k]]);
        let hn = h;
        if (held && c !== Infinity && h > c - layerGap) {
          hn = Math.max(GAP, c - layerGap);
          for (let e = 0; e < 3; e++) s.offsets[v * 3 + e] += n[e] * (hn - h);
        }
        if (held) for (let k = 0; k < 3; k++) if (s.weights[v * 3 + k] > 0.2) low[s.refs[v * 3 + k]] = Math.min(low[s.refs[v * 3 + k]], hn);
      }
      // Welded copies follow their source.
      if (input.weld)
        for (let v = 0; v < count; v++) {
          const w = input.weld[v];
          if (w !== v) for (let e = 0; e < 3; e++) s.offsets[v * 3 + e] = s.offsets[w * 3 + e];
        }
    }
    j = first - 1;
  }
}

/**
 * Loose cloth (the parts of skirts, robes and coat tails the shells leave partly or wholly to their own skinning:
 * hold < 1) is not layered by the shells. Where such a point of an inner garment, as drawn at rest (`positions` after
 * posing the shells unmoved), stands out past an opaque outer garment, it is pulled in under it, along its own normal,
 * `gap` past it, by moving its `rest` (the share it keeps of its own skinning); loose parts swing with the legs alike,
 * so the order holds near rest. Only where the outer surface met lies over the same spot of the body (within `rings`
 * rings of the point's anchors) and faces the same way. Returns how many points moved.
 */
export function tuckLoose(
  layers: { shell: ShellGarment; order: number; indices: ArrayLike<number>; weld: Uint32Array | null; seeThrough?: boolean }[],
  neighbours: { start: Uint32Array; list: Uint32Array },
  gap = 0.003,
  reach = 0.08,
  rings = 8,
): number {
  const sorted = [...layers].sort((a, b) => b.order - a.order);
  let moved = 0;
  const seen = new Map<number, number>();
  let stamp = 0;
  const near = (a: number, b: number): boolean => {
    if (a === b) return true;
    stamp++;
    let front = [a];
    seen.set(a, stamp);
    for (let r = 0; r < rings; r++) {
      const next: number[] = [];
      for (const v of front)
        for (let k = neighbours.start[v]; k < neighbours.start[v + 1]; k++) {
          const u = neighbours.list[k];
          if (u === b) return true;
          if (seen.get(u) !== stamp) (seen.set(u, stamp), next.push(u));
        }
      front = next;
    }
    return false;
  };
  for (let i = 1; i < sorted.length; i++) {
    const inner = sorted[i];
    const hold = inner.shell.hold;
    if (!hold) continue;
    const outers = sorted.slice(0, i).filter((o) => o.order > inner.order && !o.seeThrough);
    if (!outers.length) continue;
    // Per triangle of the grid: its outer layer and first vertex (for the anchor check).
    const owner: { shell: ShellGarment; indices: ArrayLike<number> }[] = [];
    const grid = new TriangleGrid(outers.map((o) => ((owner.push(o), { positions: o.shell.positions, indices: o.indices }))));
    const firstTri: number[] = [];
    let t0 = 0;
    for (const o of outers) (firstTri.push(t0), (t0 += o.indices.length / 3));
    const rest = inner.shell.rest, drawn = inner.shell.positions, refs = inner.shell.refs;
    const n = rest.length / 3;
    const N = surfaceNormals(drawn, inner.indices, n, inner.weld);
    for (let v = 0; v < n; v++) {
      // Held points are layered by the shells; nearly held ones would need a long move of their rest.
      if (hold[v] >= 0.9 || (inner.weld && inner.weld[v] !== v)) continue;
      const nx = N[v * 3], ny = N[v * 3 + 1], nz = N[v * 3 + 2];
      if (!nx && !ny && !nz) continue;
      const px = drawn[v * 3], py = drawn[v * 3 + 1], pz = drawn[v * 3 + 2];
      const d = grid.ray(px, py, pz, -nx, -ny, -nz, reach);
      if (d < 0.0005) continue;
      const t = grid.hit;
      const f = grid.normal(t);
      if (f[0] * nx + f[1] * ny + f[2] * nz < 0.5) continue;
      let k = outers.length - 1;
      while (firstTri[k] > t) k--;
      const o = owner[k];
      const ov = o.indices[(t - firstTri[k]) * 3];
      const oa = o.shell.refs[ov * 3];
      if (!near(refs[v * 3], oa)) continue;
      // Drawn = rest + (shell - rest) * hold: moving the rest by x moves the drawn point by x * (1 - hold).
      const by = (d + gap) / (1 - hold[v]);
      rest[v * 3] -= nx * by;
      rest[v * 3 + 1] -= ny * by;
      rest[v * 3 + 2] -= nz * by;
      const back = d + gap;
      drawn[v * 3] -= nx * back;
      drawn[v * 3 + 1] -= ny * back;
      drawn[v * 3 + 2] -= nz * back;
      moved++;
    }
    if (inner.weld)
      for (let v = 0; v < n; v++) {
        const w = inner.weld[v];
        if (w !== v) for (let e = 0; e < 3; e++) (rest[v * 3 + e] = rest[w * 3 + e]), (drawn[v * 3 + e] = drawn[w * 3 + e]);
      }
  }
  return moved;
}

/**
 * How a vertex is skinned, as one affine map: out[0..8] the 3×3 part (column-major), out[9..11] the
 * translation. Both the body's anchors and each garment use one (dual-quaternion or linear skinning).
 */
export type VertexAffine = (joints: ArrayLike<number>, weights: ArrayLike<number>, at: number, out: Float64Array) => void;

/** Dual-quaternion skinning (ThreeActor's shaders) as affine maps; `dq` from boneDualQuats. */
export function dqsAffine(dq: Float64Array): VertexAffine {
  const b = new Float64Array(8);
  return (joints, weights, at, out) => {
    blendDualQuat(dq, joints, weights, at, b);
    const [x, y, z, w] = b, k = b[7];
    // rotation matrix of a unit quaternion, scaled by k (columns)
    out[0] = k * (1 - 2 * (y * y + z * z));
    out[1] = k * 2 * (x * y + z * w);
    out[2] = k * 2 * (x * z - y * w);
    out[3] = k * 2 * (x * y - z * w);
    out[4] = k * (1 - 2 * (x * x + z * z));
    out[5] = k * 2 * (y * z + x * w);
    out[6] = k * 2 * (x * z + y * w);
    out[7] = k * 2 * (y * z - x * w);
    out[8] = k * (1 - 2 * (x * x + y * y));
    out[9] = b[4];
    out[10] = b[5];
    out[11] = b[6];
  };
}

/**
 * `affine` seen in a mesh's own space: `bindInverse` · affine · `bind` (three's bindMatrix and bindMatrixInverse,
 * column-major 4×4), for dual-quaternion skinning of a mesh whose bind matrix is not the identity.
 */
export function boundAffine(affine: VertexAffine, bind: ArrayLike<number>, bindInverse: ArrayLike<number>): VertexAffine {
  const a = new Float64Array(12), t = new Float64Array(12);
  return (joints, weights, at, out) => {
    affine(joints, weights, at, a);
    // t = a · bind
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) t[c * 3 + r] = a[r] * bind[c * 4] + a[3 + r] * bind[c * 4 + 1] + a[6 + r] * bind[c * 4 + 2];
    for (let r = 0; r < 3; r++) t[9 + r] = a[r] * bind[12] + a[3 + r] * bind[13] + a[6 + r] * bind[14] + a[9 + r];
    // out = bindInverse · t
    for (let c = 0; c < 4; c++)
      for (let r = 0; r < 3; r++) out[c * 3 + r] = bindInverse[r] * t[c * 3] + bindInverse[4 + r] * t[c * 3 + 1] + bindInverse[8 + r] * t[c * 3 + 2] + (c === 3 ? bindInverse[12 + r] : 0);
  };
}

/**
 * Per joint, its skinning matrix as an affine map (12 numbers) in a mesh's own space: `bind`⁻¹ · bone · `bind`
 * (three's linear skinning with a bind matrix; identity when left out).
 */
export function jointAffines(boneMatrices: ArrayLike<number>, count: number, bind?: ArrayLike<number>, bindInverse?: ArrayLike<number>, out?: Float64Array): Float64Array {
  const a = out && out.length >= count * 12 ? out : new Float64Array(count * 12);
  const m = new Float64Array(16), t = new Float64Array(16);
  const mul = (x: ArrayLike<number>, y: ArrayLike<number>, r: Float64Array) => {
    for (let c = 0; c < 4; c++) for (let rr = 0; rr < 4; rr++) r[c * 4 + rr] = x[rr] * y[c * 4] + x[4 + rr] * y[c * 4 + 1] + x[8 + rr] * y[c * 4 + 2] + x[12 + rr] * y[c * 4 + 3];
  };
  for (let j = 0; j < count; j++) {
    for (let e = 0; e < 16; e++) m[e] = boneMatrices[j * 16 + e];
    if (bind && bindInverse) {
      mul(m, bind, t);
      mul(bindInverse, t, m);
    }
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) a[j * 12 + c * 3 + r] = m[c * 4 + r];
    a[j * 12 + 9] = m[12];
    a[j * 12 + 10] = m[13];
    a[j * 12 + 11] = m[14];
  }
  return a;
}

/** Linear blend skinning (three's own) as affine maps; `joints` from jointAffines. */
export function lbsAffine(joint: Float64Array): VertexAffine {
  return (joints, weights, at, out) => {
    out.fill(0, 0, 12);
    for (let n = 0; n < 4; n++) {
      const w = weights[at + n];
      if (!w) continue;
      const j = joints[at + n] * 12;
      for (let e = 0; e < 12; e++) out[e] += w * joint[j + e];
    }
  };
}

/** p ↦ A·p (affine at a[0..11]) into out[o..o+2]. */
function apply(a: Float64Array, x: number, y: number, z: number, out: Float64Array | Float32Array, o: number, translate = true): void {
  out[o] = a[0] * x + a[3] * y + a[6] * z + (translate ? a[9] : 0);
  out[o + 1] = a[1] * x + a[4] * y + a[7] * z + (translate ? a[10] : 0);
  out[o + 2] = a[2] * x + a[5] * y + a[8] * z + (translate ? a[11] : 0);
}

/** Solves A·p = q for p (affine at a), into out[o..o+2]. */
function solve(a: Float64Array, qx: number, qy: number, qz: number, out: Float32Array, o: number): void {
  const x = qx - a[9], y = qy - a[10], z = qz - a[11];
  const [m0, m1, m2, m3, m4, m5, m6, m7, m8] = a;
  const c0 = m4 * m8 - m7 * m5, c1 = m7 * m2 - m1 * m8, c2 = m1 * m5 - m4 * m2;
  const det = m0 * c0 + m3 * c1 + m6 * c2;
  if (Math.abs(det) < 1e-12) return;
  const inv = 1 / det;
  out[o] = (c0 * x + (m6 * m5 - m3 * m8) * y + (m3 * m7 - m6 * m4) * z) * inv;
  out[o + 1] = (c1 * x + (m0 * m8 - m6 * m2) * y + (m6 * m1 - m0 * m7) * z) * inv;
  out[o + 2] = (c2 * x + (m3 * m2 - m0 * m5) * y + (m0 * m4 - m3 * m1) * z) * inv;
}

/**
 * Poses the shells: the body's anchors skinned by `bodyAffine` (rest `bodyPositions`, per base vertex
 * `bodyJoints`/`bodyWeights`), each garment point held to them, and written into the garment's bind-pose
 * positions through the inverse of its own skinning (`garmentAffine`), so its GPU skinning lands on the point.
 */
export function poseShells(
  shells: ShellGarment[],
  bodyAffine: VertexAffine,
  bodyPositions: Float32Array,
  bodyJoints: ArrayLike<number>,
  bodyWeights: ArrayLike<number>,
  vertexCount: number,
  cache: ShellCache,
  garmentAffine: (shell: ShellGarment) => VertexAffine,
): void {
  if (!cache.used || cache.used.length !== vertexCount) {
    cache.used = new Uint8Array(vertexCount);
    for (const s of shells) for (let i = 0; i < s.refs.length; i++) cache.used[s.refs[i]] = 1;
    cache.posed = new Float64Array(vertexCount * 3);
    cache.affine = new Float64Array(vertexCount * 12);
  }
  const { used, posed, affine } = cache as Required<ShellCache>;
  const a = new Float64Array(12);
  for (let v = 0; v < vertexCount; v++) {
    if (!used[v]) continue;
    bodyAffine(bodyJoints, bodyWeights, v * 4, a);
    affine.set(a, v * 12);
    apply(a, bodyPositions[v * 3], bodyPositions[v * 3 + 1], bodyPositions[v * 3 + 2], posed, v * 3);
  }
  const l = new Float64Array(12), d = new Float64Array(3), g = new Float64Array(12);
  for (const s of shells) {
    const own = garmentAffine(s);
    const n = s.positions.length / 3;
    for (let i = 0; i < n; i++) {
      // The anchor: its posed point, and the body's skinning there (the three vertices' maps blended).
      let ax = 0, ay = 0, az = 0, kw = 0;
      l.fill(0);
      for (let c = 0; c < 3; c++) {
        const w = s.weights[i * 3 + c];
        if (!w) continue;
        const r = s.refs[i * 3 + c];
        ax += w * posed[r * 3];
        ay += w * posed[r * 3 + 1];
        az += w * posed[r * 3 + 2];
        if (w < 0) continue;
        kw += w;
        for (let e = 0; e < 9; e++) l[e] += w * affine[r * 12 + e];
      }
      if (kw > 0) for (let e = 0; e < 9; e++) l[e] /= kw;
      apply(l, s.offsets[i * 3], s.offsets[i * 3 + 1], s.offsets[i * 3 + 2], d, 0, false);
      // Back through the garment's own skinning.
      own(s.joints, s.skinWeights, i * 4, g);
      solve(g, ax + d[0], ay + d[1], az + d[2], s.positions, i * 3);
      if (s.hold) {
        const h = s.hold[i];
        for (let c = 0; c < 3; c++) s.positions[i * 3 + c] = s.rest[i * 3 + c] + (s.positions[i * 3 + c] - s.rest[i * 3 + c]) * h;
      }
    }
  }
}

export interface ShellCache {
  used?: Uint8Array;
  posed?: Float64Array;
  affine?: Float64Array;
}

/**
 * Per render vertex the first render vertex at the same source position (UV seams split a vertex in two), or null
 * when no two share one. Welded vertices are bound as one, so a seam stays closed.
 */
export function seamWeld(map: ArrayLike<number>, positions: ArrayLike<number>): Uint32Array | null {
  const first = new Map<string, number>();
  const weld = new Uint32Array(map.length);
  let shared = false;
  for (let i = 0; i < map.length; i++) {
    const s = map[i] * 3;
    const key = `${Math.round(positions[s] * 1e4)},${Math.round(positions[s + 1] * 1e4)},${Math.round(positions[s + 2] * 1e4)}`;
    const g = first.get(key);
    if (g === undefined) first.set(key, (weld[i] = i));
    else (weld[i] = g), (shared = true);
  }
  return shared ? weld : null;
}

/** Vertex neighbours of a triangle list (CSR: neighbours of v are list[start[v] .. start[v + 1]]). */
export function vertexNeighbours(vertexCount: number, triangles: ArrayLike<number>): { start: Uint32Array; list: Uint32Array } {
  const sets: Set<number>[] = Array.from({ length: vertexCount }, () => new Set<number>());
  for (let t = 0; t + 2 < triangles.length; t += 3) {
    const a = triangles[t], b = triangles[t + 1], c = triangles[t + 2];
    sets[a].add(b).add(c);
    sets[b].add(a).add(c);
    sets[c].add(a).add(b);
  }
  const start = new Uint32Array(vertexCount + 1);
  for (let i = 0; i < vertexCount; i++) start[i + 1] = start[i] + sets[i].size;
  const list = new Uint32Array(start[vertexCount]);
  for (let i = 0; i < vertexCount; i++) list.set([...sets[i]], start[i]);
  return { start, list };
}

/**
 * Per render vertex of a loose garment (skirts, robes: they swing and the leg colliders push them), how far it is
 * held to the body: 1 where it hangs from the torso or arms, 0 on the legs. `leg` is per body vertex the share of
 * its skin on leg bones; a vertex counts by the most leg of its anchors and their neighbours (cloth hung from the
 * crotch swings with the legs too).
 */
export function legHold(
  map: ArrayLike<number>,
  refs: ArrayLike<number>,
  leg: Float32Array,
  neighbours: { start: Uint32Array; list: Uint32Array },
  /** Leg share where holding starts to let go, and where it is gone; rings the leg share is spread over. */
  from = 0.02,
  to = 0.25,
  spread = 1,
): Float32Array {
  let share = leg;
  for (let r = 0; r < spread; r++) {
    const next = Float32Array.from(share);
    for (let v = 0; v < leg.length; v++) for (let k = neighbours.start[v]; k < neighbours.start[v + 1]; k++) next[v] = Math.max(next[v], share[neighbours.list[k]]);
    share = next;
  }
  const hold = new Float32Array(map.length);
  for (let i = 0; i < hold.length; i++) {
    let l = 0;
    for (let k = 0; k < 3; k++) l = Math.max(l, share[refs[map[i] * 3 + k]]);
    hold[i] = 1 - smoothstep(from, to, l);
  }
  return hold;
}

/** Per body vertex the share of its skin on leg bones (thigh, calf, foot, ball), for legHold. */
export function legShare(joints: ArrayLike<number>, weights: ArrayLike<number>, vertexCount: number, jointNames: readonly string[]): Float32Array {
  const isLeg = jointNames.map((n) => /^(thigh|calf|foot|ball)_/.test(n));
  const out = new Float32Array(vertexCount);
  for (let v = 0; v < vertexCount; v++) for (let j = 0; j < 4; j++) if (isLeg[joints[v * 4 + j]]) out[v] += weights[v * 4 + j];
  return out;
}
