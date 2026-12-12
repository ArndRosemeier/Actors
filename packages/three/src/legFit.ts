import * as THREE from "three";

/** Rest measurements for a fitted layer below a swinging hem. A skirt must
 * never contribute to its own collider. Each mesh may use a different rig. */
export interface LegLayer {
  geometry: THREE.BufferGeometry;
  joint: number;
}

export interface LegFit {
  skin: number;
  standing: number;
  raised: number;
}

/** Measure once when dressing. Central points with a strong weight on the
 * segment follow it even in a blended pose. Reject end caps (feet, hips),
 * stray points and folded-in cloth. Preserve the bare capsule as a floor. */
export function fitLeg(segment: THREE.Line3, skin: number, layers: LegLayer[]): LegFit {
  let standing = skin, raised = skin;
  const p = new THREE.Vector3(), c = new THREE.Vector3();
  for (const { geometry, joint } of layers) {
    const pos = geometry.getAttribute("position");
    const joints = geometry.getAttribute("skinIndex"), weights = geometry.getAttribute("skinWeight");
    if (joint < 0 || !pos || !joints || !weights) continue;
    const distances: number[] = [];
    for (let v = 0; v < pos.count; v++) {
      let w = 0;
      for (let k = 0; k < 4; k++) if (joints.getComponent(v, k) === joint) w += weights.getComponent(v, k);
      if (w < 0.6) continue;
      p.fromBufferAttribute(pos, v);
      const t = segment.closestPointToPointParameter(p, false);
      if (!(t > 0.12 && t < 0.93)) continue;
      const d = p.distanceTo(segment.at(t, c));
      if (d <= skin * 1.5) distances.push(d);
    }
    if (distances.length < 6) continue;
    distances.sort((a, b) => a - b);
    // A raised thigh presents its broad side to a hem. Bound the lift so a
    // bulky detail cannot turn the whole leg into a much thicker cylinder.
    const radius = (q: number) => Math.min(skin * 1.2, distances[Math.floor(q * distances.length)] + 0.003);
    standing = Math.max(standing, radius(0.85));
    raised = Math.max(raised, radius(0.95));
  }
  // The push field extends to 1.6 radii. Apply a third of the measured
  // excess so tight upper layers still have room above the lifted cloth.
  return { skin, standing: skin + (standing - skin) / 3, raised: skin + (raised - skin) / 3 };
}

/** The joint axis after animation blending drives both the top of the thigh
 * and its extra clearance. The caller owns a and b. This runs per bone. */
export function poseLeg(a: THREE.Vector3, b: THREE.Vector3, thigh: boolean, fit: LegFit): number {
  if (!thigh) return fit.standing;
  const length = Math.max(a.distanceTo(b), 1e-5);
  const level = 1 - Math.abs(b.y - a.y) / length;
  const t = THREE.MathUtils.smoothstep(level, 0.3, 0.8);
  const radius = THREE.MathUtils.lerp(fit.standing, fit.raised, t);
  // Keep the soft end of the thicker capsule out of the belt line.
  a.lerp(b, Math.min(0.5, 0.3 - 0.25 * t + 1.6 * (radius - fit.skin) / length));
  return radius;
}
