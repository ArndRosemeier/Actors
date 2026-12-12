// Measures clothing poke-through on MetaHumans wearing the Actors wardrobe (MetaHuman.wear, garment shells), as
// penetration.mjs does for the pack's own humans: every shown mesh is posed on the CPU as its shader poses it (body:
// linear skinning; garments: dual quaternions, leg colliders for loose ones), and for every outer garment and
// something drawn under it (skin, an inner garment) the drawn inner vertices lying outside the outer garment where it
// covers them are counted, with their depth.
// Usage (dev server running, MetaHuman files served with CORS, e.g. `npx http-server <metahuman dir> --cors -p 8090`):
//   node scripts/mh-penetration.mjs <metahuman.html URL with ?base=...> [out.json]
//   OUTFITS=knight,monk (catalogue ids) or OUTFITS=@file.json ({id: [garments]})  POSES=idle:0,walk:0.3
//   BODIES=f,m (f: woman, m: man, F/M: heavy)  RACES=human,dwarf,...  NOSHELLS=1 (garments skinned on their own)
import { installPenetrationMeter, samplePoses } from "./penetration-meter.mjs";
import { chromium } from "playwright-core";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { installMake } from "./mh-make.mjs";

const [url, out = "screenshots/mh-penetration.json"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!url) throw new Error("usage: node scripts/mh-penetration.mjs <metahuman.html?base=...> [out.json]");
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined),
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const page = await browser.newPage({ viewport: { width: 400, height: 400 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.setDefaultTimeout(600000);
await page.goto(url);
await page.waitForFunction(() => window.metahuman?.mh && window.metahuman.runtime, null, { timeout: 600000 });

const POSES = samplePoses(process.env.POSES);
const bodies = (process.env.BODIES ?? "f,m").split(",");
const races = (process.env.RACES ?? "human").split(",");
const catalogue = JSON.parse(readFileSync(new URL("./mh-outfits.json", import.meta.url), "utf8"));
let outfits;
if (process.env.OUTFITS?.startsWith("@")) outfits = JSON.parse(readFileSync(process.env.OUTFITS.slice(1), "utf8"));
else {
  const ids = process.env.OUTFITS ? process.env.OUTFITS.split(",") : Object.keys(catalogue);
  outfits = Object.fromEntries(ids.map((id) => [id, catalogue[id]]));
}

await installMake(page);

await page.evaluate(installPenetrationMeter);
await page.evaluate(() => {
  const { anchorOf, skin, measure } = window.__penetrationMeter;
  /** Model-space posed positions of the body (three's linear skinning), via the mesh's own maths. */
  const skinBody = (mesh, toModel) => {
    const P = mesh.geometry.getAttribute("position");
    const out = new Float32Array(P.count * 3);
    const v = new mesh.position.constructor();
    mesh.skeleton.update();
    for (let i = 0; i < P.count; i++) {
      mesh.getVertexPosition(i, v); // morphs + bone transform, in the mesh's local space
      v.applyMatrix4(toModel);
      out[i * 3] = v.x, out[i * 3 + 1] = v.y, out[i * 3 + 2] = v.z;
    }
    return out;
  };

  /** Penetrations of the MetaHuman now: [{ inside, around, count, deep, maxMm, worst }]. */
  window.__mhPenetration = () => {
    const { mh, runtime } = window.metahuman;
    const map = mh.wearing.map;
    const nb = mh.topology(runtime).neighbours;
    mh.object.updateMatrixWorld(true);
    const rank = new Map();
    const info = [];
    // The body: drawn triangles (index within the draw range), each vertex anchored at its nearest base vertex.
    const body = mh.bodyMesh;
    const bdef = mh.deformables.find((d) => d.mesh === body);
    const bIdxAll = body.geometry.index.array;
    const bIdx = bIdxAll.subarray(0, Math.min(bIdxAll.length, body.geometry.drawRange.count));
    const toModel = mh.object.matrixWorld.clone().invert().multiply(body.matrixWorld);
    info.push({ name: "body", mesh: body, idx: bIdx, order: 0, anchor: (i) => map.inverse[bdef.geo[i]], count: body.geometry.getAttribute("position").count, posed: () => skinBody(body, toModel) });
    for (const [name, { data, mesh }] of mh.worn) {
      if (!mesh.visible) continue;
      const layer = window.__layers.garmentLayer(data.def);
      const r = rank.get(layer) ?? 0;
      rank.set(layer, r + 1);
      const toM = mh.object.matrixWorld.clone().invert().multiply(mesh.matrixWorld);
      const loose = /colliders/.test(mesh.material.customProgramCacheKey?.() ?? "");
      info.push({
        name,
        data,
        mesh,
        idx: mesh.geometry.index.array,
        order: layer + r * 0.25,
        garment: true, anchor: anchorOf(data),
        count: data.map.length,
        posed: () => {
          const p = skin(mesh, loose && mesh.geometry.getAttribute("clothHeld") ? mh.colliders : null);
          const v = new mh.object.position.constructor();
          for (let i = 0; i < p.length; i += 3) (v.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(toM), (p[i] = v.x), (p[i + 1] = v.y), (p[i + 2] = v.z));
          return p;
        },
      });
    }
    return measure(info, runtime, nb, map.count, 8, true);
  };
});

const report = [];
for (const race of races)
  for (const g of bodies) {
    const seed = 7 + bodies.indexOf(g);
    await page.evaluate(({ race, g, seed }) => window.__mhMake(race, g, seed), { race, g, seed });
    if (process.env.NOSHELLS) await page.evaluate(() => (window.metahuman.mh.garmentShells = false));
    if (process.env.NOSKIN) await page.evaluate(() => (window.metahuman.mh.garmentSkinCover = false));
    for (const [outfit, garments] of Object.entries(outfits)) {
      const woman = g.toLowerCase() === "f";
      const ms = await page.evaluate(async (names) => {
        const t = performance.now();
        const { mh, runtime } = window.metahuman;
        await mh.wear(runtime, names.filter((n) => runtime.manifest.meshes.some((m) => m.name === n)));
        return Math.round(performance.now() - t);
      }, garments.filter((n) => woman || n !== "bra"));
      let total = 0, deep = 0;
      for (const [clip, at] of POSES) {
        const found = await page.evaluate(async ({ clip, at }) => {
          const { mh, runtime } = window.metahuman;
          const c = await runtime.loadClip(clip);
          mh.play(c);
          mh.update((c.def.frameCount / c.def.fps) * at + 1e-4);
          mh.object.updateMatrixWorld(true);
          return window.__mhPenetration();
        }, { clip, at });
        for (const f of found) (report.push({ race, body: g, outfit, clip, at, ...f }), (total += f.count), (deep += f.deep));
      }
      console.log(`${race} ${g} ${outfit}: ${total} vertices through, ${deep} deeper than 3 mm (wear ${ms} ms)`);
    }
  }
writeFileSync(out, JSON.stringify(report, null, 1));
const pairs = new Map();
for (const r of report) {
  const k = `${r.inside} -> ${r.around}`;
  const p = pairs.get(k) ?? { count: 0, deep: 0, maxMm: 0 };
  p.count += r.count;
  p.deep += r.deep;
  p.maxMm = Math.max(p.maxMm, r.maxMm);
  pairs.set(k, p);
}
const sum = report.reduce((a, r) => a + r.count, 0), sumDeep = report.reduce((a, r) => a + r.deep, 0);
console.log(`\nTotal ${sum} vertices through, ${sumDeep} deeper than 3 mm`);
console.log("By pair (inside -> around): vertices through, deeper than 3 mm, deepest mm");
for (const [k, p] of [...pairs].sort((a, b) => b[1].count - a[1].count).slice(0, 30)) console.log(`${String(p.count).padStart(6)} ${String(p.deep).padStart(6)} ${String(p.maxMm).padStart(6)}  ${k}`);
if (errors.length) console.log("errors:", errors.slice(0, 5));
await browser.close();
