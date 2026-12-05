/**
 * Library animals as crowd figures (`CrowdFigures.addLibrary`): a library animal's skin, taken apart into crowd
 * pieces and the bones that move them, so a herd draws through the game's surface like the people do (no
 * SkinnedMesh, no material of its own).
 *
 * A library file can skin its meshes with a bind pose that is not its rest pose, give each mesh its own bind matrix,
 * or hang a plain mesh (antlers, eyes) on a bone. So each atlas bone here is a bone with the matrices round it
 * (`pre` × the bone's world matrix × `post`), which map the piece's points from the animal's space at rest to where
 * the bone takes them: for a skinned mesh, its bind; for a plain one, its place on the bone at rest.
 */
import * as THREE from "three";
import type { CrowdPiece } from "./crowdFigure";
import type { LibraryAnimal } from "./library";

/** One atlas bone of a library animal: `pre` × `bone.matrixWorld` × `post` is its skinning matrix (animal space). */
export interface LibraryJoint {
  readonly bone: THREE.Object3D;
  readonly pre: THREE.Matrix4;
  readonly post: THREE.Matrix4;
  /** The weight of every vertex it moves, summed (which bones to keep when there are too many). */
  weight: number;
}

/** A library animal's skin as crowd pieces: their `joints` index `joints`. */
export interface LibrarySkin {
  readonly pieces: CrowdPiece[];
  readonly joints: LibraryJoint[];
}

const _n = new THREE.Matrix3(), _v = new THREE.Vector3(), _c = new THREE.Color();

/** Matrices alike to within float noise (two meshes of one file bound alike). */
function alike(a: THREE.Matrix4, b: THREE.Matrix4): boolean {
  for (let i = 0; i < 16; i++) if (Math.abs(a.elements[i] - b.elements[i]) > 1e-5 * Math.max(1, Math.abs(a.elements[i]))) return false;
  return true;
}

/**
 * Takes `animal`'s meshes apart as it stands now (call it with the animal in its rest pose, as loaded): every mesh but
 * those whose name or material's name `skip` matches (a horse's saddle), its points in the animal's space
 * (`animal.object`'s), its material's colour per vertex and picture (`map`, cut below its alpha test, both sides drawn
 * where it is double-sided). Plain meshes on a bone ride that bone. Throws on a mesh that is neither skinned nor on a bone.
 */
export function librarySkin(animal: LibraryAnimal, skip?: RegExp): LibrarySkin {
  const object = animal.object;
  object.updateMatrixWorld(true);
  const toAnimal = object.matrixWorld.clone().invert();
  const joints: LibraryJoint[] = [];
  const jointOf = (bone: THREE.Object3D, pre: THREE.Matrix4, post: THREE.Matrix4): number => {
    const k = joints.findIndex((j) => j.bone === bone && alike(j.pre, pre) && alike(j.post, post));
    if (k >= 0) return k;
    joints.push({ bone, pre, post, weight: 0 });
    return joints.length - 1;
  };
  const pieces: CrowdPiece[] = [];
  animal.model.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const material = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
    if (skip && (skip.test(mesh.name) || skip.test(material.name))) return;
    const g = mesh.geometry, pos = g.getAttribute("position"), nrm = g.getAttribute("normal"), uv = g.getAttribute("uv");
    const count = pos.count;
    // Points and normals in the animal's space, at rest.
    const place = toAnimal.clone().multiply(mesh.matrixWorld);
    _n.getNormalMatrix(place);
    const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3), uvs = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(place).toArray(positions, i * 3);
      if (nrm) _v.fromBufferAttribute(nrm, i).applyMatrix3(_n).normalize().toArray(normals, i * 3);
      if (uv) (uvs[i * 2] = uv.getX(i)), (uvs[i * 2 + 1] = uv.getY(i));
    }
    const jointsOut = new Uint16Array(count * 4), weights = new Float32Array(count * 4);
    const skinned = mesh as THREE.SkinnedMesh;
    if (skinned.isSkinnedMesh) {
      // Animal space ← mesh space at bind: (animal ← world) × mesh world × bind⁻¹; the bind's own matrices on the right.
      const pre = toAnimal.clone().multiply(mesh.matrixWorld).multiply(skinned.bindMatrixInverse);
      const back = place.clone().invert();
      const si = g.getAttribute("skinIndex"), sw = g.getAttribute("skinWeight");
      const bones = skinned.skeleton.bones, inverses = skinned.skeleton.boneInverses;
      const map = new Map<number, number>();
      for (let i = 0; i < count; i++) {
        let sum = 0;
        for (let k = 0; k < 4; k++) sum += sw.getComponent(i, k);
        for (let k = 0; k < 4; k++) {
          const w = sum > 0 ? sw.getComponent(i, k) / sum : k === 0 ? 1 : 0;
          if (w <= 0) continue;
          const b = si.getComponent(i, k);
          let j = map.get(b);
          if (j === undefined) {
            const post = inverses[b].clone().multiply(skinned.bindMatrix).multiply(back);
            j = jointOf(bones[b], pre, post);
            map.set(b, j);
          }
          jointsOut[i * 4 + k] = j;
          weights[i * 4 + k] = w;
          joints[j].weight += w;
        }
      }
    } else {
      // A plain mesh on a bone (antlers, eyes): it rides the nearest bone above it as it hangs there at rest.
      let bone: THREE.Object3D | null = mesh.parent;
      while (bone && !(bone as THREE.Bone).isBone) bone = bone.parent;
      if (!bone) throw new Error(`librarySkin: ${animal.id}'s mesh "${mesh.name}" is neither skinned nor on a bone`);
      const post = bone.matrixWorld.clone().invert().multiply(object.matrixWorld);
      const j = jointOf(bone, toAnimal.clone(), post);
      for (let i = 0; i < count; i++) {
        jointsOut[i * 4] = j;
        weights[i * 4] = 1;
      }
      joints[j].weight += count;
    }
    // The material's colour (linear) times its picture; vertex colours where the file has them.
    const col = g.getAttribute("color");
    _c.copy(material.color ?? _c.setRGB(1, 1, 1));
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      colors[i * 3] = _c.r * (col ? col.getX(i) : 1);
      colors[i * 3 + 1] = _c.g * (col ? col.getY(i) : 1);
      colors[i * 3 + 2] = _c.b * (col ? col.getZ(i) : 1);
    }
    const index = g.index;
    const indices = index ? Uint32Array.from(index.array as ArrayLike<number>) : Uint32Array.from({ length: count }, (_, i) => i);
    pieces.push({
      name: mesh.name, role: "library", positions, normals, uv: uvs, colors, skin: new Float32Array(count), clip: new Float32Array(count).fill(1),
      joints: jointsOut, weights, indices, hairMap: null, map: material.map ?? null,
      alphaCut: material.alphaTest > 0 ? material.alphaTest : material.transparent ? 0.5 : 0, twoSided: material.side === THREE.DoubleSide,
    });
  });
  if (!pieces.length) throw new Error(`librarySkin: ${animal.id} has no mesh to draw${skip ? ` (all skipped by ${skip})` : ""}`);
  return { pieces, joints };
}

/**
 * Which atlas bone each joint moves with, keeping at most `most`: the heaviest joints, and for each joint left out the
 * nearest kept joint above it (its bone's ancestors), or the heaviest. Returns the kept joints (atlas order) and
 * `boneOf` (per joint: its atlas bone).
 */
export function keepJoints(joints: readonly LibraryJoint[], most: number): { kept: number[]; boneOf: Int32Array } {
  const order = joints.map((_, i) => i).sort((a, b) => joints[b].weight - joints[a].weight || a - b);
  const keep = new Set(order.slice(0, most));
  const kept = [...keep].sort((a, b) => a - b);
  const boneOf = new Int32Array(joints.length);
  const atlas = new Map(kept.map((j, k) => [j, k]));
  for (let j = 0; j < joints.length; j++) {
    let to = atlas.get(j);
    for (let up = joints[j].bone.parent; to === undefined && up; up = up.parent) {
      const k = kept.find((i) => joints[i].bone === up);
      if (k !== undefined) to = atlas.get(k);
    }
    boneOf[j] = to ?? atlas.get(order[0])!;
  }
  return { kept, boneOf };
}
