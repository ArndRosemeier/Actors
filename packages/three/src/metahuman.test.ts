import { describe, expect, it } from "vitest";
import { controlWeights, type MetaHumanControl } from "./metahuman";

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
