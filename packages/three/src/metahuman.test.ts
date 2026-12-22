import { describe, expect, it, vi } from "vitest";
import { controlWeights, faceDeltas, gridWeights, optionalFile, populationFace, randomSliders, SimpleBasis, skinPixels, toneRatio, type MetaHumanControl } from "./metahuman";

const controls: MetaHumanControl[] = [
  { name: "Height", min: 135, max: 220, neutral: 171.75 },
  { name: "Fat", min: -2, max: 2, neutral: 0 },
];
const variants = ["Height", "Fat"].flatMap((control) => (["min", "max"] as const).map((end) => ({ control, end })));

describe("the files of a set", () => {
  it("knows a file a set leaves out from one that failed to come", async () => {
    const answers = [new Response("", { status: 404 }), new Response("<html>", { headers: { "content-type": "text/html" } }), new Response("[1]"), new Response("", { status: 500 })];
    vi.stubGlobal("fetch", async () => answers.shift() ?? Promise.reject(new Error("offline")));
    const read = (r: Response) => r.json() as Promise<number[]>;
    expect(await optionalFile("skins", read)).toBeUndefined();
    expect(await optionalFile("skins", read)).toBeUndefined();
    expect(await optionalFile("skins", read)).toEqual([1]);
    await expect(optionalFile("skins", read)).rejects.toThrow("500");
    await expect(optionalFile("skins", read)).rejects.toThrow("offline");
    vi.unstubAllGlobals();
  });
});

describe("MetaHuman body controls", () => {
  it("adds nothing while every control stays at the character's own value", () => {
    expect(controlWeights(controls, variants, { Height: 160, Fat: 0.5 }, { Height: 160, Fat: 0.5 })).toEqual([]);
  });

  it("blends the max variant by the share of the template's way from neutral to max", () => {
    const [h] = controlWeights(controls, variants, { Height: 190 }, { Height: 160 });
    expect(h.variant).toEqual({ control: "Height", end: "max" });
    expect(h.w).toBeCloseTo(30 / (220 - 171.75), 6);
  });

  it("blends the min variant when a control goes down, by the way from neutral to min", () => {
    const [f] = controlWeights(controls, variants, { Fat: -1 }, { Fat: 0.5 });
    expect(f.variant).toEqual({ control: "Fat", end: "min" });
    expect(f.w).toBeCloseTo(1.5 / 2, 6);
  });

  it("starts a control the character has no value for at the template's neutral", () => {
    const [h] = controlWeights(controls, variants, { Height: 171.75 + 0.5 * (220 - 171.75) }, {});
    expect(h.w).toBeCloseTo(0.5, 6);
  });
});

describe("MetaHuman face sliders", () => {
  // two sliders on a 4-vertex face: "a" moves vertices 0 and 2, "b" moves vertex 2
  const data = new ArrayBuffer(64);
  new Uint16Array(data, 0, 2).set([0, 2]);
  new Int16Array(data, 4, 6).set([100, 0, 0, 0, -200, 0]);
  new Uint16Array(data, 16, 1).set([2]);
  new Int16Array(data, 18, 3).set([0, 0, 300]);
  const sliders = [
    { name: "a", offset: 0, count: 2, scale: 0.001 },
    { name: "b", offset: 16, count: 1, scale: 0.001 },
  ];

  it("adds each slider's sparse deltas, scaled by value and scale, into one field", () => {
    const f = faceDeltas(sliders, data, 4, { a: 2, b: -1 })!;
    expect(Array.from(f).map((x) => +x.toFixed(6))).toEqual([0.2, 0, 0, 0, 0, 0, 0, -0.4, -0.3, 0, 0, 0]);
  });

  it("left/right sliders move each side by its lateral weight: + on the left, − on the right", () => {
    const lateral = new Float32Array([1, 0, -1, 0]); // vertex 0 left, 2 right
    const f = faceDeltas(sliders, data, 4, { "a.lr": 1 }, {}, lateral)!;
    expect(f[0]).toBeCloseTo(0.1, 6); // left: as "a" at +1
    expect(f[7]).toBeCloseTo(0.2, 6); // right: as "a" at −1 (its delta there is −0.2)
    expect(faceDeltas(sliders, data, 4, { "a.lr": 1 })).toBeUndefined(); // no lateral weights: nothing
  });

  it("moves relative to the character's own values, and returns nothing when nothing moves", () => {
    expect(faceDeltas(sliders, data, 4, { a: 0.5 }, { a: 0.5 })).toBeUndefined();
    const f = faceDeltas(sliders, data, 4, { a: 1 }, { a: 0.5 })!;
    expect(f[0]).toBeCloseTo(0.05, 6);
  });

  it("random faces repeat with a seeded source and stay within ±4", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const names = Array.from({ length: 200 }, (_, i) => ({ name: `s${i}` }));
    const a = randomSliders(names, 3, rnd);
    seed = 7;
    expect(randomSliders(names, 3, rnd)).toEqual(a);
    expect(Math.max(...Object.values(a).map(Math.abs))).toBeLessThanOrEqual(4);
  });
});

describe("MetaHuman face population", () => {
  const sliders = [{ name: "jaw" }, { name: "nose" }];
  const pop = { mean: [0.5, -0.2], masculine: [2, 0], residuals: [[1, 1], [-1, -1], [0, 0]] };

  it("moves the face with Masculine/Feminine and mixes the population's faces, so correlated sliders stay correlated", () => {
    let seed = 11;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    // spread 0: exactly the mean plus the masculine trend
    expect(populationFace(sliders, pop, 0, rnd, -1)).toEqual({ jaw: -1.5, nose: -0.2 });
    // the residual rows move jaw and nose together: over many faces they correlate strongly
    const faces = Array.from({ length: 400 }, () => populationFace(sliders, pop, 1, rnd));
    const mean = (f: (x: Record<string, number>) => number) => faces.reduce((s, x) => s + f(x), 0) / faces.length;
    const mj = mean((x) => x.jaw), mn = mean((x) => x.nose);
    const cov = mean((x) => (x.jaw - mj) * (x.nose - mn));
    const sj = Math.sqrt(mean((x) => (x.jaw - mj) ** 2)), sn = Math.sqrt(mean((x) => (x.nose - mn) ** 2));
    expect(cov / (sj * sn)).toBeGreaterThan(0.7);
    expect(Math.max(...faces.flatMap((x) => Object.values(x)).map(Math.abs))).toBeLessThanOrEqual(4);
  });
});

describe("MetaHuman face population by names", () => {
  it("finds each slider's entry by name and gives sliders the population lacks only noise", () => {
    const pop = { names: ["b", "a"], mean: [1, -1], masculine: [0, 0], residuals: [[0, 0]] };
    const zero = () => 0.5; // gauss(0.5, 0.5) = sqrt(2 ln 2)·cos(π) ≈ -1.18 per draw: take spread 0
    expect(populationFace([{ name: "a" }, { name: "b" }, { name: "c" }], pop, 0, zero)).toEqual({ a: -1, b: 1, c: 0 });
  });
});

describe("MetaHuman simple face sliders", () => {
  // two simple sliders over three face sliders, not orthogonal
  const file = {
    names: ["a", "b", "c"],
    sliders: [
      { name: "eyes", label: "Eye size", group: "Eyes", weights: [1, 0.5, 0] },
      { name: "jaw", label: "Jaw width", group: "Face", weights: [0.5, 0, 1] },
    ],
  };
  const basis = new SimpleBasis(file, { names: ["a", "b", "c"], mean: [0.2, 0, -0.1], masculine: [0, 0, 0], residuals: [] });

  it("reads the mean face as 0 and a face moved along one slider as that value", () => {
    expect(basis.values({ a: 0.2, b: 0, c: -0.1 })).toEqual({ eyes: 0, jaw: 0 });
    const v = basis.values({ a: 0.2 + 0.6, b: 0.3, c: -0.1 });
    expect(v.eyes).toBeCloseTo(0.6, 2);
    expect(v.jaw).toBeCloseTo(0, 2);
  });

  it("sets one simple slider and leaves the other where it was", () => {
    const face = { a: 1, b: -0.5, c: 0.7 };
    const before = basis.values(face);
    const after = basis.values(basis.apply(face, { jaw: before.jaw + 0.4 }));
    expect(after.jaw).toBeCloseTo(before.jaw + 0.4, 2);
    expect(after.eyes).toBeCloseTo(before.eyes, 2);
  });
});

describe("MetaHuman skin tone", () => {
  it("finds the two grid entries around a value and clamps outside the grid", () => {
    const u = [0.05, 0.2, 0.35, 0.5];
    expect(gridWeights(u, 0.275)).toEqual([1, 2, expect.closeTo(0.5, 9)]);
    expect(gridWeights(u, 0)).toEqual([0, 0, 0]);
    expect(gridWeights(u, 0.9)).toEqual([3, 3, 0]);
    expect(gridWeights(u, 0.2)).toEqual([0, 1, expect.closeTo(1, 9)]);
  });

  it("leaves a texture as it is at the reference tone and darkens it in linear light", () => {
    const ref = new Uint8Array([200, 150, 120, 255]); // one 1x1 tone texel
    const half = new Uint8Array([155, 115, 92, 255]); // ~half of ref in linear light
    expect(Array.from(toneRatio([{ px: ref, w: 1 }], ref, 1))).toEqual([1, 1, 1]);
    const detail = new Uint8Array([180, 120, 100, 255, 90, 60, 50, 255]); // 2x1 texture
    expect(Array.from(skinPixels(detail, 2, 1, toneRatio([{ px: ref, w: 1 }], ref, 1), 1))).toEqual(Array.from(detail));
    const r = toneRatio([{ px: ref, w: 0.5 }, { px: half, w: 0.5 }], ref, 1);
    expect(r[0]).toBeGreaterThan(0.7);
    expect(r[0]).toBeLessThan(0.8);
    const out = skinPixels(detail, 2, 1, r, 1);
    expect(out[0]).toBeLessThan(180);
    expect(out[3]).toBe(255);
  });
});
