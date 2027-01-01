// Pictures of MetaHumans in the Actors wardrobe: per race, build and outfit one PNG per view and pose, for looking
// at the fit (and before/after comparisons with NOSHELLS=1 or another branch).
// Usage (dev server running, MetaHuman files served with CORS):
//   node scripts/mh-wardrobe.mjs <metahuman.html URL with ?base=...> <outDir>
//   OUTFITS=knight,monk (ids of mh-outfits.json)  BODIES=f,m  RACES=human,dwarf  SIZE=640  DIST=0.9 (camera distance for view@part)
//   SHOTS=front:idle:0,back:idle:0,side:walk:0.3,front:sit:0.5,threequarter:crouch:0.5
// Files: <outDir>/<race>-<body>-<outfit>-<view>-<clip>.png
import { chromium } from "playwright-core";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { installMake } from "./mh-make.mjs";

const [url, outDir = "screenshots/mh-wardrobe"] = process.argv.slice(2);
if (!url) throw new Error("usage: node scripts/mh-wardrobe.mjs <metahuman.html?base=...> [outDir]");
mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined),
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const page = await browser.newPage({ viewport: { width: 400, height: 400 } });
page.on("pageerror", (e) => console.error("pageerror", e.message));
page.setDefaultTimeout(600000);
await page.goto(url);
await page.waitForFunction(() => window.metahuman?.mh && window.metahuman.runtime, null, { timeout: 600000 });
await installMake(page);

const catalogue = JSON.parse(readFileSync(new URL("./mh-outfits.json", import.meta.url), "utf8"));
const ids = process.env.OUTFITS ? process.env.OUTFITS.split(",") : Object.keys(catalogue);
const bodies = (process.env.BODIES ?? "f,m").split(",");
const races = (process.env.RACES ?? "human").split(",");
const size = Number(process.env.SIZE ?? 640);
const shots = (process.env.SHOTS ?? "front:idle:0,back:idle:0,side:walk:0.3,front:sit:0.5,threequarter:crouch:0.5").split(",").map((s) => s.split(":"));

for (const race of races)
  for (const g of bodies) {
    await page.evaluate(({ race, g, seed }) => window.__mhMake(race, g, seed), { race, g, seed: 7 + bodies.indexOf(g) });
    if (process.env.NOSHELLS) await page.evaluate(() => (window.metahuman.mh.garmentShells = false));
    if (process.env.NOSKIN) await page.evaluate(() => (window.metahuman.mh.garmentSkinCover = false));
    for (const id of ids) {
      const names = catalogue[id].filter((n) => g.toLowerCase() === "f" || n !== "bra");
      await page.evaluate(async (names) => {
        const { mh, runtime } = window.metahuman;
        await mh.wear(runtime, names.filter((n) => runtime.manifest.meshes.some((m) => m.name === n)));
        // The garments' textures (their alpha too) must be in before the first picture.
        const maps = [...mh.worn.values()].flatMap(({ mesh }) => [mesh.material.map, mesh.material.normalMap].filter(Boolean));
        for (let i = 0; i < 100 && maps.some((t) => !t.image || (t.image.complete === false)); i++) await new Promise((r) => setTimeout(r, 100));
        await new Promise((r) => setTimeout(r, 300));
      }, names);
      for (const [view, clip, at] of shots) {
        const png = await page.evaluate(async ({ view, clip, at, size, dist }) => {
          const { mh, stage, runtime } = window.metahuman;
          stage.renderer.setAnimationLoop(null);
          stage.renderer.setPixelRatio(1);
          stage.renderer.setSize(size, size, false);
          stage.camera.aspect = 1;
          stage.camera.updateProjectionMatrix();
          const c = await runtime.loadClip(clip);
          mh.play(c);
          mh.update((c.def.frameCount / c.def.fps) * Number(at) + 1e-4);
          mh.object.updateMatrixWorld(true);
          // Frame the whole figure: its height from the head bone.
          const THREE = mh.object.position.constructor;
          const head = mh.bones.get("head").getWorldPosition(new THREE());
          const pelvis = mh.bones.get("pelvis").getWorldPosition(new THREE());
          const h = Math.max(head.y + 0.3, 0.8);
          const mid = h / 2;
          const d = h * 1.75;
          const [name, close] = view.split("@");
          const dir = { front: [0, 0, 1], back: [0, 0, -1], side: [1, 0, 0], left: [-1, 0, 0], rightquarter: [-0.7, 0, 0.7], threequarter: [0.7, 0, 0.7], backquarter: [-0.7, 0, -0.7] }[name] ?? [0, 0, 1];
          // view@hips, view@chest, view@hands, view@neck: closer on that part
          const focus = close === "chest" ? mh.bones.get("spine_04")?.getWorldPosition(new THREE()) : close === "neck" ? mh.bones.get("neck_01").getWorldPosition(new THREE()) : close === "hands" ? mh.bones.get("hand_r").getWorldPosition(new THREE()) : close ? pelvis : null;
          if (focus) stage.view([focus.x + dir[0] * dist, focus.y + 0.05, focus.z + dir[2] * dist], [focus.x, focus.y, focus.z]);
          else stage.view([pelvis.x + dir[0] * d, mid + 0.1, pelvis.z + dir[2] * d], [pelvis.x, mid, pelvis.z]);
          stage.renderer.render(stage.scene, stage.camera);
          return stage.renderer.domElement.toDataURL("image/png");
        }, { view, clip, at, size, dist: Number(process.env.DIST ?? 0.9) });
        writeFileSync(`${outDir}/${race}-${g}-${id}-${view.replace("@", "_")}-${clip}.png`, Buffer.from(png.split(",")[1], "base64"));
      }
      console.log(`${race} ${g} ${id}`);
    }
  }
await browser.close();
