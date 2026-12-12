import { expect, it } from "vitest";
import * as THREE from "three";
import { fitLeg, poseLeg } from "./legFit";

const leg = new THREE.Line3(new THREE.Vector3(), new THREE.Vector3(0, -1, 0));

it("fits the dressed segment once, excluding the opposite leg, end caps and outliers", () => {
  const pos: number[] = [], indices: number[] = [], weights: number[] = [];
  function points(count: number, x: number, y = -0.5, joint = 2) {
    for (let i = 0; i < count; i++) {
      pos.push(x, y, 0);
      indices.push(0, joint, 0, 0);
      weights.push(0.1, 0.9, 0, 0);
    }
  }
  points(18, 0.103);
  points(2, 0.119);
  points(20, 0.14, -0.99);
  points(20, 0.14, -0.5, 3);
  points(20, 0.3);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(indices, 4));
  geometry.setAttribute("skinWeight", new THREE.Float32BufferAttribute(weights, 4));
  const fit = fitLeg(leg, 0.1, [{ geometry, joint: 2 }]);
  expect(fit.standing).toBeCloseTo(0.102, 5);
  expect(fit.raised).toBeCloseTo(0.1 + 0.02 / 3, 5);
  expect(fitLeg(leg, 0.1, [{ geometry, joint: -1 }])).toEqual({ skin: 0.1, standing: 0.1, raised: 0.1 });
  expect(fitLeg(leg, 0.16, [{ geometry, joint: 2 }])).toEqual({ skin: 0.16, standing: 0.16, raised: 0.16 });
});

it("blends thigh clearance with the current joint axis and leaves the shin alone", () => {
  const fit = { skin: 0.1, standing: 0.1, raised: 0.12 };
  const posed = (y: number, thigh = true) => {
    const a = new THREE.Vector3(), b = new THREE.Vector3(Math.sqrt(1-y*y), y, 0);
    const r = poseLeg(a, b, thigh, fit);
    return [r, a.length()];
  };
  expect(posed(-1)).toEqual([0.1, 0.3]);
  expect(posed(0)[0]).toBeCloseTo(0.12);
  expect(posed(0)[1]).toBeCloseTo(0.082, 5);
  expect(posed(-0.45)[0]).toBeCloseTo(0.11);
  expect(posed(0, false)).toEqual([0.1, 0]);
});
