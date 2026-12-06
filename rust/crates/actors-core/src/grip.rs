//! Holding things: a hand's grip frame, fingers closed around a handle, and the arm IK that brings
//! the second hand to a two-handed weapon. Pure maths on joint positions (model space, metres).
//! Mirrors `packages/core/src/grip.ts`.
//!
//! Grip marks, the weapon side: a frame in the weapon's own space. `point` is the centre of the
//! handle inside the fist, `axis` runs along the handle toward the business end (blade tip, axe
//! head, upper bow limb), `edge` is the leading edge or striking face, and `thickness` is the
//! handle's diameter where the hand sits.

use crate::math::*;

/// Where and how a hand holds a weapon, in the weapon's own frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GripMark {
    pub point: Vec3,
    /// Along the handle toward the business end (unit).
    pub axis: Vec3,
    /// The leading edge or striking face, across the handle (unit).
    pub edge: Vec3,
    /// Diameter of the handle where the hand sits (m).
    pub thickness: f64,
}

/// An orthonormal frame: `y` along the handle, `z` toward the edge, `x` = y × z.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GripFrame {
    pub origin: Vec3,
    pub x: Vec3,
    pub y: Vec3,
    pub z: Vec3,
}

/// One hand's joints (model space, the pose they are in): the wrist and the bases of the fingers.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HandJoints {
    pub wrist: Vec3,
    pub index: Vec3,
    pub middle: Vec3,
    pub ring: Vec3,
    pub pinky: Vec3,
    /// Any point of the thumb (its tip or middle joint): tells the palm side.
    pub thumb: Vec3,
}

/// One joint's bend for a closing hand: about `axis` (model space, in the chain as bent so far) by
/// `angle` (radians).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct JointBend {
    pub axis: Vec3,
    pub angle: f64,
}

/// The handle's surface this far into the palm from the knuckle joints' centres, and its axis this
/// far back toward the wrist.
const PALM_DEPTH: f64 = 0.008;
const BACK: f64 = 0.01;
/// The thumb closes over the closed fingers: around the handle widened by this much (m).
pub const THUMB_OVER: f64 = 0.013;
/// Fingers are this thick (m), measured from the bone's line.
pub const FINGER_RADIUS: f64 = 0.0085;
/// How far a finger pad gives against a handle (m).
const PAD: f64 = 0.004;
/// The most a finger turns sideways to close beside its neighbours (radians).
const SPREAD: f64 = 15.0 * std::f64::consts::PI / 180.0;

/// Bend limits per joint (degrees): base, middle, tip. The thumb folds less.
pub const FINGER_LIMITS: [(&str, [f64; 3]); 5] = [
    ("index", [90.0, 100.0, 75.0]),
    ("middle", [90.0, 100.0, 75.0]),
    ("ring", [95.0, 100.0, 75.0]),
    ("pinky", [100.0, 100.0, 75.0]),
    ("thumb", [70.0, 40.0, 60.0]),
];

/// How far each finger's palm bone (metacarpal) may cup toward a handle (degrees).
pub const PALM_LIMITS: [(&str, f64); 4] = [("index", 4.0), ("middle", 8.0), ("ring", 14.0), ("pinky", 20.0)];

/// `v` without its part along unit `n`, normalised.
fn across(v: Vec3, n: Vec3) -> Vec3 {
    normalize(sub(v, scale(n, dot(v, n))))
}

/// The grip frame of a hand closed around a handle `thickness` thick: the handle's centre line
/// inside the fist (`origin`, `y`) and the direction the knuckles face (`z`, where the edge goes).
/// `y` points from the little finger to the index (toward the thumb) for both hands.
pub fn hand_grip_frame(h: &HandJoints, thickness: f64) -> GripFrame {
    let r = thickness / 2.0;
    let knuckles = scale(add(add(h.index, h.middle), add(h.ring, h.pinky)), 0.25);
    let side = normalize(sub(h.index, h.pinky));
    let fwd = across(sub(knuckles, h.wrist), side);
    let mut palm = normalize(cross(side, fwd));
    if dot(palm, sub(h.thumb, knuckles)) < 0.0 {
        palm = scale(palm, -1.0);
    }
    let (y, z) = (side, fwd);
    let base = scale(add(h.index, h.pinky), 0.5);
    let origin = add(base, add(scale(palm, PALM_DEPTH + r), scale(fwd, -BACK)));
    GripFrame { origin, x: cross(y, z), y, z }
}

/// The weapon's own frame at a grip mark.
pub fn mark_frame(m: &GripMark) -> GripFrame {
    let y = normalize(m.axis);
    let z = across(m.edge, y);
    GripFrame { origin: m.point, x: cross(y, z), y, z }
}

/// The weapon's rotation and position in the space of `hand` (a hand grip frame), so that `mark`
/// lies on it. `turn` (degrees) turns the weapon about the handle (180: edge toward the palm).
pub fn weapon_in_hand(hand: &GripFrame, mark: &GripMark, turn: f64) -> (Quat, Vec3) {
    let w = mark_frame(mark);
    let q1 = quat_from_to(w.y, hand.y);
    let z1 = quat_rotate(q1, w.z);
    let zt = if turn != 0.0 { quat_rotate(quat_axis_angle(hand.y, turn.to_radians()), hand.z) } else { hand.z };
    let ang = dot(cross(z1, zt), hand.y).atan2(dot(z1, zt));
    let rotation = quat_mul(quat_axis_angle(hand.y, ang), q1);
    (rotation, sub(hand.origin, quat_rotate(rotation, mark.point)))
}

/// A grip frame turned end for end: the business end sticks out below the little finger, as a dagger in a
/// reverse grip (and the edge faces the other way).
pub fn reverse_frame(f: &GripFrame) -> GripFrame {
    let y = scale(f.y, -1.0);
    let z = scale(f.z, -1.0);
    GripFrame { origin: f.origin, x: cross(y, z), y, z }
}

/// How a strapped shield sits on the arm: the turn about the handle (degrees, as `weapon_in_hand` takes
/// it) and whether the grip is reversed, so its `strap` point (weapon space) lies toward the `elbow` along
/// the forearm and its face (the mark's +Z) points the way the back of the hand does (`back`).
pub fn fit_strap(hand: &GripFrame, mark: &GripMark, strap: Vec3, elbow: Vec3, back: Vec3) -> (f64, bool) {
    let face = mark_frame(mark).z;
    let to_elbow = normalize(sub(elbow, hand.origin));
    let p = normalize(back);
    let mut best = (0.0, false, f64::NEG_INFINITY);
    for reverse in [false, true] {
        let f = if reverse { reverse_frame(hand) } else { *hand };
        for step in 0..72 {
            let turn = f64::from(step) * 5.0;
            let (rotation, position) = weapon_in_hand(&f, mark, turn);
            let s = add(quat_rotate(rotation, strap), position);
            let score = dot(normalize(sub(s, f.origin)), to_elbow) + dot(quat_rotate(rotation, face), p);
            if score > best.2 {
                best = (turn, reverse, score);
            }
        }
    }
    (best.0, best.1)
}

/// How far a bow's string follows the drawing hand (`draw`, 0..1), and how far the bow turns in the fist
/// (`turn` about +Y, then `pitch` about +X, radians) so the hand lies behind it level with the nock.
/// `hand` and `nock` are in the bow's grip frame (+Y up the bow, +Z its aim). Mirrors `bowDraw`.
pub fn bow_draw(hand: Vec3, nock: Vec3) -> (f64, f64, f64) {
    let [x, y, z] = hand;
    let back = x.hypot(z);
    let turn = -x.atan2(-z);
    let pitch = (y - nock[1]).atan2(back);
    let pull = back + nock[2];
    let ramp = |v: f64, a: f64, b: f64| ((v - a) / (b - a)).clamp(0.0, 1.0);
    let draw = ramp(pull, -0.02, 0.03)
        * (1.0 - ramp(turn.abs().to_degrees(), 35.0, 50.0))
        * (1.0 - ramp(pitch.abs().to_degrees(), 25.0, 35.0))
        * (1.0 - ramp(pull, 0.8, 0.9));
    (draw, turn, pitch)
}

fn closest_on_line(p: Vec3, origin: Vec3, axis: Vec3) -> Vec3 {
    add(origin, scale(axis, dot(sub(p, origin), axis)))
}

/// Distance between segment a-b and the line through `origin` along unit `axis`.
pub fn segment_line_distance(a: Vec3, b: Vec3, origin: Vec3, axis: Vec3) -> f64 {
    let pa = sub(sub(a, origin), scale(axis, dot(sub(a, origin), axis)));
    let d = sub(b, a);
    let pd = sub(d, scale(axis, dot(d, axis)));
    let dd = dot(pd, pd);
    let t = if dd > 1e-12 { (-dot(pa, pd) / dd).clamp(0.0, 1.0) } else { 0.0 };
    length(add(pa, scale(pd, t)))
}

fn axis_angle_of(q: Quat) -> JointBend {
    let w = q[3].clamp(-1.0, 1.0);
    let s = (1.0 - w * w).sqrt();
    if s < 1e-9 {
        JointBend { axis: [1.0, 0.0, 0.0], angle: 0.0 }
    } else {
        JointBend { axis: [q[0] / s, q[1] / s, q[2] / s], angle: 2.0 * w.acos() }
    }
}

/// Options of [`wrap_finger`].
#[derive(Clone, Copy, Debug, Default)]
pub struct WrapOptions {
    /// The chain starts at the finger's palm bone (metacarpal), which first cups toward the handle.
    pub palm: bool,
    /// The finger's first bone turns sideways to cross the handle square (fingers close side by side).
    pub straighten: bool,
    /// The most the first finger bone turns to cross the handle square (radians; default 15 degrees).
    pub spread: Option<f64>,
    /// Finger thickness from the bone's line (default [`FINGER_RADIUS`]).
    pub finger_radius: Option<f64>,
}

/// Closes one finger (or the thumb) around a handle: `chain` is its joints from the base to the tip
/// end (n + 1 points for n bones), the handle a line through `origin` along unit `axis` of `radius`.
/// Joint by joint from the base, each bone turns toward the handle until it lies against it (or the
/// joint reaches its limit, radians per joint), carrying the rest of the finger with it; a bone that
/// already cuts into the handle opens until it lies against it. Returns each joint's bend, base first.
pub fn wrap_finger(chain: &[Vec3], origin: Vec3, axis: Vec3, radius: f64, limits: &[f64], options: WrapOptions) -> Vec<JointBend> {
    let mut p: Vec<Vec3> = chain.to_vec();
    let n = p.len().saturating_sub(1);
    let reach = radius + options.finger_radius.unwrap_or(FINGER_RADIUS);
    let step = 0.5f64.to_radians();
    let open = 40f64.to_radians();
    let first = if options.palm { 1 } else { 0 };
    let mut out = Vec::with_capacity(n);
    for j in 0..n {
        let mut spread = QUAT_IDENTITY;
        if options.straighten && j == first {
            let dir = normalize(sub(p[j + 1], p[j]));
            let square = across(dir, axis);
            let c = cross(dir, square);
            let angle = length(c).atan2(dot(dir, square)).min(options.spread.unwrap_or(SPREAD));
            if angle > 1e-4 {
                spread = quat_axis_angle(normalize(c), angle);
                for k in j + 1..=n {
                    p[k] = add(p[j], quat_rotate(spread, sub(p[k], p[j])));
                }
            }
        }
        let bend = cross(sub(p[j + 1], p[j]), sub(closest_on_line(p[j + 1], origin, axis), p[j]));
        if length(bend) < 1e-12 {
            out.push(JointBend { axis: [1.0, 0.0, 0.0], angle: 0.0 });
            continue;
        }
        let bend = normalize(bend);
        let limit = limits.get(j).or(limits.last()).copied().unwrap_or(std::f64::consts::FRAC_PI_2);
        let pj = p[j];
        let rest: Vec<Vec3> = p[j + 1..].to_vec();
        let at = |angle: f64| -> Vec<Vec3> {
            let q = quat_axis_angle(bend, angle);
            rest.iter().map(|&v| add(pj, quat_rotate(q, sub(v, pj)))).collect()
        };
        let need = if j == first { reach } else { reach - PAD };
        let clear = |pts: &[Vec3]| segment_line_distance(add(pj, scale(sub(pts[0], pj), 0.3)), pts[0], origin, axis) >= need;
        let mut angle = 0.0;
        if options.palm && j == 0 {
            let len = length(sub(p[2], p[1]));
            let want = (reach * reach + (len / 2.0).powi(2)).sqrt();
            let dist = |pts: &[Vec3]| length(sub(pts[0], closest_on_line(pts[0], origin, axis)));
            while angle + step <= limit {
                let next = dist(&at(angle + step));
                if next < want || next >= dist(&at(angle)) {
                    break;
                }
                angle += step;
            }
        } else if clear(&at(0.0)) {
            while angle + step <= limit && clear(&at(angle + step)) {
                angle += step;
            }
        } else {
            while angle - step >= -open && !clear(&at(angle)) {
                angle -= step;
            }
        }
        let moved = at(angle);
        p[j + 1..].copy_from_slice(&moved);
        out.push(if spread[3] < 1.0 {
            axis_angle_of(quat_mul(quat_axis_angle(bend, angle), spread))
        } else {
            JointBend { axis: bend, angle }
        });
    }
    out
}

/// Where a chain's joints end up after `bends` (as [`wrap_finger`] returns them).
pub fn bent_chain(chain: &[Vec3], bends: &[JointBend]) -> Vec<Vec3> {
    let mut p = chain.to_vec();
    for (j, b) in bends.iter().enumerate() {
        let q = quat_axis_angle(b.axis, b.angle);
        for k in j + 1..p.len() {
            p[k] = add(p[j], quat_rotate(q, sub(p[k], p[j])));
        }
    }
    p
}

/// Closes the thumb over a closed hand: its first joint swings the thumb so its tip points at `aim`
/// (on the closed index and middle fingers), by at most `limits[0]`; the other joints then curl
/// toward the handle widened by the fingers under the thumb (`radius`), as [`wrap_finger`] does.
pub fn wrap_thumb(chain: &[Vec3], aim: Vec3, origin: Vec3, axis: Vec3, radius: f64, limits: &[f64]) -> Vec<JointBend> {
    let from = normalize(sub(chain[chain.len() - 1], chain[0]));
    let to = normalize(sub(aim, chain[0]));
    let c = cross(from, to);
    let first = if length(c) > 1e-9 {
        JointBend { axis: normalize(c), angle: length(c).atan2(dot(from, to)).min(limits[0]) }
    } else {
        JointBend { axis: [1.0, 0.0, 0.0], angle: 0.0 }
    };
    let swung = bent_chain(chain, &[first]);
    let mut out = vec![first];
    out.extend(wrap_finger(&swung[1..], origin, axis, radius, &limits[1..], WrapOptions::default()));
    out
}

/// Two-bone IK (an arm: shoulder `a`, elbow `b`, wrist `c`): the rotations that bring `c` to
/// `target` with the elbow bent toward `pole`. Returns `(upper, lower)`: `upper` turns the whole arm
/// about `a`, then `lower` turns the forearm about the elbow where `upper` put it (model space).
pub fn two_bone_ik(a: Vec3, b: Vec3, c: Vec3, target: Vec3, pole: Vec3) -> (Quat, Quat) {
    let l1 = length(sub(b, a));
    let l2 = length(sub(c, b));
    let to_t = sub(target, a);
    let d = length(to_t).max((l1 - l2).abs() + 1e-5).min(l1 + l2 - 1e-5);
    let u = normalize(to_t);
    let perp = |v: Vec3| sub(v, scale(u, dot(v, u)));
    let mut w = perp(sub(pole, a));
    if length(w) < 1e-6 {
        w = perp(sub(b, a));
    }
    if length(w) < 1e-6 {
        w = if u[1].abs() < 0.9 { cross(u, [0.0, 1.0, 0.0]) } else { cross(u, [1.0, 0.0, 0.0]) };
    }
    let w = normalize(w);
    let cos_a = ((l1 * l1 + d * d - l2 * l2) / (2.0 * l1 * d)).clamp(-1.0, 1.0);
    let sin_a = (1.0 - cos_a * cos_a).sqrt();
    let elbow = add(a, scale(add(scale(u, cos_a), scale(w, sin_a)), l1));
    let upper = quat_from_to(normalize(sub(b, a)), normalize(sub(elbow, a)));
    let c1 = add(a, quat_rotate(upper, sub(c, a)));
    let lower = quat_from_to(normalize(sub(c1, elbow)), normalize(sub(add(a, scale(u, d)), elbow)));
    (upper, lower)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dist(a: Vec3, b: Vec3) -> f64 {
        length(sub(a, b))
    }

    // A right hand lying flat, palm down (-Y), fingers along +Z, thumb toward +X.
    fn hand() -> HandJoints {
        HandJoints {
            wrist: [0.0, 0.0, 0.0],
            index: [0.03, 0.0, 0.09],
            middle: [0.01, 0.0, 0.095],
            ring: [-0.01, 0.0, 0.09],
            pinky: [-0.03, 0.0, 0.08],
            thumb: [0.06, -0.02, 0.06],
        }
    }

    #[test]
    fn grip_frame_and_weapon_placement() {
        let f = hand_grip_frame(&hand(), 0.032);
        assert!(f.origin[1] < -0.02);
        assert!(f.y[0] > 0.9);
        let mark = GripMark { point: [0.0, 0.05, 0.0], axis: [0.0, 1.0, 0.0], edge: [0.0, 0.0, 1.0], thickness: 0.03 };
        let (q, pos) = weapon_in_hand(&f, &mark, 0.0);
        assert!(dist(add(quat_rotate(q, mark.point), pos), f.origin) < 1e-9);
        assert!(dist(quat_rotate(q, [0.0, 1.0, 0.0]), f.y) < 1e-9);
        assert!(dist(quat_rotate(q, [0.0, 0.0, 1.0]), f.z) < 1e-9);
    }

    #[test]
    fn finger_closes_more_on_a_thin_handle() {
        let f = hand_grip_frame(&hand(), 0.032);
        let chain = [[0.01, 0.0, 0.095], [0.01, 0.0, 0.14], [0.01, 0.0, 0.168], [0.01, 0.0, 0.19]];
        let limits: Vec<f64> = [90.0f64, 100.0, 75.0].iter().map(|d| d.to_radians()).collect();
        let sum = |b: &[JointBend]| b.iter().map(|x| x.angle).sum::<f64>();
        let thick = wrap_finger(&chain, f.origin, f.y, 0.02, &limits, WrapOptions::default());
        let thin = wrap_finger(&chain, f.origin, f.y, 0.01, &limits, WrapOptions::default());
        assert!(sum(&thin) > sum(&thick) + 0.2);
        assert!(sum(&thick) > 1.5);
    }

    /// The same numbers as packages/core/src/grip.test.ts ("matches the Rust port").
    #[test]
    fn matches_the_typescript() {
        let f = hand_grip_frame(&hand(), 0.032);
        let chain = [[0.01, 0.0, 0.095], [0.01, 0.0, 0.14], [0.01, 0.0, 0.168], [0.01, 0.0, 0.19]];
        let limits: Vec<f64> = [90.0f64, 100.0, 75.0].iter().map(|d| d.to_radians()).collect();
        let r = wrap_finger(&chain, f.origin, f.y, 0.02, &limits, WrapOptions { straighten: true, ..Default::default() });
        let want = [1.007317, 1.745329, 0.410152];
        for (b, w) in r.iter().zip(want) {
            assert!((b.angle - w).abs() < 1e-5, "{} vs {w}", b.angle);
        }
        assert!(dist(f.origin, [0.001644, -0.024, 0.075136]) < 1e-5);
        let thumb = [[0.03, -0.01, 0.02], [0.05, -0.015, 0.05], [0.06, -0.02, 0.07], [0.065, -0.02, 0.085]];
        let tl: Vec<f64> = [70.0f64, 40.0, 60.0].iter().map(|d| d.to_radians()).collect();
        let t = wrap_thumb(&thumb, [0.02, -0.05, 0.1], f.origin, f.y, 0.029, &tl);
        for (b, w) in t.iter().zip([0.671297, -0.689405, -0.148353]) {
            assert!((b.angle - w).abs() < 1e-5, "thumb {} vs {w}", b.angle);
        }
    }

    #[test]
    fn arm_reaches_target() {
        let (a, b, c) = ([0.0, 1.4, 0.0], [0.3, 1.4, 0.0], [0.55, 1.4, 0.0]);
        let target = [0.3, 1.2, 0.25];
        let (upper, lower) = two_bone_ik(a, b, c, target, [0.2, 1.4, -0.3]);
        let b1 = add(a, quat_rotate(upper, sub(b, a)));
        let c1 = add(a, quat_rotate(upper, sub(c, a)));
        let c2 = add(b1, quat_rotate(lower, sub(c1, b1)));
        assert!(dist(c2, target) < 1e-6);
    }

    #[test]
    fn strap_and_bow_match_the_typescript() {
        let f = hand_grip_frame(&hand(), 0.03);
        let r = reverse_frame(&f);
        assert!(dist(r.y, scale(f.y, -1.0)) < 1e-12 && dist(r.x, f.x) < 1e-12);
        let mark = GripMark { point: [0.0; 3], axis: [0.0, 1.0, 0.0], edge: [0.0, 0.0, 1.0], thickness: 0.03 };
        assert_eq!(fit_strap(&f, &mark, [0.2, 0.0, 0.037], [0.0, 0.0, -0.25], [0.0, 1.0, 0.0]), (275.0, true));
        let (draw, turn, pitch) = bow_draw([0.1, 0.05, -0.7], [0.0, 0.0, -0.15]);
        assert_eq!(draw, 1.0);
        assert!((turn + 0.141897).abs() < 1e-5 && (pitch - 0.070593).abs() < 1e-5);
        assert_eq!(bow_draw([0.0, 0.0, 0.2], [0.0, 0.0, -0.15]).0, 0.0);
        assert_eq!(bow_draw([0.6, 0.0, -0.4], [0.0, 0.0, -0.15]).0, 0.0);
    }
}
