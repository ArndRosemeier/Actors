// Bakes one game base per people and sex: a MetaHuman shaped as that people (@actors/human metaHumanRace), its
// skin (tone, tint, pattern) and eyes baked into the textures, the 22 simple face sliders as morph targets, the
// garments, and a choice of grooms as glbs of their own (metahumanExport.ts).
//   node scripts/mh-peoples.mjs <metahuman.html?base=...> <outRoot> [people[-f|-m] ...]
// Writes <outRoot>/<people>-<f|m>/character.glb, garments/<id>.glb + .json, hair/<id>.glb, look.json.
// Env OUTFITS=<spec.json> (its "outfits": lists of garment ids worn in turn; default: the Solvane player's),
// CLIPS=idle,walk,jog, HAIR=6 (most scalp grooms per base), SAMPLES=300 (faces for the population).
import { chromium } from "playwright-core";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [url, outRoot, ...which] = process.argv.slice(2);
if (!url || !outRoot) throw new Error("usage: node scripts/mh-peoples.mjs <metahuman.html?base=...> <outRoot> [people[-f|-m] ...]");
const root = new URL("../../../", import.meta.url).pathname.replace(/\/$/, "");
const PEOPLES = ["human", "elf", "dwarf", "orc", "halfling", "goblin", "sylvan", "drakeborn", "umbral", "giantkin"];
const bases = (which.length ? which : PEOPLES).flatMap((w) => (/-(f|m)$/.test(w) ? [w] : [`${w}-f`, `${w}-m`]));
const outfits = process.env.OUTFITS
  ? JSON.parse(readFileSync(process.env.OUTFITS, "utf8")).outfits
  : [
      ["briefs", "med-tunic", "med-hose", "medieval-boots"],
      ["briefs", "med-hose", "wizard-robe", "med-mantle", "med-belt", "monk-hood", "ankle-boots"],
      ["briefs", "med-hose", "med-tunic", "med-jerkin", "med-pauldrons", "med-vambraces", "gauntlet-gloves", "med-belt", "leather-boots", "leather-helmet"],
      ["briefs", "med-hose", "med-gambeson", "med-hauberk", "med-coif", "med-pauldrons", "med-vambraces", "gauntlet-gloves", "med-belt", "leather-boots"],
      ["briefs", "med-greaves", "med-gambeson", "med-hauberk", "med-cuirass", "med-pauldrons", "med-vambraces", "gauntlet-gloves", "med-belt", "leather-boots", "knight-helmet"],
    ];
const clips = (process.env.CLIPS ?? "idle,walk,jog").split(",").filter(Boolean);
const maxHair = Number(process.env.HAIR ?? 6);
const samples = Number(process.env.SAMPLES ?? 300);
const b64 = (s) => Buffer.from(s, "base64");
const MB = (n) => `${(n / 1e6).toFixed(2)} MB`;

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined),
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});

for (const base of bases) {
  const [people, kind] = base.split("-");
  const dir = join(outRoot, base);
  mkdirSync(join(dir, "garments"), { recursive: true });
  mkdirSync(join(dir, "hair"), { recursive: true });
  const page = await browser.newPage({ viewport: { width: 640, height: 640 } });
  page.on("pageerror", (e) => console.error("page:", e.message));
  if (process.env.CONSOLE) page.on("console", (m) => console.log("console:", m.text()));
  await page.goto(url);
  await page.waitForFunction(() => window.metahuman?.mh && window.metahuman.runtime, null, { timeout: 600000 });
  const t0 = Date.now();

  // 1. the base: the people's look (seeded), a face at the middle of the good-looking faces of its sex
  const made = await page.evaluate(
    async ({ root, people, kind, samples, maxHair, noBake }) => {
      const human = await import(`/@fs${root}/packages/human/src/index.ts`);
      const grooms = await import(`/@fs${root}/apps/viewer/src/metahumanGrooms.ts`);
      window.__export = await import(`/@fs${root}/packages/three/src/metahumanExport.ts`);
      const { mh: old, set, stage } = window.metahuman;
      let s = [...`${people}-${kind}`].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
      const r = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
      const woman = kind === "f";
      const masc = woman ? 1.0 : -1.1;
      const settings = { race: people, race2: null, mix: 0.5, size: 0.5 };
      const look = human.randomMetaHumanRaceLook(settings, r, woman);
      const style = human.RACE_STYLES[people];
      // face: the mean of many good-looking faces on the simple sliders; their spread is the population
      const values = [];
      for (let i = 0; i < samples; i++) values.push(set.simpleValues(set.attractiveFace(r, masc)));
      const names = set.simpleSliders.map((x) => x.name);
      const mean = Object.fromEntries(names.map((n) => [n, values.reduce((a, v) => a + (v[n] ?? 0), 0) / values.length]));
      const face = set.withSimple(set.attractiveFace(r, masc), mean);
      const population = { mean: {}, sd: {}, min: {}, max: {} };
      for (const n of names) {
        const d = values.map((v) => (v[n] ?? 0) - mean[n]);
        population.mean[n] = 0;
        population.sd[n] = Math.sqrt(d.reduce((a, x) => a + x * x, 0) / d.length);
        population.min[n] = Math.min(...d);
        population.max[n] = Math.max(...d);
      }
      // body: an average build of the sex (the people's shape scales it to their height)
      const height = woman ? 167 : 181;
      const body = { "Masculine/Feminine": masc, Height: height, Inseam: height * 0.475, Fat: -0.3, Muscularity: woman ? 0.1 : 0.7 };
      const smooth = set.skinLibrary.filter((t) => t.wrinkles === undefined || t.wrinkles < 0.35);
      const pick = (a) => a[Math.floor(r() * a.length)];
      const spec = {
        face,
        body,
        race: people === "human" ? undefined : human.metaHumanRace(settings, woman),
        skin: smooth.length ? { texture: pick(smooth).id, ...look.skin } : undefined,
        eyes: { iris: pick(set.eyeLibrary)?.id, colour: look.eyes.colour, glow: look.eyes.glow, pupil: look.eyes.pupil },
        outfit: false,
      };
      const mh = await old.constructor.create(set, spec);
      // parts: the people's horns, tusks and tail stay on the body; leaf hair or a crest goes out as a groom
      const styles = [...(woman ? style.hairStylesFemale : style.hairStylesMale)].sort((a, b) => b[1] - a[1]).map(([n]) => n);
      const partHair = styles.find((n) => n === "leaves" || n === "crest") ?? "none";
      const parts = { ...(look.parts ?? { seed: r(), scale: 1, horns: "none", hornSize: 0, hornColor: [0.78, 0.74, 0.64], tusks: 0, tail: "none", tailLength: 0, beard: "none" }), hair: partHair };
      const hairBase = window.__export.NEUTRAL_HAIR_BASE_HEX;
      const leaf = [1, 3, 5].map((i) => parseInt(hairBase.slice(i, i + 2), 16) / 255);
      mh.setParts((b) => human.buildParts(b, parts).map((p) => (p.kind === "leaf" ? { ...p, color: leaf } : p)));
      old.object.visible = false;
      window.__mhRemove?.();
      window.__mhRemove = stage.add({ object: mh.object, update: (dt) => mh.update(dt) });
      mh.setOutfit(false);
      window.metahuman.mh = mh;
      // grooms of the people (humans: the creator's flattering lists), most likely first
      const have = new Set(set.hairLibrary.map((g) => g.groom));
      const uniq = (a) => [...new Set(a)].filter((g) => have.has(g));
      const options = [];
      const scalp = people === "human" ? (woman ? grooms.FLATTERING.hairWomen : grooms.FLATTERING.hairMen) : styles.flatMap((n) => grooms.RACE_GROOMS[n] ?? []);
      for (const g of uniq(scalp).slice(0, maxHair)) options.push(["hair", g]);
      const browStyles = [...style.browStyles].sort((a, b) => b[1] - a[1]).map(([n]) => n);
      const brows = people === "human" ? (woman ? grooms.FLATTERING.browsWomen : grooms.FLATTERING.browsMen) : browStyles.flatMap((n) => grooms.RACE_BROWS[n] ?? []);
      for (const g of uniq(brows).slice(0, 3)) options.push(["eyebrows", g]);
      if (style.beardChance[woman ? 1 : 0] >= 0.2) {
        const beards = people === "human" ? [...grooms.FLATTERING.beards.map((g) => ["beard", g]), ...grooms.FLATTERING.mustaches.map((g) => ["mustache", g])] : [...style.beardStyles].sort((a, b) => b[1] - a[1]).flatMap(([n]) => (grooms.RACE_BEARDS[n] ? grooms.RACE_BEARDS[n][1].map((g) => [grooms.RACE_BEARDS[n][0], g]) : []));
        const seen = new Set();
        for (const [k, g] of beards) if (have.has(g) && !seen.has(g) && seen.size < 3) (seen.add(g), options.push([k, g]));
      }
      // height: floor to the top of the head, at rest
      const measure = () => {
        mh.stop();
        mh.object.updateMatrixWorld(true);
        let lo = Infinity, hi = -Infinity;
        mh.object.traverse((o) => {
          if (!o.isMesh || !/^(head|skin_body)$/.test([].concat(o.material)[0]?.name)) return;
          const P = o.geometry.getAttribute("position"), e = o.matrixWorld.elements;
          for (let i = 0; i < P.count; i++) {
            const y = e[1] * P.getX(i) + e[5] * P.getY(i) + e[9] * P.getZ(i) + e[13];
            lo = Math.min(lo, y);
            hi = Math.max(hi, y);
          }
        });
        return hi - lo;
      };
      // MetaHuman's controls bring their own proportions (a muscular man grows taller): a human is set to the
      // height asked (peoples get theirs from their shape)
      if (people === "human")
        for (let k = 0; k < 3; k++) {
          const now = measure();
          if (Math.abs(now * 100 - height) < 0.5) break;
          const h = mh.body.Height * (height / (now * 100));
          mh.setBody({ Height: h, Inseam: h * 0.475 });
        }
      spec.body = { ...mh.body };
      const box = { min: { y: 0 }, max: { y: measure() } };
      window.__base = { mh, look, options, hairColour: hairBase };
      window.__noBake = noBake;
      return { look, hairBase, options, population, face, spec: { ...spec, parts }, height: box.max.y - box.min.y, beardChance: style.beardChance[woman ? 1 : 0], style: { skin: style.skin, hair: style.hair, eyes: style.eyes } };
    },
    { root, people, kind, samples, maxHair, noBake: !!process.env.NOBAKE },
  );
  console.log(`${base}: made (${((Date.now() - t0) / 1000).toFixed(0)} s), ${made.height.toFixed(2)} m, ${made.options.length} groom options`);

  // 2. the character with its first outfit, then the garments of the others
  const toB64 = `(buf) => { let s = ""; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); }`;
  const hair = [];
  const seen = new Set();
  const saveGrooms = (list) => {
    for (const g of list) {
      const id = g.groom;
      if (seen.has(id)) continue;
      seen.add(id);
      const file = `hair/${id}.glb`;
      writeFileSync(join(dir, file), b64(g.glb));
      const part = !g.groom.includes("_"); // leaves, crest: the people's own hair, made as a part
      hair.push({ id, kind: part ? id : g.kind, file, material: part ? id : g.kind });
      console.log(`  ${file} ${MB(b64(g.glb).length)}`);
    }
  };
  const done = new Set();
  let morphs = [];
  let first = true;
  // the character first with nothing worn (a worn garment pulls the skin under it in), then each outfit's garments
  for (const outfit of [[], ...outfits]) {
    const r = await page.evaluate(
      async ({ outfit, clips, first, toB64 }) => {
        const { runtime } = window.metahuman;
        const { mh } = window.__base;
        await mh.wear(runtime, outfit.filter((n) => runtime.manifest.meshes.some((m) => m.name === n)));
        for (let i = 0; i < 100; i++) {
          let ok = true;
          mh.object.traverse((o) => {
            if (o.isMesh) for (const m of [].concat(o.material)) if (m.map && !m.map.image) ok = false;
          });
          if (ok) break;
          await new Promise((res) => setTimeout(res, 100));
        }
        const list = [];
        if (first) for (const name of clips) list.push({ name, clip: await runtime.loadClip(name) });
        const out = await window.__export.exportMetaHumanForGame(mh, { clips: list, character: first, faceMorphs: true, grooms: "separate", bakeSkin: !window.__noBake });
        const enc = eval(toB64);
        return {
          character: out.character ? enc(out.character) : null,
          joints: out.joints,
          morphs: out.morphs,
          grooms: out.grooms.map((g) => ({ ...g, glb: enc(g.glb) })),
          garments: out.garments.map((g) => ({ id: g.id, glb: enc(g.glb), info: g.info })),
        };
      },
      { outfit, clips, first, toB64 },
    );
    if (first) {
      writeFileSync(join(dir, "character.glb"), b64(r.character));
      console.log(`  character.glb ${MB(b64(r.character).length)}, ${r.joints.length} joints, ${r.morphs.length} morph targets (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
      morphs = r.morphs;
      saveGrooms(r.grooms);
      first = false;
    }
    for (const f of r.garments) {
      if (done.has(f.id)) continue;
      done.add(f.id);
      writeFileSync(join(dir, "garments", `${f.id}.glb`), b64(f.glb));
      writeFileSync(join(dir, "garments", `${f.id}.json`), JSON.stringify(f.info) + "\n");
    }
  }
  console.log(`  ${done.size} garments (${((Date.now() - t0) / 1000).toFixed(0)} s)`);

  // 3. the grooms, one at a time, in the neutral bright base colour (so look.json tint factors stay bounded)
  await page.evaluate(async () => {
    const { mh } = window.__base;
    await mh.wear(window.metahuman.runtime, []);
    for (const k of ["hair", "eyebrows", "beard", "mustache"]) await mh.setHair(k, null);
  });
  for (const [k, g] of made.options) {
    const list = await page.evaluate(
      async ({ k, g, toB64 }) => {
        const { mh, hairColour } = window.__base;
        for (const x of ["hair", "eyebrows", "beard", "mustache"]) if (x !== k) await mh.setHair(x, null);
        await mh.setHair(k, { groom: g, melanin: 0.5, redness: 0.2, white: 0, roughness: 0.4, dye: hairColour });
        const out = await window.__export.exportMetaHumanGrooms(mh, { faceMorphs: true });
        const enc = eval(toB64);
        return out.map((x) => ({ ...x, glb: enc(x.glb) }));
      },
      { k, g, toB64 },
    );
    saveGrooms(list);
  }

  // 4. look.json
  const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const hex = (rgb) => "#" + rgb.map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, "0")).join("");
  const rgbOf = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  // skin: the people's palette (pale tints held at 70% luminance, as the skin was made), as a factor on the baked
  // texture relative to the colour baked in (an approximation for tone-grid human skin)
  const held = (c) => c.map((x) => x * Math.min(1, 0.7 / Math.max(lum(c), 1e-3)));
  const skinPalette = made.style.skin.sort((a, b) => b[1] - a[1]).map(([c]) => (made.look.skin.tint ? held(c) : c));
  const baked = made.look.skin.tint ? rgbOf(made.look.skin.tint) : skinPalette.reduce((best, c) => (Math.abs(lum(c) - (0.83 - ((made.look.skin.tone - 0.05) / 0.9) * 0.64)) < Math.abs(lum(best) - (0.83 - ((made.look.skin.tone - 0.05) / 0.9) * 0.64)) ? c : best));
  const ratio = (c) => ratio3(c, baked);
  const ratio3 = (c, base) => c.map((x, i) => Math.round((lin(x) / Math.max(lin(base[i]), 1e-4)) * 1000) / 1000);
  const faceMorphs = morphs.filter((n) => n.startsWith("face:"));
  const pickFirst = (k) => hair.find((h) => h.kind === k)?.id ?? "";
  const beardFirst = hair.find((h) => h.kind === "beard" || h.kind === "mustache")?.id ?? "";
  const look = {
    people,
    body: kind,
    height_m: Math.round(made.height * 1000) / 1000,
    // the simple face sliders: morph target "face:<slider>" on mesh "body" (and on the brows, beards and hair) is the
    // shape one step up; Random draws each from N(mean, sd) (good-looking faces of this people and sex, relative to
    // the base, which sits at their mean), min/max the range seen in those faces
    face: faceMorphs.map((morph) => {
      const slider = morph.slice(5);
      const p = made.population;
      const r3 = (x) => Math.round(x * 1000) / 1000;
      return { slider, morph, mean: r3(p.mean[slider]), sd: r3(p.sd[slider]), min: r3(p.min[slider]), max: r3(p.max[slider]) };
    }),
    expressions: morphs.filter((n) => !n.startsWith("face:")),
    hair: hair.map(({ id, kind, file }) => ({ id, kind, file })),
    default: {
      hair: hair.find((h) => h.kind === "leaves" || h.kind === "crest")?.id ?? pickFirst("hair"),
      eyebrows: pickFirst("eyebrows"),
      beard: made.beardChance >= 0.5 ? beardFirst : "",
    },
    // the colours the textures have now (sRGB): a chosen colour tints relative to these
    colours: { skin: hex(baked), hair: made.hairBase, eyes: made.look.eyes.colour },
    // material names to tint: skin in character.glb, hair in each hair glb (its kind, or leaves / crest), the irises
    // in character.glb (only the disc of radius 0.2 around UV (0.5, 0.5) is iris; the rest is the white)
    materials: { skin: ["skin_body", "head"], hair: [...new Set(hair.map((h) => h.material))], iris: ["eyeL", "eyeR"] },
    // the people's palettes (sRGB), each with the factor that turns the base's colour into it (linear, per channel:
    // multiply the material's base colour by it)
    palettes: {
      skin: skinPalette.map((c) => ({ colour: hex(c), factor: ratio(c) })),
      hair: made.style.hair.sort((a, b) => b[1] - a[1]).map(([c]) => ({ colour: hex(c), factor: ratio3(c, rgbOf(made.hairBase)) })),
      iris: made.style.eyes.sort((a, b) => b[1] - a[1]).map(([c]) => ({ colour: hex(c), factor: ratio3(c, rgbOf(made.look.eyes.colour)) })),
    },
    pattern: made.look.skin.pattern,
    spec: made.spec,
  };
  writeFileSync(join(dir, "look.json"), JSON.stringify(look, null, 1) + "\n");
  console.log(`${base}: done in ${((Date.now() - t0) / 1000).toFixed(0)} s, ${hair.length} grooms`);
  await page.close();
}
await browser.close();
