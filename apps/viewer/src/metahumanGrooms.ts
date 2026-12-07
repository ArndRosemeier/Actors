// Groom choices of the MetaHuman creator, shared with the export scripts (scripts/mh-peoples.mjs).
import type { MetaHumanHairKind } from "@actors/three";

/** Grooms for random characters (MetaHuman Creator's library names). */
export const FLATTERING = {
  hairWomen: ["Hair_L_AfroCurly", "Hair_L_Straight", "Hair_L_StraightBangs", "Hair_M_BobBangs", "Hair_M_BobCurly", "Hair_M_BobSlick", "Hair_M_BobStraight", "Hair_M_Layered", "Hair_M_SideSweptFringe", "Hair_M_TwistedBraids", "Hair_S_BobLayered", "Hair_S_LowPonytail", "Hair_S_Pixie", "Hair_S_PulledBack", "Hair_S_Updo", "Hair_S_UpdoBraids", "Hair_S_UpdoBuns", "Hair_S_SweptUp", "Hair_S_Coil"],
  hairMen: ["Hair_S_AfroFade", "Hair_S_BrushCut", "Hair_S_Casual", "Hair_S_Clean", "Hair_S_CurlyFade", "Hair_S_Messy", "Hair_S_SideSweptFringe", "Hair_S_SlickBack", "Hair_S_Cornrows", "Hair_S_Coil", "Hair_M_Layered", "Hair_M_SideSweptFringe"],
  browsWomen: ["Eyebrows_M_Fine", "Eyebrows_M_Natural", "Eyebrows_M_SlightArch", "Eyebrows_M_Shaded", "Eyebrows_S_Shaded", "Eyebrows_M_Swept", "Eyebrows_M_Full"],
  browsMen: ["Eyebrows_M_Dense", "Eyebrows_M_Full", "Eyebrows_M_Natural", "Eyebrows_M_Thick", "Eyebrows_M_FlatThick", "Eyebrows_M_Shaded", "Eyebrows_M_Wide"],
  beards: ["Beard_S_Full", "Beard_L_Full", "Beard_S_Curly", "Beard_M_Curly", "Goatee_L_Wavy"],
  mustaches: ["Mustache_S_Full", "Mustache_L_Full"],
};

/** The races' hair styles (@actors/human races) in MetaHuman Creator's groom library; none = bald. */
export const RACE_GROOMS: Record<string, string[]> = {
  short: ["Hair_S_Casual", "Hair_S_Clean", "Hair_S_SideSweptFringe"],
  crop: ["Hair_S_BrushCut", "Hair_S_Clean"],
  tousled: ["Hair_S_Messy", "Hair_M_BobMessy"],
  buzz: ["Hair_S_BrushCut", "Hair_S_AfroFade"],
  slick: ["Hair_S_SlickBack"],
  shoulder: ["Hair_M_BobStraight", "Hair_M_Layered", "Hair_M_BobSlick"],
  long: ["Hair_L_Straight", "Hair_L_StraightBangs"],
  ponytail: ["Hair_S_LowPonytail"],
  undercut: ["Hair_M_FauxMohawk"],
  braids: ["Hair_M_TwistedBraids", "Hair_S_Cornrows", "Hair_S_UpdoBraids"],
  braid: ["Hair_S_UpdoBraids", "Hair_M_TwistedBraids"],
  topknot: ["Hair_S_UpdoBuns", "Hair_S_Updo"],
  bun: ["Hair_S_Updo", "Hair_S_UpdoBuns"],
  dreadlocks: ["Hair_M_TwistedBraids"],
  mohawk: ["Hair_M_Mohawk"],
  tonsure: ["Hair_S_HairLoss"],
  wild: ["Hair_L_MessyClumps", "Hair_S_Messy"],
  // leaves and crest: generated parts (buildParts), no groom
};
export const RACE_BEARDS: Record<string, [MetaHumanHairKind, string[]]> = {
  stubble: ["beard", ["Beard_S_Uneven"]],
  short: ["beard", ["Beard_S_Full", "Beard_S_Curly"]],
  full: ["beard", ["Beard_M_Curly", "Beard_S_Full"]],
  long: ["beard", ["Beard_L_Full"]],
  braided: ["beard", ["Beard_L_Full"]],
  forked: ["beard", ["Beard_L_Messy"]],
  goatee: ["beard", ["Goatee_M_Pointed", "Goatee_L_Wavy"]],
  mustache: ["mustache", ["Mustache_L_Full", "Mustache_S_Full"]],
  mutton: ["beard", ["Beard_M_MuttonChops"]],
  chinstrap: ["beard", ["Goatee_S_ChinStrap"]],
};
export const RACE_BROWS: Record<string, string[]> = {
  normal: ["Eyebrows_M_Natural", "Eyebrows_M_Full"],
  thin: ["Eyebrows_M_Thin", "Eyebrows_M_Fine"],
  thick: ["Eyebrows_M_Thick", "Eyebrows_M_FlatThick"],
  arched: ["Eyebrows_M_SlightArch", "Eyebrows_M_Swept"],
  bushy: ["Eyebrows_M_Dense", "Eyebrows_M_Unruly"],
  unibrow: ["Eyebrows_M_Dense"],
};
