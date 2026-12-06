// Which way should a weapon point in a style's clips? Tries handle slants (tilt) and reverse grips on
// a stand-in weapon and scores each over the clips, from the motion alone:
//   guard: in stances the business end points at the foe and a little up (1 = straight at the foe);
//   up: how upright it stands in stances (1 = straight up, as a staff).
//   cut:   in swings the blade moves across itself, not along (1 = square cuts); edge: the edge leads.
//   body:  share of frames the blade passes through the torso; ground: share with the tip in the ground.
// node scripts/grip-style.mjs <stand-in> "<stance clips>" "<swing clips>" [tilts] [reach]
//   tilts: comma list of degrees (default -30..60 by 15), each also tried reversed; reach: metres from
//   the grip to the business end (default 0.8). HAND=l for a left-hand weapon, TURN=<deg> turns it about the handle. Needs `npm run dev` and the ?base= and ?clips= servers.
import { chromium } from "playwright-core";
const [weapon, stances = "", swings = "", tiltList = "-30,-15,0,15,30,45,60", reach = "0.8"] = process.argv.slice(2);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome", args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
page.on("pageerror", (e) => console.error("pageerror", e.message));
const base = process.env.BASE ?? "http://127.0.0.1:8090/";
const clips = process.env.CLIPS ?? "http://127.0.0.1:8091/index.json";
const hand = process.env.HAND ?? "r";
const turn = +(process.env.TURN ?? 0);
await page.goto(`http://localhost:5173/metahuman.html?base=${base}&clips=${clips}&character=${process.env.CHARACTER ?? "Mikel"}&weapon=${weapon}`);
await page.waitForFunction(() => window.metahuman?.mh, null, { timeout: 300000 });
await page.waitForTimeout(500);
const split = (s) => s.split(",").map((x) => x.trim()).filter(Boolean);
const tilts = split(tiltList).map(Number);
const rows = await page.evaluate(async ([stances, swings, tilts, reach, hand, turn]) => {
  const { mh, library } = window.metahuman;
  window.metahuman.stage.renderer.setAnimationLoop(null);
  const THREE = mh.object.position.constructor;
  const V = (x, y, z) => new THREE(x, y, z);
  const held = mh.holds.held.get(hand);
  const { object, mark } = held;
  const baseOptions = { ...held.options, turn };
  const pos = (name) => mh.bones.get(name).getWorldPosition(V());
  const segDist = (p, a, b) => {
    const ab = b.clone().sub(a);
    const t = Math.max(0, Math.min(1, p.clone().sub(a).dot(ab) / ab.lengthSq()));
    return a.clone().addScaledVector(ab, t).distanceTo(p);
  };
  async function score(names, kind, options) {
    let guard = 0, up = 0, n = 0, cut = 0, edge = 0, nc = 0, body = 0, ground = 0, frames = 0;
    for (const name of names) {
      const clip = await library.loadClip(name);
      mh.setClipFingers(true);
      mh.play(clip);
      mh.update(0);
      const count = Math.max(2, clip.def.frameCount);
      let lastTip;
      for (let f = 0; f < count; f++) {
        mh.update(f ? 1 / clip.def.fps : 0);
        mh.object.updateMatrixWorld(true);
        const e = object.matrixWorld.elements;
        const grip = V(...mark.point).applyMatrix4(object.matrixWorld);
        const axis = V(e[4], e[5], e[6]).normalize();
        const edgeDir = V(e[8], e[9], e[10]).normalize();
        const tip = grip.clone().addScaledVector(axis, reach);
        const right = pos("thigh_r").sub(pos("thigh_l"));
        right.y = 0;
        const facing = V(0, 1, 0).cross(right.normalize()).normalize();
        frames++;
        if (kind === "stance") {
          guard += axis.dot(facing.clone().addScaledVector(V(0, 1, 0), 0.6).normalize());
          up += axis.y;
          n++;
        }
        if (lastTip) {
          const v = tip.clone().sub(lastTip).multiplyScalar(clip.def.fps);
          if (v.length() > 2.5) {
            const d = v.normalize();
            cut += 1 - Math.abs(d.dot(axis));
            edge += d.dot(edgeDir);
            nc++;
          }
        }
        lastTip = tip;
        const pelvis = pos("pelvis"), neck = pos("neck_01");
        let inside = false;
        for (let k = 0.25; k <= 1.0001; k += 0.25) if (segDist(grip.clone().addScaledVector(axis, reach * k), pelvis, neck) < 0.12) inside = true;
        if (inside) body++;
        if (tip.y < 0.02) ground++;
      }
    }
    return { guard: n ? guard / n : null, up: n ? up / n : null, cut: nc ? cut / nc : null, edge: nc ? edge / nc : null, body: body / frames, ground: ground / frames };
  }
  const out = [];
  for (const reverse of [false, true]) {
    for (const tilt of tilts) {
      mh.release(hand);
      mh.hold(object, mark, { ...baseOptions, tilt, reverse });
      const s = stances.length ? await score(stances, "stance", {}) : {};
      const w = swings.length ? await score(swings, "swing", {}) : {};
      out.push({ tilt, reverse, guard: s.guard, up: s.up, cut: w.cut, edge: w.edge, body: ((s.body ?? 0) + (w.body ?? 0)) / ((stances.length ? 1 : 0) + (swings.length ? 1 : 0)), ground: Math.max(s.ground ?? 0, w.ground ?? 0) });
    }
  }
  return out;
}, [split(stances), split(swings), tilts, +reach, hand, turn]);
const f = (v) => (v == null ? "  -  " : v.toFixed(2).padStart(5));
console.log("tilt  rev  guard    up   cut  edge  body ground");
for (const r of rows) console.log(`${String(r.tilt).padStart(4)}  ${r.reverse ? "yes" : " no"}  ${f(r.guard)} ${f(r.up)} ${f(r.cut)} ${f(r.edge)} ${f(r.body)} ${f(r.ground)}`);
await browser.close();
