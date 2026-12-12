import { expect, it } from "vitest";
import { installPenetrationMeter, samplePoses } from "./penetration-meter.mjs";

const page = {};
installPenetrationMeter(page);
const { measure, anchorOf } = page.__penetrationMeter;

function crossing(z, deep, clip) {
  // A smaller triangle inside the footprint of an opaque outer triangle.
  const idx = [0, 1, 2];
  const data = { map: idx, def: { source: { kind: "base" } } };
  const shared = { idx, data, count: 3, anchor: anchorOf(data) };
  const info = [
    { ...shared, name: "body", order: 0, clip, posed: () => [0, 0, z, 0.01, 0, z, 0, 0.01, z] },
    { ...shared, name: "coat", order: 1, garment: true, posed: () => [-0.02, -0.02, 0, 0.05, -0.02, 0, -0.02, 0.05, 0] },
  ];
  const neighbours = { start: [0, 2, 4, 6], list: [1, 2, 0, 2, 0, 1] };
  return measure(info, {}, neighbours, 3, 8, deep);
}

it("preserves the generated and MetaHuman report formats", () => {
  const row = { inside: "body", around: "coat", count: 3, maxMm: 4, worst: [0, 0, 0.004] };
  expect(crossing(0.004, false)).toEqual([row]);
  expect(crossing(0.004, true)).toEqual([{ ...row, deep: 3 }]);
  expect(crossing(0.002, true)[0].deep).toBe(0);
});

it("respects the direction, reach, noise floor and per-vertex cut", () => {
  for (const z of [-0.004, 0.0004, 0.031]) expect(crossing(z, false)).toEqual([]);
  expect(crossing(0.004, false, { getX: (i) => i - 1 })[0].count).toBe(2);
});

it("uses the last colon as the sample separator", () => {
  expect(samplePoses("lib:walk:0.25,idle:0")).toEqual([["lib:walk", 0.25], ["idle", 0]]);
});
