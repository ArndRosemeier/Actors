import { expect, it } from "vitest";
import { compareLimits, partialRun } from "./clipping-limits.mjs";

it("never authorises a failed baseline or adds the rounding allowance to it", () => {
  expect(compareLimits({ a: 10 }, { a: 4, b: 3 }).next).toBeNull();
  expect(compareLimits({ a: 10, b: 5, c: 1 }, { a: 12, b: 3, d: 2 }).next).toEqual({ a: 10, b: 3 });
});

it("recognises partial and diagnostic runs", () => {
  expect(partialRun({})).toBe(false);
  for (const key of ["BODIES", "POSES", "OUTFITS", "NOSHELLS", "NOFIX"]) expect(partialRun({ [key]: "x" })).toBe(true);
});
