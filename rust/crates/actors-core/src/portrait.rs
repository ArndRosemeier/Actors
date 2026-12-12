//! Material preparation for game portraits. Values are in bind space (+Y up,
//! +Z forward), so the detail follows skinning and stays fixed between frames.
//! No renderer, image codec, live character data or per-frame updates needed.

/// Correct old game exports whose roughness includes perfectly reflective skin.
/// At unit material roughness this matches the 0.45 minimum of the web viewer.
/// Accepts packed glTF occlusion/roughness/metallic RGBA8. Idempotent.
pub fn floor_skin_roughness(orm: &mut [u8]) {
    for px in orm.as_chunks_mut::<4>().0 {
        px[1] = px[1].max(115);
    }
}

/// Preserve texture contrast under very large palette shifts. Up to one stop
/// either way uses the original gain, then the exposure curve rolls off.
pub fn skin_gain(factor: f32) -> f32 {
    if factor > 2.0 {
        2.0 + 1.7 * ((factor - 2.0) / 1.7).ln_1p()
    } else if factor < 0.5 {
        0.5 / (1.0 + 2.0 * (0.5 - factor.max(0.0)))
    } else {
        factor
    }
}

fn smooth(t: f32) -> f32 {
    let x = t.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

/// Colour variation carried by the vertices of a head. The eye centres define
/// the local scale so that cheeks, lips and orbits follow head proportions.
/// The effect goes to zero at the neck. Use on a forward-facing rest pose.
#[derive(Clone, Copy, Debug)]
pub struct Complexion {
    center: [f32; 3],
    scale: f32,
    warmth: f32,
    variation: f32,
    seed: f32,
}

impl Complexion {
    /// Warmth and variation are independent strengths in 0..1. A fixed seed
    /// keeps the pigment pattern unchanged while a player tries on clothes.
    pub fn new(left: [f32; 3], right: [f32; 3], warmth: f32, variation: f32, seed: u64) -> Option<Self> {
        let span = (left[0] - right[0]).abs();
        if span < 1e-5 || !left.iter().chain(&right).all(|x| x.is_finite()) || !warmth.is_finite() || !variation.is_finite() {
            return None;
        }
        let center = std::array::from_fn(|i| (left[i] + right[i]) * 0.5);
        Some(Self {
            center,
            scale: span.recip(),
            warmth: warmth.clamp(0.0, 1.0),
            variation: variation.clamp(0.0, 1.0),
            seed: ((seed ^ (seed >> 32)) & 0xffff) as f32 * (std::f32::consts::TAU / 65536.0),
        })
    }

    /// Multiplier for linear RGB, independent of base skin colour.
    pub fn tint(&self, position: [f32; 3]) -> [f32; 3] {
        let [x, y, z]: [f32; 3] = std::array::from_fn(|i| (position[i] - self.center[i]) * self.scale);
        let front = smooth((z + 0.38) * 2.1) * smooth((y + 1.85) * 2.5);
        if front == 0.0 {
            return [1.0; 3];
        }
        let spot = |cx: f32, cy: f32, rx: f32, ry: f32| {
            let r2 = ((x.abs() - cx) / rx).powi(2) + ((y - cy) / ry).powi(2);
            (1.0 - r2).max(0.0).powi(2)
        };
        let cheeks = spot(0.62, -0.46, 0.61, 0.54);
        let nose = spot(0.0, -0.41, 0.29, 0.31);
        let lips = spot(0.0, -0.95, 0.52, 0.24);
        let orbit = spot(0.51, 0.01, 0.46, 0.31);
        let temple = spot(0.98, 0.24, 0.39, 0.65);
        let flush = self.warmth * (0.16 * cheeks + 0.11 * nose + 0.25 * lips);
        let pigment = self.variation
            * (0.035 * (x * 9.0 + y * 6.0 + self.seed).sin() * (z * 13.0 - y * 7.0).cos()
                + 0.024 * (x * 41.0 + z * 28.0).sin() * (y * 51.0 + self.seed).cos());
        let shade = pigment - 0.19 * orbit - 0.08 * temple;
        [shade + flush * 0.55, shade - flush * 0.74, shade - flush * 0.43 + 0.045 * temple].map(|c| 1.0 + front * c)
    }
}

/// A centred game eye with radial fibres, a warm collarette around the pupil,
/// a dark outer ring and a gently pink sclera. Highlights belong to the
/// renderer. Sample at texel centres. Both input and result are sRGB bytes.
#[derive(Debug, Clone, Copy)]
pub struct Iris {
    pub colour: [u8; 3],
    /// Iris radius in UV space. A typical single-eye export uses 0.21.
    pub radius: f32,
    pub slit: bool,
}

impl Iris {
    pub fn texel(&self, uv: [f32; 2]) -> [u8; 4] {
        let [x, y] = uv.map(|v| (v - 0.5) / self.radius.max(0.001));
        let r = x.hypot(y);
        let edge = smooth((r - 0.96) * 12.5);
        let pink = smooth((r - 1.0) * 0.82);
        let white = [184.0 - 32.0 * pink, 175.0 - 60.0 * pink, 165.0 - 59.0 * pink];
        if edge >= 1.0 {
            return [white[0] as u8, white[1] as u8, white[2] as u8, 255];
        }
        let a = y.atan2(x);
        let fibre = (37.0 * a + 4.0 * r).sin() * 0.13 + (83.0 * a - 7.0 * r).sin() * 0.12 + (117.0 * a + 2.0 * r).cos() * 0.08;
        let ring = 1.0 - 0.56 * smooth((r - 0.78) * 5.5);
        let gold = (1.0 - ((r - 0.49) * 6.0).abs()).max(0.0);
        let pupil = if self.slit { (x * 3.2).hypot(y * 0.63) } else { r };
        let visible = smooth((pupil - 0.35) * 24.0);
        let mut out = [255; 4];
        for i in 0..3 {
            let iris = (self.colour[i] as f32 * (0.98 + fibre) + [32.0, 16.0, 1.0][i] * gold) * ring;
            let surface = 6.0 + (iris - 6.0) * visible;
            out[i] = (surface + (white[i] - surface) * edge).round() as u8;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roughness_only_changes_green_and_only_below_the_floor() {
        let mut map = [2, 0, 4, 5, 6, 165, 7, 8];
        for _ in 0..2 {
            floor_skin_roughness(&mut map);
            assert_eq!(map, [2, 115, 4, 5, 6, 165, 7, 8]);
        }
    }
    #[test]
    fn palette_rolloff_keeps_native_skin_and_swatch_order() {
        assert_eq!(skin_gain(1.0), 1.0);
        assert!(skin_gain(15.0) < 6.0);
        for x in 1..320 {
            assert!(skin_gain(x as f32 * 0.1) > skin_gain((x - 1) as f32 * 0.1));
        }
    }
    #[test]
    fn complexion_tracks_scale_and_keeps_neck_seams_neutral() {
        let pair = |s: f32| Complexion::new([s, 0., 0.], [-s, 0., 0.], 1., 0.6, 42).unwrap();
        assert!(Complexion::new([0.; 3], [0.; 3], 1., 1., 0).is_none());
        assert_eq!(pair(1.).tint([0., -4., 0.]), [1.; 3]);
        let cheek = pair(1.).tint([1.2, -0.9, 0.1]);
        assert_eq!(cheek, pair(0.5).tint([0.6, -0.45, 0.05]));
        assert!(cheek[0] > cheek[1]);
    }
    #[test]
    fn colours_only_change_the_iris() {
        let a = Iris { colour: [20, 110, 80], radius: 0.21, slit: false };
        let b = Iris { colour: [210, 130, 20], ..a };
        for uv in [[0.5, 0.5], [0.9, 0.5]] {
            assert_eq!(a.texel(uv), b.texel(uv));
        }
        assert_ne!(a.texel([0.64, 0.5]), b.texel([0.64, 0.5]));
        assert_ne!(a.texel([0.55, 0.5]), Iris { slit: true, ..a }.texel([0.55, 0.5]));
    }
}

/// Transfer the exported transparent scalp cap to the head vertices, for
/// renderers that use cutout coverage on skinned meshes. Each cap sample
/// contains (position, normal, U). The exporter offsets a duplicate of the
/// head by 0.4 mm along its normal and stores the cover in U. Work in metres.
/// Return None for an unrelated cap so a caller can keep its original mesh.
pub fn scalp_coverage(
    head: impl IntoIterator<Item = [f32; 3]>,
    samples: impl IntoIterator<Item = ([f32; 3], [f32; 3], f32)>,
) -> Option<Vec<f32>> {
    // Sort by height. A narrow band covers floating point roundoff and UV
    // seams without snapping to a different lock on the far side of the ear.
    const EPS: f32 = 0.00005;
    let mut cap: Vec<_> = samples
        .into_iter()
        .map(|(p, n, u)| {
            let at: [f32; 3] = std::array::from_fn(|i| p[i] - 0.0004 * n[i]);
            (at, 0.8 * smooth((u - 0.15) / 0.70))
        })
        .collect();
    cap.sort_unstable_by(|a, b| a.0[1].total_cmp(&b.0[1]));
    let mut found = vec![false; cap.len()];
    let coverage = head
        .into_iter()
        .map(|p| {
            let first = cap.partition_point(|(q, _)| q[1] < p[1] - EPS);
            let mut amount = 0.0_f32;
            for (i, (q, c)) in cap[first..].iter().enumerate() {
                if q[1] > p[1] + EPS {
                    break;
                }
                if (p[0] - q[0]).abs() < EPS && (p[2] - q[2]).abs() < EPS {
                    found[first + i] = true;
                    amount = amount.max(*c);
                }
            }
            amount
        })
        .collect();
    (!cap.is_empty() && found.iter().all(|m| *m)).then_some(coverage)
}

#[cfg(test)]
mod scalp_tests {
    use super::*;
    #[test]
    fn coverage_follows_seams_and_rejects_mismatched_caps() {
        let cap = [([0.0, 1.7004, 0.0], [0., 1., 0.], 1.0), ([0.1, 1.6004, 0.0], [0., 1., 0.], 0.1)];
        let crown = [0.0, 1.7, 0.0];
        let head = [crown, [0.1, 1.6, 0.0], crown, [0.15, 1.7, 0.0]];
        assert_eq!(scalp_coverage(head, cap), Some(vec![0.8, 0.0, 0.8, 0.0]));
        assert!(scalp_coverage([crown], cap).is_none());
    }
}
