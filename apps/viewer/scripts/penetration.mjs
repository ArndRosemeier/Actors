// Measures clothing poke-through geometrically: poses each outfit, skins every shown mesh on the CPU
// exactly as the shader does (dual quaternions), and for every pair of an outer garment and something
// drawn under it (skin, an inner garment) counts the drawn inner vertices that lie outside the outer
// garment where it covers them (their body anchor is well inside the outer garment's anchors, and the
// outer surface met lies over the same spot of the body).
// Unlike clipping.mjs it sees no decorations or texture holes, only real crossings, with their depth.
// Usage: node scripts/penetration.mjs [url] [out.json]   (dev server must be running)
//   OUTFITS=knight,casual  POSES=idle:0,walk:0.3  BODIES=f,m
import { chromium } from "playwright-core";
import { existsSync, writeFileSync } from "node:fs";

const [url = "http://localhost:5173/", out = "screenshots/penetration.json"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const browser = await chromium.launch({
  // Elsewhere: CHROMIUM_PATH (CI passes the runner's Chrome), else Playwright's own download.
  executablePath: process.env.CHROMIUM_PATH ?? (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined),
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const page = await browser.newPage({ viewport: { width: 600, height: 600 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(url);
await page.waitForFunction(() => window.__actors?.ready, null, { timeout: 180000 });

const POSES = (process.env.POSES ?? "idle:0,walk:0.3,sit:0.5,crouch:0.5").split(",").map((p) => {
  const i = p.lastIndexOf(":");
  return [p.slice(0, i), Number(p.slice(i + 1))];
});
const BODIES = { f: 0.1, m: 0.9 };
const bodies = (process.env.BODIES ?? "f,m").split(",");

await page.evaluate(() => {
  // --- CPU dual-quaternion skinning, the same maths as packages/three/src/dqs.ts ---
  const quatOf = (m) => {
    // m: column-major 3x3 from a 4x4 elements array (already divided by scale)
    const m00 = m[0], m01 = m[1], m02 = m[2], m10 = m[4], m11 = m[5], m12 = m[6], m20 = m[8], m21 = m[9], m22 = m[10];
    // GLSL m[c][r] = elements[c*4+r]; the shader's formula uses m[1][2] etc.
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
  /** World-space posed positions of a SkinnedMesh's vertices (morph targets left out). */
  window.__skinCPU = (mesh) => {
    mesh.skeleton.update();
    const bm = mesh.skeleton.boneMatrices;
    const dq = [];
    for (let b = 0; b < bm.length / 16; b++) dq.push(dqOfBone(Array.from(bm.subarray(b * 16, b * 16 + 16))));
    const g = mesh.geometry, P = g.getAttribute("position"), J = g.getAttribute("skinIndex"), W = g.getAttribute("skinWeight");
    const bind = mesh.bindMatrix.elements, inv = mesh.bindMatrixInverse.elements, world = mesh.matrixWorld.elements;
    const tf = (e, x, y, z) => [e[0] * x + e[4] * y + e[8] * z + e[12], e[1] * x + e[5] * y + e[9] * z + e[13], e[2] * x + e[6] * y + e[10] * z + e[14]];
    const out = new Float32Array(P.count * 3);
    // Skirt-like garments: pushed out of the leg capsules after skinning, as colliders.ts PUSH does (no sway).
    const legs = /colliders/.test(mesh.material.customProgramCacheKey?.() ?? "") ? window.__actors.character.actor.colliders : null;
    const push = (t) => {
      const C = legs.uCenter.value;
      const sm = (e0, e1, x) => { const u = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return u * u * (3 - 2 * u); };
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
      let ox = t[0] - C.x, oz = t[2] - C.z;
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
        const sm = (e0, e1, x) => { const u = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return u * u * (3 - 2 * u); };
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
      if (legs) {
        // Held to the body (shells): not pushed (colliders.ts clothHeld).
        const held = g.getAttribute("clothHeld")?.getX(i) ?? 0;
        const q0 = [q[0], q[1], q[2]];
        push(q);
        for (let c = 0; c < 3; c++) q[c] += (q0[c] - q[c]) * held;
      }
      const wq = tf(world, q[0], q[1], q[2]);
      out.set(wq, i * 3);
    }
    return out;
  };

  /** Closest-triangle queries over one mesh's drawn triangles (uniform grid, 3 cm cells). */
  const grid = (pos, idx) => {
    const C = 0.03, cells = new Map();
    const key = (x, y, z) => `${x},${y},${z}`;
    for (let t = 0; t < idx.length; t += 3) {
      let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (let k = 0; k < 3; k++) for (let c = 0; c < 3; c++) (lo[c] = Math.min(lo[c], pos[idx[t + k] * 3 + c])), (hi[c] = Math.max(hi[c], pos[idx[t + k] * 3 + c]));
      for (let x = Math.floor(lo[0] / C); x <= Math.floor(hi[0] / C); x++)
        for (let y = Math.floor(lo[1] / C); y <= Math.floor(hi[1] / C); y++)
          for (let z = Math.floor(lo[2] / C); z <= Math.floor(hi[2] / C); z++) {
            const k = key(x, y, z);
            if (!cells.has(k)) cells.set(k, []);
            cells.get(k).push(t);
          }
    }
    const closest = (p, tri) => {
      // Ericson, closest point on triangle
      const a = tri[0], b = tri[1], c = tri[2];
      const sub = (u, v) => [u[0] - v[0], u[1] - v[1], u[2] - v[2]], dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
      const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
      const d1 = dot(ab, ap), d2 = dot(ac, ap);
      if (d1 <= 0 && d2 <= 0) return a;
      const bp = sub(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp);
      if (d3 >= 0 && d4 <= d3) return b;
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); return [a[0] + v * ab[0], a[1] + v * ab[1], a[2] + v * ab[2]]; }
      const cp = sub(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp);
      if (d6 >= 0 && d5 <= d6) return c;
      const vb = d5 * d2 - d1 * d6;
      if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return [a[0] + w * ac[0], a[1] + w * ac[1], a[2] + w * ac[2]]; }
      const va = d3 * d6 - d5 * d4;
      if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / (d4 - d3 + (d5 - d6)); return [b[0] + w * (c[0] - b[0]), b[1] + w * (c[1] - b[1]), b[2] + w * (c[2] - b[2])]; }
      const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
      return [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w];
    };
    const tri = (t) => [0, 1, 2].map((k) => [pos[idx[t + k] * 3], pos[idx[t + k] * 3 + 1], pos[idx[t + k] * 3 + 2]]);
    /** Distance along the ray o + s*d (|d| = 1) to the first triangle within reach, or null (Moller-Trumbore). */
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
                const [a, b, c] = tri(t);
                const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
                const pv = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]];
                const det = e1[0] * pv[0] + e1[1] * pv[1] + e1[2] * pv[2];
                if (Math.abs(det) < 1e-12) continue;
                const tv = [o[0] - a[0], o[1] - a[1], o[2] - a[2]];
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
    const nearest = (p, reach) => {
      let best = null, bd = reach * reach;
      const r = Math.ceil(reach / C);
      const cx = Math.floor(p[0] / C), cy = Math.floor(p[1] / C), cz = Math.floor(p[2] / C);
      const seen = new Set();
      for (let x = cx - r; x <= cx + r; x++)
        for (let y = cy - r; y <= cy + r; y++)
          for (let z = cz - r; z <= cz + r; z++) {
            const list = cells.get(key(x, y, z));
            if (!list) continue;
            for (const t of list) {
              if (seen.has(t)) continue;
              seen.add(t);
              const tri = [0, 1, 2].map((k) => [pos[idx[t + k] * 3], pos[idx[t + k] * 3 + 1], pos[idx[t + k] * 3 + 2]]);
              const q = closest(p, tri);
              const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2;
              if (d < bd) {
                bd = d;
                const e1 = [tri[1][0] - tri[0][0], tri[1][1] - tri[0][1], tri[1][2] - tri[0][2]], e2 = [tri[2][0] - tri[0][0], tri[2][1] - tri[0][1], tri[2][2] - tri[0][2]];
                const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
                const l = Math.hypot(...n) || 1;
                best = { q, n: n.map((x) => x / l) };
              }
            }
          }
      return best;
    };
    return { nearest, ray };
  };
  /** Area-weighted vertex normals of the drawn triangles. */
  const normalsOf = (pos, idx, n) => {
    const out = new Float32Array(n * 3);
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
      const e1 = [pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]], e2 = [pos[c] - pos[a], pos[c + 1] - pos[a + 1], pos[c + 2] - pos[a + 2]];
      const f = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      for (const v of [a, b, c]) for (let k = 0; k < 3; k++) out[v + k] += f[k];
    }
    // Render vertices split at seams: sum normals over vertices at the same spot.
    const at = new Map();
    for (let i = 0; i < n; i++) {
      const k = `${Math.round(pos[i * 3] * 1e4)},${Math.round(pos[i * 3 + 1] * 1e4)},${Math.round(pos[i * 3 + 2] * 1e4)}`;
      const g = at.get(k);
      if (g) g.push(i); else at.set(k, [i]);
    }
    for (const g of at.values()) {
      const s = [0, 0, 0];
      for (const i of g) for (let k = 0; k < 3; k++) s[k] += out[i * 3 + k];
      const l = Math.hypot(...s) || 1;
      for (const i of g) for (let k = 0; k < 3; k++) out[i * 3 + k] = s[k] / l;
    }
    return out;
  };

  const REACH = 0.03;
  /** Whether two base vertices lie within `rings` rings of each other on the body (a sleeve against a skirt is not one inside the other). */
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
  const RINGS = Number(globalThis.__penRings ?? 8);
  /** Penetrations in the current pose: [{ inside, around, count, maxMm }]. */
  window.__penetration = () => {
    const actor = window.__actors.character.actor;
    const rt = actor.runtime;
    const nb = actor.baseNeighbours();
    const found = [];
    const shown = [...actor.meshes.entries()].filter(([, m]) => m.visible && m.geometry.index);
    const info = shown.map(([name, mesh]) => {
      const data = actor.data.get(name);
      const idx = mesh.geometry.index.array;
      return { name, mesh, data, idx, order: actor.depthOrder(data), pos: null };
    });
    const posed = (i) => (i.pos ??= window.__skinCPU(i.mesh));
    for (const outer of info) {
      const { data } = outer;
      // See-through garments (sheer, lace, cut-outs) show what is under them by design.
      if (data.def.role !== "garment" || data.def.tags?.some((t) => t === "solid" || t === "sheer" || t === "cutouts" || t === "fabric:lace")) continue;
      // The body vertices this garment covers: its anchors, eroded by two rings (hems and openings stay out).
      const cover = new Uint8Array(rt.manifest.vertexCount);
      if (data.def.source.kind === "proxy") {
        const binding = rt.proxies.get(data.def.source.proxy);
        if (!binding) continue;
        for (let v = 0; v < binding.def.vertexCount; v++) for (let k = 0; k < 3; k++) if (binding.weights[v * 3 + k] >= 0.25) cover[binding.refs[v * 3 + k]] = 1;
      } else {
        // Body-cut garments: the base vertices of their drawn triangles.
        for (const i of outer.idx) cover[data.map[i]] = 1;
      }
      let inner = cover;
      for (let r = 0; r < 2; r++) {
        const next = inner.slice();
        for (let v = 0; v < inner.length; v++) if (inner[v]) for (let k = nb.start[v]; k < nb.start[v + 1]; k++) if (!inner[nb.list[k]]) { next[v] = 0; break; }
        inner = next;
      }
      let near = null;
      for (const under of info) {
        if (under === outer || under.order >= outer.order) continue;
        const ud = under.data;
        if (!(ud.def.role === "body" || ud.def.role === "garment")) continue;
        const drawn = new Uint8Array(ud.map.length);
        for (const i of under.idx) drawn[i] = 1;
        // Body-cut garments are cut per pixel where their clip value is below zero.
        const clip = under.mesh.geometry.getAttribute("clipValue");
        if (clip) for (let i = 0; i < drawn.length; i++) if (clip.getX(i) < 0) drawn[i] = 0;
        const P = posed(under);
        let count = 0, max = 0, worst = null;
        for (let i = 0; i < ud.map.length; i++) {
          if (!drawn[i]) continue;
          const anchor = ud.dominant ? ud.dominant[ud.map[i]] : ud.def.source.kind === "base" ? ud.map[i] : -1;
          if (anchor < 0 || !inner[anchor]) continue;
          near ??= grid(posed(outer), outer.idx);
          under.normals ??= normalsOf(P, under.idx, ud.map.length);
          const N = under.normals;
          const p = [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
          // Through: going in (against the vertex's own normal, toward the body) meets the outer garment.
          const s = near.ray(p, [-N[i * 3], -N[i * 3 + 1], -N[i * 3 + 2]], REACH);
          // Only a surface facing the same way (the far wall of a glove round a finger is not a crossing).
          const f = near.ray.normal;
          const facing = f && f[0] * N[i * 3] + f[1] * N[i * 3 + 1] + f[2] * N[i * 3 + 2] > 0.5;
          // The outer surface hit must lie over the same spot of the body (a hanging sleeve outside a skirt is no crossing).
          const ot = s !== null ? outer.idx[near.ray.tri] : -1;
          const od = outer.data;
          const oa = ot < 0 ? -1 : od.dominant ? od.dominant[od.map[ot]] : od.def.source.kind === "base" ? od.map[ot] : -1;
          const same = oa < 0 || nearOnBody(nb, anchor, oa, RINGS);
          if (s !== null && s > 0.0005 && facing && same) {
            count++;
            if (s > max) (max = s), (worst = p.map((x) => Math.round(x * 1000) / 1000));
          }
        }
        if (count) found.push({ inside: under.name, around: outer.name, count, maxMm: Math.round(max * 10000) / 10, worst });
      }
    }
    return found;
  };
});

const outfits = process.env.OUTFITS ? process.env.OUTFITS.split(",") : await page.evaluate(() => window.__actors.character.catalog.outfits.map((o) => o.id).filter((o) => o !== "nude"));
const report = [];
// NOFIX=1: measure without the layer fixes (coverage cut and crossing resolver), for a before/after.
if (process.env.NOFIX) await page.evaluate(() => (window.__actors.character.actor.layerFit = false));
// NOSHELLS=1: garments skinned on their own, not held to the posed body (ThreeActor.garmentShells).
if (process.env.NOSHELLS) await page.evaluate(() => (window.__actors.character.actor.garmentShells = false));
for (const g of bodies) {
  await page.evaluate(async (gender) => window.__actors.character.set({ body: { gender, ageYears: 30, muscle: 0.5, weight: 0.5 }, details: {} }), BODIES[g]);
  for (const outfit of outfits) {
    const ms = await page.evaluate(async (id) => { const t = performance.now(); await window.__actors.character.wear(id); return Math.round(performance.now() - t); }, outfit);
    let total = 0;
    for (const [clip, at] of POSES) {
      const found = await page.evaluate(async ({ clip, at }) => {
        const { character } = window.__actors;
        character.actor.clothMotion = false;
        await character.set({ animation: clip });
        const d = character.actor.currentAction?.getClip().duration ?? 1;
        character.seek(d * at);
        character.update(0);
        character.actor.object.updateMatrixWorld(true);
        return window.__penetration();
      }, { clip, at });
      for (const f of found) (report.push({ body: g, outfit, clip, at, ...f }), (total += f.count));
    }
    console.log(`${g} ${outfit}: ${total} vertices through (wear ${ms} ms)`);
  }
}
writeFileSync(out, JSON.stringify(report, null, 1));
const pairs = new Map();
for (const r of report) {
  const k = `${r.inside} -> ${r.around}`;
  const p = pairs.get(k) ?? { count: 0, maxMm: 0 };
  p.count += r.count;
  p.maxMm = Math.max(p.maxMm, r.maxMm);
  pairs.set(k, p);
}
console.log("\nBy pair (inside -> around): vertices through, deepest mm");
for (const [k, p] of [...pairs].sort((a, b) => b[1].count - a[1].count).slice(0, 30)) console.log(`${String(p.count).padStart(6)} ${String(p.maxMm).padStart(6)}  ${k}`);
if (errors.length) console.log("errors:", errors);
await browser.close();
