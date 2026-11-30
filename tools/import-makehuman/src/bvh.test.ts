import { describe, expect, it } from "vitest";
import { mirrorBvh, parseBvh, poseFrame } from "./bvh";

const BVH = `HIERARCHY
ROOT Hips
{
  OFFSET 0 0 0
  CHANNELS 6 Xposition Yposition Zposition Zrotation Yrotation Xrotation
  JOINT LeftUpLeg
  {
    OFFSET 1 -1 0
    CHANNELS 3 Zrotation Yrotation Xrotation
    End Site
    {
      OFFSET 0 -4 0
    }
  }
  JOINT RightUpLeg
  {
    OFFSET -1 -1 0
    CHANNELS 3 Zrotation Yrotation Xrotation
    End Site
    {
      OFFSET 0 -4 0
    }
  }
}
MOTION
Frames: 1
Frame Time: 0.033333
2 5 3 10 20 30 15 25 35 -5 -6 -7
`;

describe("mirrorBvh", () => {
  it("swaps left and right and reflects the pose across x = 0", () => {
    const bvh = parseBvh(BVH), m = mirrorBvh(bvh);
    expect(Array.from(m.values)).toEqual([-2, 5, 3, -10, -20, 30, 5, 6, -7, -15, -25, 35]);
    const a = poseFrame(bvh, 0), b = poseFrame(m, 0);
    // Every joint lands where its other-side twin was, with x reflected.
    for (const [i, j] of [[0, 0], [1, 2], [2, 1]]) {
      expect(b.pos[i][0]).toBeCloseTo(-a.pos[j][0], 4);
      expect(b.pos[i][1]).toBeCloseTo(a.pos[j][1], 4);
      expect(b.pos[i][2]).toBeCloseTo(a.pos[j][2], 4);
    }
    expect(Array.from(mirrorBvh(m).values)).toEqual(Array.from(bvh.values));
  });
});
