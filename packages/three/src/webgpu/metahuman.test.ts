import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { metaHumanNodeMaterials as kit } from "./metahuman";
import type { IrisUniforms, SkinPatternUniforms } from "../metahuman";

const pattern = (): SkinPatternUniforms => ({ uPattern: { value: new THREE.Vector4() }, uAccent: { value: new THREE.Color() }, uBind: { value: new THREE.Vector4() }, uSkinRef: { value: new THREE.Vector3() } });

describe("MetaHuman node kit", () => {
  it("keeps the loaded skin's name and maps, and gives the head a scalp colour", () => {
    const map = new THREE.Texture();
    const head = kit.skin(new THREE.MeshStandardMaterial({ name: "head", map, roughness: 1 }), pattern()) as THREE.MeshStandardMaterial;
    expect(head.name).toBe("head");
    expect(head.map).toBe(map);
    expect((head.userData.scalp as { value: THREE.Color }).value).toBeInstanceOf(THREE.Color);
    const body = kit.skin(new THREE.MeshStandardMaterial({ name: "skin_body" }), pattern());
    expect(body.userData.scalp).toBeUndefined();
  });

  it("shares one graph per job between characters, values fed per material", () => {
    const p1 = pattern(), p2 = pattern();
    const a = kit.skin(new THREE.MeshStandardMaterial({ name: "skin_body" }), p1) as unknown as { colorNode: unknown; userData: { actorInputs: Record<string, () => unknown> } };
    const b = kit.skin(new THREE.MeshStandardMaterial({ name: "skin_body" }), p2) as unknown as { colorNode: unknown; userData: { actorInputs: Record<string, () => unknown> } };
    expect(a.colorNode).toBe(b.colorNode);
    expect(a.userData.actorInputs["mh.pattern"]()).toBe(p1.uPattern.value);
    expect(b.userData.actorInputs["mh.pattern"]()).toBe(p2.uPattern.value);
    const iris = (): IrisUniforms => ({ colour: { value: new THREE.Color() }, amount: { value: 0 }, glow: { value: 0 }, pupil: { value: 0 } });
    const e1 = kit.iris(new THREE.MeshStandardMaterial({ name: "eyeL", map: new THREE.Texture() }), iris()) as unknown as { colorNode: unknown };
    const e2 = kit.iris(new THREE.MeshStandardMaterial({ name: "eyeR", map: new THREE.Texture() }), iris()) as unknown as { colorNode: unknown };
    expect(e1.colorNode).toBe(e2.colorNode);
    const h = kit.hair(new THREE.MeshStandardMaterial({ name: "hair:x", map: new THREE.Texture() }), undefined, 0.3) as unknown as { colorNode: unknown; alphaTest: number };
    expect(h.alphaTest).toBe(0.3);
    expect(h.colorNode).toBeTruthy();
  });
});
