//! Small repeatable fabric and armour finishes for plain game garments.
//! The caller can cache one tile of each kind across all bodies and dyes.

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Finish {
    Twill,
    Quilted,
    Leather,
    Plate,
    Mail,
}

/// An uncoloured reflectance tile (sRGB) and matching perceptual roughness.
/// Each sample modulates, rather than replaces, the garment's base colour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Sample {
    pub value: u8,
    pub roughness: u8,
}

// Wrap integer cells before hashing so the cloth matches on both seams.
fn grain(x: i32, y: i32, period: i32) -> f32 {
    let a = x.rem_euclid(period) as u32;
    let b = y.rem_euclid(period) as u32;
    let mut n = a.wrapping_mul(0x9e3779b9) ^ b.wrapping_mul(0x85ebca6b);
    n = (n ^ (n >> 16)).wrapping_mul(0x7feb352d);
    n = (n ^ (n >> 15)).wrapping_mul(0x846ca68b);
    ((n ^ (n >> 16)) >> 8) as f32 / 16777216.0 - 0.5
}

fn noise(u: f32, v: f32, period: i32) -> f32 {
    let (x, y) = (u * period as f32, v * period as f32);
    let (a, b) = (x.floor() as i32, y.floor() as i32);
    let (s, t) = (x - x.floor(), y - y.floor());
    let row = |i| grain(a, i, period) * (1.0 - s) + grain(a + 1, i, period) * s;
    row(b) * (1.0 - t) + row(b + 1) * t
}

fn ridge(x: f32) -> f32 {
    (x - x.round()).abs()
}

impl Finish {
    /// One repeat, in UV coordinates. A 512 px tile resolves the finest threads.
    pub fn sample(self, u: f32, v: f32) -> Sample {
        let (u, v) = (u.rem_euclid(1.0), v.rem_euclid(1.0));
        let grain = grain((u * 512.0) as i32, (v * 512.0) as i32, 512);
        let dye = noise(u, v, 8) + noise(u, v, 32) * 0.55;
        let (value, roughness) = match self {
            Self::Twill | Self::Quilted => {
                let bias = if (v * 16.0).floor() as i32 % 2 == 0 { u + v } else { u - v };
                let weave = 2.0 * ridge(bias * 128.0) - 0.5;
                let seam = if self == Self::Quilted {
                    let d = ridge((u + v) * 18.0).min(ridge((u - v) * 18.0));
                    (1.0 - d * 11.0).max(0.0)
                } else {
                    0.0
                };
                (221.0 + 25.0 * weave + 32.0 * dye + 17.0 * grain - 64.0 * seam, 218.0 + 24.0 * grain - 14.0 * seam)
            }
            Self::Leather => {
                let crease = (1.0 - noise(u, v, 80).abs() * 16.0).max(0.0);
                (218.0 + 44.0 * dye + 25.0 * grain - 25.0 * crease, 145.0 + 46.0 * dye + 30.0 * grain + 20.0 * crease)
            }
            Self::Plate => {
                let line = noise(u, v * 4.0, 128);
                (231.0 + 18.0 * dye + 19.0 * line + 10.0 * grain, 94.0 + 37.0 * dye + 22.0 * line + 12.0 * grain)
            }
            Self::Mail => {
                let row = (v * 48.0).floor();
                let x = ridge(u * 36.0 + row * 0.5);
                let y = v * 48.0 - row - 0.5;
                let wire = (1.0 - ((x * 0.9).hypot(y * 0.7) - 0.30).abs() * 8.5).max(0.0);
                (124.0 + wire * (109.0 - 47.0 * y) + 20.0 * dye, 148.0 - wire * 48.0 + 20.0 * grain)
            }
        };
        Sample { value: value.round() as u8, roughness: roughness.round() as u8 }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finishes_wrap_and_vary() {
        for f in [Finish::Twill, Finish::Quilted, Finish::Leather, Finish::Plate, Finish::Mail] {
            let origin = f.sample(0.0, 0.0);
            assert_eq!(origin, f.sample(1.0, 1.0));
            assert_eq!(f.sample(0.25, 0.75), f.sample(-0.75, 1.75));
            assert_ne!(origin, f.sample(0.42, 0.68));
        }
    }
}
