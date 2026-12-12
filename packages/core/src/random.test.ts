import { expect, it } from "vitest";
import { mulberry32 } from "./random";

it("keeps the existing generator and procedural texture streams, including seed zero", () => {
  const a = mulberry32(0), b = mulberry32(42);
  expect([a(), b(), a(), b()].map((n) => n * 2 ** 32)).toEqual([1144304738, 2581720956, 1416247, 1925393290]);
});
