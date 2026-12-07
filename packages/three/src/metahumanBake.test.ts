import { describe, expect, it } from "vitest";
import { fillHoles, growSeams } from "./metahuman";

describe("baked skin texture repair", () => {
  it("fills a hole smoothly from the colours around it", () => {
    const W = 16, H = 16;
    const px = new Uint8Array(W * H * 4), hole = new Uint8Array(W * H);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        // left half red, right half blue; a grey placeholder block in the middle
        px.set(x < 8 ? [200, 40, 40, 255] : [40, 40, 200, 255], i * 4);
        if (x >= 5 && x < 11 && y >= 5 && y < 11) {
          px.set([128, 128, 128, 255], i * 4);
          hole[i] = 1;
        }
      }
    fillHoles(px, hole, W, H);
    const at = (x: number, y: number) => Array.from(px.slice((y * W + x) * 4, (y * W + x) * 4 + 4));
    // no grey left, and the hole goes from reddish to bluish across
    expect(at(5, 8)[0]).toBeGreaterThan(at(5, 8)[2]);
    expect(at(10, 8)[2]).toBeGreaterThan(at(10, 8)[0]);
    for (let y = 5; y < 11; y++) for (let x = 5; x < 11; x++) expect(at(x, y)[1]).toBeLessThan(80);
    // texels outside the hole are untouched, alpha kept
    expect(at(0, 0)).toEqual([200, 40, 40, 255]);
    expect(at(8, 8)[3]).toBe(255);
  });

  it("grows baked texels over uncovered ones and makes all opaque", () => {
    const W = 8, H = 1;
    const px = new Uint8Array(W * H * 4);
    px.set([10, 20, 30, 255], 0); // one baked texel at the left; the rest unbaked (alpha 0, stale colour)
    for (let x = 1; x < W; x++) px.set([255, 0, 255, 0], x * 4);
    growSeams(px, W, H, 3);
    for (let x = 1; x <= 3; x++) expect(Array.from(px.slice(x * 4, x * 4 + 3))).toEqual([10, 20, 30]);
    expect(Array.from(px.slice(4 * 4, 4 * 4 + 3))).toEqual([255, 0, 255]); // beyond the 3 passes
    for (let x = 0; x < W; x++) expect(px[x * 4 + 3]).toBe(255);
  });
});
