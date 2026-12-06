import { describe, expect, it } from "vitest";
import { RaceMap, earFrame, earTip, raceShapes, regionEdit, regionFrames } from "./metahumanRace";
import { hairAlbedo, hairFromColour } from "./metahuman";

// a little leg: root at the floor, pelvis, thigh, calf, foot, plus a twist helper on the thigh and a head
const names = ["root", "pelvis", "thigh_l", "thigh_twist_01_l", "calf_l", "foot_l", "head"];
const parents = [-1, 0, 1, 2, 2, 4, 1];
const heads: [number, number, number][] = [[0, 0, 0], [0, 1, 0], [0.1, 0.95, 0], [0.1, 0.75, 0], [0.1, 0.5, 0], [0.1, 0.08, 0], [0, 1.6, 0]];

describe("RaceMap", () => {
  it("shortens a leg and keeps the feet on the floor", () => {
    const m = new RaceMap(names, parents, heads, { bones: { thigh_l: { len: 0.8, girth: 1 } } });
    const foot = m.joint(5);
    expect(foot[1]).toBeCloseTo(0.08, 5); // lifted back down to the floor
    // the pelvis went down by what the thigh lost (0.45 * 0.2)
    expect(m.joint(1)[1]).toBeCloseTo(1 - 0.09, 5);
  });
  it("moves helpers with their main joint", () => {
    const m = new RaceMap(names, parents, heads, { bones: { thigh_l: { len: 0.8, girth: 1.2 } } });
    const a = [0, 0, 0], b = [0, 0, 0];
    m.point(0.15, 0.8, 0.02, [2], [1], a);
    m.point(0.15, 0.8, 0.02, [3], [1], b);
    for (let k = 0; k < 3; k++) expect(a[k]).toBeCloseTo(b[k], 6);
  });
  it("scales the head with everything on it and the whole body uniformly", () => {
    const m = new RaceMap(names, parents, heads, { bones: { head: { len: 1.1, girth: 1.1 } }, scale: 2 });
    const p = [0, 0, 0];
    m.point(0, 1.7, 0.05, [6], [1], p);
    expect(p[1] - m.joint(6)[1]).toBeCloseTo(0.1 * 1.1 * 2, 5);
    expect(p[2]).toBeCloseTo(0.05 * 1.1 * 2, 5);
    expect(m.joint(5)[1]).toBeCloseTo(0.08 * 2, 5);
    expect(raceShapes({ scale: 1 })).toBe(false);
    expect(raceShapes({ height: 1.3 })).toBe(true);
  });
});

describe("face regions and ears", () => {
  // two ear patches at x = ±0.08 and a nose patch in the middle
  const pts = [0.08, 0, 0, 0.08, 0.03, 0, 0.08, -0.03, 0, -0.08, 0, 0, -0.08, 0.03, 0, -0.08, -0.03, 0];
  const mask = (i: number) => 1;
  it("measures a two-sided region per side and mirrors its change", () => {
    const frames = regionFrames(pts, mask, 6);
    expect(frames.length).toBe(2);
    const l = [0.08, 0.03, 0], r = [-0.08, 0.03, 0];
    regionEdit(l, 1, frames, { move: [0.01, 0, 0] });
    regionEdit(r, 1, frames, { move: [0.01, 0, 0] });
    expect(l[0]).toBeCloseTo(0.09, 6);
    expect(r[0]).toBeCloseTo(-0.09, 6); // outward on both sides
  });
  it("pulls the top of an ear into a tip, not its lobe", () => {
    const left = pts.slice(0, 9);
    const f = earFrame(left, () => 1, 3, [0, 1, 0])!;
    const top = [0.08, 0.03, 0], lobe = [0.08, -0.03, 0];
    earTip(top, 1, f, 0.04, [0, 1, 0]);
    earTip(lobe, 1, f, 0.04, [0, 1, 0]);
    expect(top[1]).toBeGreaterThan(0.06);
    expect(lobe[1]).toBeCloseTo(-0.03, 6);
  });
});

describe("hair colour", () => {
  it("finds natural colours in the melanin model and dyes the rest", () => {
    const brown = hairFromColour("#4a2e1a");
    expect(brown.dye).toBeUndefined();
    expect(brown.melanin).toBeGreaterThan(0.5);
    expect(hairFromColour("#3f7326").dye).toBe("#3f7326"); // leaf green
    const a = hairAlbedo(0.1, 0);
    expect(a[0]).toBeGreaterThan(hairAlbedo(0.9, 0)[0]); // less melanin, paler
  });
});
