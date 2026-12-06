// Weapons and tools in the hand (MetaHuman and any skeleton with game-engine hand bones: hand_r,
// index_01_r … pinky_03_r, thumb_01_r … thumb_03_r, upperarm_l, lowerarm_l). The maths is @actors/core's
// grip module, so the Engine side holds things the same way.
//
//   holds.hold(sword, { point: [0, 0, 0], axis: [0, 1, 0], edge: [0, 0, 1], thickness: 0.032 });
//   holds.hold(greatsword, mainMark, { second: pommelMark });   // left hand on the second grip by IK
//
// The weapon becomes a child of the hand bone, placed so its grip mark lies along the closed fist; the
// fingers close around the handle by its thickness (replacing the clip's finger pose for that hand); a
// second grip mark brings the other hand to the weapon with two-bone arm IK every frame.
import * as THREE from "three";
import { FINGER_LIMITS, bowDraw, fitStrap, type GripFrame, type GripMark, type HandJoints, type JointBend, PALM_LIMITS, THUMB_OVER, type Vec3, bentChain, handGripFrame, markFrame, reverseFrame, twoBoneIk, weaponInHand, wrapFinger, wrapThumb } from "@actors/core";

export type Side = "l" | "r";

/** What a holder needs from its character: bones by name and their rest pose in model space. */
export interface HoldRig {
  bone(name: string): THREE.Bone | undefined;
  /** Rest-pose model matrix of a bone (model space = the character's `object`). */
  restModel(name: string): THREE.Matrix4 | undefined;
  /** Rest-pose local rotation of a bone. */
  restLocal(name: string): THREE.Quaternion | undefined;
  /** The character's root object (model space). */
  readonly object: THREE.Object3D;
}

export interface HoldOptions {
  /** Hand holding the main grip (default "r"). */
  hand?: Side;
  /** Turn of the weapon about its handle, degrees (180: edge toward the palm). */
  turn?: number;
  /**
   * Wrist tilt, degrees: the hand bends sideways at the wrist (about the palm's normal) on top of what the
   * clip does, so the business end leans toward the knuckles for positive angles (the wrist toward the
   * little finger, as a fighter cocks it to point a blade at the foe). Clips made for a weapon in hand
   * often want 15 to 30; the hand keeps its grip on the handle.
   */
  tilt?: number;
  /** Reverse grip: the business end sticks out below the little finger. */
  reverse?: boolean;
  /**
   * The strap of a shield (its "strap" mark): the shield then turns on the handle by itself so the strap
   * lies on the forearm and the board against the back of the hand and arm, face out (`turn` and
   * `reverse` are chosen for it).
   */
  strap?: GripMark;
  /** Grip mark for the other hand: it is brought there by arm IK every frame. */
  second?: GripMark;
  /**
   * A bow: the string mesh (hidden and drawn live), the marks where it meets the limbs and where the arrow
   * nocks at rest. The other hand draws the string when it comes back behind the nock; `arrow` (its nock
   * at its origin, +Y toward the head) is shown on the string while it is drawn.
   */
  bow?: { string?: THREE.Object3D; tip: GripMark; tip2: GripMark; nock: GripMark; arrow?: THREE.Object3D };
  /** Turn of the other hand about the handle at its grip, degrees. */
  secondTurn?: number;
  /** How much the other hand follows the weapon (0..1, default 1). */
  secondWeight?: number;
}

interface Held {
  object: THREE.Object3D;
  mark: GripMark;
  options: HoldOptions;
  /** Finger bones and their rotation from the rest pose (local), per hand. */
  bends: { bone: THREE.Bone; rest: THREE.Quaternion; delta: THREE.Quaternion }[];
  /** The other hand's grip frame in its hand bone's space, and its finger bends. */
  secondGrip?: THREE.Matrix4;
  secondBends: { bone: THREE.Bone; rest: THREE.Quaternion; delta: THREE.Quaternion }[];
  /** The wrist tilt as a turn in the hand bone's own space, and the hand's turn before and after it last frame. */
  tilt?: { hand: THREE.Bone; q: THREE.Quaternion; before?: THREE.Quaternion; after?: THREE.Quaternion };
  /** The live string of a bow: two thin segments, tip to the drawing point to tip2 (in the bow's space). */
  string?: { upper: THREE.Mesh; lower: THREE.Mesh; draw: number; base: THREE.Matrix4 };
}

const FINGERS = ["index", "middle", "ring", "pinky", "thumb"] as const;
const other = (s: Side): Side => (s === "l" ? "r" : "l");
const v3 = (v: THREE.Vector3): Vec3 => [v.x, v.y, v.z];
const frameMatrix = (f: GripFrame): THREE.Matrix4 =>
  new THREE.Matrix4().makeBasis(new THREE.Vector3(...f.x), new THREE.Vector3(...f.y), new THREE.Vector3(...f.z)).setPosition(...f.origin);

/** Weapons and tools held by one character. */
export class Holds {
  private readonly held = new Map<Side, Held>();

  constructor(private readonly rig: HoldRig) {}

  /** Puts `object` in a hand (see HoldOptions). Whatever that hand held before is let go. */
  hold(object: THREE.Object3D, mark: GripMark, options: HoldOptions = {}): void {
    const side = options.hand ?? "r";
    this.release(side);
    if (options.second) this.release(other(side));
    const held: Held = { object, mark, options, bends: [], secondBends: [] };
    this.held.set(side, held);
    this.fit(side, held);
  }

  /** Lets go of what a hand holds (the object is taken off the hand; it is not disposed). */
  release(hand: Side = "r"): THREE.Object3D | undefined {
    const held = this.held.get(hand);
    if (!held) return undefined;
    held.object.removeFromParent();
    if (held.string) {
      held.string.upper.removeFromParent();
      held.string.lower.removeFromParent();
      held.string.upper.geometry.dispose();
      if (held.options.bow?.string) held.options.bow.string.visible = true;
      held.options.bow?.arrow?.removeFromParent();
    }
    for (const b of [...held.bends, ...held.secondBends]) b.bone.quaternion.copy(b.rest);
    const t = held.tilt;
    if (t?.after && t.hand.quaternion.equals(t.after)) t.hand.quaternion.copy(t.before!);
    this.held.delete(hand);
    return held.object;
  }

  /** What a hand holds, if anything. */
  holding(hand: Side = "r"): THREE.Object3D | undefined {
    return this.held.get(hand)?.object;
  }

  /** Whether a hand is busy (holding, or on another hand's weapon). */
  busy(hand: Side): boolean {
    if (this.held.has(hand)) return true;
    const o = this.held.get(other(hand));
    return !!o?.options.second;
  }

  /** Call after the rest pose changed (body shape): grips are fitted again. */
  refit(): void {
    for (const [side, held] of this.held) this.fit(side, held);
  }

  /** Call every frame after the animation posed the skeleton: closes the hands and moves the second hand. */
  update(): void {
    for (const [side, held] of this.held) {
      for (const b of held.bends) b.bone.quaternion.copy(b.rest).multiply(b.delta);
      const t = held.tilt;
      if (t) {
        // On top of the clip's wrist; when nothing set the hand since last frame, from the same start again.
        const q = t.hand.quaternion;
        const before = t.after && q.equals(t.after) ? t.before! : q.clone();
        q.copy(before).multiply(t.q);
        t.before = before;
        t.after = q.clone();
      }
      if (held.options.second && held.secondGrip) this.reach(other(side), held);
      if (held.options.bow) this.drawString(side, held);
    }
  }

  /** How far the bow in hand `side` is drawn (0..1), from the last update. */
  drawn(side: Side = "l"): number {
    return this.held.get(side)?.string?.draw ?? 0;
  }

  /** The bow's string through the drawing hand (or straight at rest), and the arrow on it. */
  private drawString(side: Side, held: Held): void {
    const bow = held.options.bow!;
    if (!held.string) {
      const material = bow.string instanceof THREE.Mesh ? bow.string.material : new THREE.MeshStandardMaterial({ color: 0xd8d0b8, roughness: 0.8 });
      // A unit segment along +Y from its origin, scaled to each half of the string.
      const geometry = new THREE.CylinderGeometry(0.0015, 0.0015, 1, 6).translate(0, 0.5, 0);
      held.string = { upper: new THREE.Mesh(geometry, material), lower: new THREE.Mesh(geometry, material), draw: 0, base: held.object.matrix.clone() };
      held.object.add(held.string.upper, held.string.lower);
      if (bow.string) bow.string.visible = false;
      if (bow.arrow) held.object.add(bow.arrow);
    }
    const str = held.string;
    const fingers = ["index_03", "middle_03"].map((n) => this.rig.bone(`${n}_${other(side)}`));
    // The bow sits in the hand as fitted; it may turn on its handle toward the drawing hand.
    held.object.matrix.copy(str.base);
    this.rig.object.updateMatrixWorld(true);
    const mark = frameMatrix(markFrame(held.mark));
    const toMark = held.object.matrixWorld.clone().multiply(mark).invert();
    const nockM = new THREE.Vector3(...bow.nock.point).applyMatrix4(mark.clone().invert());
    let draw = 0;
    let hand = nockM.clone();
    if (fingers.every(Boolean)) {
      const h = new THREE.Vector3();
      for (const f of fingers) h.add(f!.getWorldPosition(new THREE.Vector3()).multiplyScalar(0.5));
      h.applyMatrix4(toMark);
      const d = bowDraw(v3(h), v3(nockM));
      draw = d.draw;
      if (draw > 0) {
        // Turn the bow in the fist (about the handle, then across it) by as much as it is drawn.
        const turn = new THREE.Matrix4().makeRotationY(d.turn * draw).multiply(new THREE.Matrix4().makeRotationX(d.pitch * draw));
        held.object.matrix.copy(str.base).multiply(mark).multiply(turn).multiply(mark.clone().invert());
        held.object.updateMatrixWorld(true);
        hand = h.applyMatrix4(turn.clone().invert());
      }
    }
    str.draw = draw;
    // In the bow's own space: the string's middle between rest and the hand.
    const mid = nockM.clone().lerp(hand, draw).applyMatrix4(mark);
    const nock = new THREE.Vector3(...bow.nock.point);
    const span = (m: THREE.Mesh, a: THREE.Vector3, b: THREE.Vector3) => {
      const d = b.clone().sub(a);
      m.position.copy(a);
      m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.clone().normalize());
      m.scale.set(1, d.length(), 1);
    };
    span(str.upper, mid, new THREE.Vector3(...bow.tip.point));
    span(str.lower, mid, new THREE.Vector3(...bow.tip2.point));
    if (bow.arrow) {
      // Nock on the string, the shaft over the bow hand toward the aim.
      const rest = new THREE.Vector3(...held.mark.point).addScaledVector(new THREE.Vector3(...markFrame(held.mark).y), 0.05);
      bow.arrow.visible = str.draw > 0.5 && mid.distanceTo(nock) > 0.05;
      bow.arrow.position.copy(mid);
      bow.arrow.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), rest.sub(mid).normalize());
    }
  }

  // ---------------------------------------------------------------- setup

  private joints(side: Side): HandJoints | undefined {
    const at = (n: string) => {
      const m = this.rig.restModel(`${n}_${side}`);
      return m ? v3(new THREE.Vector3().setFromMatrixPosition(m)) : undefined;
    };
    const wrist = at("hand"), index = at("index_01"), middle = at("middle_01"), ring = at("ring_01"), pinky = at("pinky_01"), thumb = at("thumb_03");
    if (!wrist || !index || !middle || !ring || !pinky || !thumb) return undefined;
    return { wrist, index, middle, ring, pinky, thumb };
  }

  /** The grip frame of a hand (model space, rest pose) for a handle `thickness` thick. */
  gripFrame(side: Side, thickness: number): GripFrame | undefined {
    const j = this.joints(side);
    return j && handGripFrame(j, thickness);
  }

  private fit(side: Side, held: Held): void {
    const hand = this.rig.bone(`hand_${side}`);
    const handRest = this.rig.restModel(`hand_${side}`);
    const plain = this.gripFrame(side, held.mark.thickness);
    if (!hand || !handRest || !plain) throw new Error(`hold: this skeleton has no ${side === "r" ? "right" : "left"} hand with finger bones`);
    let { turn = 0, reverse = false } = held.options;
    const strap = held.options.strap;
    const elbow = this.rig.restModel(`lowerarm_${side}`);
    const joints = this.joints(side);
    if (strap && elbow && joints) {
      // The palm faces the thumb side of the knuckles' plane; the board lies against the back of the hand.
      const knuckles = new THREE.Vector3();
      for (const j of [joints.index, joints.middle, joints.ring, joints.pinky]) knuckles.add(new THREE.Vector3(...j).multiplyScalar(0.25));
      const toThumb = new THREE.Vector3(...joints.thumb).sub(knuckles);
      const x = new THREE.Vector3(...plain.x);
      const back = v3(x.multiplyScalar(-(Math.sign(x.dot(toThumb)) || 1)));
      ({ turn, reverse } = fitStrap(plain, held.mark, strap.point, v3(new THREE.Vector3().setFromMatrixPosition(elbow)), back));
    }
    const frame = reverse ? reverseFrame(plain) : plain;
    // The weapon in model space at rest, then in the hand bone's space.
    const { rotation, position } = weaponInHand(frame, held.mark, turn);
    const model = new THREE.Matrix4().compose(new THREE.Vector3(...position), new THREE.Quaternion(...rotation), new THREE.Vector3(1, 1, 1));
    const local = handRest.clone().invert().multiply(model);
    held.object.matrixAutoUpdate = false;
    held.object.matrix.copy(local);
    if (held.string) held.string.base.copy(local);
    hand.add(held.object);
    held.bends = this.bends(side, frame, held.mark.thickness);
    held.tilt = undefined;
    if (held.options.tilt) {
      // About the palm's normal, in the hand bone's own space (a turn at the wrist).
      const restQ = new THREE.Quaternion();
      handRest.decompose(new THREE.Vector3(), restQ, new THREE.Vector3());
      const axis = new THREE.Vector3(...frame.x).applyQuaternion(restQ.invert()).normalize();
      held.tilt = { hand, q: new THREE.Quaternion().setFromAxisAngle(axis, (held.options.tilt * Math.PI) / 180) };
    }
    held.secondBends = [];
    held.secondGrip = undefined;
    const second = held.options.second;
    if (second) {
      const s = other(side);
      const sFrame = this.gripFrame(s, second.thickness);
      const sRest = this.rig.restModel(`hand_${s}`);
      if (sFrame && sRest) {
        held.secondGrip = sRest.clone().invert().multiply(frameMatrix(sFrame));
        held.secondBends = this.bends(s, sFrame, second.thickness);
      }
    }
  }

  /** Finger bends that close a hand around a handle on its grip frame (local rotations from rest). */
  private bends(side: Side, frame: GripFrame, thickness: number): Held["bends"] {
    const out: Held["bends"] = [];
    const radius = thickness / 2;
    const closed: Record<string, Vec3[]> = {};
    for (const finger of FINGERS) {
      // Fingers start at their palm bone, which cups toward the handle; the thumb at its first bone.
      const palm = finger !== "thumb" && !!this.rig.bone(`${finger}_metacarpal_${side}`);
      const names = [...(palm ? [`${finger}_metacarpal_${side}`] : []), ...[1, 2, 3].map((i) => `${finger}_0${i}_${side}`)];
      const bones = names.map((n) => this.rig.bone(n));
      const rests = names.map((n) => this.rig.restModel(n));
      if (bones.some((b) => !b) || rests.some((m) => !m)) continue;
      const pts = rests.map((m) => v3(new THREE.Vector3().setFromMatrixPosition(m!)));
      // The tip: the last bone carried on as far as the one before it, a little shorter.
      const last = pts.length - 1;
      pts.push(pts[last].map((v, k) => v + (v - pts[last - 1][k]) * 0.8) as Vec3);
      const limits = [...(palm ? [PALM_LIMITS[finger]] : []), ...FINGER_LIMITS[finger]].map((d) => (d * Math.PI) / 180);
      let result: JointBend[];
      if (finger === "thumb") {
        // The thumb closes over the index and middle fingers, as they lie closed around the handle.
        const over = ["index", "middle"].map((f) => closed[f]).filter(Boolean);
        if (!over.length) continue;
        const mid = over.map((c) => c.length - 3).map((i, n) => over[n][i].map((v, k) => (v + over[n][i + 1][k]) / 2));
        const aim = mid.reduce((a, m) => a.map((v, k) => v + m[k] / mid.length), [0, 0, 0]) as Vec3;
        result = wrapThumb(pts, aim, frame.origin, frame.y, radius + THUMB_OVER, limits);
      } else {
        result = wrapFinger(pts, frame.origin, frame.y, radius, limits, { palm, straighten: true });
        closed[finger] = bentChain(pts, result);
      }
      // Model-space bends (each in the chain as bent so far) as local rotations from rest.
      const acc = new THREE.Quaternion();
      result.forEach((bend, j) => {
        const restQ = new THREE.Quaternion();
        rests[j]!.decompose(new THREE.Vector3(), restQ, new THREE.Vector3());
        const now = acc.clone().multiply(restQ);
        const axis = new THREE.Vector3(...bend.axis).applyQuaternion(now.clone().invert());
        const delta = new THREE.Quaternion().setFromAxisAngle(axis.normalize(), bend.angle);
        const restLocal = this.rig.restLocal(names[j])!;
        out.push({ bone: bones[j]!, rest: restLocal.clone(), delta });
        acc.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...bend.axis), bend.angle));
      });
    }
    return out;
  }

  // ---------------------------------------------------------------- every frame

  /** Brings hand `side` onto the second grip of `held` (two-bone IK on the arm, then the hand's turn). */
  private reach(side: Side, held: Held): void {
    const upper = this.rig.bone(`upperarm_${side}`), lower = this.rig.bone(`lowerarm_${side}`), hand = this.rig.bone(`hand_${side}`);
    if (!upper || !lower || !hand || !held.secondGrip) return;
    for (const b of held.secondBends) b.bone.quaternion.copy(b.rest).multiply(b.delta);
    const weight = held.options.secondWeight ?? 1;
    if (weight <= 0) return;
    this.rig.object.updateMatrixWorld(true);
    // Where the hand bone must be: the second grip mark's frame (world), less the hand's own grip offset.
    const second = held.options.second!;
    const sf = markFrame(second);
    let markM = frameMatrix(sf);
    const turn = held.options.secondTurn ?? 0;
    if (turn) markM = markM.multiply(new THREE.Matrix4().makeRotationY((turn * Math.PI) / 180));
    const want = held.object.matrixWorld.clone().multiply(markM).multiply(held.secondGrip.clone().invert());
    const wantPos = new THREE.Vector3(), wantQ = new THREE.Quaternion(), s = new THREE.Vector3();
    want.decompose(wantPos, wantQ, s);
    const a = upper.getWorldPosition(new THREE.Vector3());
    const b = lower.getWorldPosition(new THREE.Vector3());
    const c = hand.getWorldPosition(new THREE.Vector3());
    const target = c.clone().lerp(wantPos, weight);
    // Keep the elbow where the clip bends it: the pole is the elbow pushed out from the shoulder-wrist line.
    const mid = a.clone().add(c).multiplyScalar(0.5);
    const pole = b.clone().add(b.clone().sub(mid));
    const ik = twoBoneIk(v3(a), v3(b), v3(c), v3(target), v3(pole));
    const turnBone = (bone: THREE.Bone, q: THREE.Quaternion) => {
      const world = bone.getWorldQuaternion(new THREE.Quaternion());
      const parent = bone.parent!.getWorldQuaternion(new THREE.Quaternion());
      bone.quaternion.copy(parent.invert().multiply(q.multiply(world)));
      bone.updateMatrixWorld(true);
    };
    turnBone(upper, new THREE.Quaternion(...ik.upper));
    turnBone(lower, new THREE.Quaternion(...ik.lower));
    // The hand turns to the handle.
    const handWorld = hand.getWorldQuaternion(new THREE.Quaternion());
    const goal = handWorld.clone().slerp(wantQ, weight);
    const parent = hand.parent!.getWorldQuaternion(new THREE.Quaternion());
    hand.quaternion.copy(parent.invert().multiply(goal));
    hand.updateMatrixWorld(true);
  }
}

/** Grip marks read from a weapon model (glTF empty nodes "grip", "grip2", "tip", "nock", "strap", "sheath"). */
export interface WeaponMarks {
  grip?: GripMark;
  grip2?: GripMark;
  /** Other marks as frames in the weapon's space (origin, axis +Y, edge +Z). */
  frames: Record<string, GripMark>;
}

/**
 * Reads the grip marks of a weapon loaded from glTF (`root`: the loaded scene). Each mark is an empty
 * node whose frame is the mark: origin where the hand holds, +Y along the handle toward the business
 * end, +Z the leading edge; glTF extras {"thickness": m} on "grip" and "grip2" give the handle's width.
 */
export function readGripMarks(root: THREE.Object3D): WeaponMarks {
  root.updateMatrixWorld(true);
  const inv = root.matrixWorld.clone().invert();
  const out: WeaponMarks = { frames: {} };
  root.traverse((o) => {
    const name = o.name.toLowerCase();
    if (!/^(grip2?|tip2?|nock|strap|sheath)$/.test(name)) return;
    const m = inv.clone().multiply(o.matrixWorld);
    const e = m.elements;
    const mark: GripMark = {
      point: [e[12], e[13], e[14]],
      axis: new THREE.Vector3(e[4], e[5], e[6]).normalize().toArray() as Vec3,
      edge: new THREE.Vector3(e[8], e[9], e[10]).normalize().toArray() as Vec3,
      thickness: Number((o.userData as { thickness?: number }).thickness ?? 0.032),
    };
    out.frames[name] = mark;
    if (name === "grip") out.grip = mark;
    if (name === "grip2") out.grip2 = mark;
  });
  return out;
}
