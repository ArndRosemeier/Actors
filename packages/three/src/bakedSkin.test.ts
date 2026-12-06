import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { type MeshData } from "@actors/core";
import { defaultMaterials, type ThreeActor } from "./index";

describe("baked skin", () => {
  it("draws a skin mesh tagged 'baked' with the pack's own maps, not the procedural skin", () => {
    const loaded: string[] = [];
    const actor = {
      texture: (file: string) => {
        loaded.push(file);
        return new THREE.Texture();
      },
      get skin(): never {
        throw new Error("baked skin must not touch the procedural skin uniforms");
      },
    } as unknown as ThreeActor;
    const data = {
      def: {
        name: "face",
        source: { kind: "base" },
        role: "body",
        material: { kind: "skin" },
        tags: ["baked"],
        textures: { color: "textures/head.jpg", normal: "textures/head_n.jpg", maskA: "textures/head_mr.jpg" },
      },
    } as unknown as MeshData;
    const mat = defaultMaterials(data, actor) as THREE.MeshPhysicalMaterial;
    expect(mat.map).toBeInstanceOf(THREE.Texture);
    expect(mat.normalMap).toBeInstanceOf(THREE.Texture);
    expect(mat.roughnessMap).toBeInstanceOf(THREE.Texture);
    expect(loaded.sort()).toEqual(["textures/head.jpg", "textures/head_mr.jpg", "textures/head_n.jpg"]);
  });
});
