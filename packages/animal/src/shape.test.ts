import { expect, it } from "vitest";
import { boneScales, clampShape } from "./shape";

it("distinguishes omitted controls from non-finite and out-of-range values", () => {
  const defaults = { head: 1, legs: 1, body: 1 };
  expect(clampShape({ legs: NaN, body: 3 }, defaults, { head: [0, 2], legs: [0.5, 2], body: [0.8, 1.2] }))
    .toEqual({ head: 1, legs: 0.5, body: 1.2 });
  expect(defaults.legs).toBe(1);
});

it("compounds scale contributions and skips missing bones", () => {
  const { bones, put } = boneScales(["neck"]);
  put(["neck", "ear"], { len: 2 });
  put(["neck"], { len: 0.75, girth: 0.9 });
  expect(bones).toEqual({ neck: { len: 1.5, girth: 0.9 } });
});
