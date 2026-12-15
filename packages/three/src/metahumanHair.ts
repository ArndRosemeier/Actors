/**
 * Canonical pure-math helpers for MetaHuman hair export, scalp coverage, neutral tinting,
 * and long-hair neck/shoulder skinning. Zero WebGL or DOM dependencies so unit tests stay
 * deterministic and fast (< 100 ms).
 */

/** Maximum texture edge length (px) for exported MetaHuman hair/eyebrow/beard colour maps. */
export const HAIR_TEXTURE_MAX_SIZE = 512;

/**
 * Neutral bright sRGB base colour used when exporting MetaHuman grooms for game recolouring.
 * Its linear channels (~0.51–0.58) stay below 1 / 1.35 = 0.7407 so `hairColourFactor` never
 * clamps at 1.0, while remaining bright enough that every race's hair palette tint multiplier
 * (including silver/white) stays well inside [0.004, 2.0] instead of exploding into game clamps.
 */
export const NEUTRAL_HAIR_BASE_HEX = "#c8c4be";

/** Default human head height from chin to crown (metres). */
export const DEFAULT_HEAD_HEIGHT = 0.22;

/** Minimum and maximum scalp-coverage search radius (metres). */
export const SCALP_RADIUS_MIN = 0.008;
export const SCALP_RADIUS_MAX = 0.018;

/** Proportional factor of head height used for scalp-coverage search radius (~12.1 mm at 0.22 m). */
export const SCALP_RADIUS_RATIO = 0.055;

export interface HairRgbaImage {
  data: Uint8Array;
  width: number;
  height: number;
}

export interface LongHairJoints {
  head: number;
  neck2?: number;
  neck1?: number;
  spine?: number;
  neck2Y?: number;
  neck1Y?: number;
}

export interface HairSkinWeight {
  index: number;
  weight: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep01(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function parseHexSrgb(hex: string): [number, number, number] {
  const h = hex.startsWith("#") ? hex.slice(1) : hex;
  if (h.length < 6) return [0.784, 0.769, 0.745];
  return [
    parseInt(h.slice(0, 2), 16) / 255,
    parseInt(h.slice(2, 4), 16) / 255,
    parseInt(h.slice(4, 6), 16) / 255,
  ];
}

/**
 * Linear per-channel tint multiplier turning a groom exported in `baseHex` into `targetSrgb` (0..1 sRGB),
 * rounded to 3 decimal places to match `look.json` and Solvane's `Base::tint`.
 */
export function hairTintFactor(
  targetSrgb: readonly [number, number, number],
  baseHex = NEUTRAL_HAIR_BASE_HEX,
): [number, number, number] {
  const base = parseHexSrgb(baseHex);
  return [0, 1, 2].map((i) => {
    const denom = Math.max(srgbToLinear(base[i]), 1e-4);
    return Math.round((srgbToLinear(targetSrgb[i]) / denom) * 1000) / 1000;
  }) as [number, number, number];
}

/**
 * Fills all `A == 0` pixels' RGB channels from nearby `A > 0` pixels so no transparent texel
 * stays `[0, 0, 0]` black (preventing dark halos during resizing, mipmapping, and BC7 compression).
 *
 * Uses two local 8-neighbor alpha-weighted dilation passes for crisp immediate strand borders,
 * followed by an O(N) pull-push mip pyramid to fill any remaining distant transparent voids.
 * Original `A > 0` pixels and all alpha values are preserved verbatim.
 */
export function dilateTransparentRgb(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const n = width * height;
  const out = new Uint8Array(rgba);
  if (n === 0) return out;

  const filled = new Uint8Array(n);
  let filledCount = 0;
  for (let i = 0; i < n; i++) {
    if (out[i * 4 + 3] > 0) {
      filled[i] = 1;
      filledCount++;
    }
  }
  if (filledCount === n) return out;
  if (filledCount === 0) {
    // Degenerate fully-transparent texture: fill with neutral grey so nothing is [0,0,0].
    for (let i = 0; i < n; i++) {
      out[i * 4] = 192;
      out[i * 4 + 1] = 192;
      out[i * 4 + 2] = 192;
    }
    return out;
  }

  // Two local 8-neighbor passes (alpha-weighted on pass 0) keep immediate 1–2 px edges crisp.
  let curRgb = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    curRgb[i * 3] = out[i * 4];
    curRgb[i * 3 + 1] = out[i * 4 + 1];
    curRgb[i * 3 + 2] = out[i * 4 + 2];
  }
  const dx8 = [-1, 0, 1, -1, 1, -1, 0, 1];
  const dy8 = [-1, -1, -1, 0, 0, 1, 1, 1];
  const dw8 = [Math.SQRT1_2, 1, Math.SQRT1_2, 1, 1, Math.SQRT1_2, 1, Math.SQRT1_2];

  for (let pass = 0; pass < 2 && filledCount < n; pass++) {
    const nextRgb = curRgb.slice();
    const nextFilled = filled.slice();
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (filled[idx]) continue;
        let sr = 0, sg = 0, sb = 0, sw = 0;
        for (let k = 0; k < 8; k++) {
          const nx = x + dx8[k];
          const ny = y + dy8[k];
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          const nidx = ny * width + nx;
          if (!filled[nidx]) continue;
          const w = dw8[k] * (pass === 0 ? out[nidx * 4 + 3] / 255 : 1);
          sr += curRgb[nidx * 3] * w;
          sg += curRgb[nidx * 3 + 1] * w;
          sb += curRgb[nidx * 3 + 2] * w;
          sw += w;
        }
        if (sw > 0) {
          nextRgb[idx * 3] = sr / sw;
          nextRgb[idx * 3 + 1] = sg / sw;
          nextRgb[idx * 3 + 2] = sb / sw;
          nextFilled[idx] = 1;
          filledCount++;
        }
      }
    }
    curRgb = nextRgb;
    filled.set(nextFilled);
  }

  // Pull-push mip pyramid fills any remaining distant voids in O(N) total work.
  if (filledCount < n) {
    interface Level {
      w: number;
      h: number;
      rgb: Float32Array;
      wt: Float32Array;
    }
    const wt0 = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      wt0[i] = filled[i] ? (out[i * 4 + 3] > 0 ? out[i * 4 + 3] / 255 : 0.5) : 0;
    }
    const levels: Level[] = [{ w: width, h: height, rgb: curRgb, wt: wt0 }];

    // Pull phase: downsample 2x2 until 1x1.
    while (levels[levels.length - 1].w > 1 || levels[levels.length - 1].h > 1) {
      const prev = levels[levels.length - 1];
      const pw = prev.w, ph = prev.h, prgb = prev.rgb, pwt = prev.wt;
      const nw = Math.max(1, Math.ceil(pw / 2));
      const nh = Math.max(1, Math.ceil(ph / 2));
      const rgb = new Float32Array(nw * nh * 3);
      const wt = new Float32Array(nw * nh);
      for (let y = 0; y < nh; y++) {
        const row0 = y * 2 * pw;
        const row1 = Math.min(ph - 1, y * 2 + 1) * pw;
        for (let x = 0; x < nw; x++) {
          const x0 = x * 2;
          const x1 = Math.min(pw - 1, x0 + 1);
          const p0 = row0 + x0, p1 = row0 + x1, p2 = row1 + x0, p3 = row1 + x1;
          const w0 = pwt[p0], w1 = pwt[p1], w2 = pwt[p2], w3 = pwt[p3];
          const sw = w0 + w1 + w2 + w3;
          const di = y * nw + x;
          if (sw > 0) {
            const inv = 1 / sw;
            rgb[di * 3] = (prgb[p0 * 3] * w0 + prgb[p1 * 3] * w1 + prgb[p2 * 3] * w2 + prgb[p3 * 3] * w3) * inv;
            rgb[di * 3 + 1] = (prgb[p0 * 3 + 1] * w0 + prgb[p1 * 3 + 1] * w1 + prgb[p2 * 3 + 1] * w2 + prgb[p3 * 3 + 1] * w3) * inv;
            rgb[di * 3 + 2] = (prgb[p0 * 3 + 2] * w0 + prgb[p1 * 3 + 2] * w1 + prgb[p2 * 3 + 2] * w2 + prgb[p3 * 3 + 2] * w3) * inv;
            wt[di] = sw * 0.25;
          }
        }
      }
      levels.push({ w: nw, h: nh, rgb, wt });
    }

    // Push phase: fill every unfilled texel smoothly from its coarser parent level.
    for (let li = levels.length - 2; li >= 0; li--) {
      const cur = levels[li];
      const par = levels[li + 1];
      const cw = cur.w, ch = cur.h, crgb = cur.rgb, cwt = cur.wt;
      const pw = par.w, ph = par.h, prgb = par.rgb, pwt = par.wt;
      const sy = ph / ch, sx = pw / cw;
      for (let y = 0; y < ch; y++) {
        const fy = (y + 0.5) * sy - 0.5;
        const py0 = clamp(Math.floor(fy), 0, ph - 1);
        const py1 = clamp(py0 + 1, 0, ph - 1);
        const ty = clamp(fy - py0, 0, 1);
        const ity = 1 - ty;
        const prow0 = py0 * pw;
        const prow1 = py1 * pw;
        const crow = y * cw;
        for (let x = 0; x < cw; x++) {
          const di = crow + x;
          if (cwt[di] > 0) continue;
          const fx = (x + 0.5) * sx - 0.5;
          const px0 = clamp(Math.floor(fx), 0, pw - 1);
          const px1 = clamp(px0 + 1, 0, pw - 1);
          const tx = clamp(fx - px0, 0, 1);
          const itx = 1 - tx;
          const p0 = prow0 + px0, p1 = prow0 + px1, p2 = prow1 + px0, p3 = prow1 + px1;
          const w0 = pwt[p0] > 0 ? itx * ity : 0;
          const w1 = pwt[p1] > 0 ? tx * ity : 0;
          const w2 = pwt[p2] > 0 ? itx * ty : 0;
          const w3 = pwt[p3] > 0 ? tx * ty : 0;
          const sw = w0 + w1 + w2 + w3;
          if (sw > 0) {
            const inv = 1 / sw;
            crgb[di * 3] = (prgb[p0 * 3] * w0 + prgb[p1 * 3] * w1 + prgb[p2 * 3] * w2 + prgb[p3 * 3] * w3) * inv;
            crgb[di * 3 + 1] = (prgb[p0 * 3 + 1] * w0 + prgb[p1 * 3 + 1] * w1 + prgb[p2 * 3 + 1] * w2 + prgb[p3 * 3 + 1] * w3) * inv;
            crgb[di * 3 + 2] = (prgb[p0 * 3 + 2] * w0 + prgb[p1 * 3 + 2] * w1 + prgb[p2 * 3 + 2] * w2 + prgb[p3 * 3 + 2] * w3) * inv;
          } else {
            const fb = Math.min(ph - 1, y >> 1) * pw + Math.min(pw - 1, x >> 1);
            crgb[di * 3] = prgb[fb * 3];
            crgb[di * 3 + 1] = prgb[fb * 3 + 1];
            crgb[di * 3 + 2] = prgb[fb * 3 + 2];
          }
          cwt[di] = 1;
        }
      }
    }
  }

  for (let i = 0; i < n; i++) {
    if (out[i * 4 + 3] > 0) continue;
    out[i * 4] = clamp(Math.round(curRgb[i * 3]), 0, 255);
    out[i * 4 + 1] = clamp(Math.round(curRgb[i * 3 + 1]), 0, 255);
    out[i * 4 + 2] = clamp(Math.round(curRgb[i * 3 + 2]), 0, 255);
  }
  return out;
}

/**
 * Finds the scalar alpha multiplier so the fraction of downsampled texels with
 * `round(clamp(a * scale, 0, 1) * 255) >= cutoffByte` matches `targetCoverage`.
 */
function findCoverageAlphaScale(alphas: Float32Array, targetCoverage: number, cutoffByte: number): number {
  const n = alphas.length;
  if (n === 0 || targetCoverage <= 0) return 1;

  const exactCov = (scale: number): number => {
    let pass = 0;
    for (let i = 0; i < n; i++) {
      if (Math.min(255, Math.round(clamp(alphas[i] * scale, 0, 1) * 255)) >= cutoffByte) pass++;
    }
    return pass / n;
  };

  // If unscaled alpha already matches target coverage within 1 pixel, avoid distorting alpha.
  if (Math.abs(exactCov(1) - targetCoverage) <= 1 / n) return 1;

  // For small/medium textures evaluate directly; for large textures use a 4096-bin histogram + exact refinement.
  let evalCov = exactCov;
  let useHist = false;
  if (n > 16384) {
    const BINS = 4096;
    const hist = new Uint32Array(BINS + 1);
    let posCount = 0;
    for (let i = 0; i < n; i++) {
      const a = alphas[i];
      if (a > 0) posCount++;
      hist[Math.min(BINS, Math.max(0, Math.round(a * BINS)))]++;
    }
    if (posCount === 0) return 1;
    useHist = true;
    evalCov = (scale: number): number => {
      let pass = 0;
      for (let b = 1; b <= BINS; b++) {
        const c = hist[b];
        if (!c) continue;
        if (Math.min(255, Math.round((b / BINS) * scale * 255)) >= cutoffByte) pass += c;
      }
      return pass / n;
    };
  }

  let lo = 0.05;
  let hi = 16.0;
  for (let iter = 0; iter < 20; iter++) {
    const mid = (lo + hi) * 0.5;
    if (evalCov(mid) < targetCoverage) lo = mid;
    else hi = mid;
  }

  const candidates = useHist ? [lo * 0.995, lo, hi, hi * 1.005] : [lo, hi];
  let best = candidates[0];
  let bestErr = Math.abs(exactCov(best) - targetCoverage);
  for (let k = 1; k < candidates.length; k++) {
    const c = candidates[k];
    const err = Math.abs(exactCov(c) - targetCoverage);
    if (err < bestErr - 1e-9 || (Math.abs(err - bestErr) <= 1e-9 && Math.abs(c - 1) < Math.abs(best - 1))) {
      best = c;
      bestErr = err;
    }
  }
  return best;
}

/**
 * Dilates transparent RGB voids and downsamples a hair RGBA texture in power-of-two halving steps
 * down to `<= targetMax` (default 512) using alpha-weighted RGB averaging and coverage-preserving
 * alpha rescaling at `cutoff` (default 0.3).
 */
export function dilateAndResizeHairRgba(
  rgba: Uint8Array,
  srcW: number,
  srcH: number,
  targetMax = HAIR_TEXTURE_MAX_SIZE,
  cutoff = 0.3,
): HairRgbaImage {
  const dilated = dilateTransparentRgb(rgba, srcW, srcH);
  if (srcW <= targetMax && srcH <= targetMax) {
    return { data: dilated, width: srcW, height: srcH };
  }

  const cutoffByte = Math.max(1, Math.min(255, Math.ceil(cutoff * 255 - 1e-6)));
  const srcN = srcW * srcH;
  let srcPass = 0;
  let curRgb = new Float32Array(srcN * 3);
  let curA = new Float32Array(srcN);
  for (let i = 0; i < srcN; i++) {
    curRgb[i * 3] = dilated[i * 4];
    curRgb[i * 3 + 1] = dilated[i * 4 + 1];
    curRgb[i * 3 + 2] = dilated[i * 4 + 2];
    const aByte = dilated[i * 4 + 3];
    if (aByte >= cutoffByte) srcPass++;
    curA[i] = aByte / 255;
  }
  const srcCoverage = srcN > 0 ? srcPass / srcN : 0;

  let curW = srcW;
  let curH = srcH;
  while (curW > targetMax || curH > targetMax) {
    const nextW = Math.max(1, Math.floor(curW / 2));
    const nextH = Math.max(1, Math.floor(curH / 2));
    const nextRgb = new Float32Array(nextW * nextH * 3);
    const nextA = new Float32Array(nextW * nextH);
    for (let y = 0; y < nextH; y++) {
      const y0 = y * 2;
      const y1 = Math.min(curH - 1, y0 + 1);
      for (let x = 0; x < nextW; x++) {
        const x0 = x * 2;
        const x1 = Math.min(curW - 1, x0 + 1);
        const i00 = y0 * curW + x0;
        const i10 = y0 * curW + x1;
        const i01 = y1 * curW + x0;
        const i11 = y1 * curW + x1;
        const a00 = curA[i00], a10 = curA[i10], a01 = curA[i01], a11 = curA[i11];
        const sumA = a00 + a10 + a01 + a11;
        const di = y * nextW + x;
        nextA[di] = sumA * 0.25;
        if (sumA > 1e-6) {
          nextRgb[di * 3] = (curRgb[i00 * 3] * a00 + curRgb[i10 * 3] * a10 + curRgb[i01 * 3] * a01 + curRgb[i11 * 3] * a11) / sumA;
          nextRgb[di * 3 + 1] = (curRgb[i00 * 3 + 1] * a00 + curRgb[i10 * 3 + 1] * a10 + curRgb[i01 * 3 + 1] * a01 + curRgb[i11 * 3 + 1] * a11) / sumA;
          nextRgb[di * 3 + 2] = (curRgb[i00 * 3 + 2] * a00 + curRgb[i10 * 3 + 2] * a10 + curRgb[i01 * 3 + 2] * a01 + curRgb[i11 * 3 + 2] * a11) / sumA;
        } else {
          nextRgb[di * 3] = (curRgb[i00 * 3] + curRgb[i10 * 3] + curRgb[i01 * 3] + curRgb[i11 * 3]) * 0.25;
          nextRgb[di * 3 + 1] = (curRgb[i00 * 3 + 1] + curRgb[i10 * 3 + 1] + curRgb[i01 * 3 + 1] + curRgb[i11 * 3 + 1]) * 0.25;
          nextRgb[di * 3 + 2] = (curRgb[i00 * 3 + 2] + curRgb[i10 * 3 + 2] + curRgb[i01 * 3 + 2] + curRgb[i11 * 3 + 2]) * 0.25;
        }
      }
    }
    curW = nextW;
    curH = nextH;
    curRgb = nextRgb;
    curA = nextA;
  }

  const alphaScale = findCoverageAlphaScale(curA, srcCoverage, cutoffByte);
  const dstN = curW * curH;
  const out = new Uint8Array(dstN * 4);
  for (let i = 0; i < dstN; i++) {
    out[i * 4] = clamp(Math.round(curRgb[i * 3]), 0, 255);
    out[i * 4 + 1] = clamp(Math.round(curRgb[i * 3 + 1]), 0, 255);
    out[i * 4 + 2] = clamp(Math.round(curRgb[i * 3 + 2]), 0, 255);
    out[i * 4 + 3] = clamp(Math.round(curA[i] * alphaScale * 255), 0, 255);
  }
  return { data: out, width: curW, height: curH };
}

/**
 * Scale-aware scalp-coverage search radius (metres) from the character's head height
 * (`headSpan = topY - chinY`, defaulting to 0.22 m for a standard human):
 * `clamp(headSpan * 0.055, 0.008, 0.018)` (~12.1 mm on a human, ~8 mm on a halfling, ~16.5 mm on a giantkin).
 */
export function scalpCoverageRadius(headHeight?: number): number {
  const span = typeof headHeight === "number" && Number.isFinite(headHeight) && headHeight > 0 ? headHeight : DEFAULT_HEAD_HEIGHT;
  return clamp(span * SCALP_RADIUS_RATIO, SCALP_RADIUS_MIN, SCALP_RADIUS_MAX);
}

/**
 * Converts the count of hair-card vertices within `scalpCoverageRadius` of a head skin vertex
 * to a normalized `[0, 1]` scalp-coverage value. Ignores 1–2 stray vertices near the hairline
 * so foreheads stay clean while dense card roots reach full 1.0 under-scalp coverage.
 */
export function scalpCoverFromCount(count: number): number {
  return clamp((count - 2) / 8, 0, 1);
}

/**
 * Computes smooth neck/shoulder bone weights for scalp hair cards.
 *
 * Vertices at or above the nape (`headJointY - 0.15 * span`) stay 100% `head`, leaving short
 * and crown hair untouched. Hanging vertices below the nape smoothly transition down through
 * whichever of `neck_02`, `neck_01`, and `spine_05` actually exist on the rig so shoulder- and
 * chest-length styles drape with the torso instead of slicing rigidly through the shoulders.
 */
export function longHairSkinWeights(
  vertexY: number,
  headJointY: number,
  neckJointY?: number,
  spineJointY?: number,
  joints: LongHairJoints = { head: 0, neck2: 1, neck1: 2, spine: 3 },
): HairSkinWeight[] {
  const chain: { index: number; y: number }[] = [{ index: joints.head, y: headJointY }];

  const addIfLower = (index: number | undefined, y: number | undefined): void => {
    if (index === undefined || y === undefined || !Number.isFinite(y)) return;
    if (y < chain[chain.length - 1].y - 1e-4) chain.push({ index, y });
  };

  const resolvedNeck1Y = joints.neck1Y ?? neckJointY;
  const resolvedNeck2Y =
    joints.neck2Y ??
    (joints.neck1 !== undefined && resolvedNeck1Y !== undefined
      ? (headJointY + resolvedNeck1Y) * 0.5
      : neckJointY);

  addIfLower(joints.neck2, resolvedNeck2Y);
  addIfLower(joints.neck1, resolvedNeck1Y);
  addIfLower(joints.spine, spineJointY);

  if (chain.length === 1) return [{ index: joints.head, weight: 1 }];

  const bottomY = chain[chain.length - 1].y;
  const span = headJointY - bottomY;
  if (!(span > 1e-4)) return [{ index: joints.head, weight: 1 }];

  const napeY = headJointY - 0.15 * span;
  if (vertexY >= napeY) return [{ index: joints.head, weight: 1 }];

  const chestY = bottomY - 0.45 * span;
  const u = clamp((napeY - vertexY) / (napeY - chestY), 0, 1);
  if (u >= 1) return [{ index: chain[chain.length - 1].index, weight: 1 }];

  const pos = u * (chain.length - 1);
  const seg = Math.min(chain.length - 2, Math.floor(pos));
  const f = smoothstep01(pos - seg);
  const wA = 1 - f;
  const wB = f;

  if (wB <= 1e-6) return [{ index: chain[seg].index, weight: 1 }];
  if (wA <= 1e-6) return [{ index: chain[seg + 1].index, weight: 1 }];
  return [
    { index: chain[seg].index, weight: wA },
    { index: chain[seg + 1].index, weight: wB },
  ];
}

// ------------------------------------------------------------------ straight-alpha PNG encoding

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

async function zlibDeflate(raw: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream !== "undefined") {
    const cs = new CompressionStream("deflate");
    const writer = cs.writable.getWriter();
    const writeDone = writer.write(new Uint8Array(raw)).then(() => writer.close());
    const reader = cs.readable.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      parts.push(value);
      total += value.byteLength;
    }
    await writeDone;
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) (out.set(p, at), (at += p.byteLength));
    return out;
  }
  // Fallback: valid uncompressed zlib stream (RFC 1950 + RFC 1951 stored blocks).
  const maxBlock = 65535;
  const blocks = Math.max(1, Math.ceil(raw.length / maxBlock));
  const out = new Uint8Array(2 + raw.length + blocks * 5 + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let at = 2;
  for (let off = 0; off < raw.length || off === 0; off += maxBlock) {
    const len = Math.min(maxBlock, raw.length - off);
    const last = off + len >= raw.length ? 1 : 0;
    out[at++] = last;
    out[at++] = len & 0xff;
    out[at++] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    out[at++] = nlen & 0xff;
    out[at++] = (nlen >>> 8) & 0xff;
    if (len > 0) (out.set(raw.subarray(off, off + len), at), (at += len));
    if (last) break;
  }
  const adler = adler32(raw);
  out[at++] = (adler >>> 24) & 0xff;
  out[at++] = (adler >>> 16) & 0xff;
  out[at++] = (adler >>> 8) & 0xff;
  out[at++] = adler & 0xff;
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length), false);
  return out;
}

/**
 * Encodes straight-alpha 8-bit RGBA pixels as a standard PNG without passing through HTML5 Canvas 2D
 * (whose premultiplied backing store zeroes RGB on every `A == 0` pixel and re-introduces black halos).
 */
export async function encodeRgbaPng(rgba: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type 0 (None)
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width, false);
  dv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = await zlibDeflate(raw);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const cIhdr = pngChunk("IHDR", ihdr);
  const cIdat = pngChunk("IDAT", idat);
  const cIend = pngChunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(sig.length + cIhdr.length + cIdat.length + cIend.length);
  let at = 0;
  for (const part of [sig, cIhdr, cIdat, cIend]) (out.set(part, at), (at += part.length));
  return out;
}
