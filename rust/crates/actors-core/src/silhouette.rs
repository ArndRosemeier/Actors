//! Rest-pose silhouette offsets for a humanoid and its fitted layers.
//! Apply in model space before skinning. The same field at the same point
//! on any garment keeps the bind pose, grip, stride and floor unchanged.

/// Half-width of the shoulder girdle, height of the shoulder and hip
/// pivots, and height of the knee, measured in the rig's +Y up bind pose.
#[derive(Clone, Copy, Debug)]
pub struct Frame {
    pub shoulder_x: f32,
    pub shoulder_y: f32,
    pub hip_y: f32,
    pub knee_y: f32,
}

fn bell(v: f32) -> f32 {
    (1.0 - v * v).max(0.0).powi(2)
}
fn ramp(v: f32) -> f32 {
    let t = v.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

impl Frame {
    /// Shoulder span, chest, waist, hips and thigh fullness, in that order.
    /// Each offset is weighted independently in [-1,1]. Fade at the
    /// centreline of the legs, out towards wrists and above the shoulders.
    pub fn offsets(self, [x, y, z]: [f32; 3]) -> [[f32; 3]; 5] {
        let width = self.shoulder_x.abs().max(0.001);
        let side = x.abs() / width;
        let t = (y - self.hip_y) / (self.shoulder_y - self.hip_y).max(0.001);
        let leg = (self.hip_y - y) / (self.hip_y - self.knee_y).max(0.001);
        let torso = 1.0 - ramp((side - 0.94) / 0.67);
        let shoulders = bell((t - 0.94) / 0.47) * (1.0 - ramp((side - 1.10) / 0.92)) * ramp((side - 0.20) / 0.6);
        let chest = bell((t - 0.70) / 0.38) * torso;
        let waist = bell((t - 0.39) / 0.37) * torso;
        let hips = bell((t - 0.04) / 0.36) * torso;
        let thighs = bell((leg - 0.44) / 0.60) * torso;
        let depth = z.clamp(-width, width);
        [
            [x * 0.16 * shoulders, 0.0, depth * 0.04 * shoulders],
            [x * 0.135 * chest, 0.0, depth * 0.18 * chest],
            [x * 0.235 * waist, 0.0, depth * 0.26 * waist],
            [x * 0.175 * hips, 0.0, depth * 0.145 * hips],
            [x * 0.145 * thighs, 0.0, depth * 0.175 * thighs],
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn limbs_and_head_stay_registered_and_the_waist_is_symmetric() {
        let frame = Frame { shoulder_x: 0.2, shoulder_y: 1.4, hip_y: 0.9, knee_y: 0.5 };
        for p in [[0.08, 0.05, 0.10], [0.44, 0.98, 0.11], [0.03, 1.63, 0.10]] {
            assert_eq!(frame.offsets(p), [[0.; 3]; 5]);
        }
        let left = frame.offsets([-0.12, 1.1, 0.1])[2];
        let right = frame.offsets([0.12, 1.1, 0.1])[2];
        assert!(right[0] > 0.02 && right[2] > 0.02);
        assert_eq!(left, [-right[0], 0., right[2]]);
    }
}
