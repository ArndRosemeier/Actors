/**
 * Which parts of a garment the garments over it really cover, found with rays on the fitted
 * (rest pose) surfaces. A vertex is covered when a ray straight out from it meets an outer garment
 * close by and rays tilted to every side do too: then no view can see it, in this pose or a near one,
 * and the triangles made only of covered vertices need not be drawn, which is what keeps them from
 * poking through. Vertices by an opening, a hem or under a loose skirt see out along some tilted ray
 * and stay.
 */

/** Something rays can be cast at: `ray` gives the distance to the nearest hit within reach, or -1. */
export interface RayTarget {
  ray(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, reach: number): number;
}

/** Several targets as one: the nearest hit of any. */
export class RayTargets implements RayTarget {
  constructor(readonly targets: RayTarget[]) {}
  ray(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, reach: number): number {
    let best = -1;
    for (const t of this.targets) {
      const h = t.ray(ox, oy, oz, dx, dy, dz, best >= 0 ? best : reach);
      if (h >= 0 && (best < 0 || h < best)) best = h;
    }
    return best;
  }
}

/** Triangles in a uniform grid (cells as a flat list per cell), for rays that only reach a few centimetres. */
export class TriangleGrid implements RayTarget {
  private readonly cellOf = new Map<number, number>();
  private readonly start: Uint32Array;
  private readonly list: Uint32Array;
  private readonly tris: Float32Array;
  private stamp = 0;
  private readonly seen: Uint32Array;
  /** The triangle the last `ray` hit (its number over all parts, in order), -1 if none. */
  hit = -1;
  /** Bounds of the triangles in the grid. */
  private readonly lo = [Infinity, Infinity, Infinity];
  private readonly hi = [-Infinity, -Infinity, -Infinity];

  /**
   * `parts`: positions (xyz per vertex) and triangle lists to put in the grid together; `skip`, if
   * given, says per part which triangles (by number in that part) to leave out (they keep their number).
   */
  constructor(
    parts: { positions: ArrayLike<number>; indices: ArrayLike<number>; skip?: (t: number) => boolean }[],
    readonly cell = 0.025,
  ) {
    let count = 0;
    for (const p of parts) count += p.indices.length / 3;
    this.tris = new Float32Array(count * 9);
    this.seen = new Uint32Array(count);
    const C = this.cell;
    // Pass 1: every triangle's cell range, and how many triangles each cell gets.
    const range = new Int32Array(count * 6);
    const used = new Uint8Array(count);
    const counts: number[] = [];
    let t = 0;
    for (const { positions: P, indices: I, skip } of parts)
      for (let k = 0; k < I.length; k += 3, t++) {
        if (skip && skip(k / 3)) continue;
        used[t] = 1;
        let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
        for (let c = 0; c < 3; c++) {
          const v = I[k + c] * 3, x = P[v], y = P[v + 1], z = P[v + 2], o = t * 9 + c * 3;
          this.tris[o] = x;
          this.tris[o + 1] = y;
          this.tris[o + 2] = z;
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
          if (z < z0) z0 = z;
          if (z > z1) z1 = z;
        }
        const r = t * 6;
        range[r] = Math.floor(x0 / C), range[r + 1] = Math.floor(y0 / C), range[r + 2] = Math.floor(z0 / C);
        range[r + 3] = Math.floor(x1 / C), range[r + 4] = Math.floor(y1 / C), range[r + 5] = Math.floor(z1 / C);
        for (let x = range[r]; x <= range[r + 3]; x++)
          for (let y = range[r + 1]; y <= range[r + 4]; y++)
            for (let z = range[r + 2]; z <= range[r + 5]; z++) {
              const key = TriangleGrid.key(x, y, z);
              let cell = this.cellOf.get(key);
              if (cell === undefined) this.cellOf.set(key, (cell = counts.push(0) - 1));
              counts[cell]++;
            }
      }
    for (let t = 0; t < count * 9; t += 3) {
      if (!used[Math.floor(t / 9)]) continue;
      for (let c = 0; c < 3; c++) (this.lo[c] = Math.min(this.lo[c], this.tris[t + c])), (this.hi[c] = Math.max(this.hi[c], this.tris[t + c]));
    }
    // Pass 2: fill.
    this.start = new Uint32Array(counts.length + 1);
    for (let i = 0; i < counts.length; i++) this.start[i + 1] = this.start[i] + counts[i];
    this.list = new Uint32Array(this.start[counts.length]);
    const fill = this.start.slice(0, counts.length);
    for (let t = 0; t < count; t++) {
      if (!used[t]) continue;
      const r = t * 6;
      for (let x = range[r]; x <= range[r + 3]; x++)
        for (let y = range[r + 1]; y <= range[r + 4]; y++)
          for (let z = range[r + 2]; z <= range[r + 5]; z++) this.list[fill[this.cellOf.get(TriangleGrid.key(x, y, z))!]++] = t;
    }
  }

  /** Unit normal of triangle `t` (by its winding). */
  normal(t: number): [number, number, number] {
    const T = this.tris, b = t * 9;
    const e1x = T[b + 3] - T[b], e1y = T[b + 4] - T[b + 1], e1z = T[b + 5] - T[b + 2];
    const e2x = T[b + 6] - T[b], e2y = T[b + 7] - T[b + 1], e2z = T[b + 8] - T[b + 2];
    const x = e1y * e2z - e1z * e2y, y = e1z * e2x - e1x * e2z, z = e1x * e2y - e1y * e2x;
    const l = Math.hypot(x, y, z) || 1;
    return [x / l, y / l, z / l];
  }

  private static key(x: number, y: number, z: number): number {
    return ((x + 1024) * 2048 + (y + 1024)) * 2048 + (z + 1024);
  }

  /** Distance along o + s·d (d unit length) to the nearest triangle within `reach`, or -1. Both faces count. */
  ray(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, reach: number): number {
    const C = this.cell, T = this.tris;
    const stamp = ++this.stamp;
    let best = -1;
    this.hit = -1;
    // A ray whose whole reach stays outside the bounds meets nothing.
    const ex = ox + dx * reach, ey = oy + dy * reach, ez = oz + dz * reach;
    if (Math.max(ox, ex) < this.lo[0] || Math.min(ox, ex) > this.hi[0] || Math.max(oy, ey) < this.lo[1] || Math.min(oy, ey) > this.hi[1] || Math.max(oz, ez) < this.lo[2] || Math.min(oz, ez) > this.hi[2]) return -1;
    let lastKey = NaN;
    // Walk the cells along the ray in half-cell steps; the cells are big enough that this misses none.
    for (let s = 0; s <= reach + C * 0.5; s += C * 0.5) {
      if (best >= 0 && best < s - C) break;
      const key = TriangleGrid.key(Math.floor((ox + dx * s) / C), Math.floor((oy + dy * s) / C), Math.floor((oz + dz * s) / C));
      if (key === lastKey) continue;
      lastKey = key;
      const cell = this.cellOf.get(key);
      if (cell === undefined) continue;
      for (let j = this.start[cell]; j < this.start[cell + 1]; j++) {
        const t = this.list[j];
        if (this.seen[t] === stamp) continue;
        this.seen[t] = stamp;
        const b = t * 9;
        const ax = T[b], ay = T[b + 1], az = T[b + 2];
        const e1x = T[b + 3] - ax, e1y = T[b + 4] - ay, e1z = T[b + 5] - az;
        const e2x = T[b + 6] - ax, e2y = T[b + 7] - ay, e2z = T[b + 8] - az;
        const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (det > -1e-12 && det < 1e-12) continue;
        const inv = 1 / det;
        const tx = ox - ax, ty = oy - ay, tz = oz - az;
        const u = (tx * px + ty * py + tz * pz) * inv;
        if (u < 0 || u > 1) continue;
        const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        const h = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (h >= 0 && h <= reach && (best < 0 || h < best)) (best = h), (this.hit = t);
      }
    }
    return best;
  }
}

/**
 * Smooth outward normals of a triangle list (area weighted, summed over vertices at the same spot so
 * seams don't split them). Only vertices of the list get one; the rest stay zero.
 */
export function surfaceNormals(positions: ArrayLike<number>, indices: ArrayLike<number>, count: number, weld?: Uint32Array | null): Float32Array {
  const out = new Float32Array(count * 3);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3, b = indices[t + 1] * 3, c = indices[t + 2] * 3;
    const e1x = positions[b] - positions[a], e1y = positions[b + 1] - positions[a + 1], e1z = positions[b + 2] - positions[a + 2];
    const e2x = positions[c] - positions[a], e2y = positions[c + 1] - positions[a + 1], e2z = positions[c + 2] - positions[a + 2];
    const fx = e1y * e2z - e1z * e2y, fy = e1z * e2x - e1x * e2z, fz = e1x * e2y - e1y * e2x;
    for (const v of [a, b, c]) (out[v] += fx), (out[v + 1] += fy), (out[v + 2] += fz);
  }
  if (weld !== undefined) {
    // Seams given (null: none): the first vertex of each group sums the group.
    if (weld) {
      for (let i = 0; i < count; i++) if (weld[i] !== i) (out[weld[i] * 3] += out[i * 3]), (out[weld[i] * 3 + 1] += out[i * 3 + 1]), (out[weld[i] * 3 + 2] += out[i * 3 + 2]);
      for (let i = 0; i < count; i++) if (weld[i] !== i) (out[i * 3] = out[weld[i] * 3]), (out[i * 3 + 1] = out[weld[i] * 3 + 1]), (out[i * 3 + 2] = out[weld[i] * 3 + 2]);
    }
    for (let i = 0; i < count; i++) {
      const x = out[i * 3], y = out[i * 3 + 1], z = out[i * 3 + 2];
      const l = Math.hypot(x, y, z);
      if (l) (out[i * 3] = x / l), (out[i * 3 + 1] = y / l), (out[i * 3 + 2] = z / l);
    }
    return out;
  }
  const groups = new Map<string, number[]>();
  for (let i = 0; i < count; i++) {
    if (!out[i * 3] && !out[i * 3 + 1] && !out[i * 3 + 2]) continue;
    const k = `${Math.round(positions[i * 3] * 1e4)},${Math.round(positions[i * 3 + 1] * 1e4)},${Math.round(positions[i * 3 + 2] * 1e4)}`;
    const g = groups.get(k);
    if (g) g.push(i);
    else groups.set(k, [i]);
  }
  for (const g of groups.values()) {
    let x = 0, y = 0, z = 0;
    for (const i of g) (x += out[i * 3]), (y += out[i * 3 + 1]), (z += out[i * 3 + 2]);
    const l = Math.hypot(x, y, z) || 1;
    for (const i of g) (out[i * 3] = x / l), (out[i * 3 + 1] = y / l), (out[i * 3 + 2] = z / l);
  }
  return out;
}

/** How far out an outer garment may lie and still cover (straight out, and along the tilted rays). */
export const COVER_REACH = 0.05;
export const COVER_TILT_REACH = 0.1;
/** Tilt of the side rays from the normal, in degrees. */
export const COVER_TILT = 55;

/**
 * Per vertex of `indices`: 1 where the garments in `over` cover it (see the file comment), else 0.
 * Vertices outside `indices`, and with `only` those it leaves at 0, stay 0. With `poke` (metres), a vertex that has
 * already come out through a garment (one lies under it within `poke`) counts as covered too.
 */
export function coveredVertices(
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
  count: number,
  over: RayTarget,
  weld?: Uint32Array | null,
  only?: Uint8Array,
  poke = 0,
): Uint8Array {
  const n = surfaceNormals(positions, indices, count, weld);
  const out = new Uint8Array(count);
  const done = new Uint8Array(count);
  const c = Math.cos((COVER_TILT * Math.PI) / 180), s = Math.sin((COVER_TILT * Math.PI) / 180);
  for (let t = 0; t < indices.length; t++) {
    const i = indices[t];
    if (done[i]) continue;
    done[i] = 1;
    if (only && !only[i]) continue;
    const nx = n[i * 3], ny = n[i * 3 + 1], nz = n[i * 3 + 2];
    const px = positions[i * 3], py = positions[i * 3 + 1], pz = positions[i * 3 + 2];
    // Rays start a hair off the surface: a garment lying exactly on it (no gap at all) covers nothing.
    const e = 1e-4;
    if (over.ray(px + nx * e, py + ny * e, pz + nz * e, nx, ny, nz, COVER_REACH) < 0) {
      // Through a garment already (`poke`): a garment just under it, with only the skin's own thickness between.
      if (poke > 0 && over.ray(px - nx * e, py - ny * e, pz - nz * e, -nx, -ny, -nz, poke) >= 0) out[i] = 1;
      continue;
    }
    // Two tangents: across the normal and the vertical (or x where the normal is vertical).
    const rx = Math.abs(ny) > 0.9 ? 1 : 0, ry = Math.abs(ny) > 0.9 ? 0 : 1;
    let ax = ny * 0 - nz * ry, ay = nz * rx - nx * 0, az = nx * ry - ny * rx;
    const la = Math.hypot(ax, ay, az) || 1;
    (ax /= la), (ay /= la), (az /= la);
    const bx = ny * az - nz * ay, by = nz * ax - nx * az, bz = nx * ay - ny * ax;
    let all = true;
    for (const [tx, ty, tz] of [[ax, ay, az], [-ax, -ay, -az], [bx, by, bz], [-bx, -by, -bz]]) {
      const dx = c * nx + s * tx, dy = c * ny + s * ty, dz = c * nz + s * tz;
      if (over.ray(px + dx * e, py + dy * e, pz + dz * e, dx, dy, dz, COVER_TILT_REACH) < 0) {
        all = false;
        break;
      }
    }
    if (all) out[i] = 1;
  }
  return out;
}
