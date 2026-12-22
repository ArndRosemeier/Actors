import { expect, it } from "vitest";
import { hexToRgb, linearToSrgb, rgbToHex, srgbToLinear } from "./colour";

it("reads and writes #rrggbb and refuses anything else", () => {
  expect(hexToRgb("#ff8000")).toEqual([1, 128 / 255, 0]);
  expect(rgbToHex(hexToRgb("3b2618"))).toBe("#3b2618");
  for (const bad of ["", "#fff", "#12345g", "#1234567"]) expect(() => hexToRgb(bad)).toThrow(/not a colour/);
});

it("goes to linear light and back", () => {
  for (const c of [0, 0.02, 0.5, 1]) expect(linearToSrgb(srgbToLinear(c))).toBeCloseTo(c, 6);
});
