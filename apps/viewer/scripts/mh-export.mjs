// Exports a MetaHuman for a game engine (metahumanExport.ts): the character glb (body, face, hair, eyes, skeleton,
// clips idle/walk/jog baked) and one glb + json per Actors garment, fitted to that character.
//   node scripts/mh-export.mjs <metahuman.html?base=...> <outDir> [spec.json]
// spec.json: { "race": "human", "kind": "m", "seed": 11, "hair": {...}, "outfits": [[garment ids], ...] }
// Each list of `outfits` is worn in turn (inner first) and its garments exported (a garment's fit does not depend on
// the others, but its layer does). Writes <outDir>/character.glb, garments/<id>.glb, garments/<id>.json, spec.json.
import { chromium } from "playwright-core";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installMake } from "./mh-make.mjs";

const [url, outDir, specFile] = process.argv.slice(2);
if (!url || !outDir) throw new Error("usage: node scripts/mh-export.mjs <metahuman.html?base=...> <outDir> [spec.json]");
const spec = {
  race: "human",
  kind: "m",
  seed: 11,
  hair: { hair: "Hair_S_Messy", eyebrows: "Eyebrows_M_Natural", beard: "Beard_S_Uneven", melanin: 0.55, redness: 0.25 },
  clips: ["idle", "walk", "jog"],
  outfits: [],
  ...(specFile ? JSON.parse(readFileSync(specFile, "utf8")) : {}),
};
mkdirSync(join(outDir, "garments"), { recursive: true });

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined),
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const page = await browser.newPage({ viewport: { width: 640, height: 640 } });
page.on("pageerror", (e) => console.error("page:", e.message));
await page.goto(url);
await page.waitForFunction(() => window.metahuman?.mh && window.metahuman.runtime, null, { timeout: 600000 });
await installMake(page);
await page.evaluate(async (root) => (window.__export = await import(`/@fs${root}/packages/three/src/metahumanExport.ts`)), new URL("../../../", import.meta.url).pathname.replace(/\/$/, ""));
await page.evaluate(({ race, kind, seed }) => window.__mhMake(race, kind, seed), spec);

// hair (__mhMake leaves it out)
await page.evaluate(async (hair) => {
  const { mh } = window.metahuman;
  for (const kind of ["hair", "eyebrows", "beard", "mustache"]) if (hair[kind]) await mh.setHair(kind, { groom: hair[kind], melanin: hair.melanin, redness: hair.redness, white: hair.white ?? 0, roughness: hair.roughness ?? 0.4 });
}, spec.hair);

const b64 = (s) => Buffer.from(s, "base64");
const toB64 = `(buf) => { let s = ""; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); }`;

const game = !!process.env.GAME;
if (game) {
  // one small skeleton (GAME_JOINTS) and one mesh for the character, every garment on the same joints
  const done = new Set();
  let first = true;
  for (const outfit of spec.outfits.length ? spec.outfits : [[]]) {
    const r = await page.evaluate(async ({ outfit, clips, first, toB64 }) => {
      const { mh, runtime } = window.metahuman;
      await mh.wear(runtime, outfit.filter((n) => runtime.manifest.meshes.some((m) => m.name === n)));
      for (let i = 0; i < 100; i++) {
        let ok = true;
        mh.object.traverse((o) => { if (o.isMesh) for (const m of [].concat(o.material)) for (const t of [m.map, m.normalMap, m.roughnessMap, m.emissiveMap]) if (t && !t.image) ok = false; });
        if (ok) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const list = [];
      if (first) for (const name of clips) list.push({ name, clip: await runtime.loadClip(name) });
      const out = await window.__export.exportMetaHumanForGame(mh, { clips: list });
      const enc = eval(toB64);
      return { character: first ? enc(out.character) : null, joints: out.joints, garments: out.garments.map((g) => ({ id: g.id, glb: enc(g.glb), info: g.info })) };
    }, { outfit, clips: spec.clips, first, toB64 });
    if (first) {
      writeFileSync(join(outDir, "character.glb"), b64(r.character));
      console.log(`character.glb ${(b64(r.character).length / 1e6).toFixed(1)} MB, ${r.joints.length} joints`);
      first = false;
    }
    for (const f of r.garments) {
      if (done.has(f.id)) continue;
      done.add(f.id);
      writeFileSync(join(outDir, "garments", `${f.id}.glb`), b64(f.glb));
      writeFileSync(join(outDir, "garments", `${f.id}.json`), JSON.stringify(f.info) + "\n");
      console.log(`garments/${f.id}.glb ${(b64(f.glb).length / 1e6).toFixed(2)} MB, layer ${f.info.layer}, ${f.info.joints.length} joints`);
    }
  }
  writeFileSync(join(outDir, "spec.json"), JSON.stringify({ ...spec, game: true }, null, 1) + "\n");
  await browser.close();
  process.exit(0);
}

const character = await page.evaluate(async ({ clips, toB64 }) => {
  const { mh, runtime } = window.metahuman;
  await mh.wear(runtime, []);
  const list = [];
  for (const name of clips) list.push({ name, clip: await runtime.loadClip(name) });
  const buf = await window.__export.exportMetaHumanCharacter(mh, { clips: list });
  return eval(toB64)(buf);
}, { clips: spec.clips, toB64 });
writeFileSync(join(outDir, "character.glb"), b64(character));
console.log(`character.glb ${(b64(character).length / 1e6).toFixed(1)} MB`);

const done = new Set();
for (const outfit of spec.outfits) {
  const files = await page.evaluate(async ({ outfit, toB64 }) => {
    const { mh, runtime } = window.metahuman;
    await mh.wear(runtime, outfit.filter((n) => runtime.manifest.meshes.some((m) => m.name === n)));
    // textures must be in before the exporter reads them
    for (let i = 0; i < 100; i++) {
      let ok = true;
      mh.object.traverse((o) => { if (o.isMesh) for (const m of [].concat(o.material)) for (const t of [m.map, m.normalMap, m.roughnessMap, m.emissiveMap]) if (t && !t.image) ok = false; });
      if (ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const out = await window.__export.exportMetaHumanGarments(mh);
    return out.map((g) => ({ id: g.id, glb: eval(toB64)(g.glb), info: g.info }));
  }, { outfit, toB64 });
  for (const f of files) {
    if (done.has(f.id)) continue;
    done.add(f.id);
    writeFileSync(join(outDir, "garments", `${f.id}.glb`), b64(f.glb));
    writeFileSync(join(outDir, "garments", `${f.id}.json`), JSON.stringify(f.info) + "\n");
    console.log(`garments/${f.id}.glb ${(b64(f.glb).length / 1e6).toFixed(2)} MB, layer ${f.info.layer}, hides ${f.info.hidesBodyVertices.length} body vertices`);
  }
}
writeFileSync(join(outDir, "spec.json"), JSON.stringify(spec, null, 1) + "\n");
await browser.close();
