/**
 * Locomotion for motion matching: CMU takes of people walking and running with starts, stops,
 * turns on the spot and pivots, each annotated with when its feet are planted and where its
 * events are (`ClipMotion` in @actors/core), plus one named clip per kind of event cut from the
 * best instance (walk start, run stop, turn left 90, pivot right, ...).
 *
 * Motion matching searches every frame of a database, so the takes go in whole; the events only
 * say where the database covers what (and let a game that does not match play a start or a stop
 * as a clip). Everything is found from the motion itself (hip speed, facing, feet), not from
 * hand-picked frame numbers, and the importer fails when a named clip finds no instance.
 *
 * Units: hip heights and seconds, like the clips' root motion. CMU's walkers have a hip height
 * of about 0.9 m, so 1 hip height/s is about 0.9 m/s.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { type ClipDef, type ClipMotion, type LocomotionEvent, encodeClipI16, quatApply as rotate } from "@actors/core";
import { type Bvh, mirrorBvh, parseBvh, poseFrame } from "./bvh";
import { CMU_URL, convertBvh } from "./cmu";

const FPS = 30;

/** The takes, by what they hold (CMU's own notes in brackets). */
export const LOCOMOTION_TAKES: [string, string][] = [
  ["69_01", "walk (walk forward)"],
  ["69_06", "walk with turns (walk and turn, repeated)"],
  ["69_12", "walk with turns both ways (walk and turn both directions, repeated)"],
  ["69_13", "walk, stop, turn on the spot, walk on (walk, turn in place, repeated)"],
  ["69_14", "walk, stop, turn on the spot, walk on (walk, turn in place, repeated)"],
  ["69_16", "turns on the spot to the left (turn in place)"],
  ["69_17", "turns on the spot to the left (turn in place)"],
  ["69_18", "turns on the spot to the right (turn in place, opposite direction)"],
  ["69_19", "turns on the spot to the right (turn in place, opposite direction)"],
  ["69_20", "walk, sharp right turn (walk forward 90 degree right turn)"],
  ["69_24", "walk, sharp left turn (walk forward 90 degree left turn)"],
  ["69_28", "walk, smooth right turn (walk forward 90 degree smooth right turn)"],
  ["69_31", "walk, smooth left turn (walk forward 90 degree smooth left turn)"],
  ["69_34", "walk backwards with turns (walk backwards and turn)"],
  ["69_42", "sidesteps with turns (walk sideways and turn, repeated)"],
  ["16_17", "walk, left turn (walk, 90-degree left turn)"],
  ["16_19", "walk, right turn (walk, 90-degree right turn)"],
  ["16_33", "walk to a stop (slow walk, stop)"],
  ["16_34", "walk to a stop (slow walk, stop)"],
  ["16_08", "run to a sudden stop (run/jog, sudden stop)"],
  ["16_57", "run to a sudden stop (run/jog, sudden stop)"],
  ["16_41", "run, left turn (run/jog, 90-degree left turn)"],
  ["16_43", "run, right turn (run/jog, 90-degree right turn)"],
  ["16_35", "run (run/jog)"],
  ["143_03", "sprint from standing (start to run)"],
  ["143_02", "sprint to a stop (run to stop)"],
  ["143_04", "run in a figure of eight (run figure 8)"],
  ["104_08", "jog from standing (StartJog)"],
  ["104_10", "jog to a gradual stop (JogStop)"],
  ["127_04", "walk into a run from standing (Walk to Run)"],
  ["139_13", "run in tight circles, turning back both ways (Run in Circles)"],
  ["09_12", "walk forward, backward and sideways, with starts and stops (navigate)"],
  ["40_02", "walk forward, backward and on a diagonal, with starts and stops (navigate)"],
  ["41_02", "walk forward, backward, sideways and on a diagonal, with starts and stops (navigate)"],
];

/** Per 30 fps frame of a take: hips on the ground plane, facing, and both feet. Hip heights, from the floor. */
export interface LocoFrames {
  count: number;
  /** Hips x, z per frame. */
  hips: Float64Array;
  /** Facing (radians, unwrapped; growing = turning left), per frame. */
  facing: Float64Array;
  /** Per foot (left, right): ankle and toe x, y, z per frame. */
  ankle: [Float64Array, Float64Array];
  toe: [Float64Array, Float64Array];
}

/** The 30 fps frames of a BVH take, on the same frame grid as `convertBvh`. */
export function locoFrames(bvh: Bvh): LocoFrames {
  const index = (n: string) => bvh.joints.findIndex((j) => j.name === n);
  const hips = index("Hips"), ankles = [index("LeftFoot"), index("RightFoot")], toes = [index("LeftToeBase"), index("RightToeBase")];
  if ([hips, ...ankles, ...toes].some((i) => i < 0)) throw new Error("BVH lacks hips, feet or toes");
  const rest = poseFrame(bvh, -1);
  const hipHeight = Math.max(1e-3, rest.pos[hips][1] - Math.min(...[...ankles, ...toes].map((i) => rest.pos[i][1])));
  const srcFps = 1 / bvh.frameTime;
  const count = Math.max(2, Math.floor(((bvh.frameCount - 1) / srcFps) * FPS) + 1);
  const poses = Array.from({ length: count }, (_, f) => poseFrame(bvh, Math.min(bvh.frameCount - 1, Math.round((f / FPS) * srcFps))));
  const floor = Math.min(...poses.map((p) => Math.min(...[...ankles, ...toes].map((i) => p.pos[i][1]))));
  const out: LocoFrames = {
    count, hips: new Float64Array(count * 2), facing: new Float64Array(count),
    ankle: [new Float64Array(count * 3), new Float64Array(count * 3)], toe: [new Float64Array(count * 3), new Float64Array(count * 3)],
  };
  let prev = 0;
  poses.forEach((p, f) => {
    out.hips[f * 2] = p.pos[hips][0] / hipHeight;
    out.hips[f * 2 + 1] = p.pos[hips][2] / hipHeight;
    const fwd = rotate(p.rot[hips], [0, 0, 1]);
    let a = Math.atan2(fwd[0], fwd[2]);
    if (f > 0) a = prev + (((a - prev + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
    out.facing[f] = prev = a;
    for (let k = 0; k < 2; k++)
      for (const [arr, j] of [[out.ankle[k], ankles[k]], [out.toe[k], toes[k]]] as const)
        arr.set([p.pos[j][0] / hipHeight, (p.pos[j][1] - floor) / hipHeight, p.pos[j][2] / hipHeight], f * 3);
  });
  return out;
}

/** Thresholds (hip heights/s, degrees). */
export const STILL = 0.12; // standing (hips drift less than ~11 cm/s)
export const MOVING = 0.4; // walking at all
export const RUN = 1.7; // above this a gait is a run (~1.5 m/s)
const TURN_RATE = 25; // degrees/s of facing change that count as turning
const MIN_TURN = 45; // the least net turn that is an event
const PIVOT = 120; // a turn this sharp while moving is a pivot

function boxSmooth(v: Float64Array, half: number): Float64Array {
  const out = new Float64Array(v.length);
  for (let i = 0; i < v.length; i++) {
    let s = 0, n = 0;
    for (let k = Math.max(0, i - half); k <= Math.min(v.length - 1, i + half); k++) (s += v[k]), n++;
    out[i] = s / n;
  }
  return out;
}

/** Hip speed over the ground (hip heights/s), smoothed over a step. */
export function hipSpeed(t: LocoFrames): Float64Array {
  const v = new Float64Array(t.count);
  for (let f = 0; f < t.count; f++) {
    const a = Math.max(0, f - 4), b = Math.min(t.count - 1, f + 4);
    v[f] = b > a ? Math.hypot(t.hips[b * 2] - t.hips[a * 2], t.hips[b * 2 + 1] - t.hips[a * 2 + 1]) / ((b - a) / FPS) : 0;
  }
  return boxSmooth(v, 6);
}

/** Facing change rate (degrees/s, + = left), smoothed over a step (the pelvis sways as it walks). */
export function facingRate(t: LocoFrames): Float64Array {
  const facing = boxSmooth(t.facing, 8);
  const r = new Float64Array(t.count);
  for (let f = 0; f < t.count; f++) {
    const a = Math.max(0, f - 3), b = Math.min(t.count - 1, f + 3);
    r[f] = b > a ? (((facing[b] - facing[a]) * 180) / Math.PI) / ((b - a) / FPS) : 0;
  }
  return r;
}

/**
 * Per frame and foot whether it is planted: its ankle or toe is within 4 cm (0.045 hip heights)
 * of the lowest it usually comes in the take and moves slower than ~0.4 m/s. Blips shorter than 3
 * frames are dropped and gaps shorter than 3 frames filled. Bit 1 = left, bit 2 = right.
 */
export function footContacts(t: LocoFrames): Uint8Array {
  const out = new Uint8Array(t.count);
  for (let k = 0; k < 2; k++) {
    const planted = new Uint8Array(t.count);
    const pts = [t.ankle[k], t.toe[k]];
    // The lowest it comes, ignoring the lowest 3% of frames (a stumble through the floor, a glitch).
    const low = pts.map((p) => Array.from({ length: t.count }, (_, f) => p[f * 3 + 1]).sort((x, y) => x - y)[Math.floor(0.03 * t.count)]);
    for (let f = 0; f < t.count; f++) {
      const a = Math.max(0, f - 1), b = Math.min(t.count - 1, f + 1);
      planted[f] = pts.some((p, i) => {
        if (p[f * 3 + 1] > low[i] + 0.045) return false;
        const v = Math.hypot(p[b * 3] - p[a * 3], p[b * 3 + 2] - p[a * 3 + 2]) / ((b - a) / FPS);
        return v < 0.45;
      }) ? 1 : 0;
    }
    for (const value of [1, 0]) {
      // value 1: drop short contacts; value 0: fill short gaps.
      for (let f = 0; f < t.count;) {
        let e = f;
        while (e < t.count && planted[e] === planted[f]) e++;
        if (planted[f] === value && e - f < 3 && f > 0 && e < t.count) planted.fill(1 - value, f, e);
        f = e;
      }
    }
    for (let f = 0; f < t.count; f++) if (planted[f]) out[f] |= 1 << k;
  }
  return out;
}

/** Runs of frames where `test` holds: [from, to) pairs. */
function runs(n: number, test: (f: number) => boolean): [number, number][] {
  const out: [number, number][] = [];
  for (let f = 0; f < n;) {
    if (!test(f)) { f++; continue; }
    let e = f;
    while (e < n && test(e)) e++;
    out.push([f, e]);
    f = e;
  }
  return out;
}

const deg = (rad: number) => (rad * 180) / Math.PI;

/**
 * The events of a take: starts and stops (standing <-> walking or running), turns on the spot,
 * and turns and pivots while moving. Frames are 30 fps frames of the take; `to` is exclusive.
 */
export function locomotionEvents(t: LocoFrames, contacts: Uint8Array = footContacts(t)): LocomotionEvent[] {
  const n = t.count, speed = hipSpeed(t), rate = facingRate(t);
  const facing = boxSmooth(t.facing, 8);
  const events: LocomotionEvent[] = [];
  const still = runs(n, (f) => speed[f] < STILL).filter(([a, b]) => b - a >= 8);
  const gait = (s: number) => (s >= RUN ? "run" : "walk") as LocomotionEvent["gait"];
  const firstLift = (from: number, to: number) => {
    // The foot that leaves the ground first (left / right), if one does.
    for (let f = Math.max(1, from); f < to; f++) {
      const lost = contacts[f - 1] & ~contacts[f];
      if (lost & 1) return "left";
      if (lost & 2) return "right";
    }
    return undefined;
  };
  const lastPlant = (from: number, to: number) => {
    // The foot that comes down last (left / right).
    for (let f = to - 1; f > from; f--) {
      const got = contacts[f] & ~contacts[f - 1];
      if (got & 1) return "left";
      if (got & 2) return "right";
    }
    return undefined;
  };
  for (const [a, b] of still) {
    // Start: standing until b, then up to cruising speed within 2 s.
    if (b < n) {
      let top = 0;
      for (let f = b; f < Math.min(n, b + 60); f++) top = Math.max(top, speed[f]);
      if (top >= MOVING) {
        let e = b;
        while (e < n && speed[e] < 0.9 * top) e++;
        const from = Math.max(a, b - 15), to = Math.min(n, e + 15);
        if (!still.some(([x]) => x > b && x < e))
          events.push({ kind: "start", from, to, speed: +top.toFixed(3), gait: gait(top), angle: Math.round(deg(facing[to - 1] - facing[from])), foot: firstLift(b - 4, e) });
      }
    }
    // Stop: cruising until shortly before a, then standing.
    if (a > 0) {
      let top = 0;
      for (let f = Math.max(0, a - 60); f < a; f++) top = Math.max(top, speed[f]);
      if (top >= MOVING) {
        let s = a - 1;
        while (s > 0 && speed[s] < 0.9 * top) s--;
        const from = Math.max(0, s - 15), to = Math.min(b, a + 15);
        if (!still.some(([, y]) => y < a && y > s))
          events.push({ kind: "stop", from, to, speed: +top.toFixed(3), gait: gait(top), angle: Math.round(deg(facing[to - 1] - facing[from])), foot: lastPlant(s, Math.min(b, a + 15)) });
      }
    }
  }
  // Turns: runs of fast facing change (gaps under 4 frames bridged).
  const turning = runs(n, (f) => Math.abs(rate[f]) > TURN_RATE);
  const merged: [number, number][] = [];
  for (const r of turning) {
    const last = merged[merged.length - 1];
    if (last && r[0] - last[1] < 4 && Math.sign(rate[r[0]]) === Math.sign(rate[last[1] - 1])) last[1] = r[1];
    else merged.push([...r]);
  }
  for (const [a, b] of merged) {
    const from = Math.max(0, a - 6), to = Math.min(n, b + 6);
    const angle = deg(facing[to - 1] - facing[from]);
    if (Math.abs(angle) < MIN_TURN) continue;
    let top = 0, sum = 0;
    for (let f = from; f < to; f++) (top = Math.max(top, speed[f])), (sum += speed[f]);
    const mean = sum / (to - from);
    const kind = top < 0.3 || mean < 0.2 ? "turn in place" : Math.abs(angle) >= PIVOT || mean < MOVING ? "pivot" : "turn";
    events.push({ kind, from, to, angle: Math.round(angle), speed: +mean.toFixed(3), gait: kind === "turn in place" ? undefined : gait(top), foot: kind === "turn in place" ? firstLift(from, to) : undefined });
  }
  return events.map((e) => Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as unknown as LocomotionEvent).sort((x, y) => x.from - y.from);
}

/** Contacts as text, one digit per frame: 0 airborne, 1 left planted, 2 right, 3 both. */
export const contactString = (c: Uint8Array) => Array.from(c).join("");

/** A part of a take as a take of its own (frames of the BVH that cover 30 fps frames from..to). */
export function sliceBvh(bvh: Bvh, from: number, to: number): Bvh {
  const srcFps = 1 / bvh.frameTime;
  const a = Math.round((from / FPS) * srcFps), b = Math.min(bvh.frameCount - 1, Math.round(((to - 1) / FPS) * srcFps));
  return { ...bvh, frameCount: b - a + 1, values: bvh.values.slice(a * bvh.channelCount, (b + 1) * bvh.channelCount) };
}

/** What the named clips may look at beyond the event: the take's frames and hip speed. */
export interface TakeInfo {
  frames: LocoFrames;
  speed: Float64Array;
}

/** The named clips: which events they come from and what makes an instance best. */
export interface NamedCut {
  name: string;
  description: string;
  pick: (e: LocomotionEvent, take: TakeInfo) => boolean;
  /** Lower is better (how far from the ideal). */
  score: (e: LocomotionEvent, take: TakeInfo) => number;
  /**
   * Made from an earlier named clip mirrored left for right instead of picked (pick and score
   * are then unused): for a side the takes have no good instance of.
   */
  mirror?: string;
}

/** Frames of an event at walking pace (between MOVING and 0.9 RUN): a start that walks before it runs has many. */
export function walkingFrames(e: LocomotionEvent, take: TakeInfo): number {
  let n = 0;
  for (let f = e.from; f < e.to; f++) if (take.speed[f] >= MOVING && take.speed[f] < 0.9 * RUN) n++;
  return n;
}

/** How tight a turn is: hip path length over the angle turned (hip heights; ~0 = on the spot). */
export function turnRadius(e: LocomotionEvent, take: TakeInfo): number {
  const h = take.frames.hips;
  let len = 0;
  for (let f = e.from + 1; f < e.to; f++) len += Math.hypot(h[f * 2] - h[f * 2 - 2], h[f * 2 + 1] - h[f * 2 - 1]);
  return len / Math.max(1e-3, (Math.abs(e.angle ?? 0) * Math.PI) / 180);
}

/** Whether the take is still running a third of a second after the event (it runs on, rather than slowing to a stop). */
export const runsOn = (e: LocomotionEvent, take: TakeInfo) => take.speed[Math.min(take.speed.length - 1, e.to + 10)] >= RUN && e.to + 10 < take.speed.length;

/** Above this a start is a sprint, below it a jog (hip heights/s, ~4.5 m/s). */
const SPRINT = 5;

const near = (target: number) => (e: LocomotionEvent) => Math.abs((e.angle ?? 0) - target);
const straight = (e: LocomotionEvent) => Math.abs(e.angle ?? 0);

export const NAMED_CUTS: NamedCut[] = [
  { name: "walk start", description: "From standing into a walk, straight ahead.", pick: (e) => e.kind === "start" && e.gait === "walk", score: (e) => straight(e) + Math.abs(e.speed! - 1.1) * 20 },
  { name: "walk stop", description: "From a walk to standing, straight ahead.", pick: (e) => e.kind === "stop" && e.gait === "walk", score: (e) => straight(e) + Math.abs(e.speed! - 1.1) * 20 },
  { name: "run start", description: "From standing into a run, straight ahead (a sprinter's start).", pick: (e) => e.kind === "start" && e.gait === "run" && e.speed! >= SPRINT, score: straight },
  { name: "jog start", description: "From standing straight into a jog.", pick: (e, t) => e.kind === "start" && e.gait === "run" && e.speed! < SPRINT && walkingFrames(e, t) < 20, score: (e) => straight(e) + Math.abs(e.speed! - 3.2) * 10 },
  { name: "walk to run", description: "From standing, a few walking steps that speed up into a run.", pick: (e, t) => e.kind === "start" && e.gait === "run" && walkingFrames(e, t) >= 20, score: straight },
  { name: "run stop", description: "A sudden stop from a run.", pick: (e) => e.kind === "stop" && e.gait === "run", score: straight },
  { name: "turn left 90", description: "A quarter turn to the left on the spot.", pick: (e) => e.kind === "turn in place" && e.angle! > 0 && e.angle! < 135, score: near(90) },
  { name: "turn right 90", description: "A quarter turn to the right on the spot.", pick: (e) => e.kind === "turn in place" && e.angle! < 0 && e.angle! > -135, score: near(-90) },
  { name: "turn left 180", description: "Turning round to the left on the spot.", pick: (e) => e.kind === "turn in place" && e.angle! >= 135, score: near(180) },
  { name: "turn right 180", description: "Turning round to the right on the spot.", pick: (e) => e.kind === "turn in place" && e.angle! <= -135, score: near(-180) },
  { name: "pivot left", description: "Walking, then turning back on a planted foot to the left and walking on.", pick: (e) => e.kind === "pivot" && e.angle! > 0 && e.speed! >= 0.5 && e.speed! < RUN, score: near(180) },
  { name: "pivot right", description: "Walking, then turning back on a planted foot to the right and walking on.", pick: (e) => e.kind === "pivot" && e.angle! < 0 && e.speed! >= 0.5 && e.speed! < RUN, score: near(-180) },
  { name: "walk turn left", description: "A sharp left turn while walking.", pick: (e) => e.kind === "turn" && e.gait === "walk" && e.angle! > 0, score: near(90) },
  { name: "walk turn right", description: "A sharp right turn while walking.", pick: (e) => e.kind === "turn" && e.gait === "walk" && e.angle! < 0, score: near(-90) },
  { name: "run turn left", description: "A sharp left turn while running.", pick: (e) => e.kind === "turn" && e.gait === "run" && e.angle! > 0, score: near(90) },
  { name: "run turn right", description: "A sharp right turn while running.", pick: (e) => e.kind === "turn" && e.gait === "run" && e.angle! < 0, score: near(-90) },
  { name: "run turn back right", description: "Running, then turning back to the right in a tight loop and running on.", pick: (e, t) => e.kind === "pivot" && e.gait === "run" && e.speed! >= 2 && e.angle! <= -150 && e.angle! >= -270 && runsOn(e, t), score: (e, t) => turnRadius(e, t) * 100 + near(-180)(e) },
  { name: "run turn back left", description: "Running, then turning back to the left in a tight loop and running on (the right one mirrored).", mirror: "run turn back right", pick: () => false, score: () => 0 },
];

/**
 * Candidates for the named clips: the events, plus two turns on the spot the same way with a
 * pause of under half a second between them as one (two quarter turns make turning round).
 */
export function cutCandidates(events: LocomotionEvent[]): LocomotionEvent[] {
  const out = [...events];
  const turns = events.filter((e) => e.kind === "turn in place");
  for (let i = 1; i < turns.length; i++) {
    const [a, b] = [turns[i - 1], turns[i]];
    if (Math.sign(a.angle!) === Math.sign(b.angle!) && b.from - a.to < 15)
      out.push({ kind: "turn in place", from: a.from, to: b.to, angle: a.angle! + b.angle!, speed: Math.max(a.speed!, b.speed!), ...(a.foot ? { foot: a.foot } : {}) });
  }
  return out;
}

function download(url: string, file: string): Promise<void> {
  return new Promise((ok, fail) => {
    const p = spawn("curl", ["-sSfL", "--retry", "5", "--retry-all-errors", "-o", file, url], { stdio: ["ignore", "ignore", "inherit"] });
    p.on("close", (code) => (code === 0 ? ok() : fail(new Error(`curl ${url} exited ${code}`))));
  });
}

/**
 * A take without its first frame: the BVH conversion starts every take with the rest pose
 * (all rotations zero), one frame before the motion begins.
 */
export const dropRestFrame = (bvh: Bvh): Bvh => ({ ...bvh, frameCount: bvh.frameCount - 1, values: bvh.values.slice(bvh.channelCount) });

/** A take's BVH (without its rest frame), downloaded once into `cacheDir/cmu-locomotion`. */
export async function locomotionBvh(cacheDir: string, id: string): Promise<Bvh> {
  const dir = join(cacheDir, "cmu-locomotion");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.bvh`);
  if (!existsSync(file)) {
    await download(`${CMU_URL}/data/${id.split("_")[0].padStart(3, "0")}/${id}.bvh`, `${file}.part`);
    renameSync(`${file}.part`, file);
  }
  return dropRestFrame(parseBvh(readFileSync(file, "utf8")));
}

/**
 * The frames to cut for an event so the clip begins and ends in a real stand or a steady gait,
 * never mid-step: turns on the spot get a little standing on both sides (ending where both feet
 * are down), and the walking or running ends of starts, stops, turns and pivots run on half a
 * second and end on a heel strike. Standing ends are already in the event (half a second).
 */
export function cutRange(e: LocomotionEvent, contacts: Uint8Array): [number, number] {
  const n = contacts.length;
  const strike = (f: number) => f > 0 && f < n && (contacts[f] & ~contacts[f - 1]) !== 0;
  const both = (f: number) => f >= 0 && f < n && contacts[f] === 3;
  const back = (f: number, test: (g: number) => boolean) => {
    for (let g = Math.max(0, f); g >= Math.max(0, f - 20); g--) if (test(g)) return g;
    return Math.max(0, f);
  };
  const fwd = (f: number, test: (g: number) => boolean) => {
    for (let g = Math.min(n - 1, f); g <= Math.min(n - 1, f + 20); g++) if (test(g)) return g + 1;
    return Math.min(n, f + 1);
  };
  if (e.kind === "turn in place") return [back(e.from - 9, both), fwd(e.to + 9, both)];
  const from = e.kind === "start" ? e.from : back(e.from - 15, strike);
  const to = e.kind === "stop" ? e.to : fwd(e.to + 15, strike);
  return [from, to];
}

/** An event seen in the mirror: turning the other way, led by the other foot. */
export const mirrorEvent = (e: LocomotionEvent): LocomotionEvent => ({
  ...e,
  ...(e.angle !== undefined ? { angle: -e.angle } : {}),
  ...(e.foot ? { foot: e.foot === "left" ? "right" : "left" } : {}),
});

/** The event's numbers in words, e.g. "92 degrees at 0.9 m/s" (speeds for CMU's ~0.9 m hips). */
function describe(e: LocomotionEvent): string {
  const turn = Math.abs(e.angle ?? 0) >= 20 ? `${Math.abs(e.angle!)} degrees` : "";
  const speed = e.kind === "turn in place" ? "" : `${e.kind === "start" ? "up to" : e.kind === "stop" ? "from" : "at"} ${((e.speed ?? 0) * 0.9).toFixed(1)} m/s`;
  const foot = e.foot ? `${e.kind === "stop" ? "last step" : "first step"} with the ${e.foot} foot` : "";
  return [turn, speed, foot].filter(Boolean).join(", ");
}

const SOURCE = (id: string) => `CMU Graphics Lab Motion Capture Database, motion ${id}`;

function clipDef(name: string, file: string, c: ReturnType<typeof convertBvh>, source: string, description: string, motion: ClipMotion): ClipDef {
  return { name, file, fps: FPS, frameCount: c.frames, loop: false, bones: c.bones, refDirs: c.refDirs.map((v) => +v.toFixed(4)), rootBone: "pelvis", source, category: "Motion matching", description, encoding: "i16", motion };
}

/**
 * Writes the takes (`locomotion <id>`) and the named clips into `<out>/clips/locomotion/` and
 * returns their clip definitions. Throws when a named clip finds no instance in the takes.
 */
export async function importLocomotion(cacheDir: string, out: string, write: (file: string, data: Uint8Array) => void): Promise<ClipDef[]> {
  const clips: ClipDef[] = [];
  const found: { id: string; bvh: Bvh; event: LocomotionEvent; contacts: Uint8Array; take: TakeInfo }[] = [];
  for (const [id, what] of LOCOMOTION_TAKES) {
    const bvh = await locomotionBvh(cacheDir, id);
    const frames = locoFrames(bvh);
    const contacts = footContacts(frames);
    const events = locomotionEvents(frames, contacts);
    const c = convertBvh(bvh);
    if (c.frames !== frames.count) throw new Error(`locomotion ${id}: ${c.frames} clip frames, ${frames.count} analysed`);
    const file = `clips/locomotion/${id}.bin`;
    write(file, new Uint8Array(encodeClipI16(c.bones.length, c.frames, c.data)));
    clips.push(clipDef(`locomotion ${id}`, file, c, SOURCE(id), `CMU ${id}: ${what}`, { contacts: contactString(contacts), events }));
    const take = { frames, speed: hipSpeed(frames) };
    for (const event of cutCandidates(events)) found.push({ id, bvh, event, contacts, take });
    const count = (k: string) => events.filter((e) => e.kind === k).length;
    console.log(`Locomotion ${id}: ${(c.frames / FPS).toFixed(1)} s, ${count("start")} starts, ${count("stop")} stops, ${count("turn in place")} turns on the spot, ${count("turn")} turns, ${count("pivot")} pivots`);
  }
  const chosen = new Map<string, { best: (typeof found)[number]; from: number; to: number }>();
  for (const cut of NAMED_CUTS) {
    const mirrored = cut.mirror ? chosen.get(cut.mirror) : undefined;
    if (cut.mirror && !mirrored) throw new Error(`locomotion: "${cut.name}" mirrors "${cut.mirror}", which comes later or is missing`);
    const best = mirrored?.best ?? found.filter((f) => cut.pick(f.event, f.take)).sort((x, y) => cut.score(x.event, x.take) - cut.score(y.event, y.take))[0];
    if (!best) throw new Error(`locomotion: no instance for "${cut.name}" in the takes`);
    const [from, to] = mirrored ? [mirrored.from, mirrored.to] : cutRange(best.event, best.contacts);
    chosen.set(cut.name, { best, from, to });
    const part = mirrored ? mirrorBvh(sliceBvh(best.bvh, from, to)) : sliceBvh(best.bvh, from, to);
    const frames = locoFrames(part);
    const contacts = footContacts(frames);
    const c = convertBvh(part);
    const n = Math.min(c.frames, frames.count);
    const file = `clips/locomotion/${cut.name.replace(/[^a-z0-9]+/g, "-")}.bin`;
    write(file, new Uint8Array(encodeClipI16(c.bones.length, c.frames, c.data)));
    const picked = mirrored ? mirrorEvent(best.event) : best.event;
    const event: LocomotionEvent = { ...picked, from: Math.max(0, picked.from - from), to: Math.min(n, picked.to - from) };
    const words = describe(picked);
    const description = words ? `${cut.description.replace(/\.$/, "")}: ${words}.` : cut.description;
    clips.push(clipDef(cut.name, file, c, `${SOURCE(best.id)}, frames ${from}-${to} (30 fps)${mirrored ? ", mirrored" : ""}`, description, { contacts: contactString(contacts.subarray(0, c.frames)), events: [event] }));
    console.log(`Locomotion clip ${cut.name}: CMU ${best.id} frames ${from}-${to} (${((to - from) / FPS).toFixed(2)} s), ${description}`);
  }
  return clips;
}
