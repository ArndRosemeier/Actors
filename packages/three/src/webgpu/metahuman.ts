/**
 * MetaHumans on three's WebGPURenderer: the node twin of the WebGL MetaHuman materials in ../metahuman.ts
 * (skinShader, hairMaterial, irisTint). Same maths and the same per-character uniform objects; every graph is
 * shared by all characters (values come in per draw through `feed`), so many MetaHumans add no shaders.
 *
 *   const set = await MetaHumanSet.load(url);
 *   set.materials = metaHumanNodeMaterials; // before MetaHuman.load / create
 */
import * as THREE from "three";
import { MeshStandardNodeMaterial } from "three/webgpu";
import { Fn, If, attribute, dot, faceDirection, float, length, materialColor, materialNormal, materialRoughness, max, mix, normalize, positionView, property, select, smoothstep, step, uv, varying, vec2, vec3, vec4 } from "./tsl";
import { bumpNormal } from "./noise";
import { skinPattern, ss } from "./patterns";
import { createNodeClothMaterial, createNodeGlassMaterial, createNodePartMaterial, feed, input, inputTexture, once, useNodeColliders, white } from "./materials";
import { SKIN_MIN_ROUGHNESS, hairAlbedo, srgbHexToLinear, type IrisUniforms, type MetaHumanMaterialKit, type SkinPatternUniforms } from "../metahuman";
import type { N } from "./types";

/** Properties a loaded glTF MeshStandardMaterial carries over to its node twin. */
const CARRIED = [
  "name", "color", "map", "normalMap", "normalMapType", "normalScale", "roughness", "roughnessMap", "metalness", "metalnessMap",
  "aoMap", "aoMapIntensity", "emissive", "emissiveMap", "emissiveIntensity", "envMapIntensity", "alphaMap", "alphaTest",
  "alphaToCoverage", "transparent", "opacity", "side", "depthWrite", "depthTest", "vertexColors", "flatShading",
] as const;

function nodeTwin(mat: THREE.MeshStandardMaterial): MeshStandardNodeMaterial {
  const out = new MeshStandardNodeMaterial();
  const src = mat as unknown as Record<string, unknown>, dst = out as unknown as Record<string, unknown>;
  for (const k of CARRIED) if (src[k] !== undefined) dst[k] = src[k];
  out.userData = { ...mat.userData };
  return out;
}

/** The skin's shared graphs, one for the head (lips, scalp under hair), one for the body and skin-like parts. */
const skinGraph = (head: boolean) => {
  const spHeight = property("float", "mh_sp_height");
  const spRough = property("float", "mh_sp_rough");
  const spEmit = property("vec3", "mh_sp_emit");
  const color = Fn(() => {
    const c0 = materialColor.toVar();
    const ref = input("mh.skinRef", new THREE.Vector3(1, 1, 1));
    const pp = varying(attribute("patternPos", "vec4"));
    const bind = pp.xyz;
    // Lips (redder than the neck, in the mouth region) stay bare of the pattern.
    const lips = head
      ? pp.w.mul(ss(1.1, 1.3, c0.r.div(max(c0.g, 1e-4)).div(max(ref.x.div(max(ref.y, 1e-4)), 1e-4))))
      : float(0);
    const p = skinPattern(c0.rgb, lips, float(0), bind, {
      pattern: input("mh.pattern", new THREE.Vector4()),
      accent: input("mh.accent", new THREE.Color()),
      bindInfo: input("mh.bind", new THREE.Vector4()),
    });
    spHeight.assign(p.height);
    spRough.assign(p.rough);
    spEmit.assign(p.emit);
    const rgb = head ? mix(p.color, input("mh.scalp", new THREE.Color()), varying(attribute("hairCover", "float")).mul(0.85)) : p.color;
    return vec4(rgb, c0.a);
  })();
  const rough = select(spRough.greaterThanEqual(0), spRough, max(materialRoughness, SKIN_MIN_ROUGHNESS));
  const normal = Fn(() => {
    const n = normalize(materialNormal).toVar();
    If(spHeight.notEqual(0), () => {
      n.assign(bumpNormal(positionView, n, spHeight, faceDirection));
    });
    return n;
  })();
  return { color, rough, normal, emit: spEmit };
};
const headGraph = once(() => skinGraph(true));
const bodyGraph = once(() => skinGraph(false));

function skin(mat: THREE.MeshStandardMaterial, pattern: SkinPatternUniforms): THREE.Material {
  const head = mat.name === "head";
  const out = nodeTwin(mat);
  const scalp = { value: new THREE.Color() };
  if (head) out.userData.scalp = scalp;
  const g = head ? headGraph() : bodyGraph();
  out.colorNode = g.color;
  out.roughnessNode = g.rough;
  out.normalNode = g.normal;
  out.emissiveNode = g.emit;
  mat.dispose();
  return feed(out, {
    "mh.pattern": () => pattern.uPattern.value,
    "mh.accent": () => pattern.uAccent.value,
    "mh.bind": () => pattern.uBind.value,
    "mh.skinRef": () => pattern.uSkinRef.value,
    ...(head ? { "mh.scalp": () => scalp.value } : {}),
  });
}

/** Hair cards (see hairMaterial): coverage in the map's alpha, per-strand variation and grey strands from its seed. */
const hairGraph = once(() =>
  Fn(() => {
    const tex = inputTexture("mh.hairMap", white).toVar();
    const seed = tex.r;
    const base = input("mh.hairColour", new THREE.Color());
    const strand = base.mul(mix(0.7, 1.35, seed)).mul(mix(0.75, 1.0, tex.g)).toVar();
    // Grey strands: seed below white (strictly, so white 0 greys none: texels with seed 0 lie along the strands' edges).
    strand.assign(mix(strand, vec3(0.32).mul(mix(0.8, 1.15, seed)), float(1).sub(step(input("mh.hairWhite", 0).mul(0.85), seed))));
    return vec4(strand, tex.a);
  })(),
);

function hair(src: THREE.MeshStandardMaterial, h0: Parameters<MetaHumanMaterialKit["hair"]>[1], alphaTest: number): THREE.Material {
  const h = h0 ?? { melanin: 0.5, redness: 0.2, white: 0, roughness: 0.4, groom: "" };
  const colour = new THREE.Color(...(h.dye ? srgbHexToLinear(h.dye) : hairAlbedo(h.melanin, h.redness))); // linear
  const mat = new MeshStandardNodeMaterial({
    name: src.name,
    color: colour,
    roughness: Math.min(1, 0.35 + h.roughness * 0.5),
    metalness: 0,
    side: THREE.DoubleSide,
    alphaTest,
    alphaToCoverage: true,
    transparent: false,
  });
  const map = src.map;
  if (!map) return mat;
  map.colorSpace = THREE.NoColorSpace;
  mat.colorNode = hairGraph();
  return feed(mat, { "mh.hairMap": () => map, "mh.hairColour": () => colour, "mh.hairWhite": () => h.white });
}

/** The iris recolour and pupil shapes (see irisTint). */
const irisGraph = once(() => {
  const glow = property("vec3", "mh_iris_emit");
  const color = Fn(() => {
    const c = materialColor.rgb.toVar();
    const colour = input("mh.irisColour", new THREE.Color());
    const amount = input("mh.irisAmount", 0);
    const pupil = input("mh.irisPupil", 0);
    const d = uv().sub(0.5).toVar();
    const r = length(d).toVar();
    const disc = float(1).sub(smoothstep(0.19, 0.215, r)).toVar();
    const inside = amount.mul(disc).mul(smoothstep(0.05, 0.08, r));
    const lum = (x: N) => dot(x, vec3(0.2126, 0.7152, 0.0722));
    c.assign(mix(c, colour.mul(lum(c).mul(9).clamp(0, 1.6)), inside));
    const ring = inputTexture("mh.eyeMap", white, vec2(0.5).add(normalize(d.add(vec2(1e-4))).mul(0.12))).rgb.toVar();
    ring.assign(mix(ring, colour.mul(lum(ring).mul(9).clamp(0, 1.6)), amount));
    If(pupil.greaterThan(0.5), () => {
      const round = float(1).sub(smoothstep(0.075, 0.095, r));
      c.assign(mix(c, ring.mul(0.85), round));
      const cut = float(0).toVar();
      If(pupil.lessThan(1.5), () => {
        cut.assign(float(1).sub(smoothstep(0, 0.006, length(vec2(d.x.mul(7), d.y)).sub(0.13))));
      }).ElseIf(pupil.lessThan(2.5), () => {
        cut.assign(float(1).sub(smoothstep(0, 0.006, length(vec2(d.x, d.y.mul(3.2))).sub(0.11))));
      });
      c.assign(mix(c, vec3(0.01), cut.mul(disc)));
      disc.mulAssign(float(1).sub(cut));
    });
    glow.assign(c.mul(disc).mul(smoothstep(0, 0.04, r.sub(select(pupil.greaterThan(0.5), 0, 0.07)))).mul(input("mh.irisGlow", 0)).mul(6));
    return vec4(c, materialColor.a);
  })();
  return { color, emit: glow };
});

function iris(mat: THREE.MeshStandardMaterial, u: IrisUniforms): THREE.Material {
  const out = nodeTwin(mat);
  const g = irisGraph();
  out.colorNode = g.color;
  out.emissiveNode = g.emit;
  const map = mat.map;
  mat.dispose();
  return feed(out, {
    "mh.eyeMap": () => map,
    "mh.irisColour": () => u.colour.value,
    "mh.irisAmount": () => u.amount.value,
    "mh.irisGlow": () => u.glow.value,
    "mh.irisPupil": () => u.pupil.value,
  });
}

/** The node kit for MetaHumans (MetaHumanMaterialKit): `set.materials = metaHumanNodeMaterials`. */
export const metaHumanNodeMaterials: MetaHumanMaterialKit = {
  skin,
  hair,
  iris,
  cloth: createNodeClothMaterial,
  glass: createNodeGlassMaterial,
  colliders: (material, c, tent) => useNodeColliders(material, c, tent),
  part: (part) => createNodePartMaterial(part, undefined as never),
};
