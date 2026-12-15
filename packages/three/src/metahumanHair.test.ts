import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_HEAD_HEIGHT,
  HAIR_TEXTURE_MAX_SIZE,
  NEUTRAL_HAIR_BASE_HEX,
  SCALP_RADIUS_MAX,
  SCALP_RADIUS_MIN,
  dilateAndResizeHairRgba,
  dilateTransparentRgb,
  encodeRgbaPng,
  hairTintFactor,
  longHairSkinWeights,
  scalpCoverFromCount,
  scalpCoverageRadius,
} from "./metahumanHair";
import { hairColourFactor } from "./metahumanExport";

describe("MetaHuman hair RGBA edge dilation and coverage-preserving downsample", () => {
  it("fills every A==0 black-void texel with nearby strand RGB without altering opaque pixels", () => {
    const w = 16, h = 16;
    const rgba = new Uint8Array(w * h * 4); // initialized to [0, 0, 0, 0]
    // Two bright grey strands at x = 3 and x = 12 (with distant 8-px transparent void in between)
    for (let y = 0; y < h; y++) {
      for (const x of [3, 12]) {
        const i = (y * w + x) * 4;
        rgba[i] = 210;
        rgba[i + 1] = 204;
        rgba[i + 2] = 196;
        rgba[i + 3] = 255;
      }
    }

    const out = dilateTransparentRgb(rgba, w, h);
    let zeroRgbTransparent = 0;
    let minTransR = 255, minTransG = 255, minTransB = 255;
    let opaqueMismatch = 0;
    for (let i = 0; i < w * h; i++) {
      const r = out[i * 4], g = out[i * 4 + 1], b = out[i * 4 + 2], a = out[i * 4 + 3];
      if (a === 0) {
        if (r === 0 && g === 0 && b === 0) zeroRgbTransparent++;
        if (r < minTransR) minTransR = r;
        if (g < minTransG) minTransG = g;
        if (b < minTransB) minTransB = b;
      } else if (r !== 210 || g !== 204 || b !== 196 || a !== 255) {
        opaqueMismatch++;
      }
    }
    expect(zeroRgbTransparent).toBe(0);
    expect(opaqueMismatch).toBe(0);
    expect(minTransR).toBeGreaterThanOrEqual(205);
    expect(minTransG).toBeGreaterThanOrEqual(199);
    expect(minTransB).toBeGreaterThanOrEqual(191);
  });

  it("downscales 64x64 to 16x16 with zero black voids, preserved coverage, and undarkened strand RGB", () => {
    const srcW = 64, srcH = 64;
    const cutoff = 0.3;
    const rgba = new Uint8Array(srcW * srcH * 4); // black voids everywhere A == 0
    // Tapered hair strands across the card (denser near roots y=0, finer toward tips y=63)
    const centers = [6, 15, 23, 33, 42, 51, 59];
    const rowCenters = new Float32Array(centers.length);
    for (let y = 0; y < srcH; y++) {
      const taper = 1 - (y / srcH) * 0.72;
      const halfW = 1.6 * taper;
      const invFalloff = 1 / (halfW + 0.8);
      for (let c = 0; c < centers.length; c++) rowCenters[c] = centers[c] + Math.sin(y * 0.12 + centers[c]) * 1.2;
      for (let x = 0; x < srcW; x++) {
        let bestA = 0;
        for (let c = 0; c < rowCenters.length; c++) {
          const d = Math.abs(x - rowCenters[c]);
          if (d < halfW + 1.0) {
            const a = Math.max(0, Math.min(1, 1 - Math.max(0, d - halfW * 0.5) * invFalloff)) * taper;
            if (a > bestA) bestA = a;
          }
        }
        const aByte = Math.round(bestA * 255);
        if (aByte > 0) {
          const i = (y * srcW + x) * 4;
          rgba[i] = 216;
          rgba[i + 1] = 216;
          rgba[i + 2] = 216;
          rgba[i + 3] = aByte;
        }
      }
    }

    const cutoffByte = Math.ceil(cutoff * 255 - 1e-6);
    const coverageOf = (buf: Uint8Array, n: number) => {
      let pass = 0;
      for (let i = 0; i < n; i++) if (buf[i * 4 + 3] >= cutoffByte) pass++;
      return pass / n;
    };
    const srcCov = coverageOf(rgba, srcW * srcH);
    expect(srcCov).toBeGreaterThan(0.15);
    expect(srcCov).toBeLessThan(0.5);

    // 64->16 exercises two 2x2 halving steps, matching 2048->512 while staying < 5 ms.
    const res = dilateAndResizeHairRgba(rgba, srcW, srcH, 16, cutoff);
    expect(res.width).toBe(16);
    expect(res.height).toBe(16);
    expect(res.data.length).toBe(16 * 16 * 4);

    const dstCov = coverageOf(res.data, res.width * res.height);
    expect(Math.abs(dstCov - srcCov)).toBeLessThan(0.03);

    // Every texel (opaque and transparent) keeps full undarkened strand brightness (no black halo bleeding).
    let minR = 255, minG = 255, minB = 255;
    for (let i = 0; i < res.width * res.height; i++) {
      if (res.data[i * 4] < minR) minR = res.data[i * 4];
      if (res.data[i * 4 + 1] < minG) minG = res.data[i * 4 + 1];
      if (res.data[i * 4 + 2] < minB) minB = res.data[i * 4 + 2];
    }
    expect(minR).toBeGreaterThanOrEqual(210);
    expect(minG).toBeGreaterThanOrEqual(210);
    expect(minB).toBeGreaterThanOrEqual(210);
    expect(HAIR_TEXTURE_MAX_SIZE).toBe(512);
  });

  it("encodes straight-alpha PNGs that preserve dilated RGB on A==0 pixels", async () => {
    const rgba = new Uint8Array([
      210, 200, 190, 0, // transparent with dilated non-black RGB
      220, 215, 210, 255, // opaque strand
    ]);
    const png = await encodeRgbaPng(rgba, 2, 1);
    // PNG magic header
    expect(Array.from(png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    // Locate IDAT chunk and verify lossless straight-alpha scanline bytes
    const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
    let off = 8;
    let idat: Uint8Array | undefined;
    while (off < png.length) {
      const len = dv.getUint32(off, false);
      const type = String.fromCharCode(png[off + 4], png[off + 5], png[off + 6], png[off + 7]);
      if (type === "IDAT") idat = png.subarray(off + 8, off + 8 + len);
      off += 12 + len;
    }
    expect(idat).toBeDefined();
    const scanline = inflateSync(idat!);
    expect(Array.from(scanline)).toEqual([0, 210, 200, 190, 0, 220, 215, 210, 255]);
  });
});

describe("MetaHuman scale-aware scalp coverage", () => {
  it("scales proportionally across halfling, human, and giantkin head heights within safe bounds", () => {
    const halfling = scalpCoverageRadius(0.145);
    const human = scalpCoverageRadius(DEFAULT_HEAD_HEIGHT);
    const giantkin = scalpCoverageRadius(0.30);

    expect(halfling).toBeGreaterThanOrEqual(SCALP_RADIUS_MIN);
    expect(halfling).toBeLessThan(0.009);
    expect(human).toBeCloseTo(0.0121, 4);
    expect(giantkin).toBeCloseTo(0.0165, 4);
    expect(halfling).toBeLessThan(human);
    expect(human).toBeLessThan(giantkin);

    // Clamps and invalid inputs stay safe
    expect(scalpCoverageRadius(0.05)).toBe(SCALP_RADIUS_MIN);
    expect(scalpCoverageRadius(0.60)).toBe(SCALP_RADIUS_MAX);
    expect(scalpCoverageRadius(undefined)).toBe(human);
    expect(scalpCoverageRadius(Number.NaN)).toBe(human);
  });

  it("ignores stray hairline points while giving full cover under dense card roots", () => {
    expect(scalpCoverFromCount(0)).toBe(0);
    expect(scalpCoverFromCount(1)).toBe(0);
    expect(scalpCoverFromCount(2)).toBe(0);
    expect(scalpCoverFromCount(6)).toBeCloseTo(0.5, 5);
    expect(scalpCoverFromCount(10)).toBe(1);
    expect(scalpCoverFromCount(24)).toBe(1);
  });
});

describe("MetaHuman long-hair neck/shoulder skinning", () => {
  const headY = 1.61;
  const neck2Y = 1.55;
  const neck1Y = 1.49;
  const spineY = 1.43;
  const joints = { head: 10, neck2: 9, neck1: 8, spine: 7, neck2Y, neck1Y };

  it("keeps crown and short hair above the nape at 100% head", () => {
    for (const y of [1.75, 1.65, 1.61, 1.59]) {
      const w = longHairSkinWeights(y, headY, neck1Y, spineY, joints);
      expect(w).toEqual([{ index: 10, weight: 1 }]);
    }
  });

  it("smoothly transfers hanging vertices below the nape through neck_02, neck_01, and spine_05 with unit sum", () => {
    const sampleYs = [1.58, 1.55, 1.52, 1.49, 1.46, 1.43, 1.39, 1.35, 1.28];
    const weightOf = (ws: { index: number; weight: number }[], idx: number) =>
      ws.find((x) => x.index === idx)?.weight ?? 0;

    let prevHead = 1;
    for (const y of sampleYs) {
      const ws = longHairSkinWeights(y, headY, neck1Y, spineY, joints);
      const sum = ws.reduce((s, x) => s + x.weight, 0);
      expect(sum).toBeCloseTo(1, 6);
      expect(ws.length).toBeLessThanOrEqual(4);
      const headW = weightOf(ws, 10);
      expect(headW).toBeLessThanOrEqual(prevHead + 1e-6);
      prevHead = headW;
    }

    // Jaw/upper-neck still blends head + neck_02
    const upperNeck = longHairSkinWeights(1.55, headY, neck1Y, spineY, joints);
    expect(weightOf(upperNeck, 10)).toBeGreaterThan(0.3);
    expect(weightOf(upperNeck, 9)).toBeGreaterThan(0.1);

    // Shoulder-blade / chest tips anchor cleanly onto spine_05
    const chest = longHairSkinWeights(1.33, headY, neck1Y, spineY, joints);
    expect(chest).toEqual([{ index: 7, weight: 1 }]);
  });

  it("only uses bones present on the rig when neck or spine bones are absent", () => {
    const noNeck2 = longHairSkinWeights(1.45, headY, neck1Y, spineY, { head: 10, neck1: 8, spine: 7 });
    expect(noNeck2.every((x) => x.index === 10 || x.index === 8 || x.index === 7)).toBe(true);
    expect(noNeck2.reduce((s, x) => s + x.weight, 0)).toBeCloseTo(1, 6);

    const headOnly = longHairSkinWeights(1.30, headY, undefined, undefined, { head: 10 });
    expect(headOnly).toEqual([{ index: 10, weight: 1 }]);
  });
});

describe("MetaHuman neutral groom tinting", () => {
  it("keeps baseColorFactor unclamped and all palette tint multipliers well inside [0.003, 2.0]", () => {
    const factor = hairColourFactor(NEUTRAL_HAIR_BASE_HEX);
    // Must stay strictly under 1.0 so glTF baseColorFactor never clips channels
    expect(factor[0]).toBeLessThan(0.95);
    expect(factor[1]).toBeLessThan(0.95);
    expect(factor[2]).toBeLessThan(0.95);

    const samples: [number, number, number][] = [
      [0.03, 0.03, 0.03], // pitch black (orc/dwarf)
      [0.2, 0.13, 0.075], // brown
      [0.8, 0.64, 0.32], // golden blonde
      [0.95, 0.95, 0.95], // white / silver
    ];
    for (const target of samples) {
      const tint = hairTintFactor(target, NEUTRAL_HAIR_BASE_HEX);
      for (const ch of tint) {
        expect(ch).toBeGreaterThan(0.002);
        expect(ch).toBeLessThan(2.0);
      }
    }
  });
});

describe("Canonical MetaHuman hair export seam", () => {
  it("routes metahumanExport.ts, metahuman.ts, and mh-peoples.mjs through metahumanHair.ts", () => {
    const expSrc = readFileSync(new URL("./metahumanExport.ts", import.meta.url), "utf8");
    const mhSrc = readFileSync(new URL("./metahuman.ts", import.meta.url), "utf8");
    const peoplesSrc = readFileSync(new URL("../../../apps/viewer/scripts/mh-peoples.mjs", import.meta.url), "utf8");

    expect(expSrc).toContain("dilateAndResizeHairRgba");
    expect(expSrc).toContain("longHairSkinWeights");
    expect(expSrc).toContain("encodeRgbaPng");
    expect(mhSrc).toContain("scalpCoverageRadius");
    expect(mhSrc).toContain("scalpCoverFromCount");
    expect(mhSrc).not.toContain("const R = 0.006;");
    expect(peoplesSrc).toContain("NEUTRAL_HAIR_BASE_HEX");
  });
});
