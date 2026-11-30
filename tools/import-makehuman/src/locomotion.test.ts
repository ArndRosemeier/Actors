import { describe, expect, it } from "vitest";
import { type LocoFrames, NAMED_CUTS, cutCandidates, footContacts, hipSpeed, locomotionEvents, mirrorEvent } from "./locomotion";

/**
 * A synthetic walker at 30 fps: per frame the hip speed (hip heights/s, along its facing) and
 * facing rate (degrees/s). Feet step in turn while it moves (each lifted 10 cm for half a
 * 1 s stride) and stand while it stands.
 */
function walker(parts: { s: number; speed: number; turn?: number }[]): LocoFrames {
  const speeds: number[] = [], turns: number[] = [];
  for (const p of parts) for (let i = 0; i < p.s * 30; i++) speeds.push(p.speed), turns.push(p.turn ?? 0);
  const n = speeds.length;
  const t: LocoFrames = {
    count: n, hips: new Float64Array(n * 2), facing: new Float64Array(n),
    ankle: [new Float64Array(n * 3), new Float64Array(n * 3)], toe: [new Float64Array(n * 3), new Float64Array(n * 3)],
  };
  let x = 0, z = 0, a = 0, phase = 0;
  const feet = [[0.1, 0], [-0.1, 0]];
  for (let f = 0; f < n; f++) {
    a += ((turns[f] * Math.PI) / 180) / 30;
    x += (Math.sin(a) * speeds[f]) / 30;
    z += (Math.cos(a) * speeds[f]) / 30;
    t.hips.set([x, z], f * 2);
    t.facing[f] = a;
    const moving = speeds[f] > 0.05 || Math.abs(turns[f]) > 5;
    if (moving) phase = (phase + 1 / 30) % 1;
    for (let k = 0; k < 2; k++) {
      const swing = moving && (k === 0 ? phase < 0.5 : phase >= 0.5);
      if (swing) feet[k] = [x, z]; // a swinging foot travels with the body
      const y = swing ? 0.1 : 0.02;
      t.ankle[k].set([feet[k][0], y + 0.08, feet[k][1]], f * 3);
      t.toe[k].set([feet[k][0], y, feet[k][1] + 0.15], f * 3);
    }
  }
  return t;
}

describe("locomotion events", () => {
  it("finds a start and a stop around a straight walk", () => {
    const t = walker([{ s: 1, speed: 0 }, { s: 0.3, speed: 0.4 }, { s: 0.3, speed: 0.8 }, { s: 2, speed: 1.2 }, { s: 0.3, speed: 0.6 }, { s: 1, speed: 0 }]);
    const e = locomotionEvents(t);
    const start = e.find((x) => x.kind === "start")!, stop = e.find((x) => x.kind === "stop")!;
    expect(start).toMatchObject({ gait: "walk", angle: 0 });
    expect(start.from).toBeLessThan(32);
    expect(start.to).toBeGreaterThan(48);
    expect(start.speed!).toBeCloseTo(1.2, 1);
    expect(stop).toMatchObject({ gait: "walk", angle: 0 });
    expect(stop.from).toBeLessThan(stop.to);
    expect(e.some((x) => x.kind === "turn" || x.kind === "pivot" || x.kind === "turn in place")).toBe(false);
  });

  it("tells runs from walks", () => {
    const t = walker([{ s: 1, speed: 0 }, { s: 0.4, speed: 1.5 }, { s: 2, speed: 3 }]);
    expect(locomotionEvents(t).find((x) => x.kind === "start")).toMatchObject({ gait: "run" });
  });

  it("finds turns on the spot, turns and pivots with their angles (+ = left)", () => {
    const onSpot = locomotionEvents(walker([{ s: 1, speed: 0 }, { s: 1, speed: 0, turn: 90 }, { s: 1, speed: 0 }]));
    expect(onSpot).toHaveLength(1);
    expect(onSpot[0].kind).toBe("turn in place");
    expect(onSpot[0].angle!).toBeGreaterThan(80);
    expect(onSpot[0].angle!).toBeLessThan(100);

    const turn = locomotionEvents(walker([{ s: 2, speed: 1.2 }, { s: 1, speed: 1.2, turn: -90 }, { s: 2, speed: 1.2 }])).filter((x) => x.kind !== "start" && x.kind !== "stop");
    expect(turn).toHaveLength(1);
    expect(turn[0]).toMatchObject({ kind: "turn", gait: "walk" });
    expect(turn[0].angle!).toBeLessThan(-80);

    const pivot = locomotionEvents(walker([{ s: 2, speed: 1.2 }, { s: 1, speed: 0.6, turn: 180 }, { s: 2, speed: 1.2 }])).filter((x) => x.kind !== "start" && x.kind !== "stop");
    expect(pivot).toHaveLength(1);
    expect(pivot[0].kind).toBe("pivot");
    expect(pivot[0].angle!).toBeGreaterThan(160);
  });

  it("joins two quarter turns on the spot into turning round", () => {
    const e = locomotionEvents(walker([{ s: 1, speed: 0 }, { s: 1, speed: 0, turn: -90 }, { s: 0.6, speed: 0 }, { s: 1, speed: 0, turn: -90 }, { s: 1, speed: 0 }]));
    expect(e.filter((x) => x.kind === "turn in place")).toHaveLength(2);
    const round = cutCandidates(e).find((x) => x.angle! < -160);
    expect(round).toMatchObject({ kind: "turn in place" });
  });
});

describe("foot contacts", () => {
  it("plants both feet while standing and alternates them while walking", () => {
    const t = walker([{ s: 1, speed: 0 }, { s: 2, speed: 1.2 }]);
    const c = footContacts(t);
    expect(Array.from(c.subarray(5, 25)).every((v) => v === 3)).toBe(true);
    const walking = Array.from(c.subarray(40, 90));
    expect(walking.filter((v) => v === 1).length).toBeGreaterThan(15);
    expect(walking.filter((v) => v === 2).length).toBeGreaterThan(15);
  });

  it("tells a jog start, a walk into a run and a sprint start apart", () => {
    const kinds = (parts: { s: number; speed: number }[]) => {
      const t = walker(parts), take = { frames: t, speed: hipSpeed(t) };
      const start = locomotionEvents(t).find((x) => x.kind === "start")!;
      return NAMED_CUTS.filter((c) => !c.mirror && c.pick(start, take)).map((c) => c.name);
    };
    expect(kinds([{ s: 1, speed: 0 }, { s: 0.3, speed: 1.5 }, { s: 2, speed: 3.2 }])).toEqual(["jog start"]);
    expect(kinds([{ s: 1, speed: 0 }, { s: 1.5, speed: 1 }, { s: 2, speed: 3.5 }])).toEqual(["walk to run"]);
    expect(kinds([{ s: 1, speed: 0 }, { s: 0.3, speed: 3 }, { s: 2, speed: 6.5 }])).toEqual(["run start"]);
  });

  it("mirrors an event: the other way round, the other foot first", () => {
    expect(mirrorEvent({ kind: "pivot", from: 1, to: 9, angle: -190, foot: "left" })).toEqual({ kind: "pivot", from: 1, to: 9, angle: 190, foot: "right" });
  });
});
