// Holding things: a hand's grip frame, fingers closed around a handle, and the arm IK that brings the
// second hand to a two-handed weapon. Pure maths on joint positions (model space, metres), so every
// renderer (three, Engine) uses the same hold.
//
// Grip marks, the weapon side (see docs/using-actors.md, "Weapons in the hand"): a frame in the weapon's
// own space. `point` is the centre of the handle inside the fist, `axis` runs along the handle toward
// the business end (blade tip, axe head, upper bow limb), `edge` is the leading edge or striking face,
// and `thickness` is the handle's diameter where the hand sits.
import { type Quat, type Vec3, normalize, quatAxisAngle, quatConjugate, quatMul, sub } from "./math";
import { quatFromTo } from "./retarget";

/** Where and how a hand holds a weapon, in the weapon's own frame. */
export interface GripMark {
  point: Vec3;
  /** Along the handle toward the business end (unit). */
  axis: Vec3;
  /** The leading edge or striking face, across the handle (unit). */
  edge: Vec3;
  /** Diameter of the handle where the hand sits (m). */
  thickness: number;
}

/** An orthonormal frame: `y` along the handle, `z` toward the edge, `x` = y × z. */
export interface GripFrame {
  origin: Vec3;
  x: Vec3;
  y: Vec3;
  z: Vec3;
}

/** One hand's joints (model space, the pose they are in): the wrist and the bases of the fingers. */
export interface HandJoints {
  wrist: Vec3;
  index: Vec3;
  middle: Vec3;
  ring: Vec3;
  pinky: Vec3;
  /** Any point of the thumb (its tip or middle joint): tells the palm side. */
  thumb: Vec3;
}

/**
 * Where the handle sits from the finger bases (the knuckle joints): its surface this far into the palm
 * from the joints' centres, and its axis this far back toward the wrist. A closed hand's knuckles end up
 * about 3 cm from the axis of a 3 cm handle, so each finger bone can lie against it.
 */
const PALM_DEPTH = 0.008;
const BACK = 0.01;

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const rotate = (q: Quat, v: Vec3): Vec3 => {
  const p = quatMul(quatMul(q, [v[0], v[1], v[2], 0]), quatConjugate(q));
  return [p[0], p[1], p[2]];
};
/** `v` without its part along unit `n`, normalised. */
const across = (v: Vec3, n: Vec3): Vec3 => normalize(sub(v, scale(n, dot(v, n))));

/**
 * The grip frame of a hand closed around a handle `thickness` thick: the handle's centre line inside the
 * fist (`origin`, `y`) and the direction the knuckles face (`z`, where the edge goes). The same rule for
 * both hands: `y` points from the little finger to the index (toward the thumb), so the business end of a
 * weapon held normally sticks out above the thumb; a reverse grip holds the weapon with its axis turned.
 */
export function handGripFrame(h: HandJoints, thickness: number): GripFrame {
  const r = thickness / 2;
  const knuckles = scale(add(add(h.index, h.middle), add(h.ring, h.pinky)), 0.25);
  const side = normalize(sub(h.index, h.pinky));
  const fwd = across(sub(knuckles, h.wrist), side);
  let palm = normalize(cross(side, fwd));
  if (dot(palm, sub(h.thumb, knuckles)) < 0) palm = scale(palm, -1);
  // The handle runs along the knuckles (which slant across the hand, so it lies diagonally in the palm).
  const y = side;
  const z = fwd;
  // From the line through the index and little finger knuckles (the middle ones stand a little further out).
  const base = scale(add(h.index, h.pinky), 0.5);
  const origin = add(base, add(scale(palm, PALM_DEPTH + r), scale(fwd, -BACK)));
  return { origin, x: cross(y, z), y, z };
}

/**
 * A grip frame turned end for end: the business end sticks out below the little finger, as a dagger in a
 * reverse grip (and the edge faces the other way).
 */
export function reverseFrame(f: GripFrame): GripFrame {
  const y = scale(f.y, -1);
  const z = scale(f.z, -1);
  return { origin: f.origin, x: cross(y, z), y, z };
}

/**
 * How a strapped shield sits on the arm: the turn about the handle (degrees, as `weaponInHand` takes it)
 * and whether the grip is reversed, so that its `strap` point (weapon space) lies toward the `elbow`
 * along the forearm and its face (the mark's +Z) points the way the back of the hand does (`back`, a
 * direction): the board lies against the back of the hand and the forearm, the fingers close round the
 * handle from the side away from it.
 */
export function fitStrap(hand: GripFrame, mark: GripMark, strap: Vec3, elbow: Vec3, back: Vec3): { turn: number; reverse: boolean } {
  const face = markFrame(mark).z;
  const toElbow = normalize(sub(elbow, hand.origin));
  const p = normalize(back);
  let best = { turn: 0, reverse: false, score: -Infinity };
  for (const reverse of [false, true]) {
    const f = reverse ? reverseFrame(hand) : hand;
    for (let turn = 0; turn < 360; turn += 5) {
      const { rotation, position } = weaponInHand(f, mark, turn);
      const s = add(rotate(rotation, strap), position);
      const score = dot(normalize(sub(s, f.origin)), toElbow) + dot(rotate(rotation, face), p);
      if (score > best.score) best = { turn, reverse, score };
    }
  }
  return { turn: best.turn, reverse: best.reverse };
}

/** The weapon's own frame at a grip mark. */
export function markFrame(m: GripMark): GripFrame {
  const y = normalize(m.axis);
  const z = across(m.edge, y);
  return { origin: m.point, x: cross(y, z), y, z };
}

/**
 * The weapon's rotation and position in the space of `hand` (a hand grip frame), so that `mark` lies on
 * it: `weaponPoint = hand.origin + q * (p - mark.point)`. `turn` (degrees) turns the weapon about the
 * handle (180: edge toward the palm).
 */
export function weaponInHand(hand: GripFrame, mark: GripMark, turn = 0): { rotation: Quat; position: Vec3 } {
  const w = markFrame(mark);
  // Rotation taking the weapon frame (x, y, z) onto the hand frame.
  const q1 = quatFromTo(w.y, hand.y);
  const z1 = rotate(q1, w.z);
  const zt = turn ? rotate(quatAxisAngle(hand.y, (turn * Math.PI) / 180), hand.z) : hand.z;
  const ang = Math.atan2(dot(cross(z1, zt), hand.y), dot(z1, zt));
  const rotation = quatMul(quatAxisAngle(hand.y, ang), q1);
  return { rotation, position: sub(hand.origin, rotate(rotation, mark.point)) };
}

/** One joint's bend for a closing hand: about `axis` (model space, in the chain as bent so far) by `angle` (radians). */
export interface JointBend {
  axis: Vec3;
  angle: number;
}

/** The thumb closes over the closed fingers: around the handle widened by this much (m, two finger radii less the pads). */
export const THUMB_OVER = 0.013;
/** Fingers are this thick (m), measured from the bone's line. */
export const FINGER_RADIUS = 0.0085;
/** How far a finger pad gives against a handle (m). */
const PAD = 0.004;
/** The most a finger turns sideways to close beside its neighbours (radians). */
const SPREAD = (15 * Math.PI) / 180;

/**
 * Closes one finger (or the thumb) around a handle: `chain` is its joints from the base to the tip end
 * (n + 1 points for n bones), the handle a line through `origin` along unit `axis` of `radius`. Joint by
 * joint from the base, each bone turns toward the handle until it lies against it (or the joint reaches
 * its limit, `limits`, radians per joint), carrying the rest of the finger with it; a bone that already
 * cuts into the handle opens until it lies against it. The finger wraps around the handle like a hand
 * closed on it. With `options.palm` the chain starts at the finger's palm bone (metacarpal), which first
 * cups the palm toward the handle (up to its limit), as a fist does. With `options.straighten` the first
 * finger bone first turns to cross the handle square, by at most `options.spread` radians (default 15
 * degrees). Returns each
 * joint's bend, base first.
 */
export function wrapFinger(chain: Vec3[], origin: Vec3, axis: Vec3, radius: number, limits: number[], options: { palm?: boolean; straighten?: boolean; spread?: number; fingerRadius?: number } = {}): JointBend[] {
  const fingerRadius = options.fingerRadius ?? FINGER_RADIUS;
  const p = chain.map((v) => [...v] as Vec3);
  const n = p.length - 1;
  const reach = radius + fingerRadius;
  const out: JointBend[] = [];
  const step = (0.5 * Math.PI) / 180;
  const OPEN = (40 * Math.PI) / 180;
  for (let j = 0; j < n; j++) {
    // A finger's first bone first turns sideways to cross the handle square (fingers close side by side,
    // not fanned out along the handle), by at most SPREAD.
    let spread: Quat = [0, 0, 0, 1];
    if (options.straighten && j === (options.palm ? 1 : 0)) {
      const dir = normalize(sub(p[j + 1], p[j]));
      const square = across(dir, axis);
      const c = cross(dir, square);
      const angle = Math.min(Math.atan2(Math.hypot(...c), dot(dir, square)), options.spread ?? SPREAD);
      if (angle > 1e-4) {
        spread = quatAxisAngle(normalize(c), angle);
        for (let k = j + 1; k <= n; k++) p[k] = add(p[j], rotate(spread, sub(p[k], p[j])));
      }
    }
    // Bend about the axis across the bone and the way to the handle's line.
    let bend = cross(sub(p[j + 1], p[j]), sub(closestOnLine(p[j + 1], origin, axis), p[j]));
    if (Math.hypot(...bend) < 1e-12) {
      out.push({ axis: [1, 0, 0], angle: 0 });
      continue;
    }
    bend = normalize(bend);
    const limit = limits[j] ?? limits[limits.length - 1] ?? Math.PI / 2;
    const rest = p.slice(j + 1);
    const at = (angle: number): Vec3[] => {
      const q = quatAxisAngle(bend, angle);
      return rest.map((v) => add(p[j], rotate(q, sub(v, p[j]))));
    };
    // The bone's own part beyond its joint (the joint itself may already lie against the handle).
    // Past the first bone the finger pads give a little (PAD), so the finger hugs the handle.
    const need = j === (options.palm ? 1 : 0) ? reach : reach - PAD;
    const clear = (pts: Vec3[]) => segmentLineDistance(add(p[j], scale(sub(pts[0], p[j]), 0.3)), pts[0], origin, axis) >= need;
    let angle = 0;
    if (options.palm && j === 0) {
      // A palm bone (metacarpal): it cups the palm toward the handle until the knuckle stands where the
      // finger's first bone can lie against the handle about its middle.
      const len = Math.hypot(...sub(p[2], p[1]));
      const want = Math.sqrt(reach * reach + (len / 2) ** 2);
      const dist = (pts: Vec3[]) => Math.hypot(...sub(pts[0], closestOnLine(pts[0], origin, axis)));
      while (angle + step <= limit && dist(at(angle + step)) >= want && dist(at(angle + step)) < dist(at(angle))) angle += step;
    } else if (clear(at(0))) {
      while (angle + step <= limit && clear(at(angle + step))) angle += step;
    } else {
      while (angle - step >= -OPEN && !clear(at(angle))) angle -= step;
    }
    const moved = at(angle);
    for (let k = j + 1; k <= n; k++) p[k] = moved[k - j - 1];
    out.push(spread[3] < 1 ? axisAngleOf(quatMul(quatAxisAngle(bend, angle), spread)) : { axis: bend, angle });
  }
  return out;
}

/** Where a chain's joints end up after `bends` (as `wrapFinger` returns them). */
export function bentChain(chain: Vec3[], bends: JointBend[]): Vec3[] {
  const p = chain.map((v) => [...v] as Vec3);
  bends.forEach((b, j) => {
    const q = quatAxisAngle(b.axis, b.angle);
    for (let k = j + 1; k < p.length; k++) p[k] = add(p[j], rotate(q, sub(p[k], p[j])));
  });
  return p;
}

/**
 * Closes the thumb over a closed hand: its first joint swings the thumb so its tip points at `aim` (on
 * the closed index and middle fingers), by at most `limits[0]`; the other joints then curl toward the
 * handle (`origin`, `axis`) widened by the fingers under the thumb (`radius`), as `wrapFinger` does.
 */
export function wrapThumb(chain: Vec3[], aim: Vec3, origin: Vec3, axis: Vec3, radius: number, limits: number[]): JointBend[] {
  const from = normalize(sub(chain[chain.length - 1], chain[0]));
  const to = normalize(sub(aim, chain[0]));
  const c = cross(from, to);
  const angle = Math.min(Math.atan2(Math.hypot(...c), dot(from, to)), limits[0]);
  const first: JointBend = Math.hypot(...c) > 1e-9 ? { axis: normalize(c), angle } : { axis: [1, 0, 0], angle: 0 };
  const swung = bentChain(chain, [first]);
  const rest = wrapFinger(swung.slice(1), origin, axis, radius, limits.slice(1));
  return [first, ...rest];
}

/** Axis and angle of a rotation. */
function axisAngleOf(q: Quat): JointBend {
  const w = Math.min(1, Math.max(-1, q[3]));
  const s = Math.sqrt(1 - w * w);
  return s < 1e-9 ? { axis: [1, 0, 0], angle: 0 } : { axis: [q[0] / s, q[1] / s, q[2] / s], angle: 2 * Math.acos(w) };
}

function closestOnLine(p: Vec3, origin: Vec3, axis: Vec3): Vec3 {
  return add(origin, scale(axis, dot(sub(p, origin), axis)));
}

/** Distance between segment a-b and the line through `origin` along unit `axis`. */
export function segmentLineDistance(a: Vec3, b: Vec3, origin: Vec3, axis: Vec3): number {
  // Distance from the line, as a function of t along the segment, is |perp(a) + t perp(b - a)|.
  const pa = sub(sub(a, origin), scale(axis, dot(sub(a, origin), axis)));
  const d = sub(b, a);
  const pd = sub(d, scale(axis, dot(d, axis)));
  const dd = dot(pd, pd);
  const t = dd > 1e-12 ? Math.min(1, Math.max(0, -dot(pa, pd) / dd)) : 0;
  return Math.hypot(...add(pa, scale(pd, t)));
}

/** Bend limits per joint (degrees): base, middle, tip. The thumb's first joint swings it across the palm. */
export const FINGER_LIMITS: Record<string, [number, number, number]> = {
  index: [90, 100, 75],
  middle: [90, 100, 75],
  ring: [95, 100, 75],
  pinky: [100, 100, 75],
  thumb: [70, 40, 60],
};

/** How far each finger's palm bone (metacarpal) may cup toward a handle (degrees); the outer ones move most. */
export const PALM_LIMITS: Record<string, number> = { index: 4, middle: 8, ring: 14, pinky: 20 };

/**
 * Two-bone IK (an arm: shoulder `a`, elbow `b`, wrist `c`): the rotations that bring `c` to `target`
 * with the elbow bent toward `pole`. Returns `upper`, to turn the whole arm about `a`, then `lower`, to
 * turn the forearm about the elbow where `upper` put it (model-space rotations). An unreachable target is
 * reached for along a straight arm.
 */
export function twoBoneIk(a: Vec3, b: Vec3, c: Vec3, target: Vec3, pole: Vec3): { upper: Quat; lower: Quat } {
  const l1 = Math.hypot(...sub(b, a)), l2 = Math.hypot(...sub(c, b));
  const toT = sub(target, a);
  const d = Math.min(Math.max(Math.hypot(...toT), Math.abs(l1 - l2) + 1e-5), l1 + l2 - 1e-5);
  const u = normalize(toT);
  let w = sub(sub(pole, a), scale(u, dot(sub(pole, a), u)));
  if (Math.hypot(...w) < 1e-6) w = sub(sub(b, a), scale(u, dot(sub(b, a), u)));
  if (Math.hypot(...w) < 1e-6) w = Math.abs(u[1]) < 0.9 ? cross(u, [0, 1, 0]) : cross(u, [1, 0, 0]);
  w = normalize(w);
  const cosA = Math.min(1, Math.max(-1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)));
  const sinA = Math.sqrt(1 - cosA * cosA);
  const elbow = add(a, scale(add(scale(u, cosA), scale(w, sinA)), l1));
  const upper = quatFromTo(normalize(sub(b, a)), normalize(sub(elbow, a)));
  const c1 = add(a, rotate(upper, sub(c, a)));
  const lower = quatFromTo(normalize(sub(c1, elbow)), normalize(sub(add(a, scale(u, d)), elbow)));
  return { upper, lower };
}

/**
 * How far a bow's string follows the drawing hand, and how the bow turns in the fist so the string takes
 * the hand in. `hand` (the point between the drawing fingers) and `nock` (where the arrow sits on the
 * string at rest) are in the bow's grip frame: +Y up the bow, +Z its aim. `draw` is 0 at rest and 1 with
 * the string in the hand; `turn` (radians, about +Y) and then `pitch` (about +X) are how far the bow must
 * turn on its handle for the hand to lie behind it, level with the nock. The string goes with the hand
 * while the hand is behind the string within a bow's reach and the turns stay small, and snaps back when
 * the hand moves away.
 */
export function bowDraw(hand: Vec3, nock: Vec3): { draw: number; turn: number; pitch: number } {
  const [x, y, z] = hand;
  const back = Math.hypot(x, z);
  const turn = -Math.atan2(x, -z);
  const pitch = Math.atan2(y - nock[1], back);
  const pull = back + nock[2];
  const ramp = (v: number, a: number, b: number) => Math.min(1, Math.max(0, (v - a) / (b - a)));
  const deg = (r: number) => (Math.abs(r) * 180) / Math.PI;
  const draw = ramp(pull, -0.02, 0.03) * (1 - ramp(deg(turn), 35, 50)) * (1 - ramp(deg(pitch), 25, 35)) * (1 - ramp(pull, 0.8, 0.9));
  return { draw, turn, pitch };
}
