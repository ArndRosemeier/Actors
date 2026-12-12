// Measures clothing poke-through geometrically: poses each outfit, skins every shown mesh on the CPU
// exactly as the shader does (dual quaternions), and for every pair of an outer garment and something
// drawn under it (skin, an inner garment) counts the drawn inner vertices that lie outside the outer
// garment where it covers them (their body anchor is well inside the outer garment's anchors, and the
// outer surface met lies over the same spot of the body).
// Unlike clipping.mjs it sees no decorations or texture holes, only real crossings, with their depth.
// Usage: node scripts/penetration.mjs [url] [out.json]   (dev server must be running)
//   OUTFITS=knight,casual  POSES=idle:0,walk:0.3  BODIES=f,m
import { installPenetrationMeter, samplePoses } from "./penetration-meter.mjs";
import { chromium } from "playwright-core";
import { existsSync, writeFileSync } from "node:fs";

const [url = "http://localhost:5173/", out = "screenshots/penetration.json"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const browser = await chromium.launch({
  // Elsewhere: CHROMIUM_PATH (CI passes the runner's Chrome), else Playwright's own download.
  executablePath: process.env.CHROMIUM_PATH ?? (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined),
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const page = await browser.newPage({ viewport: { width: 600, height: 600 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(url);
await page.waitForFunction(() => window.__actors?.ready, null, { timeout: 180000 });

// Drive each pose explicitly below. Rendering intermediate frames in the
// background consumes software GPU time and can advance the animation.
await page.evaluate(() => window.__actors.stage.renderer.setAnimationLoop(null));
const POSES = samplePoses(process.env.POSES);
const BODIES = { f: 0.1, m: 0.9 };
const bodies = (process.env.BODIES ?? "f,m").split(",");

await page.evaluate(installPenetrationMeter);
await page.evaluate(() => {
  const { anchorOf, skin, measure } = window.__penetrationMeter;
  const RINGS = Number(globalThis.__penRings ?? 8);
  /** Penetrations in the current pose: [{ inside, around, count, maxMm }]. */
  window.__penetration = () => {
    const actor = window.__actors.character.actor;
    const rt = actor.runtime;
    const nb = actor.baseNeighbours();
    const info = [];
    for (const [name, mesh] of actor.meshes) {
      if (!mesh.visible || !mesh.geometry.index) continue;
      const data = actor.data.get(name);
      const garment = data.def.role === "garment";
      if (!garment && data.def.role !== "body") continue;
      info.push({
        name, data, garment, order: actor.depthOrder(data), idx: mesh.geometry.index.array,
        count: data.map.length, anchor: anchorOf(data), clip: mesh.geometry.getAttribute("clipValue"),
        posed: () => {
          const loose = /colliders/.test(mesh.material.customProgramCacheKey?.() ?? "");
          return skin(mesh, loose ? actor.colliders : null, mesh.matrixWorld.elements);
        },
      });
    }
    return measure(info, rt, nb, rt.manifest.vertexCount, RINGS);
  };
});

const outfits = process.env.OUTFITS ? process.env.OUTFITS.split(",") : await page.evaluate(() => window.__actors.character.catalog.outfits.map((o) => o.id).filter((o) => o !== "nude"));
if (!outfits.length) throw new Error("No outfits loaded for clipping measurement");
const report = [];
// NOFIX=1: measure without the layer fixes (coverage cut and crossing resolver), for a before/after.
if (process.env.NOFIX) await page.evaluate(() => (window.__actors.character.actor.layerFit = false));
// NOSHELLS=1: garments skinned on their own, not held to the posed body (ThreeActor.garmentShells).
if (process.env.NOSHELLS) await page.evaluate(() => (window.__actors.character.actor.garmentShells = false));
for (const g of bodies) {
  await page.evaluate(async (gender) => window.__actors.character.set({ body: { gender, ageYears: 30, muscle: 0.5, weight: 0.5 }, details: {} }), BODIES[g]);
  for (const outfit of outfits) {
    const ms = await page.evaluate(async (id) => { const t = performance.now(); await window.__actors.character.wear(id); return Math.round(performance.now() - t); }, outfit);
    let total = 0;
    for (const [clip, at] of POSES) {
      const found = await page.evaluate(async ({ clip, at }) => {
        const { character } = window.__actors;
        character.actor.clothMotion = false;
        await character.set({ animation: clip });
        const d = character.actor.currentAction?.getClip().duration ?? 1;
        character.seek(d * at);
        character.update(0);
        character.actor.object.updateMatrixWorld(true);
        return window.__penetration();
      }, { clip, at });
      for (const f of found) (report.push({ body: g, outfit, clip, at, ...f }), (total += f.count));
    }
    console.log(`${g} ${outfit}: ${total} vertices through (wear ${ms} ms)`);
  }
}
writeFileSync(out, JSON.stringify(report, null, 1));
const pairs = new Map();
for (const r of report) {
  const k = `${r.inside} -> ${r.around}`;
  const p = pairs.get(k) ?? { count: 0, maxMm: 0 };
  p.count += r.count;
  p.maxMm = Math.max(p.maxMm, r.maxMm);
  pairs.set(k, p);
}
console.log("\nBy pair (inside -> around): vertices through, deepest mm");
for (const [k, p] of [...pairs].sort((a, b) => b[1].count - a[1].count).slice(0, 30)) console.log(`${String(p.count).padStart(6)} ${String(p.maxMm).padStart(6)}  ${k}`);
await browser.close();
if (errors.length) throw new Error(errors.join("\n"));
