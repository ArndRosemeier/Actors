import { describe, expect, it } from "vitest";
import { quatAxisAngle } from "@actors/core";
import type { Gltf } from "./gltf";
import { importRigClip, mixamoBone } from "./rigclip";

describe("Mixamo bone names", () => {
  it("maps the mixamorig rig onto the game_engine names", () => {
    expect(mixamoBone("mixamorig:Hips")).toBe("pelvis");
    expect(mixamoBone("mixamorig:Spine2")).toBe("spine_03");
    expect(mixamoBone("mixamorig1:LeftForeArm")).toBe("lowerarm_l");
    expect(mixamoBone("mixamorig:RightUpLeg")).toBe("thigh_r");
    expect(mixamoBone("mixamorig:RightToeBase")).toBe("ball_r");
    expect(mixamoBone("mixamorig:LeftHandIndex2")).toBe("index_02_l");
    expect(mixamoBone("mixamorig:LeftHandIndex4")).toBeUndefined();
    expect(mixamoBone("mixamorig:HeadTop_End")).toBeUndefined();
  });
});

describe("rig clip import", () => {
  // A T-posed rig without a skin (Mixamo's "without skin" downloads): hips, a left arm along +X, a left leg and
  // foot. The node defaults are the rest pose; the arm is lowered by 90 degrees over the clip and the hips move.
  const down = quatAxisAngle([0, 0, 1], -Math.PI / 2);
  const g: Gltf = {
    nodes: [
      { name: "RootNode", children: [1], translation: [0, 0, 0], rotation: [0, 0, 0, 1] },
      { name: "mixamorig:Hips", children: [2, 4], translation: [0, 1, 0], rotation: [0, 0, 0, 1] },
      { name: "mixamorig:LeftArm", children: [3], translation: [0.2, 0.4, 0], rotation: [0, 0, 0, 1] },
      { name: "mixamorig:LeftForeArm", children: [], translation: [0.3, 0, 0], rotation: [0, 0, 0, 1] },
      { name: "mixamorig:LeftUpLeg", children: [5], translation: [0.1, 0, 0], rotation: [0, 0, 0, 1] },
      { name: "mixamorig:LeftFoot", children: [], translation: [0, -0.9, 0], rotation: [0, 0, 0, 1] },
    ],
    parents: new Int32Array([-1, 0, 1, 2, 1, 4]),
    joints: [],
    animations: [
      {
        name: "mixamo.com",
        duration: 1,
        channels: [
          { node: 2, path: "rotation", times: new Float32Array([0, 1]), values: new Float32Array([0, 0, 0, 1, ...down]), interpolation: "LINEAR" },
          { node: 1, path: "translation", times: new Float32Array([0, 1]), values: new Float32Array([0, 1, 0, 0, 1, 0.9]), interpolation: "LINEAR" },
        ],
      },
    ],
  };

  it("anchors rotations to the rest pose, measures rest directions towards the child and root motion in hip heights", () => {
    const { def, data } = importRigClip({ name: "lower arm", loop: false }, g, "test");
    expect(def.bones).toEqual(["pelvis", "upperarm_l", "lowerarm_l", "thigh_l", "foot_l"]);
    // The upper arm points at the forearm: +X.
    expect(def.refDirs.slice(3, 6).map((v) => +v.toFixed(5))).toEqual([1, 0, 0]);
    const stride = def.bones.length * 4 + 3;
    // First frame = rest: identity.
    expect(data[4 + 3]).toBeCloseTo(1, 5);
    // Last frame: the arm turned by -90 degrees about Z.
    const last = (def.frameCount - 1) * stride;
    expect(data[last + 4 + 2]).toBeCloseTo(down[2], 4);
    expect(data[last + 4 + 3]).toBeCloseTo(down[3], 4);
    // Hip height 0.9 (hips at 1, the foot at 0.1): 0.9 m forward = 1 hip height.
    expect(data[last + def.bones.length * 4 + 2]).toBeCloseTo(1, 4);
  });
});
