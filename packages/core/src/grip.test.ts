import { describe, expect, it } from "vitest";
import { type Vec3, quatAxisAngle } from "./index";
import { bowDraw, fitStrap, handGripFrame, reverseFrame, segmentLineDistance, twoBoneIk, weaponInHand, wrapFinger, wrapThumb } from "./grip";

const rot = (q: number[], v: Vec3): Vec3 => {
  const [x, y, z, w] = q;
  const ix = w * v[0] + y * v[2] - z * v[1], iy = w * v[1] + z * v[0] - x * v[2], iz = w * v[2] + x * v[1] - y * v[0], iw = -x * v[0] - y * v[1] - z * v[2];
  return [ix * w + iw * -x + iy * -z - iz * -y, iy * w + iw * -y + iz * -x - ix * -z, iz * w + iw * -z + ix * -y - iy * -x];
};
const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// A right hand lying flat, palm down (-Y), fingers along +Z, thumb toward +X.
const hand = { wrist: [0, 0, 0] as Vec3, index: [0.03, 0, 0.09] as Vec3, middle: [0.01, 0, 0.095] as Vec3, ring: [-0.01, 0, 0.09] as Vec3, pinky: [-0.03, 0, 0.08] as Vec3, thumb: [0.06, -0.02, 0.06] as Vec3 };

describe("grip", () => {
  it("puts the handle under the palm, across the fingers, pointing past the thumb", () => {
    const f = handGripFrame(hand, 0.032);
    expect(f.origin[1]).toBeLessThan(-0.02); // palm side
    expect(f.y[0]).toBeGreaterThan(0.9); // pinky to index
    expect(f.z[2]).toBeGreaterThan(0.9); // knuckles face the fingers' way
    const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    expect(Math.abs(dot(f.x, f.y)) + Math.abs(dot(f.y, f.z)) + Math.abs(dot(f.x, f.z))).toBeLessThan(1e-9);
  });

  it("places a weapon's grip mark on the hand's frame", () => {
    const f = handGripFrame(hand, 0.03);
    const mark = { point: [0, 0.05, 0] as Vec3, axis: [0, 1, 0] as Vec3, edge: [0, 0, 1] as Vec3, thickness: 0.03 };
    const { rotation, position } = weaponInHand(f, mark);
    const p = rot(rotation, mark.point);
    expect(dist([p[0] + position[0], p[1] + position[1], p[2] + position[2]], f.origin)).toBeLessThan(1e-9);
    expect(dist(rot(rotation, [0, 1, 0]), f.y)).toBeLessThan(1e-9);
    expect(dist(rot(rotation, [0, 0, 1]), f.z)).toBeLessThan(1e-9);
  });

  it("closes a finger around the handle until it touches, more for a thin one", () => {
    const f = handGripFrame(hand, 0.032);
    const chain: Vec3[] = [[0.01, 0, 0.095], [0.01, 0, 0.14], [0.01, 0, 0.168], [0.01, 0, 0.19]];
    const limits = [90, 100, 75].map((d) => (d * Math.PI) / 180);
    const thick = wrapFinger(chain, f.origin, f.y, 0.02, limits);
    const thin = wrapFinger(chain, f.origin, f.y, 0.01, limits);
    const sum = (b: { angle: number }[]) => b.reduce((s, x) => s + x.angle, 0);
    expect(sum(thin)).toBeGreaterThan(sum(thick) + 0.2);
    expect(sum(thick)).toBeGreaterThan(1.5);
    // Applying the bends leaves every segment outside the handle.
    const p = chain.map((v) => [...v] as Vec3);
    thick.forEach((b, j) => {
      const q = quatAxisAngle(b.axis, b.angle);
      for (let k = j + 1; k < p.length; k++) {
        const r = rot(q, [p[k][0] - p[j][0], p[k][1] - p[j][1], p[k][2] - p[j][2]]);
        p[k] = [p[j][0] + r[0], p[j][1] + r[1], p[j][2] + r[2]];
      }
    });
    for (let k = 0; k < 3; k++) expect(segmentLineDistance(p[k], p[k + 1], f.origin, f.y)).toBeGreaterThan(0.02);
  });

  it("matches the Rust port (rust/crates/actors-core/src/grip.rs)", () => {
    const f = handGripFrame(hand, 0.032);
    const chain: Vec3[] = [[0.01, 0, 0.095], [0.01, 0, 0.14], [0.01, 0, 0.168], [0.01, 0, 0.19]];
    const r = wrapFinger(chain, f.origin, f.y, 0.02, [90, 100, 75].map((d) => (d * Math.PI) / 180), { straighten: true });
    [1.007317, 1.745329, 0.410152].forEach((w, i) => expect(r[i].angle).toBeCloseTo(w, 5));
    expect(dist(f.origin, [0.001644, -0.024, 0.075136])).toBeLessThan(1e-5);
    const thumb: Vec3[] = [[0.03, -0.01, 0.02], [0.05, -0.015, 0.05], [0.06, -0.02, 0.07], [0.065, -0.02, 0.085]];
    const t = wrapThumb(thumb, [0.02, -0.05, 0.1], f.origin, f.y, 0.029, [70, 40, 60].map((d) => (d * Math.PI) / 180));
    [0.671297, -0.689405, -0.148353].forEach((w, i) => expect(t[i].angle).toBeCloseTo(w, 5));
  });

  it("brings an arm's wrist to a target, the elbow toward the pole", () => {
    const a: Vec3 = [0, 1.4, 0], b: Vec3 = [0.3, 1.4, 0], c: Vec3 = [0.55, 1.4, 0];
    const target: Vec3 = [0.3, 1.2, 0.25];
    const { upper, lower } = twoBoneIk(a, b, c, target, [0.2, 1.4, -0.3]);
    const b1 = rot(upper, [b[0] - a[0], b[1] - a[1], b[2] - a[2]]).map((v, i) => v + a[i]) as Vec3;
    const c1 = rot(upper, [c[0] - a[0], c[1] - a[1], c[2] - a[2]]).map((v, i) => v + a[i]) as Vec3;
    const c2 = rot(lower, [c1[0] - b1[0], c1[1] - b1[1], c1[2] - b1[2]]).map((v, i) => v + b1[i]) as Vec3;
    expect(dist(c2, target)).toBeLessThan(1e-6);
    expect(dist(b1, a)).toBeCloseTo(0.3, 9);
    // Toward the pole: on its side of the shoulder-target line.
    const u = [target[0] - a[0], target[1] - a[1], target[2] - a[2]];
    const ul = Math.hypot(...u);
    const side = (p: Vec3) => {
      const d = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
      const t = (d[0] * u[0] + d[1] * u[1] + d[2] * u[2]) / (ul * ul);
      return [d[0] - u[0] * t, d[1] - u[1] * t, d[2] - u[2] * t];
    };
    const sp = side([0.2, 1.4, -0.3]), sb = side(b1);
    expect(sp[0] * sb[0] + sp[1] * sb[1] + sp[2] * sb[2]).toBeGreaterThan(0);
  });

  it("turns a grip end for end", () => {
    const f = handGripFrame(hand, 0.03);
    const r = reverseFrame(f);
    expect(dist(r.y, [-f.y[0], -f.y[1], -f.y[2]])).toBeLessThan(1e-12);
    expect(dist(r.x, f.x)).toBeLessThan(1e-12);
  });

  it("lays a shield's strap toward the elbow, its face to the back of the hand", () => {
    const f = handGripFrame(hand, 0.03);
    // The strap 20 cm out along +X of the shield, the face +Z; the elbow behind the wrist, the back of the hand up.
    const mark = { point: [0, 0, 0] as Vec3, axis: [0, 1, 0] as Vec3, edge: [0, 0, 1] as Vec3, thickness: 0.03 };
    const fit = fitStrap(f, mark, [0.2, 0, 0.037], [0, 0, -0.25], [0, 1, 0]);
    const g = fit.reverse ? reverseFrame(f) : f;
    const { rotation, position } = weaponInHand(g, mark, fit.turn);
    const s = rot(rotation, [0.2, 0, 0.037]);
    expect(s[2] + position[2]).toBeLessThan(-0.1); // toward the elbow
    expect(rot(rotation, [0, 0, 1])[1]).toBeGreaterThan(0.9); // face up, off the back of the hand
    expect(fit).toEqual({ turn: 275, reverse: true }); // the same in the Rust mirror
  });

  it("draws a bow's string with a hand behind it and lets go of one in front", () => {
    const nock: Vec3 = [0, 0, -0.15];
    const full = bowDraw([0.1, 0.05, -0.7], nock);
    expect(full.draw).toBe(1);
    expect(full.turn).toBeCloseTo(-0.141897, 5);
    expect(full.pitch).toBeCloseTo(0.070593, 5);
    expect(bowDraw([0, 0, 0.2], nock).draw).toBe(0); // in front of the bow
    expect(bowDraw([0, 0, -1.2], nock).draw).toBe(0); // further than any draw
    expect(bowDraw([0.6, 0, -0.4], nock).draw).toBe(0); // off to the side
  });
});
