/**
 * Node-material twins of ../materials.ts for three's WebGPURenderer (WebGPU and
 * its WebGL 2 fallback): skin, eyes, hair, lashes, garments, wet parts and the
 * generated add-ons, all with dual-quaternion skinning, plus the hem cut and
 * leg colliders. Same looks, same uniforms (ThreeActor writes them), same
 * `userData` contract (`hair`, `tint`, `meanColor`, `alphaShadow`).
 *
 * Every material of a kind uses one node graph, built once (three keys a
 * shader by its nodes, so a graph per material would be a shader per
 * material): all actors share one shader per kind. Each material's own values
 * (an actor's skin, a garment's tint) are inputs the graph reads at each draw
 * (`input`, `inputTexture`, `feed`).
 */
import * as THREE from "three";
import { MeshLambertNodeMaterial, MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from "three/webgpu";
import {
  BRDF_Lambert,
  Fn,
  If,
  TBNViewMatrix,
  attribute,
  abs,
  clamp,
  cos,
  diffuseContribution,
  dot,
  positionViewDirection,
  dFdy,
  dFdx,
  exp,
  faceDirection,
  float,
  fract,
  materialColor,
  max,
  mix,
  normalView,
  normalViewGeometry,
  normalize,
  positionGeometry,
  positionLocal,
  positionView,
  pow,
  property,
  select,
  sin,
  smoothstep,
  sqrt,
  texture,
  uniform,
  uv,
  varying,
  vec2,
  vec3,
  vec4,
} from "./tsl";
import type { MeshData, PartMesh } from "@actors/core";
import type { ActorMaterialKit, ThreeActor } from "../index";
import { MAX_COLLIDERS, clothTent, type ColliderUniforms } from "../colliders";
import { garmentLayer } from "../layers";
import { WRINKLE_SLOPE, createSkinUniforms, dressSurface, glassSettings, type ClothTintUniforms, type SkinUniforms } from "../materials";
import { METAL_FABRICS, fabricNormalMap, lashAlphaMap, poreNormalMap } from "../procedural";
import { type ScreenTexturePool, useScreenMaterial } from "../screens";
import { beardTexture, leafTexture, robotMaterialParams } from "../parts";
import { useNodeDqs } from "./dqs";
import { bumpNormal, noise3 } from "./noise";
import { eyeColor, skinPattern, ss, stubble } from "./patterns";
import type { N } from "./types";
import { srgb } from "../color";

export const white = (() => {
  const t = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  t.needsUpdate = true;
  return t;
})();
const black = (() => {
  const t = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  t.needsUpdate = true;
  return t;
})();

/** A material's own values for its kind's shared graph, by input name (read at each draw). */
type Inputs = Record<string, () => unknown>;

/** Gives `mat` its values for the shared graph's inputs (see `input`). Returns `mat`. */
export function feed<T extends THREE.Material>(mat: T, inputs: Inputs): T {
  mat.userData.actorInputs = { ...(mat.userData.actorInputs as Inputs | undefined), ...inputs };
  return mat;
}

function read(frame: { material?: THREE.Material | null }, name: string): unknown {
  return (frame.material?.userData.actorInputs as Inputs | undefined)?.[name]?.();
}

/**
 * A uniform of a shared graph: at each draw it takes the drawn material's value
 * `name` (`feed`). `initial` gives its type. (Another pass's own material, a
 * shadow's, has none: the uniform keeps its last value, which that pass does not use.)
 */
export function input(name: string, initial: unknown): N {
  return uniform(initial as never).onObjectUpdate((frame: { material?: THREE.Material | null }) => read(frame, name));
}

/** A texture of a shared graph, sampled at `at` (default uv) and mip `level` (default auto): the drawn material's texture `name`, else `fallback`. */
export function inputTexture(name: string, fallback: THREE.Texture, at?: N, level?: N | number): N {
  const node = texture(fallback, at, level as N | undefined).onObjectUpdate((frame: { material?: THREE.Material | null }) => read(frame, name) ?? fallback);
  // three merges texture uniforms by their texture's uuid at build time, which would fold
  // inputs that start on the same fallback (the skin's four layers) into one slot.
  (node as unknown as { getUniformHash: () => string }).getUniformHash = () => `actorInput:${name}`;
  return node;
}

/** `make` once, on first use (graphs are built when the first material of a kind is). */
export function once<T>(make: () => T): () => T {
  let made: T | undefined;
  return () => (made ??= make());
}

/** Per-actor photographic skins and their weights (see blendSkins). */
interface SkinLayers {
  layers: THREE.Texture[];
  weights: THREE.Vector4;
}

function skinLayers(actor: ThreeActor): SkinLayers {
  const existing = actor.userData.nodeSkin as SkinLayers | undefined;
  if (existing) return existing;
  const layers: SkinLayers = { layers: [white, white, white, white], weights: new THREE.Vector4(1, 0, 0, 0) };
  actor.userData.nodeSkin = layers;
  return layers;
}

/** The skin's uniforms that are values (not textures), by name. */
const SKIN_VALUES = Object.keys(createSkinUniforms()).filter((k) => k !== "uMaskA" && k !== "uMaskB" && k !== "uMaskC" && k !== "uAlbedo") as (keyof SkinUniforms)[];

/** An actor's skin inputs for a skin material (see `skinGraph`). */
function skinInputs(actor: ThreeActor): Inputs {
  const s = actor.skin, l = skinLayers(actor);
  const inputs: Inputs = {
    "skin.maskA": () => s.uMaskA.value ?? black,
    "skin.maskB": () => s.uMaskB.value ?? black,
    "skin.maskC": () => s.uMaskC.value ?? black,
    "skin.weights": () => l.weights,
  };
  for (const k of SKIN_VALUES) inputs[`skin.${k}`] = () => s[k].value;
  for (let i = 0; i < 4; i++) inputs[`skin.layer${i}`] = () => l.layers[i];
  return inputs;
}

const skinHash = Fn(([p]: N[]) => fract(sin(dot(p, vec2(127.1, 311.7))).mul(43758.5453))).setLayout({ name: "skin_hash", type: "float", inputs: [{ name: "p", type: "vec2" }] });
const skinNoise = Fn(([p]: N[]) => {
  const i = p.floor().toVar();
  const f = fract(p).toVar();
  const u = f.mul(f).mul(f.mul(-2).add(3)).toVar();
  return mix(mix(skinHash(i), skinHash(i.add(vec2(1, 0))), u.x), mix(skinHash(i.add(vec2(0, 1))), skinHash(i.add(vec2(1, 1))), u.x), u.y);
}).setLayout({ name: "skin_noise", type: "float", inputs: [{ name: "p", type: "vec2" }] });

/** Genital region in local coordinates: s across the cleft, t along it (both -1..1). */
function genitalLocal(box: N, uvS: N): N {
  const c = box.xy.add(box.zw).mul(0.5);
  const h = max(box.zw.sub(box.xy).mul(0.5), vec2(1e-4)).toVar();
  const l = uvS.sub(c).div(h).toVar();
  return select(h.y.greaterThanEqual(h.x), l, l.yx);
}

/** Height field of the vulva: outer labia as two soft ridges, a deep central cleft. */
const vulvaHeight = Fn(([l]: N[]) => {
  const env = ss(1, 0.55, l.y.abs()).mul(ss(1.15, 0.7, l.x.abs()));
  const ridges = exp(pow(l.x.abs().sub(0.32).div(0.2), 2).negate());
  const cleft = exp(pow(l.x.div(0.07), 2).negate()).mul(ss(0.95, 0.5, l.y.add(0.08).abs()));
  return env.mul(ridges.mul(0.5).sub(cleft));
}).setLayout({ name: "vulva_height", type: "float", inputs: [{ name: "l", type: "vec2" }] });

/**
 * Bind-pose position in the pattern space (x, y + ground, -z), passed to the
 * fragment stage. Taken before morphs (the WebGL skin takes it after them):
 * only the face morphs move, by millimetres, so patterns barely notice.
 */
function bindVarying(u: Record<string, N>): N {
  return varying(vec3(positionGeometry.x, positionGeometry.y.add(u.uBind.x), positionGeometry.z.negate()), "v_actorBind");
}

/** Wrapped, per-channel diffuse: light bleeds further around the terminator in red (cheap subsurface scattering). */
function useWrappedDiffuse(mat: MeshPhysicalNodeMaterial, sss: N, thin?: N): void {
  const base = (mat.setupLightingModel as (builder: N) => N).bind(mat);
  mat.setupLightingModel = ((builder: N) => {
    const model = base(builder) as N;
    const direct = model.direct.bind(model);
    model.direct = (inputs: N, b: N) => {
      const { lightDirection, lightColor, reflectedLight } = inputs;
      const ndl = normalView.dot(lightDirection);
      const wrap = vec3(0.5, 0.22, 0.14).mul(sss);
      const wrapped = clamp(ndl.add(wrap).div(wrap.add(1)), 0, 1);
      const extra = wrapped.sub(ndl.clamp(0, 1)).mul(lightColor);
      reflectedLight.directDiffuse.addAssign(extra.mul(BRDF_Lambert({ diffuseColor: diffuseContribution })));
      // Thin skin lit from behind glows red where you look toward the light through it (see materials.ts).
      if (thin) {
        const back = clamp(dot(positionViewDirection, lightDirection.negate()), 0, 1);
        const glow = thin.mul(pow(back, 3)).mul(clamp(float(0.4).sub(ndl), 0, 1)).mul(vec3(1, 0.25, 0.12)).mul(lightColor);
        reflectedLight.directDiffuse.addAssign(glow.mul(BRDF_Lambert({ diffuseColor: diffuseContribution })));
      }
      direct(inputs, b);
    };
    return model;
  }) as never;
}

/**
 * The skin's shared graph (see createSkinMaterial): region tints, photo skins,
 * stubble, race pattern, pores. The colour pass computes the pattern once and
 * leaves its bump, roughness and glow in properties for the normal, roughness
 * and emissive slots (built after the colour).
 */
const skinGraph = once(() => {
  const u: Record<string, N> = {};
  const template = createSkinUniforms();
  for (const k of SKIN_VALUES) {
    const v = template[k].value as unknown;
    u[k] = input(`skin.${k}`, typeof v === "number" ? v : (v as THREE.Color | THREE.Vector4).clone());
  }
  const spHeight = property("float", "actor_sp_height");
  const spRough = property("float", "actor_sp_rough");
  const spEmit = property("vec3", "actor_sp_emit");
  const uvS = uv();
  const bind = bindVarying(u);
  const maskA = () => inputTexture("skin.maskA", black, uvS);
  const maskB = () => inputTexture("skin.maskB", black, uvS);
  const maskC = () => inputTexture("skin.maskC", black, uvS);
  const weights = input("skin.weights", new THREE.Vector4(1, 0, 0, 0));
  // Skin detail regions (see skinZones in materials.ts): x flush, y shadow under the eyes, z shine, w pores.
  const zones = property("vec4", "actor_skin_zones");
  const thin = property("float", "actor_skin_thin");
  const blob = (p: N, c: N, r: N) => float(1).sub(ss(0.35, 1, p.sub(c).div(r).length()));
  const skinZones = Fn(() => {
    const z = vec4(0, 0, 0, 0).toVar();
    If(u.uFace.w.greaterThan(0), () => {
      const f0 = bind.sub(u.uFace.xyz).div(u.uFace.w);
      const f = vec3(f0.x.abs(), f0.y, f0.z.negate()).toVar(); // vBind has +Z back
      const front = ss(-1.1, -0.5, f.z).toVar();
      const cheek = blob(f, vec3(0.95, -0.85, 0), vec3(0.65, 0.55, 3)).mul(front).toVar();
      const nose = blob(f, vec3(0, -0.8, 0.7), vec3(0.42, 0.42, 0.6)).toVar();
      const ear = blob(f, vec3(1.35, -0.35, -1.35), vec3(0.4, 0.75, 0.6));
      const chin = blob(f, vec3(0, -1.95, 0.3), vec3(0.45, 0.32, 1)).mul(front);
      const under = blob(f, vec3(0.5, -0.42, 0.2), vec3(0.42, 0.16, 1)).mul(front);
      const brow = blob(f, vec3(0, 1, 0.2), vec3(0.9, 0.6, 1.2)).mul(front);
      z.assign(vec4(max(max(cheek.mul(0.8), nose), max(ear.mul(0.9), chin.mul(0.5))), under, max(brow, nose), max(nose, cheek.mul(0.7))));
    });
    const b = vec3(bind.x.abs(), bind.y, bind.z).toVar();
    If(u.uKnee.w.greaterThan(0), () => {
      z.x.assign(max(z.x, max(blob(b, u.uKnee.xyz, u.uKnee.w), blob(b, u.uElbow.xyz, u.uElbow.w)).mul(0.6)));
    });
    If(u.uHand.w.greaterThan(0), () => {
      z.x.assign(max(z.x, blob(b, u.uHand.xyz, u.uHand.w).mul(0.5)));
    });
    return z;
  });
  const color = Fn(() => {
    const mA = maskA().toVar();
    const mB = maskB().toVar();
    const tone = u.uTone.mul(skinNoise(uvS.mul(60)).mul(0.08).add(skinNoise(uvS.mul(400)).mul(0.04)).add(0.95)).toVar();
    tone.assign(mix(tone, tone.mul(u.uLip), mA.r));
    tone.assign(mix(tone, tone.mul(u.uAreola), mA.g));
    tone.assign(mix(tone, mix(tone, vec3(0.95, 0.82, 0.78), 0.6), mA.b));
    tone.assign(mix(tone, tone.mul(vec3(0.93, 0.82, 0.82)), mA.a.mul(0.6)));
    tone.assign(mix(tone, tone.mul(vec3(0.86, 0.66, 0.64)), mB.r.mul(0.7)));
    tone.assign(mix(tone, tone.mul(vec3(0.94, 0.88, 0.86)), mB.g.mul(0.6)));
    tone.assign(mix(tone, tone.mul(vec3(1.02, 0.9, 0.88)), mB.b.mul(0.5)));
    // Photographic skin already carries lips, areolae, nails and mottling.
    const layer = (i: number) => inputTexture(`skin.layer${i}`, white, uvS).rgb;
    const photo = layer(0).mul(weights.x).add(layer(1).mul(weights.y)).add(layer(2).mul(weights.z)).add(layer(3).mul(weights.w));
    tone.assign(mix(tone, photo.mul(u.uAlbedoTint), u.uAlbedoMix));
    // Skin detail: flush and shadow (less over a photo skin), and fine pigment speckle.
    zones.assign(vec4(0, 0, 0, 0));
    thin.assign(0);
    If(u.uDetail.greaterThan(0), () => {
      zones.assign(skinZones());
      const k = u.uDetail.mul(mix(1, 0.55, u.uAlbedoMix)).toVar();
      tone.mulAssign(mix(vec3(1), vec3(1, 0.7, 0.7), zones.x.mul(0.6).mul(k)));
      tone.mulAssign(mix(vec3(1), vec3(0.84, 0.77, 0.86), zones.y.mul(0.6).mul(k)));
      tone.mulAssign(float(1).sub(ss(0.62, 0.9, noise3(bind.mul(260))).mul(0.07).mul(k)));
      // Creases a little darker: curvature from screen-space derivatives, negative where the surface folds in.
      const cn = normalize(normalViewGeometry).toVar(), cp = positionView;
      const dx = dFdx(cp).toVar(), dy = dFdy(cp).toVar();
      const curv = dot(dFdx(cn), dx).add(dot(dFdy(cn), dy)).div(max(dot(dx, dx).add(dot(dy, dy)), 1e-12));
      tone.mulAssign(float(1).sub(ss(15, 90, curv.negate()).mul(0.22).mul(u.uDetail)));
      // Thin skin (ears, nose wings, hands), for the backlight glow.
      const fe = bind.sub(u.uFace.xyz).div(max(u.uFace.w, 1e-4));
      const fa = vec3(fe.x.abs(), fe.y, fe.z.negate()).toVar();
      const faceThin = select(u.uFace.w.greaterThan(0), max(blob(fa, vec3(1.4, -0.45, -1.4), vec3(0.35, 0.85, 0.55)), blob(fa, vec3(0.3, -0.85, 0.5), vec3(0.2, 0.2, 0.3)).mul(0.5)), float(0));
      const handThin = select(u.uHand.w.greaterThan(0), blob(vec3(bind.x.abs(), bind.y, bind.z), u.uHand.xyz, u.uHand.w).mul(0.7), float(0));
      thin.assign(max(faceThin, handThin).mul(u.uDetail));
    });
    // Wet skin is a little darker.
    tone.mulAssign(float(1).sub(u.uWet.mul(0.12)));
    const browMask = ss(0.02, 0.3, mB.a);
    tone.assign(mix(tone, u.uBrowColor, browMask.mul(u.uBrowDensity)));
    const stubbled = stubble(tone, mA.r, bind, u.uFace, u.uStubble, u.uStubbleColor);
    const pattern = skinPattern(stubbled, mA.r, mA.b, bind, { pattern: u.uPattern, accent: u.uAccent, bindInfo: u.uBind });
    spHeight.assign(pattern.height);
    spRough.assign(pattern.rough);
    spEmit.assign(pattern.emit);
    // Vulva: deeper, redder inner tissue in the cleft.
    const gl = genitalLocal(u.uGenitalBox, uvS).toVar();
    const inner = exp(pow(gl.x.div(0.11), 2).negate()).mul(ss(0.95, 0.5, gl.y.add(0.08).abs())).mul(mB.r).mul(u.uFemale);
    // Inside the mouth little light gets in.
    // Inside the mouth little light gets in; wrinkle creases are a little shaded.
    const mC = maskC().toVar();
    const crease = float(1).sub(clamp(dot(mC.gba, u.uWrinkle), 0, 1).mul(0.18));
    return vec4(mix(pattern.color, pattern.color.mul(vec3(0.62, 0.36, 0.36)), inner).mul(mix(1, 0.2, mC.r)).mul(crease), 1);
  })();
  // Pores (fewer on lips, nails and brows), vulva relief, pattern bumps.
  const normal = Fn(() => {
    const mA = maskA();
    const mB = maskB().toVar();
    const pore = texture(poreNormalMap(), uvS.mul(48)).xyz.mul(2).sub(1).toVar();
    const scale = float(1).sub(max(mA.r, mA.b).mul(0.7)).mul(0.35);
    const mapN = vec3(pore.xy.mul(scale), pore.z).toVar();
    // Skin detail: pores show more on the nose and cheeks, and a finer layer of skin texture over all.
    If(u.uDetail.greaterThan(0), () => {
      const fine = texture(poreNormalMap(), uvS.mul(48 * 3.3).add(0.21)).xy.mul(2).sub(1);
      mapN.assign(vec3(mapN.xy.mul(u.uDetail.mul(0.8).mul(zones.w).add(1)).add(fine.mul(scale).mul(0.45).mul(u.uDetail)), mapN.z));
    });
    If(u.uFemale.greaterThan(0).and(mB.r.greaterThan(0.01)), () => {
      const gl = genitalLocal(u.uGenitalBox, uvS).toVar();
      const e = 0.02;
      const dx = vulvaHeight(gl.add(vec2(e, 0))).sub(vulvaHeight(gl.sub(vec2(e, 0))));
      const dy = vulvaHeight(gl.add(vec2(0, e))).sub(vulvaHeight(gl.sub(vec2(0, e))));
      const g = vec2(dx, dy).div(2 * e).mul(0.35).mul(u.uFemale).mul(mB.r).toVar();
      const h = u.uGenitalBox.zw.sub(u.uGenitalBox.xy).mul(0.5);
      mapN.assign(vec3(mapN.xy.sub(select(h.y.greaterThanEqual(h.x), g, g.yx)), mapN.z));
    });
    // Expression wrinkles: the slope of the crease depth tilts the normal.
    If(u.uWrinkle.x.add(u.uWrinkle.y).add(u.uWrinkle.z).greaterThan(0.001), () => {
      const t = 1 / 2048;
      const at = (o: N) => inputTexture("skin.maskC", black, uvS.add(o)).gba;
      const hx = dot(at(vec2(t, 0)).sub(at(vec2(-t, 0))), u.uWrinkle);
      const hy = dot(at(vec2(0, t)).sub(at(vec2(0, -t))), u.uWrinkle);
      mapN.assign(vec3(mapN.xy.add(vec2(hx, hy).mul(WRINKLE_SLOPE)), mapN.z));
    });
    const n = normalize(TBNViewMatrix.mul(mapN)).toVar();
    If(spHeight.notEqual(0), () => {
      n.assign(bumpNormal(positionView, n, spHeight, faceDirection));
    });
    return n;
  })();
  // Skin detail: a shinier T-zone, slightly rougher elsewhere, and uneven at a fine scale.
  const detailRough = float(0.48).mul(u.uDetail.mul(float(0.1).sub(zones.z.mul(0.24)).add(skinNoise(uvS.mul(700)).sub(0.5).mul(0.3))).add(1));
  // Wet skin: glossy, in patches.
  const wetRough = mix(detailRough, 0.12, u.uWet.mul(ss(0.35, 0.65, noise3(bind.mul(18))).mul(0.45).add(0.55)));
  return { color, normal, rough: select(spRough.greaterThanEqual(0), spRough, wetRough), emit: spEmit, sss: u.uSSS, thin };
});

/** Skin (see createSkinMaterial): region tints, photo skins, stubble, race pattern, pores, wrapped diffuse. */
export function createNodeSkinMaterial(actor: ThreeActor): MeshPhysicalNodeMaterial {
  const g = skinGraph();
  const mat = new MeshPhysicalNodeMaterial({
    color: 0xffffff,
    roughness: 0.48,
    sheen: 0.3,
    sheenRoughness: 0.6,
    sheenColor: new THREE.Color(0.9, 0.6, 0.55),
    specularIntensity: 0.6,
  });
  mat.colorNode = g.color;
  mat.normalNode = g.normal;
  mat.roughnessNode = g.rough;
  mat.emissiveNode = g.emit;
  useWrappedDiffuse(mat, g.sss, g.thin);
  return useNodeDqs(feed(mat, skinInputs(actor)));
}

/** The eye's shared graph (see createEyeMaterial): iris colour shift, pupil shapes, iris glow. */
const eyeGraph = once(() => {
  const glow = property("vec3", "actor_eye_emit");
  const color = Fn(() => {
    const { color: c, emit } = eyeColor((at: N) => inputTexture("eye.map", white, at), uv(), {
      hue: input("eye.hue", -1),
      sat: input("eye.sat", 1),
      light: input("eye.light", 1),
      pupil: input("eye.pupil", new THREE.Vector4(0, 0.5, 0, 0)),
    });
    glow.assign(emit);
    return vec4(c, 1);
  })();
  return { color, emit: glow };
});

/** Eyes (see createEyeMaterial): iris colour shift, pupil shapes, iris glow, wet clear coat. */
export function createNodeEyeMaterial(map: THREE.Texture | null, actor: ThreeActor): MeshPhysicalNodeMaterial {
  const mat = new MeshPhysicalNodeMaterial({ map, roughness: 0.08, clearcoat: 1, clearcoatRoughness: 0.02, ior: 1.376 });
  if (map) {
    const e = actor.eye, g = eyeGraph();
    mat.colorNode = g.color;
    mat.emissiveNode = g.emit;
    feed(mat, { "eye.map": () => map, "eye.hue": () => e.uIrisHue.value, "eye.sat": () => e.uIrisSat.value, "eye.light": () => e.uIrisLight.value, "eye.pupil": () => e.uPupil.value });
  }
  return useNodeDqs(mat);
}

/**
 * Recolours the material's colour (color x map) to `tint`, keeping its brightness pattern; mix 0 = own colour.
 * `pattern` below 1 keeps only that share of the print (a dyed costume piece, COSTUME_DYED_PATTERN; as uTintPattern in ../materials.ts).
 */
function tinted(tint: N, mixNode: N, meanLum: N, pattern?: N): N {
  const base = materialColor;
  const g = dot(base.rgb, vec3(0.2126, 0.7152, 0.0722)).div(meanLum);
  // A soft knee above 1 (as tintGain in ../materials.ts): bright patches of a dark, high-contrast texture
  // stay lighter than the tint instead of turning white (gain below 1.5).
  const knee = select(g.greaterThan(1), g.sub(1).mul(0.5).div(g.sub(0.5)).add(1), g);
  const gain = pattern ? select(pattern.lessThan(1), g.sub(1).clamp(-1, 1).mul(pattern).add(1), knee) : knee;
  return vec4(mix(base.rgb, tint.mul(gain), mixNode), base.a);
}

/** A garment's colour, recoloured to its tint (shared graph). */
const clothColor = once(() => tinted(input("tint.color", new THREE.Color(1, 1, 1)), input("tint.mix", 0), input("tint.meanLum", 0.2), input("tint.pattern", 1)));

/** A garment's cut-out: its colour texture's alpha at full resolution (shared graph). */
const clothCutout = once(() => inputTexture("cloth.map", white, undefined, 0).a);

/** Hair's colour, recoloured to its tint (shared graph). */
const hairColor = once(() => tinted(input("hair.color", new THREE.Color(1, 1, 1)), input("hair.mix", 0), input("hair.meanLum", 0.2)));

/** Garment (see createClothMaterial), recolourable through `userData.tint`. */
export function createNodeClothMaterial(
  color: THREE.Color,
  roughness: number,
  fabric: string,
  layer: number,
  map: THREE.Texture | null = null,
  normal: THREE.Texture | null = null,
  meanLum = 0.2,
  screenTextures?: ScreenTexturePool | null,
): MeshStandardNodeMaterial {
  let normalMap = normal;
  if (!normalMap) {
    normalMap = fabricNormalMap(fabric).clone();
    normalMap.repeat.set(24, 24);
  }
  const mat = new MeshStandardNodeMaterial({
    color: map ? new THREE.Color(1, 1, 1) : color,
    map,
    roughness,
    // Armour (mail, plate) is metal; it needs an environment map to look right.
    metalness: METAL_FABRICS[fabric] ?? 0,
    normalMap,
    normalScale: normal ? new THREE.Vector2(1, 1) : new THREE.Vector2(0.6, 0.6),
    alphaTest: map ? 0.5 : 0,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2 * layer,
    polygonOffsetUnits: -4 * layer,
  });
  // The same uniforms as the WebGL kit's (ClothTintUniforms): ThreeActor.setGarmentPattern writes uTintPattern.
  const tint: ClothTintUniforms = { uTint: { value: new THREE.Color(1, 1, 1) }, uTintMix: { value: 0 }, uTintMeanLum: { value: Math.max(0.01, meanLum) }, uTintPattern: { value: 1 } };
  mat.userData.tint = tint;
  mat.colorNode = clothColor();
  // Cut-outs from the texture's full-resolution alpha (see createClothMaterial: mip levels punched holes along seams).
  if (map) mat.opacityNode = clothCutout();
  if (fabric === "screen") useScreenMaterial(mat, color, screenTextures);
  return useNodeDqs(feed(mat, { "tint.color": () => tint.uTint.value, "tint.mix": () => tint.uTintMix.value, "tint.meanLum": () => tint.uTintMeanLum.value, "tint.pattern": () => tint.uTintPattern.value, "cloth.map": () => map }));
}

/** Clear glass (see createGlassMaterial). */
export function createNodeGlassMaterial(color: THREE.Color, roughness = 0.04): MeshStandardNodeMaterial {
  return useNodeDqs(new MeshStandardNodeMaterial(glassSettings(color, roughness)));
}

const clipMask = once(() => attribute("clipValue", "float").greaterThanEqual(0));

/** Cuts away fragments where the `clipValue` attribute is below 0 (smooth garment hems). */
export function useNodeClip<T extends THREE.Material>(material: T): T {
  (material as unknown as { maskNode: N }).maskNode = clipMask();
  return material;
}

/** The leg colliders' shared graph (see useNodeColliders). */
const collidersGraph = once(() => {
  const capA = Array.from({ length: MAX_COLLIDERS }, (_, i) => input(`cap.a${i}`, new THREE.Vector4()));
  const capB = Array.from({ length: MAX_COLLIDERS }, (_, i) => input(`cap.b${i}`, new THREE.Vector3()));
  const center = input("cap.center", new THREE.Vector3());
  const sway = input("cap.sway", new THREE.Vector3());
  const pivot = input("cap.pivot", new THREE.Vector3());
  const tent = input("cap.tent", 1.6);
  return Fn(() => {
    const p = vec3(positionLocal).toVar();
    // Cloth motion first (see colliders.ts SWAY): a pendulum hung between the hips, lagging their turn.
    const hang = pivot.y.sub(p.y).toVar();
    const swayO = vec2(0, 0).toVar();
    const swayFrom = vec3(positionLocal).toVar();
    If(hang.greaterThan(0), () => {
      const tw = sway.y.mul(smoothstep(0, 0.6, hang)).toVar();
      const rx = p.x.sub(pivot.x).toVar(), rz = p.z.sub(pivot.z).toVar();
      const c = cos(tw).toVar(), s = sin(tw).toVar();
      const o = vec2(sway.x, sway.z).mul(hang.mul(float(0.6).add(hang.div(0.6).min(1).mul(0.4)))).toVar();
      // Cloth against a leg stays with it, unless the swing carries it away (see colliders.ts).
      const free = float(1).toVar();
      const dir = vec3(o.x, 0, o.y).div(max(o.length(), 1e-6)).toVar();
      const q = vec3(positionLocal);
      for (let i = 0; i < capA.length; i++) {
        const a = capA[i].xyz, r = capA[i].w;
        If(r.greaterThan(0), () => {
          const ab = capB[i].sub(a).toVar();
          const len = max(ab.length(), 1e-5).toVar();
          const axis = ab.div(len).toVar();
          const rel = q.sub(a.add(axis.mul(clamp(dot(q.sub(a), axis), 0, len)))).toVar();
          const along = dot(rel, dir).toVar();
          const side = rel.sub(dir.mul(along)).toVar();
          const lat = side.sub(axis.mul(dot(side, axis))).length();
          free.assign(free.min(max(smoothstep(r.mul(-0.5), r.mul(1.5), along), smoothstep(r, r.mul(2.5), lat))));
        });
      }
      o.mulAssign(free);
      swayO.assign(o);
      p.assign(vec3(pivot.x.add(c.mul(rx)).add(s.mul(rz)).add(o.x), p.y.add(dot(o, o).div(hang.mul(2))), pivot.z.add(c.mul(rz)).sub(s.mul(rx)).add(o.y)));
    });
    // Match colliders.ts DRAPE before capsule push. Rotate cloth beyond
    // each raised knee down as one layer stack, preserving the spacing.
    for (let i = 0; i < capA.length; i += 2) {
      const r = capA[i].w, b = capB[i];
      const ab = b.sub(capA[i].xyz).toVar();
      const axis = ab.div(max(ab.length(), 1e-5)).toVar();
      const level = smoothstep(0.35, 0.75, float(1).sub(abs(axis.y))).toVar();
      const flat = vec3(axis.x, 0, axis.z);
      const fl = flat.length().toVar();
      If(r.greaterThan(0).and(level.greaterThan(0)).and(fl.greaterThanEqual(1e-4)), () => {
        const fwd = flat.div(fl).toVar();
        const rel = p.sub(b).toVar();
        const along = dot(rel, fwd).toVar();
        const past = along.sub(r).toVar();
        If(past.greaterThan(0), () => {
          const lat = rel.sub(fwd.mul(along)).mul(vec3(1, 0, 1));
          const k = level.mul(float(1).sub(smoothstep(r.mul(1.6), r.mul(3), lat.length())));
          const angle = k.mul(1.45).mul(smoothstep(r.negate(), 0, rel.y)).toVar();
          const c = cos(angle), s = sin(angle);
          const f2 = past.mul(c).add(rel.y.mul(s)), y2 = rel.y.mul(c).sub(past.mul(s));
          p.addAssign(fwd.mul(f2.sub(past)).add(vec3(0, y2.sub(rel.y), 0)));
        });
      });
    }
    const out = p.sub(center).mul(vec3(1, 0, 1)).toVar();
    const n = select(out.length().greaterThan(1e-4), normalize(out), vec3(0, 0, 1)).toVar();
    for (let i = 0; i < capA.length; i++) {
      const a = capA[i].xyz, r = capA[i].w;
      If(r.greaterThan(0), () => {
        const ab = capB[i].sub(a).toVar();
        const len = max(ab.length(), 1e-5).toVar();
        const axis = ab.div(len).toVar();
        // Cloth swung across a leg stops behind it (see colliders.ts).
        const sw0 = vec3(swayO.x, 0, swayO.y);
        const sw = sw0.sub(axis.mul(dot(sw0, axis))).toVar();
        If(dot(sw, sw).greaterThan(1e-8), () => {
          const dir = normalize(sw).toVar();
          const c0 = a.add(axis.mul(clamp(dot(swayFrom.sub(a), axis), 0, len))).toVar();
          const rel0 = swayFrom.sub(c0).toVar();
          const along0 = dot(rel0, dir).toVar();
          const lat0 = rel0.sub(dir.mul(along0)).toVar();
          const l = lat0.sub(axis.mul(dot(lat0, axis))).length().toVar();
          If(along0.lessThan(0).and(l.lessThan(r)), () => {
            const stop = sqrt(r.mul(r).sub(l.mul(l))).negate().toVar();
            const along = dot(p.sub(c0), dir).toVar();
            If(along0.lessThanEqual(stop).and(along.greaterThan(stop)), () => {
              p.subAssign(dir.mul(along.sub(stop).min(sw.length())));
            });
          });
        });
        const h = clamp(dot(p.sub(a), axis), 0, len);
        const d = p.sub(a.add(axis.mul(h))).toVar();
        const dist = d.length().toVar();
        // At the hip of an upright thigh the reach is the garment's own (see colliders.ts).
        const low = i % 2 === 0 ? max(smoothstep(0.1, 0.6, h.div(len)), smoothstep(0.1, 0.4, float(1).sub(axis.y.abs()))) : float(1);
        const soft = r.mul(mix(tent, 1.6, low)).toVar();
        If(dist.lessThan(soft), () => {
          // Monotonic remap [0, soft] -> [r, soft]: stacked cloth layers keep their order.
          const target = r.add(soft.sub(r).mul(dist.div(soft)));
          // Away from the centre line on an upright leg; up on a level one (a seated lap: the centre line
          // points along the thigh there, and the cloth, skinned between the legs, belongs on top).
          const side = n.sub(axis.mul(dot(n, axis))).toVar();
          const up = vec3(0, 1, 0).sub(axis.mul(axis.y));
          // On a level leg: cloth beside it goes out sideways, cloth above or below it goes up (see colliders.ts).
          const rad0 = d.div(max(dist, 1e-5)).toVar();
          const rad1 = vec3(rad0.x, max(rad0.y, 0), rad0.z).toVar();
          const rad = rad1.sub(axis.mul(dot(rad1, axis))).toVar();
          const rl = rad.length().toVar();
          const lapMix = smoothstep(0.4, 0.8, rl).mul(float(1).sub(smoothstep(0.6, 0.95, rad.y.div(max(rl, 1e-4)))));
          const lap = select(rl.greaterThan(1e-4), mix(up, rad.div(max(rl, 1e-4)), lapMix), up);
          const m = mix(side, lap, smoothstep(0.3, 0.8, float(1).sub(abs(axis.y)))).toVar();
          // Cloth swung into a leg stops at it, back the way it swung (see colliders.ts).
          const back0 = vec3(swayO.x.negate(), 0, swayO.y.negate());
          const back = back0.sub(axis.mul(dot(back0, axis))).toVar();
          const bl = back.length().toVar();
          If(bl.greaterThan(1e-4), () => {
            m.assign(mix(m, back.div(bl), smoothstep(0.005, 0.03, swayO.length())));
          });
          const ml = m.length().toVar();
          If(ml.greaterThanEqual(1e-3), () => {
            m.divAssign(ml);
            const dm = dot(d, m).toVar();
            const s = dm.negate().add(sqrt(max(dm.mul(dm).sub(dist.mul(dist)).add(target.mul(target)), 0)));
            p.addAssign(m.mul(s.min(0.3)));
          });
        });
      });
    }
    // Held to the body (see shells.ts): neither swung nor pushed.
    return mix(p, swayFrom, attribute("clothHeld", "float"));
  })();
});

/** Pushes a skirt-like garment out of the leg capsules after skinning (see colliders.ts). */
export function useNodeColliders<T extends THREE.Material>(material: T, c: ColliderUniforms, tent = clothTent(undefined)): T {
  material.userData.clothTent = tent;
  (material as unknown as { positionNode: N }).positionNode = collidersGraph();
  const inputs: Inputs = { "cap.center": () => c.uCenter.value, "cap.sway": () => c.uSway.value, "cap.pivot": () => c.uPivot.value, "cap.tent": () => tent };
  for (let i = 0; i < MAX_COLLIDERS; i++) {
    inputs[`cap.a${i}`] = () => c.uCapA.value[i];
    inputs[`cap.b${i}`] = () => c.uCapB.value[i];
  }
  return feed(material, inputs);
}

/** Eyelashes: Lambert (no specular highlights on thin dark hairs). */
export function createNodeLashMaterial(color: THREE.Color): MeshLambertNodeMaterial {
  return useNodeDqs(new MeshLambertNodeMaterial({ color, alphaMap: lashAlphaMap(), transparent: true, depthWrite: false, side: THREE.DoubleSide }));
}

/** Hair cards and eyebrows (see createHairMaterial), recolourable through `userData.hair`. */
export function createNodeHairMaterial(map: THREE.Texture | null, blended = false): MeshPhysicalNodeMaterial {
  const mat = new MeshPhysicalNodeMaterial({
    map,
    ...(blended ? { transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 } : { alphaTest: 0.35, alphaToCoverage: true }),
    side: THREE.DoubleSide,
    roughness: 0.6,
    sheen: blended ? 0.6 : 0.2,
    sheenRoughness: blended ? 0.35 : 0.8,
    sheenColor: new THREE.Color(0.35, 0.3, 0.25),
    specularIntensity: 0.3,
  });
  // Scalp hair: both sides of a card use its (outward-bent) normal, see createHairMaterial.
  if (!blended) mat.normalNode = normalViewGeometry;
  const hair = { uHairTint: { value: new THREE.Color(1, 1, 1) }, uHairMix: { value: 0 }, uHairMeanLum: { value: 0.2 } };
  mat.userData.hair = hair;
  mat.userData.alphaShadow = !blended;
  mat.colorNode = hairColor();
  return useNodeDqs(feed(mat, { "hair.color": () => hair.uHairTint.value, "hair.mix": () => hair.uHairMix.value, "hair.meanLum": () => hair.uHairMeanLum.value }));
}

/** Wet surfaces in the mouth (see createWetMaterial). */
export function createNodeWetMaterial(color: THREE.Color, roughness: number, map: THREE.Texture | null = null, shaded = false): MeshPhysicalNodeMaterial {
  return useNodeDqs(new MeshPhysicalNodeMaterial({ color: map ? new THREE.Color(1, 1, 1) : color, map, vertexColors: shaded, roughness, clearcoat: 0.6, clearcoatRoughness: 0.2 }));
}

/** Material for a generated add-on (see createPartMaterial). */
export function createNodePartMaterial(part: PartMesh, actor: ThreeActor): THREE.Material {
  const color = new THREE.Color().setRGB(...(part.color ?? [0.3, 0.2, 0.12]), THREE.SRGBColorSpace);
  const robot = robotMaterialParams(part.kind);
  if (robot) {
    const m = useNodeDqs(new MeshPhysicalNodeMaterial(robot));
    if (part.kind === "glow") m.userData.emissiveTint = true;
    return m;
  }
  switch (part.kind) {
    case "skin":
      return createNodeSkinMaterial(actor);
    case "fin": {
      const m = createNodeSkinMaterial(actor);
      m.side = THREE.DoubleSide;
      return m;
    }
    case "hair":
    case "leaf": {
      const m = useNodeDqs(
        new MeshPhysicalNodeMaterial({
          color,
          map: part.kind === "leaf" ? leafTexture() : beardTexture(),
          vertexColors: true,
          // Beards: a low cut-off, so the mass's edge and the lock tips fade out (alpha to coverage) instead of ending in a hard line.
          alphaTest: part.kind === "leaf" ? 0.35 : 0.1,
          alphaToCoverage: true,
          side: THREE.DoubleSide,
          roughness: part.kind === "leaf" ? 0.6 : 0.55,
          sheen: part.kind === "leaf" ? 0.2 : 0.6,
          sheenRoughness: 0.35,
          sheenColor: new THREE.Color(0.35, 0.3, 0.25),
          specularIntensity: 0.35,
        }),
      );
      m.userData.alphaShadow = true;
      return m;
    }
    case "fur":
      return useNodeDqs(new MeshStandardNodeMaterial({ color, vertexColors: true, roughness: 0.9 }));
    case "tusk":
      return useNodeDqs(new MeshPhysicalNodeMaterial({ color, vertexColors: true, roughness: 0.35, clearcoat: 0.4, clearcoatRoughness: 0.3 }));
    default:
      return useNodeDqs(new MeshPhysicalNodeMaterial({ color, vertexColors: true, roughness: 0.45, clearcoat: 0.25, clearcoatRoughness: 0.4 }));
  }
}

/** The crowd material's shared graph (see createNodeCrowdMaterial). */
const crowdGraph = once(() => {
  const uvS = uv();
  const w = input("skin.weights", new THREE.Vector4(1, 0, 0, 0));
  const layer = (i: number) => inputTexture(`skin.layer${i}`, white, uvS).rgb;
  const photo = layer(0).mul(w.x).add(layer(1).mul(w.y)).add(layer(2).mul(w.z)).add(layer(3).mul(w.w));
  const skin = mix(input("skin.uTone", new THREE.Color()), photo.mul(input("skin.uAlbedoTint", new THREE.Color())), input("skin.uAlbedoMix", 0));
  // Hair cards: cut by their texture's alpha (crowdHair 1 = first map, 2 = second, 0 = no hair).
  const hair = attribute("crowdHair", "float");
  const alpha = select(hair.lessThan(1.5), inputTexture("crowd.hair0", white, uvS).a, inputTexture("crowd.hair1", white, uvS).a);
  return {
    color: vec4(mix(attribute("color", "vec3"), skin, attribute("crowdSkin", "float")), 1),
    // Hems: cut where the interpolated clip value is below 0.
    mask: attribute("crowdClip", "float").greaterThanEqual(0).and(hair.lessThan(0.5).or(alpha.greaterThanEqual(0.35))),
  };
});

/** Crowd-level merged mesh (see createCrowdMaterial): garment vertex colours, skin tone or photo skin where `crowdSkin` is 1, hair cut by its texture's alpha. Linear skinning. */
export function createNodeCrowdMaterial(actor: ThreeActor): MeshStandardNodeMaterial {
  const g = crowdGraph();
  const mat = new MeshStandardNodeMaterial({ roughness: 0.7, metalness: 0 });
  mat.colorNode = g.color;
  (mat as unknown as { maskNode: N }).maskNode = g.mask;
  return feed(mat, { ...skinInputs(actor), "crowd.hair0": () => actor.crowdHairMaps[0] ?? white, "crowd.hair1": () => actor.crowdHairMaps[1] ?? white });
}

/** Node materials for a pack mesh, from the pack's material hints (the twin of `defaultMaterials`). */
export function nodeMeshMaterial(data: MeshData, actor: ThreeActor): THREE.Material {
  const { def } = data;
  const color = new THREE.Color(...(def.material.color ?? [0.8, 0.8, 0.8]));
  const tex = (key: "color" | "normal" | "orm" | "glow" | "maskA" | "maskB" | "maskC", srgb = false) => {
    const file = def.textures?.[key];
    return file ? actor.texture(file, srgb) : null;
  };
  switch (def.material.kind) {
    case "skin": {
      actor.skin.uMaskA.value ??= tex("maskA");
      actor.skin.uMaskB.value ??= tex("maskB");
      actor.skin.uMaskC.value ??= tex("maskC");
      return createNodeSkinMaterial(actor);
    }
    case "eye":
      return createNodeEyeMaterial(tex("color", true), actor);
    case "teeth":
      return createNodeWetMaterial(srgb(0.92, 0.89, 0.8), def.material.roughness ?? 0.25, tex("color", true), !!data.attributes?.color);
    case "mouth":
      return createNodeWetMaterial(srgb(0.75, 0.38, 0.38), def.material.roughness ?? 0.4, tex("color", true), !!data.attributes?.color);
    case "hair":
      if (def.textures?.color) {
        const mat = createNodeHairMaterial(tex("color", true), def.tags?.includes("brows"));
        mat.userData.meanColor = new THREE.Color().setRGB(...(def.material.color ?? [0.3, 0.2, 0.1]), THREE.SRGBColorSpace);
        return mat;
      }
      return createNodeLashMaterial(new THREE.Color(0.05, 0.035, 0.03)); // linear: near black either way
    case "glass":
      return createNodeGlassMaterial(color, def.material.roughness);
    case "cloth": {
      const fabric = def.tags?.find((t) => t.startsWith("fabric:"))?.slice(7) ?? "smooth";
      const layer = garmentLayer(def);
      const mean = def.textures?.color ? new THREE.Color().setRGB(...(def.material.color ?? [0.5, 0.5, 0.5]), THREE.SRGBColorSpace) : color;
      const meanLum = 0.2126 * mean.r + 0.7152 * mean.g + 0.0722 * mean.b;
      let mat: THREE.Material = createNodeClothMaterial(color, def.material.roughness ?? 0.7, fabric, layer, tex("color", true), tex("normal"), meanLum, actor.screenTextures);
      dressSurface(mat, tex("orm"), tex("glow", true));
      if (data.clip) mat = useNodeClip(mat);
      const blended = def.source.kind === "proxy" && actor.runtime.manifest.proxies.find((p) => p.name === (def.source as { proxy: string }).proxy)?.legBlend;
      return blended ? useNodeColliders(mat, actor.colliders, clothTent(def.tags)) : mat;
    }
    default:
      return useNodeDqs(new MeshStandardNodeMaterial({ color, roughness: def.material.roughness ?? 0.6 }));
  }
}

/**
 * The kit for three's WebGPURenderer: `new ThreeActor(runtime, nodeMaterials)`
 * or `Character.load({ ..., materials: nodeMaterials })`. Works on both of the
 * renderer's backends (WebGPU, and WebGL 2 with `forceWebGL`).
 */
export const nodeMaterials: ActorMaterialKit = {
  attributeMorphs: true,
  faceRig(material, uniforms) {
    material.userData.faceRig = uniforms;
    material.needsUpdate = true;
  },
  mesh: nodeMeshMaterial,
  part: createNodePartMaterial,
  depth: () => null,
  crowd: createNodeCrowdMaterial,
  blendSkins(actor, layers) {
    const nodes = skinLayers(actor);
    for (let i = 0; i < 4; i++) nodes.layers[i] = layers[i]?.texture ?? white;
    nodes.weights.set(layers[0]?.weight ?? 0, layers[1]?.weight ?? 0, layers[2]?.weight ?? 0, layers[3]?.weight ?? 0);
  },
};
