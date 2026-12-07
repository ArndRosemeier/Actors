/**
 * Gloves on MetaHuman hands. A glove of the Actors pack is fitted through the pack's base hand, whose fingers and
 * thumb are shaped and spread unlike a MetaHuman's: fitted that way the glove's fingers crumple into spikes at the
 * knuckles and the wider MetaHuman thumb comes out at its side. Here each glove point on the hand is moved along the
 * MetaHuman skin's normal to a small height over the nearest skin of its own finger (or the palm), keeping where it
 * lies along the skin: the glove takes the hand's shape, the cuff keeps its own.
 */

/** Hand part of a joint name: side * 8 + part (0 palm, 1 thumb, 2 index, 3 middle, 4 ring, 5 pinky), or -1. */
export function handPart(name: string): number {
  const side = /_l$/.test(name) ? 0 : /_r$/.test(name) ? 1 : -1;
  if (side < 0) return -1;
  if (/^hand_[lr]$/.test(name) || /_metacarpal/.test(name)) return side * 8;
  const m = /^(thumb|index|middle|ring|pinky)_/.exec(name);
  return m ? side * 8 + 1 + ["thumb", "index", "middle", "ring", "pinky"].indexOf(m[1]) : -1;
}

/** Skin of the hands to wrap onto: positions and normals (model space), each vertex's hand part (-1: not a hand). */
export interface HandSkin {
  positions: Float32Array;
  normals: Float32Array;
  part: Int16Array;
}

/**
 * Moves glove points onto the hand skin. `part[i]` is point i's hand part (its strongest hand joint), `amount[i]`
 * how much of it is skinned to the hand (0 leaves it, 1 moves it all the way); `gap` is the height over the skin.
 * A finger point goes over its own finger or the palm, a palm point over the palm or a finger's root. Points with no
 * matching skin within `reach` stay.
 */
export function wrapHands(points: Float32Array, part: Int16Array, amount: Float32Array, skin: HandSkin, gap: number, reach = 0.03): void {
  const cell = 0.01;
  const key = (x: number, y: number, z: number) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  const grid = new Map<string, number[]>();
  for (let v = 0; v < skin.part.length; v++) {
    if (skin.part[v] < 0) continue;
    const k = key(skin.positions[v * 3], skin.positions[v * 3 + 1], skin.positions[v * 3 + 2]);
    const list = grid.get(k);
    if (list) list.push(v);
    else grid.set(k, [v]);
  }
  const rings = Math.ceil(reach / cell);
  const fits = (gp: number, sp: number) => (gp >> 3) === (sp >> 3) && (gp === sp || (gp & 7) === 0 || (sp & 7) === 0);
  for (let i = 0; i < part.length; i++) {
    const t = amount[i];
    if (!(t > 0) || part[i] < 0) continue;
    const x = points[i * 3], y = points[i * 3 + 1], z = points[i * 3 + 2];
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell), cz = Math.floor(z / cell);
    let best = -1, bestD = reach * reach;
    // Nearest matching skin vertex, ring by ring (a nearer ring cannot be beaten by a further one past its edge).
    for (let r = 0; r <= rings && (best < 0 || (r - 1) * cell * ((r - 1) * cell) < bestD); r++) {
      for (let a = -r; a <= r; a++)
        for (let b = -r; b <= r; b++)
          for (let c = -r; c <= r; c++) {
            if (Math.max(Math.abs(a), Math.abs(b), Math.abs(c)) !== r) continue;
            const list = grid.get(`${cx + a},${cy + b},${cz + c}`);
            if (!list) continue;
            for (const v of list) {
              if (!fits(part[i], skin.part[v])) continue;
              const dx = skin.positions[v * 3] - x, dy = skin.positions[v * 3 + 1] - y, dz = skin.positions[v * 3 + 2] - z;
              const d = dx * dx + dy * dy + dz * dz;
              if (d < bestD) (bestD = d), (best = v);
            }
          }
    }
    if (best < 0) continue;
    const nx = skin.normals[best * 3], ny = skin.normals[best * 3 + 1], nz = skin.normals[best * 3 + 2];
    const h = (x - skin.positions[best * 3]) * nx + (y - skin.positions[best * 3 + 1]) * ny + (z - skin.positions[best * 3 + 2]) * nz;
    const move = (gap - h) * t;
    points[i * 3] += nx * move;
    points[i * 3 + 1] += ny * move;
    points[i * 3 + 2] += nz * move;
  }
}

/**
 * Which hand skin a glove covers (1 per skin vertex): the hand's skin beyond the glove's cuff, measured along each
 * forearm (`wrists[side]`: the hand joint and the forearm's direction toward it). The cuff is the glove's open edge
 * nearest each hand (`weld` closes UV seams). Skin short of the cuff, at the wrist, stays.
 */
export function gloveCovers(
  points: ArrayLike<number>,
  indices: ArrayLike<number>,
  weld: Uint32Array | null,
  skin: HandSkin,
  wrists: { at: [number, number, number]; dir: [number, number, number] }[],
): Uint8Array {
  const id = (i: number) => (weld ? weld[i] : i);
  const edges = new Map<string, number>();
  for (let t = 0; t + 2 < indices.length; t += 3)
    for (let e = 0; e < 3; e++) {
      const a = id(indices[t + e]), b = id(indices[t + ((e + 1) % 3)]);
      if (a === b) continue;
      const k = a < b ? `${a},${b}` : `${b},${a}`;
      edges.set(k, (edges.get(k) ?? 0) + 1);
    }
  const open = new Set<number>();
  for (const [k, c] of edges) if (c === 1) for (const v of k.split(",")) open.add(Number(v));
  const axial = (side: number, x: number, y: number, z: number) => {
    const w = wrists[side];
    return (x - w.at[0]) * w.dir[0] + (y - w.at[1]) * w.dir[1] + (z - w.at[2]) * w.dir[2];
  };
  // the cuff of each side: open-edge points round that wrist (from a forearm's length up the arm to the knuckles)
  const cuffs: number[][] = [[], []];
  for (const v of open) {
    const x = points[v * 3], y = points[v * 3 + 1], z = points[v * 3 + 2];
    let side = -1, near = 0.2;
    wrists.forEach((w, s) => {
      const d = Math.hypot(x - w.at[0], y - w.at[1], z - w.at[2]);
      if (d < near) ((near = d), (side = s));
    });
    if (side >= 0 && axial(side, x, y, z) < 0.05) cuffs[side].push(v);
  }
  const out = new Uint8Array(skin.part.length);
  for (let v = 0; v < skin.part.length; v++) {
    const p = skin.part[v];
    if (p < 0) continue;
    const side = p >> 3;
    if (!wrists[side]) continue;
    const x = skin.positions[v * 3], y = skin.positions[v * 3 + 1], z = skin.positions[v * 3 + 2];
    let best = -1, bd = Infinity;
    for (const c of cuffs[side]) {
      const d = (points[c * 3] - x) ** 2 + (points[c * 3 + 1] - y) ** 2 + (points[c * 3 + 2] - z) ** 2;
      if (d < bd) ((bd = d), (best = c));
    }
    if (best < 0 || axial(side, x, y, z) > axial(side, points[best * 3], points[best * 3 + 1], points[best * 3 + 2]) + 0.002) out[v] = 1;
  }
  return out;
}

/**
 * Moves points that lie inside a surface, or less than `gap` over it, out along the normal of the nearest surface
 * vertex that `use` allows (by `amount`, 0..1); points further out stay. Each point moves by the most any point
 * within `spread` of it needs, so layers of the same garment (a hood and its lining) move together and keep their
 * order, and a bump (an ear) lifts the cloth round it, not single points. For rigid things (a helmet) fitted whole
 * onto a head that is larger in places.
 */
export function pushOutside(points: Float32Array, amount: Float32Array, positions: ArrayLike<number>, normals: ArrayLike<number>, use: Uint8Array, gap: number, spread = 0.015, reach = 0.05): void {
  const cell = 0.02;
  const grid = new Map<string, number[]>();
  for (let v = 0; v < use.length; v++) {
    if (!use[v]) continue;
    const k = `${Math.floor(positions[v * 3] / cell)},${Math.floor(positions[v * 3 + 1] / cell)},${Math.floor(positions[v * 3 + 2] / cell)}`;
    const list = grid.get(k);
    if (list) list.push(v);
    else grid.set(k, [v]);
  }
  const rings = Math.ceil(reach / cell);
  const n = amount.length;
  const need = new Float32Array(n), dir = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    if (!(amount[i] > 0)) continue;
    const x = points[i * 3], y = points[i * 3 + 1], z = points[i * 3 + 2];
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell), cz = Math.floor(z / cell);
    let best = -1, bestD = reach * reach;
    for (let r = 0; r <= rings && (best < 0 || (r - 1) * cell * ((r - 1) * cell) < bestD); r++)
      for (let a = -r; a <= r; a++)
        for (let b = -r; b <= r; b++)
          for (let c = -r; c <= r; c++) {
            if (Math.max(Math.abs(a), Math.abs(b), Math.abs(c)) !== r) continue;
            const list = grid.get(`${cx + a},${cy + b},${cz + c}`);
            if (!list) continue;
            for (const v of list) {
              const d = (positions[v * 3] - x) ** 2 + (positions[v * 3 + 1] - y) ** 2 + (positions[v * 3 + 2] - z) ** 2;
              if (d < bestD) ((bestD = d), (best = v));
            }
          }
    if (best < 0) continue;
    const nx = normals[best * 3], ny = normals[best * 3 + 1], nz = normals[best * 3 + 2];
    dir[i * 3] = nx;
    dir[i * 3 + 1] = ny;
    dir[i * 3 + 2] = nz;
    const h = (x - positions[best * 3]) * nx + (y - positions[best * 3 + 1]) * ny + (z - positions[best * 3 + 2]) * nz;
    need[i] = Math.max(0, gap - h);
  }
  // spread: each point takes the largest need within `spread`
  const pkey = (x: number, y: number, z: number) => `${Math.floor(x / spread)},${Math.floor(y / spread)},${Math.floor(z / spread)}`;
  const near = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    if (!(need[i] > 0)) continue;
    const k = pkey(points[i * 3], points[i * 3 + 1], points[i * 3 + 2]);
    const list = near.get(k);
    if (list) list.push(i);
    else near.set(k, [i]);
  }
  const moved = Float32Array.from(need);
  for (let i = 0; i < n; i++) {
    if (!(amount[i] > 0)) continue;
    const x = points[i * 3], y = points[i * 3 + 1], z = points[i * 3 + 2];
    const cx = Math.floor(x / spread), cy = Math.floor(y / spread), cz = Math.floor(z / spread);
    for (let a = -1; a <= 1; a++)
      for (let b = -1; b <= 1; b++)
        for (let c = -1; c <= 1; c++)
          for (const j of near.get(`${cx + a},${cy + b},${cz + c}`) ?? []) {
            if (need[j] <= moved[i]) continue;
            const d = Math.hypot(points[j * 3] - x, points[j * 3 + 1] - y, points[j * 3 + 2] - z);
            if (d < spread) moved[i] = need[j] * (1 - (d / spread) * 0.5);
          }
  }
  for (let i = 0; i < n; i++) {
    const move = moved[i] * amount[i];
    if (!(move > 0)) continue;
    points[i * 3] += dir[i * 3] * move;
    points[i * 3 + 1] += dir[i * 3 + 1] * move;
    points[i * 3 + 2] += dir[i * 3 + 2] * move;
  }
}
