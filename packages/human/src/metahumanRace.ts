/**
 * The fantasy races (races.ts) on a MetaHuman (@actors/three MetaHuman.setRace): the same race data, turned into
 * what MetaHuman can take: per-joint proportions on MetaHuman's (Unreal) joint names, the head's scale, pointed ears,
 * offsets on MetaHuman's simple face sliders and an overall scale; and random looks per race (skin, hair, eyes,
 * build) for its character creator. Renderer-free: plain data in and out.
 *
 * Adult-only, like the MakeHuman races: no youth here.
 */
import { BONE_GROUPS, type BoneGroup, type FaceFeatures, MAX_HEAD_SCALE, RACES, RACE_STYLES, type RGB, type RaceId, type RaceStyle, type Weighted, type PupilShape, type SkinPattern } from "./races";
import { type RaceSettings, raceScale, sanitizeRace } from "./raceshape";
import type { PartsConfig } from "./parts";

/** Same shape as @actors/three MetaHumanRace (this package does not depend on three). */
export interface MetaHumanRaceShape {
  name: string;
  /** Height in metres (the race's heightM range at `size`, 7% less for women). */
  height: number;
  bones: Record<string, { len: number; girth: number }>;
  scale: number;
  ear?: { amount: number; direction: [number, number, number] };
  face: Record<string, number>;
  regions: Record<string, MetaHumanRaceRegion>;
}

/** MetaHuman's main joints that race bone groups can name (helpers follow them on the MetaHuman side). */
export const METAHUMAN_MAIN_JOINTS: string[] = [
  "pelvis", "spine_01", "spine_02", "spine_03", "spine_04", "spine_05", "neck_01", "neck_02", "head",
  ...["l", "r"].flatMap((s) => [
    `clavicle_${s}`, `upperarm_${s}`, `lowerarm_${s}`, `hand_${s}`, `thigh_${s}`, `calf_${s}`, `foot_${s}`, `ball_${s}`,
    ...["thumb", "index", "middle", "ring", "pinky"].flatMap((f) => [`${f}_01_${s}`, `${f}_02_${s}`, `${f}_03_${s}`]),
  ]),
];

/**
 * Race face features (-1..1) on MetaHuman's simple face sliders (MetaHumanSet.simpleSliders, -1..1 = real faces):
 * [slider, gain]. Races go a little past real faces, so the gains are above 1.
 */
const FACE_SLIDERS: Partial<Record<keyof FaceFeatures, [string, number][]>> = {
  jaw: [["jaw.width", 1.3]],
  chin: [["chin.forward", 1.0], ["chin.length", 0.6]],
  cheekbones: [["cheekbones", 1.4]],
  noseSize: [["nose.length", 1.4]],
  noseWidth: [["nose.width", 1.4]],
  noseBridge: [["nose.bridge", 1.3]],
  browRidge: [["brows.ridge", 1.4]],
  eyeSize: [["eyes.size", 1.2]],
  eyeSpacing: [["eyes.spacing", 1.2]],
  mouthWidth: [["mouth.width", 1.2]],
  lipFullness: [["lips.fullness", 1.2]],
  earSize: [["ears.size", 1.3]],
  headRound: [["face.width", 0.6], ["face.length", -0.6]],
};

/**
 * What the MakeHuman races get from their extra targets (races.ts `targets`: an elf's oval head and lifted eye
 * corners, an umbral's hollow cheeks...), in MetaHuman's simple sliders.
 */
const FACE_EXTRA: Partial<Record<RaceId, Record<string, number>>> = {
  elf: { "face.length": 0.35, "face.width": -0.25, "eyes.tilt": 0.6, "brows.height": 0.2 },
  dwarf: { "face.width": 0.35, cheeks: 0.35, "face.length": -0.15 },
  orc: { "chin.forward": 0.6, "face.width": 0.3, "eyes.size": -0.35, "forehead.height": -0.3, "mouth.width": 0.5, "nose.width": 0.4, "brows.ridge": 0.6 },
  // adults: no child's big eyes (the race's eyeSize is cancelled), a grown nose and jaw
  halfling: { cheeks: 0.3, "face.width": 0.2, "face.length": 0.2, "eyes.size": -0.55, "nose.length": 0.45, "jaw.width": 0.3, "chin.length": 0.2 },
  goblin: { "face.width": -0.2, "chin.length": 0.4, "jaw.width": -0.4, "eyes.spacing": 0.3, "forehead.height": 0.4 },
  sylvan: { "face.length": 0.3, "face.width": -0.15, "eyes.tilt": 0.4 },
  drakeborn: { "mouth.width": 0.35, "nose.width": 0.2 },
  umbral: { cheeks: -0.8, "face.length": 0.3, "eyes.tilt": 0.35 },
  giantkin: { "face.width": 0.25, "chin.forward": 0.2 },
};

/**
 * Head scale on MetaHumans where it differs from the MakeHuman races': a halfling's bigger head read as a child's on
 * MetaHuman's adult face (with its rounder face), so it keeps the human size.
 */
const MH_HEAD: Partial<Record<RaceId, number>> = { halfling: 1.0 };

type V3 = [number, number, number];
/** A face region's change past real faces (@actors/three RaceRegion): x outward, y up, z forward. */
export interface MetaHumanRaceRegion {
  scale?: V3;
  pivot?: V3;
  move?: V3;
}

/**
 * What MetaHuman's face sliders cannot reach (they make human faces): a goblin's long nose and pointed chin, an orc's
 * jaw and brow, a dwarf's broad nose. Tuned by eye against the race references (calibration races/reference).
 */
const REGIONS: Partial<Record<RaceId, Record<string, MetaHumanRaceRegion>>> = {
  elf: { cheekbones: { move: [0.001, 0.002, 0.001] }, chin: { scale: [0.88, 1.05, 1] } },
  dwarf: { nose: { scale: [1.3, 1.15, 1.25], pivot: [0, 0, -1] }, brows: { scale: [1.03, 1, 1.04], pivot: [0, 0, -1], move: [0, 0, 0.002] }, jaw: { scale: [1.1, 1, 1.05], pivot: [0, 1, -1] } },
  orc: {
    jaw: { scale: [1.3, 1.05, 1.2], pivot: [0, 1, -1] },
    chin: { scale: [1.35, 1, 1.25], move: [0, 0, 0.006] },
    mouth: { scale: [1.3, 1, 1.15], move: [0, 0, 0.008] },
    brows: { scale: [1.1, 1, 1.15], pivot: [0, 0, -1], move: [0, -0.002, 0.007] },
    nose: { scale: [1.5, 0.85, 0.9], pivot: [0, 0, -1] },
  },
  halfling: { cheeks: { scale: [1.12, 1, 1.12] }, nose: { scale: [1, 0.9, 0.9], pivot: [0, 0, -1] } },
  goblin: {
    nose: { scale: [1.1, 1.35, 2.0], pivot: [0, 0.4, -1], move: [0, -0.004, 0.006] },
    chin: { scale: [0.7, 1.2, 1.2], move: [0, -0.002, 0.003] },
    ears: { scale: [1, 1.5, 1.5], pivot: [-1, 0, 0] },
  },
  sylvan: { cheekbones: { move: [0.001, 0.002, 0.001] } },
  drakeborn: { ears: { scale: [0.55, 0.6, 0.6], pivot: [-1, 0, 0] }, brows: { scale: [1, 1, 1.05], pivot: [0, 0, -1], move: [0, 0, 0.003] } },
  umbral: { cheekbones: { scale: [1.1, 1, 1.15], move: [0.003, 0.003, 0.002] }, cheeks: { move: [-0.004, 0, -0.003] } },
  giantkin: {
    brows: { scale: [1.05, 1.05, 1.08], pivot: [0, 0, -1], move: [0, 0, 0.004] },
    jaw: { scale: [1.15, 1, 1.1], pivot: [0, 1, -1] },
    nose: { scale: [1.2, 1.05, 1.15], pivot: [0, 0, -1] },
  },
};

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/**
 * A race (or a blend of two) as a MetaHuman shape: proportions, head, ears, face offsets and its height: the race's
 * height range (RACES heightM, the world bible's) at `size`, 7% shorter for a woman.
 */
export function metaHumanRace(r: Partial<RaceSettings>, woman = false): MetaHumanRaceShape {
  const s = sanitizeRace({ ...r, youth: 0 });
  const A = RACE_STYLES[s.race], B = s.race2 ? RACE_STYLES[s.race2] : A, mix = s.race2 ? s.mix : 0;
  // bones: each group's len/girth onto the joints it names (as raceShapeOptions does on the game rig)
  const bones: Record<string, { len: number; girth: number }> = {};
  for (const g of new Set([...Object.keys(A.bones), ...Object.keys(B.bones)] as BoneGroup[])) {
    const sa = A.bones[g] ?? {}, sb = B.bones[g] ?? {};
    const len = lerp(sa.len ?? 1, sb.len ?? 1, mix), girth = lerp(sa.girth ?? 1, sb.girth ?? 1, mix);
    for (const name of METAHUMAN_MAIN_JOINTS) {
      if (!BONE_GROUPS[g].test(name)) continue;
      const b = (bones[name] ??= { len: 1, girth: 1 });
      b.len *= len;
      b.girth *= girth;
    }
  }
  const headOf = (id: RaceId) => MH_HEAD[id] ?? RACE_STYLES[id].headScale;
  const head = Math.min(MAX_HEAD_SCALE, lerp(headOf(s.race), headOf(s.race2 ?? s.race), mix));
  if (Math.abs(head - 1) > 1e-4) {
    const b = (bones.head ??= { len: 1, girth: 1 });
    b.len *= head;
    b.girth *= head;
  }
  // ears: tip x ear point (plus a boost for very pointed ears), up and back .. out to the side
  const earPoint = lerp(A.face.earPoint ?? 0, B.face.earPoint ?? 0, mix);
  const tip = Math.max(0, lerp(A.earTip, B.earTip, mix)) * clamp(earPoint, 0, 1.3) + Math.max(0, earPoint - 0.6) * 0.8;
  const side = lerp(A.earSideways, B.earSideways, mix);
  const ear = tip > 0.01 ? { amount: 0.05 * tip, direction: [0.25 + 0.75 * side, 1 - 0.75 * side, -(0.55 - 0.35 * side)] as [number, number, number] } : undefined;
  // face: the race's features and extras on the simple sliders
  const face: Record<string, number> = {};
  const add = (k: string, v: number) => {
    if (Math.abs(v) > 1e-4) face[k] = (face[k] ?? 0) + v;
  };
  for (const [style, w] of [[A, 1 - mix], [B, mix]] as [RaceStyle, number][]) {
    if (!w) continue;
    for (const [k, v] of Object.entries(style.face) as [keyof FaceFeatures, number][]) for (const [slider, gain] of FACE_SLIDERS[k] ?? []) add(slider, v * gain * w);
  }
  for (const [id, w] of [[s.race, 1 - mix], [s.race2, mix]] as [RaceId | null, number][]) {
    if (!id || !w) continue;
    for (const [k, v] of Object.entries(FACE_EXTRA[id] ?? {})) add(k, v * w);
  }
  // regions: blended toward unchanged by the mix
  const regions: Record<string, MetaHumanRaceRegion> = {};
  for (const [id, w] of [[s.race, 1 - mix], [s.race2, mix]] as [RaceId | null, number][]) {
    if (!id || !w) continue;
    for (const [g, r] of Object.entries(REGIONS[id] ?? {})) {
      const o = (regions[g] ??= { scale: [1, 1, 1], pivot: [0, 0, 0], move: [0, 0, 0] });
      for (let k = 0; k < 3; k++) {
        o.scale![k] *= 1 + ((r.scale?.[k] ?? 1) - 1) * w;
        o.pivot![k] += (r.pivot?.[k] ?? 0) * w;
        o.move![k] += (r.move?.[k] ?? 0) * w;
      }
    }
  }
  const name = s.race2 ? `${RACES[s.race].name}-${RACES[s.race2].name}` : RACES[s.race].name;
  const range = (id: RaceId) => RACES[id].heightM;
  const ha = range(s.race), hb = range(s.race2 ?? s.race);
  const height = lerp(lerp(ha[0], ha[1], s.size), lerp(hb[0], hb[1], s.size), mix) * (woman ? 0.93 : 1);
  return { name, height, bones, scale: raceScale(s), ...(ear ? { ear } : {}), face, regions };
}

/** Races whose skin is human skin (MetaHuman's tone grid); the others get a tint. */
const HUMAN_SKINNED: RaceId[] = ["human", "elf", "dwarf", "halfling"];

/** A random look of a race for MetaHuman's creator: build, skin, hair, eyes (the RACE_STYLES distributions). */
export interface MetaHumanRaceLook {
  woman: boolean;
  /** MetaHuman body controls (Height in cm before the race's scale, Fat and Muscularity -2..2, Masculine/Feminine). */
  body: Record<string, number>;
  /** Skin: a tone of the tone grid (human skins) or a tint (sRGB), and the people's skin pattern (scales, bark...). */
  skin: { tone: number; undertone: number; tint: string | null; pattern: { kind: SkinPattern; strength: number; colour: string; glow: number; seed: number } | null };
  /** Hair colour (sRGB) for scalp, brows and beard; greyed share 0..1. */
  hair: string;
  grey: number;
  beard: boolean;
  eyes: { colour: string; glow: number; pupil: PupilShape };
  /** Hair style names of the race (races.ts), for picking a groom. */
  hairStyle: string;
  beardStyle: string;
  browStyle: string;
  /**
   * Horns, tusks, a tail, leaf hair or a crest for `buildParts` (MetaHuman.setParts); beards are MetaHuman grooms,
   * so `beard` is "none". null = the people has none.
   */
  parts: PartsConfig | null;
}

const hexRgb = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as RGB;
const hex = (c: RGB) => "#" + c.map((x) => Math.round(clamp(x, 0, 1) * 255).toString(16).padStart(2, "0")).join("");

function pick<T>(w: Weighted<T>, random: () => number): T {
  const total = w.reduce((s, [, x]) => s + x, 0);
  let t = random() * total;
  for (const [v, x] of w) if ((t -= x) <= 0) return v;
  return w[w.length - 1][0];
}

/** Jitter of a palette colour (each channel ±amount, as the MakeHuman creator does). */
function jitter(c: RGB, amount: number, random: () => number): RGB {
  const k = 1 + (random() - 0.5) * 2 * amount;
  return c.map((x) => clamp(x * k + (random() - 0.5) * amount * 0.3, 0, 1)) as RGB;
}

/**
 * A random look of a race (and an optional second race, by `mix` each trait from one parent, as the bible says
 * crossbloods inherit). `woman` undefined = either.
 */
export function randomMetaHumanRaceLook(r: Partial<RaceSettings>, random: () => number = Math.random, woman?: boolean): MetaHumanRaceLook {
  const s = sanitizeRace({ ...r, youth: 0 });
  const from = (): RaceId => (s.race2 && random() < s.mix ? s.race2 : s.race);
  const style = (id: RaceId) => RACE_STYLES[id];
  const isWoman = woman ?? random() < 0.5;
  const masc = (isWoman ? 1 : -1) * (0.6 + random() * 0.9);
  // build: the race's height/weight/muscle ranges (0..1, MakeHuman's) on MetaHuman's controls; women ~7% shorter
  const bodyStyle = style(from());
  const u = (range: [number, number]) => lerp(range[0], range[1], random());
  const height = (150 + u(bodyStyle.height) * 46) * (isWoman ? 0.94 : 1);
  const body: Record<string, number> = {
    "Masculine/Feminine": masc,
    Height: height,
    Inseam: height * (0.455 + random() * 0.03),
    Fat: -1.2 + u(bodyStyle.weight) * 2.2,
    Muscularity: -1 + u(bodyStyle.muscle) * 2.4 - (isWoman ? 0.4 : 0),
  };
  // skin
  const skinRace = from();
  const skinColour = jitter(pick(style(skinRace).skin, random), 0.06, random);
  // (the palettes are the MakeHuman shader's; real skin reflects less: pale tints are held at 70% luminance)
  const lum = 0.2126 * skinColour[0] + 0.7152 * skinColour[1] + 0.0722 * skinColour[2];
  const natural = HUMAN_SKINNED.includes(skinRace) && skinColour[0] >= skinColour[1] && skinColour[1] >= skinColour[2];
  const skin = natural
    ? // palette luminance 0.83 .. 0.19 = MetaHuman's lightest .. darkest tone
      { tone: clamp(0.05 + ((0.83 - lum) / 0.64) * 0.9, 0, 1), undertone: clamp(0.2 + random() * 0.6 + (skinColour[0] - skinColour[1] - 0.15) * 2, 0, 1), tint: null }
    : { tone: 0.2, undertone: 0.5, tint: hex(skinColour.map((c) => c * Math.min(1, 0.7 / Math.max(lum, 1e-3))) as RGB) };
  const skinTint = skin.tint ? hexRgb(skin.tint) : skinColour;
  // hair
  const hairRace = from();
  const hs = style(hairRace);
  const hair = hex(jitter(pick(hs.hair, random), 0.05, random));
  const grey = hs.greying * random() * random() * 0.3;
  const [beardMan, beardWoman] = hs.beardChance;
  const beard = random() < (isWoman ? beardWoman : beardMan);
  // eyes
  const es = style(from());
  const glow = u(es.eyeGlow);
  // skin pattern, drawn last so the looks above stay as they were; its colour a shade of the skin or the race's palette
  const ps = style(from());
  const kind = pick(ps.pattern, random);
  const accent: RGB =
    ps.accent === "darker" ? (skinTint.map((c) => c * 0.55) as RGB) : ps.accent === "lighter" ? (skinTint.map((c) => c + (1 - c) * 0.4) as RGB) : jitter(pick(ps.accent, random), 0.04, random);
  const pattern =
    kind === "none"
      ? null
      : { kind, strength: u(ps.patternStrength), colour: hex(accent), glow: kind === "veins" ? 0.6 + glow * 0.6 : kind === "crystals" ? 0.4 : 0, seed: Math.floor(random() * 1000) };
  // add-ons: horns, tusks, a tail; leaf hair and crests are hair styles of their peoples
  const hornSide = style(from()), tuskSide = style(from()), tailSide = style(from());
  const horns = pick(hornSide.horns, random);
  const tusks = random() < tuskSide.tuskChance ? u(tuskSide.tusks) : 0;
  const tail = pick(tailSide.tail, random);
  const hairStyle = pick(isWoman ? hs.hairStylesFemale : hs.hairStylesMale, random);
  const parts: PartsConfig = {
    seed: random(),
    scale: raceScale(s),
    horns,
    hornSize: horns === "none" ? 0 : u(hornSide.hornSize),
    hornColor: horns === "none" ? [0.78, 0.74, 0.64] : pick(hornSide.hornColors, random),
    tusks,
    tail,
    tailLength: tail === "none" ? 0 : u(tailSide.tailLength),
    beard: "none",
    hair: hairStyle === "leaves" ? "leaves" : hairStyle === "crest" ? "crest" : "none",
  };
  const anyPart = horns !== "none" || tusks > 0.05 || tail !== "none" || parts.hair !== "none";
  return {
    woman: isWoman,
    body,
    skin: { ...skin, pattern },
    parts: anyPart ? parts : null,
    hair,
    grey,
    beard,
    eyes: { colour: hex(jitter(pick(es.eyes, random), 0.05, random)), glow, pupil: pick(es.pupil, random) },
    hairStyle,
    beardStyle: pick(hs.beardStyles, random),
    browStyle: pick(hs.browStyles, random),
  };
}
