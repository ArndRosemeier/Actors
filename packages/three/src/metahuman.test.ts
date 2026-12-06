import { describe, expect, it } from "vitest";
import { controlWeights, faceDeltas, randomSliders, type MetaHumanControl } from "./metahuman";

const controls: MetaHumanControl[] = [
  { name: "Height", min: 135, max: 220, neutral: 171.75 },
  { name: "Fat", min: -2, max: 2, neutral: 0 },
];
const variants = ["Height", "Fat"].flatMap((control) => (["min", "max"] as const).map((end) => ({ control, end })));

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

  it("moves relative to the character's own values, and returns nothing when nothing moves", () => {
    expect(faceDeltas(sliders, data, 4, { a: 0.5 }, { a: 0.5 })).toBeUndefined();
    const f = faceDeltas(sliders, data, 4, { a: 1 }, { a: 0.5 })!;
    expect(f[0]).toBeCloseTo(0.05, 6);
  });

  it("random faces repeat with a seeded source and stay within ±2.5", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const names = Array.from({ length: 200 }, (_, i) => ({ name: `s${i}` }));
    const a = randomSliders(names, 3, rnd);
    seed = 7;
    expect(randomSliders(names, 3, rnd)).toEqual(a);
    expect(Math.max(...Object.values(a).map(Math.abs))).toBeLessThanOrEqual(2.5);
  });
});
