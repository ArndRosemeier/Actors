// Measures clothing poke-through on MetaHumans wearing the Actors wardrobe (MetaHuman.wear, garment shells), as
// penetration.mjs does for the pack's own humans: every shown mesh is posed on the CPU as its shader poses it (body:
// linear skinning; garments: dual quaternions, leg colliders for loose ones), and for every outer garment and
// something drawn under it (skin, an inner garment) the drawn inner vertices lying outside the outer garment where it
// covers them are counted, with their depth.
// Usage (dev server running, MetaHuman files served with CORS, e.g. `npx http-server <metahuman dir> --cors -p 8090`):
//   node scripts/mh-penetration.mjs <metahuman.html URL with ?base=...> [out.json]
//   OUTFITS=knight,monk (catalogue ids) or OUTFITS=@file.json ({id: [garments]})  POSES=idle:0,walk:0.3
//   BODIES=f,m (f: woman, m: man, F/M: heavy)  RACES=human,dwarf,...  NOSHELLS=1 (garments skinned on their own)
import { chromium } from "playwright-core";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { installMake } from "./mh-make.mjs";

const [url, out = "screenshots/mh-penetration.json"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!url) throw new Error("usage: node scripts/mh-penetration.mjs <metahuman.html?base=...> [out.json]");
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined),
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const page = await browser.newPage({ viewport: { width: 400, height: 400 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.setDefaultTimeout(600000);
await page.goto(url);
await page.waitForFunction(() => window.metahuman?.mh && window.metahuman.runtime, null, { timeout: 600000 });

const POSES = (process.env.POSES ?? "idle:0,walk:0.3,sit:0.5,crouch:0.5").split(",").map((p) => {
  const i = p.lastIndexOf(":");
  return [p.slice(0, i), Number(p.slice(i + 1))];
});
const bodies = (process.env.BODIES ?? "f,m").split(",");
const races = (process.env.RACES ?? "human").split(",");
const catalogue = JSON.parse(readFileSync(new URL("./mh-outfits.json", import.meta.url), "utf8"));
let outfits;
if (process.env.OUTFITS?.startsWith("@")) outfits = JSON.parse(readFileSync(process.env.OUTFITS.slice(1), "utf8"));
else {
  const ids = process.env.OUTFITS ? process.env.OUTFITS.split(",") : Object.keys(catalogue);
  outfits = Object.fromEntries(ids.map((id) => [id, catalogue[id]]));
}

await installMake(page);

await page.evaluate(() => {
  // --- CPU dual-quaternion skinning, the maths of packages/three/src/dqs.ts (as penetration.mjs) ---
  const quatOf = (m) => {
    const m00 = m[0], m01 = m[1], m02 = m[2], m10 = m[4], m11 = m[5], m12 = m[6], m20 = m[8], m21 = m[9], m22 = m[10];
    const tr = m00 + m11 + m22;
    let q;
    if (tr > 0) {
      const s = Math.sqrt(tr + 1) * 2;
      q = [(m12 - m21) / s, (m20 - m02) / s, (m01 - m10) / s, 0.25 * s];
    } else if (m00 > m11 && m00 > m22) {
      const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
      q = [0.25 * s, (m10 + m01) / s, (m20 + m02) / s, (m12 - m21) / s];
    } else if (m11 > m22) {
      const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
      q = [(m10 + m01) / s, 0.25 * s, (m21 + m12) / s, (m20 - m02) / s];
    } else {
      const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
      q = [(m20 + m02) / s, (m21 + m12) / s, 0.25 * s, (m01 - m10) / s];
    }
    const l = Math.hypot(...q);
    return q.map((x) => x / l);
  };
  const qmul = (a, b) => [
    a[3] * b[0] + b[3] * a[0] + (a[1] * b[2] - a[2] * b[1]),
    a[3] * b[1] + b[3] * a[1] + (a[2] * b[0] - a[0] * b[2]),
    a[3] * b[2] + b[3] * a[2] + (a[0] * b[1] - a[1] * b[0]),
    a[3] * b[3] - (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]),
  ];
  const rotate = (r, v) => {
    const cx = r[1] * v[2] - r[2] * v[1] + r[3] * v[0], cy = r[2] * v[0] - r[0] * v[2] + r[3] * v[1], cz = r[0] * v[1] - r[1] * v[0] + r[3] * v[2];
    return [v[0] + 2 * (r[1] * cz - r[2] * cy), v[1] + 2 * (r[2] * cx - r[0] * cz), v[2] + 2 * (r[0] * cy - r[1] * cx)];
  };
  const dqOfBone = (e) => {
    const k = Math.hypot(e[0], e[1], e[2]);
    const m = e.map((x) => x / k);
    const r = quatOf(m);
    const d = qmul([e[12], e[13], e[14], 0], r).map((x) => x * 0.5);
    return { r, d, k };
  };
  const tf = (e, x, y, z) => [e[0] * x + e[4] * y + e[8] * z + e[12], e[1] * x + e[5] * y + e[9] * z + e[13], e[2] * x + e[6] * y + e[10] * z + e[14]];
  const sm = (e0, e1, x) => {
    const u = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
    return u * u * (3 - 2 * u);
  };
  /** The leg-capsule push of colliders.ts (model space). */
  const pushOut = (legs, t) => {
    const C = legs.uCenter.value;
    // The seated drape of colliders.ts (DRAPE): cloth past a level thigh's knee hangs down from it.
    for (let i = 0; i < legs.uCapA.value.length; i += 2) {
      const A = legs.uCapA.value[i], B = legs.uCapB.value[i], r = A.w;
      if (r <= 0) continue;
      const ab = [B.x - A.x, B.y - A.y, B.z - A.z];
      const al = Math.max(Math.hypot(...ab), 1e-5);
      const axis = ab.map((x) => x / al);
      const level = sm(0.35, 0.75, 1 - Math.abs(axis[1]));
      const fl = Math.hypot(axis[0], axis[2]);
      if (level <= 0 || fl < 1e-4) continue;
      const fwd = [axis[0] / fl, 0, axis[2] / fl];
      const rel = [t[0] - B.x, t[1] - B.y, t[2] - B.z];
      const along = rel[0] * fwd[0] + rel[2] * fwd[2];
      const past = along - r;
      if (past <= 0) continue;
      const lat = Math.hypot(rel[0] - fwd[0] * along, rel[2] - fwd[2] * along);
      const k = level * (1 - sm(1.6 * r, 3.0 * r, lat));
      const ang = 1.45 * k * sm(-r, 0, rel[1]), c = Math.cos(ang), s = Math.sin(ang);
      const f2 = past * c + rel[1] * s, y2 = -past * s + rel[1] * c;
      t[0] += fwd[0] * (f2 - past);
      t[1] += y2 - rel[1];
      t[2] += fwd[2] * (f2 - past);
    }
    const ox = t[0] - C.x, oz = t[2] - C.z;
    const ol = Math.hypot(ox, oz);
    const n = ol > 1e-4 ? [ox / ol, 0, oz / ol] : [0, 0, 1];
    for (let i = 0; i < legs.uCapA.value.length; i++) {
      const A = legs.uCapA.value[i], B = legs.uCapB.value[i], r = A.w;
      if (r <= 0) continue;
      const ab = [B.x - A.x, B.y - A.y, B.z - A.z];
      const len = Math.max(Math.hypot(...ab), 1e-5);
      const axis = ab.map((x) => x / len);
      const h = Math.min(len, Math.max(0, (t[0] - A.x) * axis[0] + (t[1] - A.y) * axis[1] + (t[2] - A.z) * axis[2]));
      const d = [t[0] - (A.x + axis[0] * h), t[1] - (A.y + axis[1] * h), t[2] - (A.z + axis[2] * h)];
      const dist = Math.hypot(...d), soft = r * 1.6;
      if (dist >= soft) continue;
      const target = r + (soft - r) * (dist / soft);
      const na = n[0] * axis[0] + n[1] * axis[1] + n[2] * axis[2];
      const side = n.map((x, k) => x - axis[k] * na);
      const up = [0, 1, 0].map((x, k) => x - axis[k] * axis[1]);
      const f = sm(0.3, 0.8, 1 - Math.abs(axis[1]));
      const rad = d.map((x) => x / Math.max(dist, 1e-5));
      rad[1] = Math.max(rad[1], 0);
      const ra = rad[0] * axis[0] + rad[1] * axis[1] + rad[2] * axis[2];
      for (let k = 0; k < 3; k++) rad[k] -= axis[k] * ra;
      const rl = Math.hypot(...rad);
      const g = rl > 1e-4 ? sm(0.4, 0.8, rl) * (1 - sm(0.6, 0.95, rad[1] / rl)) : 0;
      const lap = up.map((x, k) => x * (1 - g) + (rl > 1e-4 ? rad[k] / rl : 0) * g);
      let m = side.map((x, k) => x * (1 - f) + lap[k] * f);
      const ml = Math.hypot(...m);
      if (ml < 1e-3) continue;
      m = m.map((x) => x / ml);
      const dm = d[0] * m[0] + d[1] * m[1] + d[2] * m[2];
      const s = -dm + Math.sqrt(Math.max(dm * dm - dist * dist + target * target, 0));
      for (let k = 0; k < 3; k++) t[k] += m[k] * Math.min(s, 0.3);
    }
  };
  /** Model-space posed positions of a garment (dual quaternions, leg push for loose ones). */
  window.__dqsCPU = (mesh, legs) => {
    mesh.skeleton.update();
    const bm = mesh.skeleton.boneMatrices;
    const dq = [];
    for (let b = 0; b < bm.length / 16; b++) dq.push(dqOfBone(Array.from(bm.subarray(b * 16, b * 16 + 16))));
    const g = mesh.geometry, P = g.getAttribute("position"), J = g.getAttribute("skinIndex"), W = g.getAttribute("skinWeight");
    const bind = mesh.bindMatrix.elements, inv = mesh.bindMatrixInverse.elements;
    const held = g.getAttribute("clothHeld");
    const out = new Float32Array(P.count * 3);
    for (let i = 0; i < P.count; i++) {
      const j = [J.getX(i), J.getY(i), J.getZ(i), J.getW(i)], w = [W.getX(i), W.getY(i), W.getZ(i), W.getW(i)];
      const q0 = dq[j[0]];
      const R = [0, 0, 0, 0], D = [0, 0, 0, 0];
      let K = 0;
      for (let k = 0; k < 4; k++) {
        if (!w[k]) continue;
        const q = dq[j[k]];
        const s = q0.r[0] * q.r[0] + q0.r[1] * q.r[1] + q0.r[2] * q.r[2] + q0.r[3] * q.r[3] < 0 ? -1 : 1;
        for (let c = 0; c < 4; c++) (R[c] += w[k] * s * q.r[c]), (D[c] += w[k] * s * q.d[c]);
        K += w[k] * q.k;
      }
      const len = Math.hypot(...R);
      for (let c = 0; c < 4; c++) (R[c] /= len), (D[c] /= len);
      const T = [
        2 * (R[3] * D[0] - D[3] * R[0] + (R[1] * D[2] - R[2] * D[1])),
        2 * (R[3] * D[1] - D[3] * R[1] + (R[2] * D[0] - R[0] * D[2])),
        2 * (R[3] * D[2] - D[3] * R[2] + (R[0] * D[1] - R[1] * D[0])),
      ];
      const p = tf(bind, P.getX(i), P.getY(i), P.getZ(i));
      const rp = rotate(R, p);
      const q = tf(inv, K * rp[0] + T[0], K * rp[1] + T[1], K * rp[2] + T[2]);
      if (legs && held) {
        const h = held.getX(i);
        const q1 = [q[0], q[1], q[2]];
        pushOut(legs, q);
        for (let c = 0; c < 3; c++) q[c] += (q1[c] - q[c]) * h;
      }
      out.set(q, i * 3);
    }
    return out;
  };
  /** Model-space posed positions of the body (three's linear skinning), via the mesh's own maths. */
  window.__lbsCPU = (mesh, toModel) => {
    const P = mesh.geometry.getAttribute("position");
    const out = new Float32Array(P.count * 3);
    const v = new mesh.position.constructor();
    mesh.skeleton.update();
    for (let i = 0; i < P.count; i++) {
      mesh.getVertexPosition(i, v); // morphs + bone transform, in the mesh's local space
      v.applyMatrix4(toModel);
      out[i * 3] = v.x, out[i * 3 + 1] = v.y, out[i * 3 + 2] = v.z;
    }
    return out;
  };

  const C = 0.03;
  /** Ray queries over one mesh's triangles (uniform grid). */
  const grid = (pos, idx) => {
    const cells = new Map();
    const key = (x, y, z) => `${x},${y},${z}`;
    for (let t = 0; t < idx.length; t += 3) {
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (let k = 0; k < 3; k++) for (let c = 0; c < 3; c++) (lo[c] = Math.min(lo[c], pos[idx[t + k] * 3 + c])), (hi[c] = Math.max(hi[c], pos[idx[t + k] * 3 + c]));
      for (let x = Math.floor(lo[0] / C); x <= Math.floor(hi[0] / C); x++)
        for (let y = Math.floor(lo[1] / C); y <= Math.floor(hi[1] / C); y++)
          for (let z = Math.floor(lo[2] / C); z <= Math.floor(hi[2] / C); z++) {
            const k = key(x, y, z);
            if (!cells.has(k)) cells.set(k, []);
            cells.get(k).push(t);
          }
    }
    const ray = (o, d, reach) => {
      const seen = new Set();
      let best = null;
      ray.normal = null;
      for (let s = 0; s <= reach + C; s += C / 2) {
        const cx = Math.floor((o[0] + d[0] * s) / C), cy = Math.floor((o[1] + d[1] * s) / C), cz = Math.floor((o[2] + d[2] * s) / C);
        for (let x = cx - 1; x <= cx + 1; x++)
          for (let y = cy - 1; y <= cy + 1; y++)
            for (let z = cz - 1; z <= cz + 1; z++) {
              const list = cells.get(key(x, y, z));
              if (!list) continue;
              for (const t of list) {
                if (seen.has(t)) continue;
                seen.add(t);
                const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
                const e1 = [pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]], e2 = [pos[c] - pos[a], pos[c + 1] - pos[a + 1], pos[c + 2] - pos[a + 2]];
                const pv = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]];
                const det = e1[0] * pv[0] + e1[1] * pv[1] + e1[2] * pv[2];
                if (Math.abs(det) < 1e-12) continue;
                const tv = [o[0] - pos[a], o[1] - pos[a + 1], o[2] - pos[a + 2]];
                const u = (tv[0] * pv[0] + tv[1] * pv[1] + tv[2] * pv[2]) / det;
                if (u < 0 || u > 1) continue;
                const qv = [tv[1] * e1[2] - tv[2] * e1[1], tv[2] * e1[0] - tv[0] * e1[2], tv[0] * e1[1] - tv[1] * e1[0]];
                const v = (d[0] * qv[0] + d[1] * qv[1] + d[2] * qv[2]) / det;
                if (v < 0 || u + v > 1) continue;
                const h = (e2[0] * qv[0] + e2[1] * qv[1] + e2[2] * qv[2]) / det;
                if (h >= 0 && h <= reach && (best === null || h < best)) {
                  best = h;
                  ray.tri = t;
                  const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
                  const l = Math.hypot(...n) || 1;
                  ray.normal = n.map((x) => x / l);
                }
              }
            }
        if (best !== null && best < s - C) break;
      }
      return best;
    };
    return { ray };
  };
  /** Area-weighted vertex normals of the drawn triangles, welded over seams. */
  const normalsOf = (pos, idx, n) => {
    const out = new Float32Array(n * 3);
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
      const e1 = [pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]], e2 = [pos[c] - pos[a], pos[c + 1] - pos[a + 1], pos[c + 2] - pos[a + 2]];
      const f = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      for (const v of [a, b, c]) for (let k = 0; k < 3; k++) out[v + k] += f[k];
    }
    const at = new Map();
    for (let i = 0; i < n; i++) {
      const k = `${Math.round(pos[i * 3] * 1e4)},${Math.round(pos[i * 3 + 1] * 1e4)},${Math.round(pos[i * 3 + 2] * 1e4)}`;
      const g = at.get(k);
      if (g) g.push(i);
      else at.set(k, [i]);
    }
    for (const g of at.values()) {
      const s = [0, 0, 0];
      for (const i of g) for (let k = 0; k < 3; k++) s[k] += out[i * 3 + k];
      const l = Math.hypot(...s) || 1;
      for (const i of g) for (let k = 0; k < 3; k++) out[i * 3 + k] = s[k] / l;
    }
    return out;
  };
  const nearOnBody = (nb, a, b, rings) => {
    if (a === b) return true;
    let front = [a];
    const seen = new Set(front);
    for (let r = 0; r < rings; r++) {
      const next = [];
      for (const v of front)
        for (let k = nb.start[v]; k < nb.start[v + 1]; k++) {
          const u = nb.list[k];
          if (u === b) return true;
          if (!seen.has(u)) (seen.add(u), next.push(u));
        }
      front = next;
    }
    return false;
  };
  const REACH = 0.03, RINGS = 8;

  /** Penetrations of the MetaHuman now: [{ inside, around, count, deep, maxMm, worst }]. */
  window.__mhPenetration = () => {
    const { mh, runtime } = window.metahuman;
    const map = mh.wearing.map;
    const nb = mh.topology(runtime).neighbours;
    mh.object.updateMatrixWorld(true);
    const found = [];
    const rank = new Map();
    const info = [];
    // The body: drawn triangles (index within the draw range), each vertex anchored at its nearest base vertex.
    const body = mh.bodyMesh;
    const bdef = mh.deformables.find((d) => d.mesh === body);
    const bIdxAll = body.geometry.index.array;
    const bIdx = bIdxAll.subarray(0, Math.min(bIdxAll.length, body.geometry.drawRange.count));
    const toModel = mh.object.matrixWorld.clone().invert().multiply(body.matrixWorld);
    info.push({ name: "body", mesh: body, idx: bIdx, order: 0, anchor: (i) => map.inverse[bdef.geo[i]], count: body.geometry.getAttribute("position").count, posed: () => window.__lbsCPU(body, toModel) });
    for (const [name, { data, mesh }] of mh.worn) {
      if (!mesh.visible) continue;
      const layer = window.__layers.garmentLayer(data.def);
      const r = rank.get(layer) ?? 0;
      rank.set(layer, r + 1);
      const toM = mh.object.matrixWorld.clone().invert().multiply(mesh.matrixWorld);
      const loose = /colliders/.test(mesh.material.customProgramCacheKey?.() ?? "");
      info.push({
        name,
        data,
        mesh,
        idx: mesh.geometry.index.array,
        order: layer + r * 0.25,
        anchor: (i) => (data.dominant ? data.dominant[data.map[i]] : data.def.source.kind === "base" ? data.map[i] : -1),
        count: data.map.length,
        posed: () => {
          const p = window.__dqsCPU(mesh, loose ? mh.colliders : null);
          const v = new mh.object.position.constructor();
          for (let i = 0; i < p.length; i += 3) (v.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(toM), (p[i] = v.x), (p[i + 1] = v.y), (p[i + 2] = v.z));
          return p;
        },
      });
    }
    for (const i of info) i.pos = i.posed();
    for (const outer of info) {
      const { data } = outer;
      if (!data || data.def.tags?.some((t) => t === "solid" || t === "sheer" || t === "cutouts" || t === "fabric:lace")) continue;
      const cover = new Uint8Array(map.count);
      if (data.def.source.kind === "proxy") {
        const binding = runtime.proxies.get(data.def.source.proxy);
        if (!binding) continue;
        for (let v = 0; v < binding.def.vertexCount; v++) for (let k = 0; k < 3; k++) if (binding.weights[v * 3 + k] >= 0.25) cover[binding.refs[v * 3 + k]] = 1;
      } else for (const i of outer.idx) cover[data.map[i]] = 1;
      let inner = cover;
      for (let r = 0; r < 2; r++) {
        const next = inner.slice();
        for (let v = 0; v < inner.length; v++) if (inner[v]) for (let k = nb.start[v]; k < nb.start[v + 1]; k++) if (!inner[nb.list[k]]) { next[v] = 0; break; }
        inner = next;
      }
      let near = null;
      for (const under of info) {
        if (under === outer || under.order >= outer.order) continue;
        const drawn = new Uint8Array(under.count);
        for (const i of under.idx) drawn[i] = 1;
        const P = under.pos;
        let count = 0, deep = 0, max = 0, worst = null;
        for (let i = 0; i < under.count; i++) {
          if (!drawn[i]) continue;
          const anchor = under.anchor(i);
          if (anchor < 0 || !inner[anchor]) continue;
          near ??= grid(outer.pos, outer.idx);
          under.normals ??= normalsOf(P, under.idx, under.count);
          const N = under.normals;
          const p = [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
          const s = near.ray(p, [-N[i * 3], -N[i * 3 + 1], -N[i * 3 + 2]], REACH);
          const f = near.ray.normal;
          const facing = f && f[0] * N[i * 3] + f[1] * N[i * 3 + 1] + f[2] * N[i * 3 + 2] > 0.5;
          const ot = s !== null ? outer.idx[near.ray.tri] : -1;
          const oa = ot < 0 ? -1 : outer.anchor(ot);
          const same = oa < 0 || nearOnBody(nb, anchor, oa, RINGS);
          if (s !== null && s > 0.0005 && facing && same) {
            count++;
            if (s > 0.003) deep++;
            if (s > max) (max = s), (worst = p.map((x) => Math.round(x * 1000) / 1000));
          }
        }
        if (count) found.push({ inside: under.name, around: outer.name, count, deep, maxMm: Math.round(max * 10000) / 10, worst });
      }
    }
    return found;
  };

});

const report = [];
for (const race of races)
  for (const g of bodies) {
    const seed = 7 + bodies.indexOf(g);
    await page.evaluate(({ race, g, seed }) => window.__mhMake(race, g, seed), { race, g, seed });
    if (process.env.NOSHELLS) await page.evaluate(() => (window.metahuman.mh.garmentShells = false));
    if (process.env.NOSKIN) await page.evaluate(() => (window.metahuman.mh.garmentSkinCover = false));
    for (const [outfit, garments] of Object.entries(outfits)) {
      const woman = g.toLowerCase() === "f";
      const ms = await page.evaluate(async (names) => {
        const t = performance.now();
        const { mh, runtime } = window.metahuman;
        await mh.wear(runtime, names.filter((n) => runtime.manifest.meshes.some((m) => m.name === n)));
        return Math.round(performance.now() - t);
      }, garments.filter((n) => woman || n !== "bra"));
      let total = 0, deep = 0;
      for (const [clip, at] of POSES) {
        const found = await page.evaluate(async ({ clip, at }) => {
          const { mh, runtime } = window.metahuman;
          const c = await runtime.loadClip(clip);
          mh.play(c);
          mh.update((c.def.frameCount / c.def.fps) * at + 1e-4);
          mh.object.updateMatrixWorld(true);
          return window.__mhPenetration();
        }, { clip, at });
        for (const f of found) (report.push({ race, body: g, outfit, clip, at, ...f }), (total += f.count), (deep += f.deep));
      }
      console.log(`${race} ${g} ${outfit}: ${total} vertices through, ${deep} deeper than 3 mm (wear ${ms} ms)`);
    }
  }
writeFileSync(out, JSON.stringify(report, null, 1));
const pairs = new Map();
for (const r of report) {
  const k = `${r.inside} -> ${r.around}`;
  const p = pairs.get(k) ?? { count: 0, deep: 0, maxMm: 0 };
  p.count += r.count;
  p.deep += r.deep;
  p.maxMm = Math.max(p.maxMm, r.maxMm);
  pairs.set(k, p);
}
const sum = report.reduce((a, r) => a + r.count, 0), sumDeep = report.reduce((a, r) => a + r.deep, 0);
console.log(`\nTotal ${sum} vertices through, ${sumDeep} deeper than 3 mm`);
console.log("By pair (inside -> around): vertices through, deeper than 3 mm, deepest mm");
for (const [k, p] of [...pairs].sort((a, b) => b[1].count - a[1].count).slice(0, 30)) console.log(`${String(p.count).padStart(6)} ${String(p.deep).padStart(6)} ${String(p.maxMm).padStart(6)}  ${k}`);
if (errors.length) console.log("errors:", errors.slice(0, 5));
await browser.close();
