import { expect, it } from "vitest";
import { coatChannels, tailPosition } from "./bodymesh";
import type { Rig } from "./rig";

it("keeps all six coat channels independent, including unused channels", () => {
  const coat = coatChannels(2);
  coat.coatE[7] = 1;
  expect(Object.values(coat).map((buffer) => buffer[7])).toEqual([0, 0, 0, 0, 1, 0]);
});

it("blends chain position with the species-specific influence threshold", () => {
  const rig: Rig = {
    bones: [
      { name: "root", parent: -1, node: 0, roll: 0, head: [0, 0, 0], tail: [0, 1, 0] },
      { name: "tip", parent: 0, node: 1, roll: 0, head: [0, 1, 0], tail: [0, 2, 0] },
    ],
    index: new Map(),
  };
  const weights = new Float32Array([0.5, 0.5, 0, 0.25]);
  expect(tailPosition([0, 1.5, 0], rig, [0, 1], weights, 0)).toBe(0.625);
  expect(tailPosition([0, 1.5, 0], rig, [0, 1], weights, 2)).toBe(0);
  expect(tailPosition([0, 1.5, 0], rig, [0, 1], weights, 2, 0.2)).toBe(0.75);
});
