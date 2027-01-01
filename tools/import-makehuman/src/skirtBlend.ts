import type { ProxyDef } from "@actors/core";

/** Skirt skinning: hung between the legs (averaged thigh weights), so a stride doesn't split or pierce the cloth. */
export const SKIRT_BLEND: NonNullable<ProxyDef["legBlend"]> = {
  remap: { calf_l: "thigh_l", calf_r: "thigh_r", foot_l: "thigh_l", foot_r: "thigh_r", ball_l: "thigh_l", ball_r: "thigh_r" },
  pairs: [["thigh_l", "thigh_r"]],
  hip: "pelvis",
  hipShare: 0.35,
};
