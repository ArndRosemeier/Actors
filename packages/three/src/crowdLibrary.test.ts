import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { AT, INSTANCE_STRIDE, Surface } from "@futuremagic/stage";
import { CrowdFigures, LibraryAnimal, keepJoints, librarySkin, type CrowdMan, type CrowdPiece } from "./index";

/**
 * A two-bone animal as a library file can have it: a skinned trunk whose bind pose is not its rest pose, a plain antler
 * hung on the top bone, a fur card drawn from both sides, a saddle to leave out, and a clip that bends the top bone.
 */
function animal(): LibraryAnimal {
  const root = new THREE.Bone(), top = new THREE.Bone();
  root.name = "root";
  top.name = "top";
  top.position.y = 1;
  root.add(top);
  const model = new THREE.Group();
  model.add(root);
  // Pictures with no image yet (node has no canvas to draw one into a layer): their layers wait.
  const picture = (v: number) => Object.assign(new THREE.Texture(), { name: `picture ${v}` });
  const skinned = (geometry: THREE.BufferGeometry, material: THREE.Material, name: string) => {
    const n = geometry.getAttribute("position").count, index = new Uint16Array(n * 4), weight = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      index[i * 4] = geometry.getAttribute("position").getY(i) > 1 ? 1 : 0;
      weight[i * 4] = 1;
    }
    geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(index, 4));
    geometry.setAttribute("skinWeight", new THREE.Float32BufferAttribute(weight, 4));
    const mesh = new THREE.SkinnedMesh(geometry, material);
    mesh.name = name;
    model.add(mesh);
    return mesh;
  };
  const trunk = skinned(new THREE.BoxGeometry(0.4, 2, 0.6, 1, 4, 1).translate(0, 1, 0), new THREE.MeshStandardMaterial({ map: picture(200), name: "fur" }), "trunk");
  const card = skinned(new THREE.PlaneGeometry(0.3, 0.6).translate(0, 1.6, 0.3), new THREE.MeshStandardMaterial({ map: picture(90), alphaTest: 0.4, side: THREE.DoubleSide, name: "fur cards" }), "cards");
  const saddle = skinned(new THREE.BoxGeometry(0.5, 0.1, 0.5).translate(0, 1.2, 0), new THREE.MeshStandardMaterial({ name: "M_Saddle" }), "saddle");
  model.updateMatrixWorld(true);
  const skeleton = new THREE.Skeleton([root, top]);
  for (const m of [trunk, card, saddle]) m.bind(skeleton, m.matrixWorld);
  // At rest the top leans a little: the bind pose is not the rest pose.
  top.rotation.z = 0.3;
  const antler = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.4, 0.1).translate(0, 0.2, 0), new THREE.MeshStandardMaterial({ map: picture(150), name: "antler" }));
  antler.name = "antler";
  antler.position.set(0.15, 0.8, 0);
  top.add(antler);
  model.updateMatrixWorld(true);
  const q = (deg: number) => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(deg)).toArray();
  const bend = new THREE.AnimationClip("Walk", 1, [new THREE.QuaternionKeyframeTrack("top.quaternion", [0, 0.5, 1], [...q(0), ...q(40), ...q(0)])]);
  const lie = new THREE.AnimationClip("Lie", 0.5, [new THREE.VectorKeyframeTrack("root.position", [0, 0.5], [0, 0, 0, 0, -0.5, 0])]);
  return new LibraryAnimal("beast", model, { clips: new Map([["Walk", bend], ["Lie", lie]]), travel: new Map(), box: new THREE.Box3().setFromObject(model) });
}

/** The surface's vertex stage on the CPU for a man: piece `p`'s vertex `v`, skinned from his pose A, then placed. */
function drawn(f: CrowdFigures, man: CrowdMan, p: CrowdPiece, v: number): THREE.Vector3 {
  const d = man.kind.draw.data.subarray(man.row * INSTANCE_STRIDE, (man.row + 1) * INSTANCE_STRIDE);
  const atlas = f.surface.atlas.texture.image.data as unknown as Float32Array, bones = f.surface.atlas.maxBones;
  const [a0, a1, ta] = d.subarray(AT.poseA, AT.poseA + 3);
  const at = new THREE.Vector3().fromArray(p.positions, v * 3), out = new THREE.Vector3();
  for (let k = 0; k < 4; k++) {
    const w = p.weights[v * 4 + k];
    if (!w) continue;
    const j = man.kind.build.boneOf[p.joints[v * 4 + k]], m = new Float32Array(12);
    for (const [frame, share] of [[a0, 1 - ta], [a1, ta]]) for (let i = 0; i < 12; i++) m[i] += share * atlas[(Math.round(frame) * bones + j) * 12 + i];
    out.x += w * (m[0] * at.x + m[1] * at.y + m[2] * at.z + m[3]);
    out.y += w * (m[4] * at.x + m[5] * at.y + m[6] * at.z + m[7]);
    out.z += w * (m[8] * at.x + m[9] * at.y + m[10] * at.z + m[11]);
  }
  return out.applyMatrix4(new THREE.Matrix4().fromArray(d, AT.matrix));
}

describe("library animals in the crowd", () => {
  it("stand as three skins the library animal at the same time in the same clip", () => {
    const beast = animal();
    const f = new CrowdFigures({ surface: new Surface(), capacity: 8, liveSlots: 0 });
    const kind = f.addLibrary("beast", beast, { clips: { walk: "Walk", lie: "Lie" }, once: ["lie"], skip: /saddle/i, max: 4 });
    const man = f.add(kind);
    man.matrix.makeTranslation(5, 0, -2);
    f.play(man, "walk", { time: 10 / 30 });
    f.update(0);
    // Three's own skinning of the same file at the same time (its pieces: the antler, trunk and cards; the saddle left out).
    const { pieces } = librarySkin(beast, /saddle/i);
    expect(pieces.map((p) => p.name)).toEqual(["antler", "trunk", "cards"]);
    const mixer = new THREE.AnimationMixer(beast.model);
    const action = mixer.clipAction(beast.clip("Walk")!);
    action.play();
    action.time = 10 / 30;
    mixer.update(0);
    beast.object.updateMatrixWorld(true);
    const meshes = pieces.map((p) => beast.model.getObjectByName(p.name) as THREE.Mesh);
    for (const [i, p] of pieces.entries()) {
      const mesh = meshes[i], local = mesh.geometry.getAttribute("position");
      for (let v = 0; v < local.count; v += 3) {
        const want = new THREE.Vector3().fromBufferAttribute(local, v);
        if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) {
          (mesh as THREE.SkinnedMesh).skeleton.update();
          (mesh as THREE.SkinnedMesh).applyBoneTransform(v, want);
        }
        want.applyMatrix4(mesh.matrixWorld).add(new THREE.Vector3(5, kind.build.ground, -2));
        expect(drawn(f, man, p, v).distanceTo(want), `${p.name} vertex ${v}`).toBeLessThan(1e-4);
      }
    }
  });

  it("stand on their feet, colour by their pictures, and keep their cards two-sided", () => {
    const f = new CrowdFigures({ surface: new Surface(), capacity: 8, liveSlots: 0 });
    const kind = f.addLibrary("beast", animal(), { clips: { walk: "Walk" }, skip: /saddle/i, max: 4 });
    // The trunk's foot is the lowest point at rest: it stands on the origin.
    expect(kind.build.ground).toBeCloseTo(0, 5);
    const looks = f.surface.looks.looks.filter((l) => l.name.startsWith("crowd picture"));
    expect(looks).toHaveLength(3);
    expect(looks.every((l) => l.albedo !== undefined && l.albedo >= 0)).toBe(true);
    expect(looks.find((l) => l.alphaCut === 0.4)).toBeDefined();
    // The card's 2 triangles are drawn twice (both sides); the trunk's and the antler's once.
    const tris = (kind.mesh.geometry.getAttribute("position").count) / 3;
    expect(tris).toBe(36 + 2 * 2 + 12);
    expect(kind.reach.y).toBeGreaterThan(2);
    expect(() => f.pose(f.add(kind), { rotations: new Float32Array(8), root: [0, 0, 0], rootIndex: 0 } as never)).toThrow(/library animal/);
  });

  it("refuse a clip the animal does not have", () => {
    const f = new CrowdFigures({ surface: new Surface(), capacity: 8, liveSlots: 0 });
    expect(() => f.addLibrary("beast", animal(), { clips: { run: "Gallop" } })).toThrow(/no clip "Gallop"/);
  });

  it("keep their heaviest bones, a bone left out moving with the one above it", () => {
    const { joints } = librarySkin(animal(), /saddle/i);
    const { kept, boneOf } = keepJoints(joints, 1);
    expect(kept).toHaveLength(1);
    expect(joints[kept[0]].bone.name).toBe("root");
    expect([...boneOf]).toEqual(joints.map(() => 0));
  });
});
