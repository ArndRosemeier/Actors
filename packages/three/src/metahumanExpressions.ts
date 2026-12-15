/**
 * Canonical MetaHuman facial-expression evaluation helpers:
 *
 * 1. Full multi-influence glTF CPU skinning (`JOINTS_0..N` / `WEIGHTS_0..N`, e.g. MetaHuman's 12IPV LOD0 face rig)
 *    for `MetaHuman.poseExpressions()`, `applyRace()`, and `exportMetaHumanForGame()`.
 * 2. Optional DNA corrective blendshapes (`expressions.bin` sparse quantized deltas matching `face.json`/`face.bin`,
 *    or inline sparse `[mhgeoIndex, dx, dy, dz]` entries).
 * 3. Geometry-safe fold audit & localized anti-fold unfolding (`auditExpressionFolds`, `unfoldExpressionField`) —
 *    strictly a no-op when a posed expression has no inverted triangles or sharp self-folds, and otherwise unfolds
 *    only the local collar around folded creases while preserving UV seams, eyelids, and expression amplitude.
 */
import * as THREE from "three";

/** One 4-influence skin attribute pair on a glTF BufferGeometry (`JOINTS_k` / `WEIGHTS_k`). */
export interface SkinInfluenceSet {
  index: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  weight: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
}

/** Sparse quantized corrective blendshape slice in optional `expressions.bin` (matches `face.json`/`face.bin`). */
export interface ExpressionBlendshapeSlice {
  offset: number;
  count: number;
  scale: number;
}

/** Inline sparse corrective delta: `[mhgeoIndex, dx, dy, dz]` in model-space metres. */
export type ExpressionSparseDelta = readonly [number, number, number, number];

/**
 * Collects every 4-influence skin set on `geometry`: set 0 (`skinIndex`/`skinWeight`) plus any extra sets
 * parsed from glTF (`joints_1`/`weights_1`, `joints_2`/`weights_2`, … — Three.js GLTFLoader lowercases
 * `JOINTS_k`/`WEIGHTS_k` for `k >= 1`; also accepts `skinIndex<k>`/`skinWeight<k>` and uppercase aliases).
 */
export function skinInfluenceSets(geometry: THREE.BufferGeometry): SkinInfluenceSet[] {
  const out: SkinInfluenceSet[] = [];
  const i0 = geometry.getAttribute("skinIndex");
  const w0 = geometry.getAttribute("skinWeight");
  if (i0 && w0) out.push({ index: i0, weight: w0 });
  for (let k = 1; k <= 8; k++) {
    const ik =
      geometry.getAttribute(`joints_${k}`) ??
      geometry.getAttribute(`skinIndex${k}`) ??
      geometry.getAttribute(`JOINTS_${k}`);
    const wk =
      geometry.getAttribute(`weights_${k}`) ??
      geometry.getAttribute(`skinWeight${k}`) ??
      geometry.getAttribute(`WEIGHTS_${k}`);
    if (!ik || !wk) break;
    out.push({ index: ik, weight: wk });
  }
  return out;
}

const _bindV = new THREE.Vector3();
const _tmpV = new THREE.Vector3();
const _accV = new THREE.Vector3();
const _boneM = new THREE.Matrix4();

/**
 * Applies all bone influences (`4`, `8`, `12`, …) of `mesh` at vertex `index` to `target` in place.
 * Matches `THREE.SkinnedMesh.applyBoneTransform` on 4-influence meshes and smoothly sums extra `JOINTS_k`/`WEIGHTS_k`
 * sets on multi-influence meshes (re-normalizing when the total weight differs from 1).
 */
export function applyAllBoneTransforms(
  mesh: THREE.SkinnedMesh,
  index: number,
  target: THREE.Vector3,
  sets: readonly SkinInfluenceSet[] = skinInfluenceSets(mesh.geometry),
): THREE.Vector3 {
  if (!sets.length) return target;
  const skeleton = mesh.skeleton;
  _bindV.copy(target).applyMatrix4(mesh.bindMatrix);
  _accV.set(0, 0, 0);
  let wSum = 0;
  for (let s = 0; s < sets.length; s++) {
    const { index: si, weight: sw } = sets[s];
    for (let c = 0; c < 4; c++) {
      const w = sw.getComponent(index, c);
      if (!(w > 0)) continue;
      const bi = si.getComponent(index, c);
      const bone = skeleton.bones[bi];
      const inv = skeleton.boneInverses[bi];
      if (!bone || !inv) continue;
      _boneM.multiplyMatrices(bone.matrixWorld, inv);
      _tmpV.copy(_bindV).applyMatrix4(_boneM);
      _accV.addScaledVector(_tmpV, w);
      wSum += w;
    }
  }
  if (wSum > 1e-6) {
    if (Math.abs(wSum - 1) > 1e-5) _accV.multiplyScalar(1 / wSum);
    target.copy(_accV).applyMatrix4(mesh.bindMatrixInverse);
  }
  return target;
}

/**
 * Batch CPU linear-blend skinning over every vertex using all `JOINTS_0..N` / `WEIGHTS_0..N` sets on `mesh`.
 * Precomputes `bindMatrixInverse * bone.matrixWorld * boneInverse * bindMatrix` once per bone, avoiding per-vertex
 * matrix multiplications when posing 12-influence MetaHuman face meshes.
 */
export function skinVerticesAllInfluences(
  mesh: THREE.SkinnedMesh,
  restPositions: ArrayLike<number>,
  out: Float32Array,
  sets: readonly SkinInfluenceSet[] = skinInfluenceSets(mesh.geometry),
): void {
  const count = Math.floor(restPositions.length / 3);
  if (!sets.length) {
    for (let i = 0; i < count * 3; i++) out[i] = restPositions[i];
    return;
  }
  const skeleton = mesh.skeleton;
  const nb = skeleton.bones.length;
  // Flat 16-float column-major skin matrix per bone in mesh-local space: bindInv * boneWorld * boneInv * bind
  const mats = new Float64Array(nb * 16);
  const m = new THREE.Matrix4();
  const bind = mesh.bindMatrix;
  const bindInv = mesh.bindMatrixInverse;
  for (let b = 0; b < nb; b++) {
    const bone = skeleton.bones[b];
    const inv = skeleton.boneInverses[b];
    if (bone && inv) {
      m.multiplyMatrices(bindInv, bone.matrixWorld).multiply(inv).multiply(bind);
    } else {
      m.identity();
    }
    const e = m.elements;
    const o = b * 16;
    for (let k = 0; k < 16; k++) mats[o + k] = e[k];
  }

  for (let i = 0; i < count; i++) {
    const px = restPositions[i * 3];
    const py = restPositions[i * 3 + 1];
    const pz = restPositions[i * 3 + 2];
    let ox = 0, oy = 0, oz = 0, wSum = 0;
    for (let s = 0; s < sets.length; s++) {
      const { index: si, weight: sw } = sets[s];
      for (let c = 0; c < 4; c++) {
        const w = sw.getComponent(i, c);
        if (!(w > 0)) continue;
        const bi = si.getComponent(i, c);
        if (bi < 0 || bi >= nb) continue;
        const o = bi * 16;
        ox += w * (mats[o] * px + mats[o + 4] * py + mats[o + 8] * pz + mats[o + 12]);
        oy += w * (mats[o + 1] * px + mats[o + 5] * py + mats[o + 9] * pz + mats[o + 13]);
        oz += w * (mats[o + 2] * px + mats[o + 6] * py + mats[o + 10] * pz + mats[o + 14]);
        wSum += w;
      }
    }
    if (wSum > 1e-6) {
      const invW = Math.abs(wSum - 1) > 1e-5 ? 1 / wSum : 1;
      out[i * 3] = ox * invW;
      out[i * 3 + 1] = oy * invW;
      out[i * 3 + 2] = oz * invW;
    } else {
      out[i * 3] = px;
      out[i * 3 + 1] = py;
      out[i * 3 + 2] = pz;
    }
  }
}

/**
 * Adds optional DNA corrective blendshape deltas (in model-space metres, indexed by `_MHGEO`) into `out`.
 * Supports either a binary slice in optional `expressions.bin` (`Uint16` indices + `Int16` xyz, matching
 * `face.json`/`face.bin`) or inline sparse tuples `[index, dx, dy, dz]`.
 */
export function addExpressionBlendshape(
  out: Float32Array,
  faceCount: number,
  slice?: ExpressionBlendshapeSlice,
  data?: ArrayBuffer,
  inline?: readonly ExpressionSparseDelta[],
): boolean {
  let moved = false;
  if (slice && data && slice.count > 0) {
    const idx = new Uint16Array(data, slice.offset, slice.count);
    const q = new Int16Array(data, slice.offset + slice.count * 2, slice.count * 3);
    const s = slice.scale;
    for (let i = 0; i < slice.count; i++) {
      const v = idx[i];
      if (v >= faceCount) continue;
      const j = v * 3;
      out[j] += q[i * 3] * s;
      out[j + 1] += q[i * 3 + 1] * s;
      out[j + 2] += q[i * 3 + 2] * s;
      moved = true;
    }
  }
  if (inline?.length) {
    for (let i = 0; i < inline.length; i++) {
      const [v, dx, dy, dz] = inline[i];
      if (v < 0 || v >= faceCount) continue;
      const j = v * 3;
      out[j] += dx;
      out[j + 1] += dy;
      out[j + 2] += dz;
      moved = true;
    }
  }
  return moved;
}

// ---------------------------------------------------------------------------
// Geometry-safe fold audit & localized anti-fold solver
// ---------------------------------------------------------------------------

/** Precomputed welded face topology shared across all expressions on one face mesh. */
export interface FaceTopology {
  /** Compact welded vertex index (`0..weldCount-1`) for each mesh vertex. */
  weld: Int32Array;
  weldCount: number;
  /** Representative rest coordinates of each welded vertex (`weldCount * 3`). */
  wpos: Float64Array;
  /** Non-degenerate welded triangle indices (`triCount * 3`). */
  wtris: Int32Array;
  triCount: number;
  /** Unit rest normals (`triCount * 3`) and rest areas (`triCount`). */
  bn: Float64Array;
  area0: Float64Array;
  /** Interior shared-edge triangle pairs (`pairCount * 2`) and their rest dihedral dot (`pairCount`). */
  adjPairs: Int32Array;
  restDih: Float64Array;
  pairCount: number;
  /** Unique welded edges (`edgeCount * 2`), rest edge vectors (`edgeCount * 3`), squared lengths (`edgeCount`). */
  edges: Int32Array;
  restEdgeVec: Float64Array;
  restEdgeLen2: Float64Array;
  edgeCount: number;
  /** Compressed CSR adjacency for fast inverse-length-weighted Laplacian & collar propagation. */
  adjOff: Int32Array;
  adjNbr: Int32Array;
  adjWt: Float64Array;
  adjWtSum: Float64Array;
}

/** Fold & self-intersection metrics on a posed expression mesh. */
export interface ExpressionFoldStats {
  /** Triangles flipped > 90 deg from rest (`dot(n_rest, n_def) < 0`) or collapsed below 5% rest area. */
  inverted: number;
  /** Smooth rest interior edges (`restDih > dihRestMin`) sharply folding backward (`defDih < dihDefMax`). */
  foldEdges: number;
  /** Non-degenerate edges that reversed direction (`dot(e_def, e_rest) < 0`). */
  reversedEdges: number;
  /** Minimum `dot(n_rest, n_def)` across all non-degenerate triangles. */
  minNormalDot: number;
}

export interface UnfoldOptions {
  maxIters?: number;
  collarRings?: number;
  lambda?: number;
  dotThresh?: number;
  edgeProjMin?: number;
  dihRestMin?: number;
  dihDefMax?: number;
  finishPasses?: number;
}

export interface UnfoldResult {
  before: ExpressionFoldStats;
  after: ExpressionFoldStats;
  iters: number;
  touched: number;
}

const DEFAULT_UNFOLD: Required<UnfoldOptions> = {
  maxIters: 60,
  collarRings: 6,
  lambda: 0.55,
  dotThresh: 0.30,
  edgeProjMin: 0.22,
  dihRestMin: 0.45,
  dihDefMax: 0.15,
  finishPasses: 3,
};

/** Welds coincident rest vertices into compact indices `0..weldCount-1` (0.01 mm grid, matching `weldMap`). */
function compactWeld(restPos: ArrayLike<number>, existingWeld?: ArrayLike<number>): { weld: Int32Array; weldCount: number } {
  const n = Math.floor(restPos.length / 3);
  const weld = new Int32Array(n);
  const remap = new Map<number | string, number>();
  let next = 0;
  if (existingWeld && existingWeld.length === n) {
    for (let i = 0; i < n; i++) {
      const rep = existingWeld[i];
      let id = remap.get(rep);
      if (id === undefined) {
        id = next++;
        remap.set(rep, id);
      }
      weld[i] = id;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const k = `${Math.round(restPos[i * 3] * 1e5)},${Math.round(restPos[i * 3 + 1] * 1e5)},${Math.round(restPos[i * 3 + 2] * 1e5)}`;
      let id = remap.get(k);
      if (id === undefined) {
        id = next++;
        remap.set(k, id);
      }
      weld[i] = id;
    }
  }
  return { weld, weldCount: next };
}

/** Precomputes welded face topology (triangles, interior dihedral pairs, unique edges, weighted CSR adjacency). */
export function buildFaceTopology(
  restPos: ArrayLike<number>,
  indices: ArrayLike<number>,
  existingWeld?: ArrayLike<number>,
): FaceTopology {
  const n = Math.floor(restPos.length / 3);
  const { weld, weldCount } = compactWeld(restPos, existingWeld);
  const wpos = new Float64Array(weldCount * 3);
  for (let i = 0; i < n; i++) {
    const w = weld[i] * 3;
    wpos[w] = restPos[i * 3];
    wpos[w + 1] = restPos[i * 3 + 1];
    wpos[w + 2] = restPos[i * 3 + 2];
  }

  const rawTriCount = Math.floor(indices.length / 3);
  const wtrisTmp = new Int32Array(rawTriCount * 3);
  const bnTmp = new Float64Array(rawTriCount * 3);
  const areaTmp = new Float64Array(rawTriCount);
  let triCount = 0;

  for (let t = 0; t < rawTriCount; t++) {
    const a = weld[indices[t * 3]];
    const b = weld[indices[t * 3 + 1]];
    const c = weld[indices[t * 3 + 2]];
    if (a === b || b === c || c === a) continue;
    const ax = wpos[a * 3], ay = wpos[a * 3 + 1], az = wpos[a * 3 + 2];
    const ux = wpos[b * 3] - ax, uy = wpos[b * 3 + 1] - ay, uz = wpos[b * 3 + 2] - az;
    const vx = wpos[c * 3] - ax, vy = wpos[c * 3 + 1] - ay, vz = wpos[c * 3 + 2] - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    const area = 0.5 * len;
    if (!(area > 1e-10)) continue;
    const o = triCount * 3;
    wtrisTmp[o] = a;
    wtrisTmp[o + 1] = b;
    wtrisTmp[o + 2] = c;
    bnTmp[o] = nx / len;
    bnTmp[o + 1] = ny / len;
    bnTmp[o + 2] = nz / len;
    areaTmp[triCount] = area;
    triCount++;
  }

  const wtris = wtrisTmp.subarray(0, triCount * 3);
  const bn = bnTmp.subarray(0, triCount * 3);
  const area0 = areaTmp.subarray(0, triCount);

  // Deduplicate undirected welded edges & collect interior triangle pairs
  const edgeFirstTri = new Map<number, number>();
  const edgesList: number[] = [];
  const pairsList: number[] = [];
  const deg = new Int32Array(weldCount);
  const stride = Math.max(1, weldCount);

  for (let t = 0; t < triCount; t++) {
    const a = wtris[t * 3], b = wtris[t * 3 + 1], c = wtris[t * 3 + 2];
    const triEdges: [number, number][] = [
      a < b ? [a, b] : [b, a],
      b < c ? [b, c] : [c, b],
      c < a ? [c, a] : [a, c],
    ];
    for (let k = 0; k < 3; k++) {
      const [u, v] = triEdges[k];
      const key = u * stride + v;
      const prev = edgeFirstTri.get(key);
      if (prev === undefined) {
        edgeFirstTri.set(key, t);
        edgesList.push(u, v);
        deg[u]++;
        deg[v]++;
      } else if (prev >= 0) {
        pairsList.push(prev, t);
        edgeFirstTri.set(key, -2); // mark already paired (non-manifold edges ignored cleanly)
      }
    }
  }

  const edgeCount = edgesList.length / 2;
  const edges = Int32Array.from(edgesList);
  const restEdgeVec = new Float64Array(edgeCount * 3);
  const restEdgeLen2 = new Float64Array(edgeCount);

  const pairCount = pairsList.length / 2;
  const adjPairs = Int32Array.from(pairsList);
  const restDih = new Float64Array(pairCount);
  for (let p = 0; p < pairCount; p++) {
    const t0 = adjPairs[p * 2] * 3;
    const t1 = adjPairs[p * 2 + 1] * 3;
    restDih[p] = bn[t0] * bn[t1] + bn[t0 + 1] * bn[t1 + 1] + bn[t0 + 2] * bn[t1 + 2];
  }

  // Build CSR adjacency weighted by inverse rest edge length
  const adjOff = new Int32Array(weldCount + 1);
  for (let i = 0; i < weldCount; i++) adjOff[i + 1] = adjOff[i] + deg[i];
  const adjNbr = new Int32Array(adjOff[weldCount]);
  const adjWt = new Float64Array(adjOff[weldCount]);
  const adjWtSum = new Float64Array(weldCount);
  const cursor = adjOff.slice(0, weldCount);

  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2], v = edges[e * 2 + 1];
    const dx = wpos[v * 3] - wpos[u * 3];
    const dy = wpos[v * 3 + 1] - wpos[u * 3 + 1];
    const dz = wpos[v * 3 + 2] - wpos[u * 3 + 2];
    const l2 = dx * dx + dy * dy + dz * dz;
    restEdgeVec[e * 3] = dx;
    restEdgeVec[e * 3 + 1] = dy;
    restEdgeVec[e * 3 + 2] = dz;
    restEdgeLen2[e] = l2;
    const w = 1 / Math.max(Math.sqrt(l2), 1e-4);
    const cu = cursor[u]++;
    adjNbr[cu] = v;
    adjWt[cu] = w;
    adjWtSum[u] += w;
    const cv = cursor[v]++;
    adjNbr[cv] = u;
    adjWt[cv] = w;
    adjWtSum[v] += w;
  }
  for (let i = 0; i < weldCount; i++) if (adjWtSum[i] < 1e-12) adjWtSum[i] = 1;

  return {
    weld,
    weldCount,
    wpos,
    wtris,
    triCount,
    bn,
    area0,
    adjPairs,
    restDih,
    pairCount,
    edges,
    restEdgeVec,
    restEdgeLen2,
    edgeCount,
    adjOff,
    adjNbr,
    adjWt,
    adjWtSum,
  };
}

function scatterWelded(topo: FaceTopology, delta: ArrayLike<number>): Float64Array {
  const n = topo.weld.length;
  const wc = topo.weldCount;
  const wdelta = new Float64Array(wc * 3);
  const cnt = new Float64Array(wc);
  for (let i = 0; i < n; i++) {
    const w = topo.weld[i];
    const o = w * 3;
    wdelta[o] += delta[i * 3];
    wdelta[o + 1] += delta[i * 3 + 1];
    wdelta[o + 2] += delta[i * 3 + 2];
    cnt[w] += 1;
  }
  for (let w = 0; w < wc; w++) {
    if (cnt[w] > 1) {
      const inv = 1 / cnt[w];
      wdelta[w * 3] *= inv;
      wdelta[w * 3 + 1] *= inv;
      wdelta[w * 3 + 2] *= inv;
    }
  }
  return wdelta;
}

function evalAudit(
  topo: FaceTopology,
  wdelta: Float64Array,
  q: Float64Array,
  en: Float64Array,
  dots: Float64Array,
  areaRatio: Float64Array,
  dihRestMin: number,
  dihDefMax: number,
): ExpressionFoldStats {
  const wc = topo.weldCount;
  const wpos = topo.wpos;
  for (let i = 0; i < wc * 3; i++) q[i] = wpos[i] + wdelta[i];

  let inverted = 0;
  let minNormalDot = 1;
  const wtris = topo.wtris;
  const bn = topo.bn;
  const area0 = topo.area0;
  for (let t = 0; t < topo.triCount; t++) {
    const o = t * 3;
    const a = wtris[o] * 3, b = wtris[o + 1] * 3, c = wtris[o + 2] * 3;
    const ux = q[b] - q[a], uy = q[b + 1] - q[a + 1], uz = q[b + 2] - q[a + 2];
    const vx = q[c] - q[a], vy = q[c + 1] - q[a + 1], vz = q[c + 2] - q[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    const invLen = len > 1e-12 ? 1 / len : 0;
    const enx = nx * invLen, eny = ny * invLen, enz = nz * invLen;
    en[o] = enx;
    en[o + 1] = eny;
    en[o + 2] = enz;
    const dot = bn[o] * enx + bn[o + 1] * eny + bn[o + 2] * enz;
    const ar = (0.5 * len) / area0[t];
    dots[t] = dot;
    areaRatio[t] = ar;
    if (dot < minNormalDot) minNormalDot = dot;
    if (dot < 0 || ar < 0.05) inverted++;
  }

  let foldEdges = 0;
  const adjPairs = topo.adjPairs;
  const restDih = topo.restDih;
  for (let p = 0; p < topo.pairCount; p++) {
    if (!(restDih[p] > dihRestMin)) continue;
    const t0 = adjPairs[p * 2] * 3;
    const t1 = adjPairs[p * 2 + 1] * 3;
    const d = en[t0] * en[t1] + en[t0 + 1] * en[t1 + 1] + en[t0 + 2] * en[t1 + 2];
    if (d < dihDefMax) foldEdges++;
  }

  let reversedEdges = 0;
  const edges = topo.edges;
  const rev = topo.restEdgeVec;
  const rl2 = topo.restEdgeLen2;
  for (let e = 0; e < topo.edgeCount; e++) {
    if (!(rl2[e] > 1e-8)) continue;
    const u = edges[e * 2] * 3, v = edges[e * 2 + 1] * 3;
    const eo = e * 3;
    const proj = ((q[v] - q[u]) * rev[eo] + (q[v + 1] - q[u + 1]) * rev[eo + 1] + (q[v + 2] - q[u + 2]) * rev[eo + 2]) / rl2[e];
    if (proj < 0) reversedEdges++;
  }

  return { inverted, foldEdges, reversedEdges, minNormalDot };
}

/** Measures triangle inversions, sharp dihedral self-folds, and reversed edges of a displacement field on a face mesh. */
export function auditExpressionFolds(
  restPos: ArrayLike<number>,
  indices: ArrayLike<number>,
  delta: ArrayLike<number>,
  cachedTopo?: FaceTopology,
  dihRestMin = 0.45,
  dihDefMax = -0.15,
): ExpressionFoldStats {
  const topo = cachedTopo ?? buildFaceTopology(restPos, indices);
  const wdelta = scatterWelded(topo, delta);
  const q = new Float64Array(topo.weldCount * 3);
  const en = new Float64Array(topo.triCount * 3);
  const dots = new Float64Array(topo.triCount);
  const areaRatio = new Float64Array(topo.triCount);
  return evalAudit(topo, wdelta, q, en, dots, areaRatio, dihRestMin, dihDefMax);
}

/**
 * Localized, UV-seam-preserving anti-fold pass for baked facial expression morph deltas (mutates `delta` in place).
 *
 * - Strictly a **no-op** when `inverted === 0 && foldEdges === 0 && reversedEdges === 0` (leaves clean 12IPV rigs untouched).
 * - Otherwise iteratively relaxes ONLY within a smooth cosine-tapered topological collar around actively folding or
 *   crushed triangles/edges, keeping untouched areas of the face bit-identical and preserving eyelid closure.
 */
export function unfoldExpressionField(
  restPos: ArrayLike<number>,
  indices: ArrayLike<number>,
  delta: Float32Array,
  options: UnfoldOptions = {},
  cachedTopo?: FaceTopology,
): UnfoldResult {
  const cfg = { ...DEFAULT_UNFOLD, ...options };
  const topo = cachedTopo ?? buildFaceTopology(restPos, indices);
  const wc = topo.weldCount;
  const wdelta = scatterWelded(topo, delta);
  const wdeltaOrig = wdelta.slice();

  const q = new Float64Array(wc * 3);
  const en = new Float64Array(topo.triCount * 3);
  const dots = new Float64Array(topo.triCount);
  const areaRatio = new Float64Array(topo.triCount);

  const before = evalAudit(topo, wdelta, q, en, dots, areaRatio, cfg.dihRestMin, -0.15);
  if (before.inverted === 0 && before.foldEdges === 0 && before.reversedEdges === 0) {
    return { before, after: before, iters: 0, touched: 0 };
  }

  const seed = new Uint8Array(wc);
  const everSeed = new Uint8Array(wc);
  const dist = new Int32Array(wc);
  const alpha = new Float64Array(wc);
  const nextDelta = new Float64Array(wc * 3);

  const queue = new Int32Array(wc);
  let collarCount = 0;

  const buildCollar = (src: Uint8Array, rings: number): void => {
    dist.fill(rings + 1);
    alpha.fill(0);
    let head = 0, tail = 0;
    for (let i = 0; i < wc; i++) {
      if (src[i]) {
        dist[i] = 0;
        queue[tail++] = i;
      }
    }
    const adjOff = topo.adjOff;
    const adjNbr = topo.adjNbr;
    const denom = rings + 1;
    while (head < tail) {
      const u = queue[head++];
      const d = dist[u];
      alpha[u] = 0.5 * (1 + Math.cos((Math.PI * d) / denom));
      if (d >= rings) continue;
      const nd = d + 1;
      const end = adjOff[u + 1];
      for (let k = adjOff[u]; k < end; k++) {
        const v = adjNbr[k];
        if (dist[v] > nd) {
          dist[v] = nd;
          queue[tail++] = v;
        }
      }
    }
    collarCount = tail;
  };

  const lapStep = (stepScale: number): void => {
    const adjOff = topo.adjOff;
    const adjNbr = topo.adjNbr;
    const adjWt = topo.adjWt;
    const adjWtSum = topo.adjWtSum;
    for (let qi = 0; qi < collarCount; qi++) {
      const u = queue[qi];
      const a = alpha[u] * stepScale;
      const uo = u * 3;
      let ax = 0, ay = 0, az = 0;
      const end = adjOff[u + 1];
      for (let k = adjOff[u]; k < end; k++) {
        const v = adjNbr[k] * 3;
        const w = adjWt[k];
        ax += w * wdelta[v];
        ay += w * wdelta[v + 1];
        az += w * wdelta[v + 2];
      }
      const invS = 1 / adjWtSum[u];
      nextDelta[uo] = wdelta[uo] + a * (ax * invS - wdelta[uo]);
      nextDelta[uo + 1] = wdelta[uo + 1] + a * (ay * invS - wdelta[uo + 1]);
      nextDelta[uo + 2] = wdelta[uo + 2] + a * (az * invS - wdelta[uo + 2]);
    }
    for (let qi = 0; qi < collarCount; qi++) {
      const uo = queue[qi] * 3;
      wdelta[uo] = nextDelta[uo];
      wdelta[uo + 1] = nextDelta[uo + 1];
      wdelta[uo + 2] = nextDelta[uo + 2];
    }
  };

  const wtris = topo.wtris;
  const adjPairs = topo.adjPairs;
  const restDih = topo.restDih;
  const edges = topo.edges;
  const rev = topo.restEdgeVec;
  const rl2 = topo.restEdgeLen2;

  let iters = 0;
  for (let it = 0; it < cfg.maxIters; it++) {
    const st = evalAudit(topo, wdelta, q, en, dots, areaRatio, cfg.dihRestMin, cfg.dihDefMax);
    if (st.inverted === 0 && st.foldEdges === 0 && st.reversedEdges === 0) break;

    seed.fill(0);
    let hasSeed = false;

    for (let t = 0; t < topo.triCount; t++) {
      if (dots[t] < 0 || (dots[t] < cfg.dotThresh && areaRatio[t] < 0.85) || areaRatio[t] < 0.08) {
        const o = t * 3;
        seed[wtris[o]] = 1;
        seed[wtris[o + 1]] = 1;
        seed[wtris[o + 2]] = 1;
        hasSeed = true;
      }
    }
    for (let p = 0; p < topo.pairCount; p++) {
      if (!(restDih[p] > cfg.dihRestMin)) continue;
      const t0 = adjPairs[p * 2];
      const t1 = adjPairs[p * 2 + 1];
      const o0 = t0 * 3, o1 = t1 * 3;
      const d = en[o0] * en[o1] + en[o0 + 1] * en[o1 + 1] + en[o0 + 2] * en[o1 + 2];
      if (d < cfg.dihDefMax) {
        seed[wtris[o0]] = 1; seed[wtris[o0 + 1]] = 1; seed[wtris[o0 + 2]] = 1;
        seed[wtris[o1]] = 1; seed[wtris[o1 + 1]] = 1; seed[wtris[o1 + 2]] = 1;
        hasSeed = true;
      }
    }
    for (let e = 0; e < topo.edgeCount; e++) {
      if (!(rl2[e] > 1e-8)) continue;
      const u = edges[e * 2], v = edges[e * 2 + 1];
      const uo = u * 3, vo = v * 3, eo = e * 3;
      const proj = ((q[vo] - q[uo]) * rev[eo] + (q[vo + 1] - q[uo + 1]) * rev[eo + 1] + (q[vo + 2] - q[uo + 2]) * rev[eo + 2]) / rl2[e];
      if (proj < cfg.edgeProjMin) {
        seed[u] = 1;
        seed[v] = 1;
        hasSeed = true;
      }
    }
    if (!hasSeed) break;

    for (let i = 0; i < wc; i++) if (seed[i]) everSeed[i] = 1;
    buildCollar(seed, cfg.collarRings);
    lapStep(cfg.lambda);
    iters = it + 1;
  }

  // Gentle feathering passes on the cumulative touched collar so transitions stay smooth
  if (cfg.finishPasses > 0 && iters > 0) {
    buildCollar(everSeed, cfg.collarRings + 1);
    for (let f = 0; f < cfg.finishPasses; f++) lapStep(0.35);
  }

  const after = evalAudit(topo, wdelta, q, en, dots, areaRatio, cfg.dihRestMin, -0.15);
  let touched = 0;
  for (let w = 0; w < wc; w++) {
    const o = w * 3;
    const dx = wdelta[o] - wdeltaOrig[o];
    const dy = wdelta[o + 1] - wdeltaOrig[o + 1];
    const dz = wdelta[o + 2] - wdeltaOrig[o + 2];
    if (dx * dx + dy * dy + dz * dz > 1e-12) touched++;
  }

  const n = topo.weld.length;
  for (let i = 0; i < n; i++) {
    const o = topo.weld[i] * 3;
    delta[i * 3] = wdelta[o];
    delta[i * 3 + 1] = wdelta[o + 1];
    delta[i * 3 + 2] = wdelta[o + 2];
  }

  return { before, after, iters, touched };
}
