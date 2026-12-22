// The faces of a game base (mh-peoples.mjs): how its head moves for each of MetaHuman's own faces (face.json
// `population`), shaped through the people's shape. A game mixes them into one new face per character, so faces differ
// as much as real ones do, not only by the 22 simple sliders.
//   node scripts/mh-features.mjs <metahuman.html?base=...> <peoples dir> [people-<f|m> ...]
// Reads <dir>/<base>/look.json (its `spec`) and character.glb, writes <dir>/<base>/features.bin:
//   "FEA1", u32 traits T, u32 vertices V of the character, u32 moved N, u16[N] vertex indices, then per trait f32 scale
//   and i16[N*3] deltas (metres = value * scale, model space). Mixing all T with weights ~ N(0, 1) gives faces as
//   varied as MetaHuman's own. Horns and tusks are left out: they follow the skin they stand on.
import { chromium } from "playwright-core";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [url, dir, ...which] = process.argv.slice(2);
if (!url || !dir) throw new Error("usage: node scripts/mh-features.mjs <metahuman.html?base=...> <peoples dir> [people-<f|m> ...]");
const root = new URL("../../../", import.meta.url).pathname.replace(/\/$/, "");
const bases = which.length ? which : readdirSync(dir).filter((d) => existsSync(join(dir, d, "look.json"))).sort();

/** The rest positions of the character's one shared vertex buffer. */
function positions(file) {
  const b = readFileSync(file);
  const n = b.readUInt32LE(12);
  const json = JSON.parse(b.subarray(20, 20 + n).toString());
  const a = json.accessors[json.meshes[0].primitives[0].attributes.POSITION];
  const v = json.bufferViews[a.bufferView];
  if (a.componentType !== 5126 || (v.byteStride ?? 12) !== 12) throw new Error(`${file}: positions are not packed floats`);
  const at = 28 + n + (v.byteOffset ?? 0) + (a.byteOffset ?? 0);
  return new Float32Array(b.buffer.slice(b.byteOffset + at, b.byteOffset + at + a.count * 12));
}

/**
 * Skin, teeth, eyes and lashes: MetaHuman's own meshes, the same in every base. What follows them (horns, tusks) may
 * have been reshaped since, and follows the head in the game.
 */
const SKIN = 50240;

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined),
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const page = await browser.newPage({ viewport: { width: 64, height: 64 } });
page.on("pageerror", (e) => console.error("page:", e.message));
await page.goto(url);
await page.waitForFunction(() => window.metahuman?.mh, null, { timeout: 600000 });
let failed = 0;
for (const base of bases) {
  const t0 = Date.now();
  const look = JSON.parse(readFileSync(join(dir, base, "look.json"), "utf8"));
  const want = positions(join(dir, base, "character.glb"));
  const got = await page.evaluate(
    async ({ root, spec }) => {
      const human = await import(`/@fs${root}/packages/human/src/index.ts`);
      const { mh: any, set } = window.metahuman;
      const mh = await any.constructor.create(set, { face: spec.face, body: spec.body, race: spec.race, outfit: false });
      if (spec.parts) mh.setParts((b) => human.buildParts(b, spec.parts));
      mh.setOutfit(false);
      mh.stop();
      const capture = () => {
        mh.object.updateMatrixWorld(true);
        const { body } = mh.exportParts();
        const list = [body];
        mh.object.traverse((m) => {
          if (!m.isMesh || m === body) return;
          for (let p = m; p; p = p.parent) if (!p.visible) return;
          list.push(m);
        });
        const inv = mh.object.matrixWorld.clone().invert();
        const out = [];
        for (const m of list) {
          const P = m.geometry.getAttribute("position");
          const e = inv.clone().multiply(m.matrixWorld).elements;
          for (let i = 0; i < P.count; i++) {
            const x = P.getX(i), y = P.getY(i), z = P.getZ(i);
            for (let k = 0; k < 3; k++) out.push(e[k] * x + e[4 + k] * y + e[8 + k] * z + e[12 + k]);
          }
        }
        return Float32Array.from(out);
      };
      // the people's height is set at the top of the head, so another face rescales the whole body: undo that, or
      // the feet would leave the ground (fitted on the points below the chest, which no face moves)
      const level = (p, rest) => {
        let top = 0;
        for (let i = 1; i < rest.length; i += 3) top = Math.max(top, rest[i]);
        let a = 0, b = 0;
        for (let i = 0; i < 32334 * 3; i += 3)
          if (rest[i + 1] < top * 0.6) for (let c = 0; c < 3; c++) (a += p[i + c] * rest[i + c]), (b += rest[i + c] * rest[i + c]);
        return p.map((x) => (x * b) / a);
      };
      const enc = (a) => {
        let s = "";
        const u = new Uint8Array(a.buffer);
        for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
        return btoa(s);
      };
      const rest = capture();
      const pop = set.faceFile.population;
      const face = { ...mh.face };
      const traits = pop.residuals.map((row) => {
        mh.setFace(Object.fromEntries(pop.names.map((n, i) => [n, (face[n] ?? 0) + row[i]])));
        const p = level(capture(), rest);
        for (let i = 0; i < p.length; i++) p[i] -= rest[i];
        return enc(p);
      });
      mh.dispose();
      return { rest: enc(rest), traits };
    },
    { root, spec: look.spec },
  );
  const floats = (s) => {
    const b = Buffer.from(s, "base64");
    return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
  };
  const rest = floats(got.rest);
  const n = Math.min(rest.length, want.length);
  const off = [];
  for (let i = 0; i < n; i++) {
    const d = Math.abs(rest[i] - want[i]);
    if (d > 2e-4 && off.at(-1) !== Math.floor(i / 3)) off.push(Math.floor(i / 3));
  }
  if (n < SKIN * 3 || off.some((v) => v < SKIN)) {
    // the head would move apart from the body it is bound to
    console.error(`${base}: not the character.glb of this look`);
    failed++;
    continue;
  }
  // one standard deviation of the population mixes all faces: a_i ~ N(0, 1/sqrt(n-1))
  const k = 1 / Math.sqrt(got.traits.length - 1);
  const traits = got.traits.map((t) => floats(t).map((x) => x * k));
  const V = want.length / 3;
  const moved = [];
  for (let i = 0; i < SKIN; i++) if (traits.some((t) => Math.hypot(t[i * 3], t[i * 3 + 1], t[i * 3 + 2]) > 2e-5)) moved.push(i);
  const T = traits.length, N = moved.length;
  const out = Buffer.alloc(16 + N * 2 + T * (4 + N * 6));
  out.write("FEA1", 0, "latin1");
  [T, V, N].forEach((x, i) => out.writeUInt32LE(x, 4 + i * 4));
  moved.forEach((v, i) => out.writeUInt16LE(v, 16 + i * 2));
  let at = 16 + N * 2;
  for (const t of traits) {
    let top = 0;
    for (const v of moved) for (let c = 0; c < 3; c++) top = Math.max(top, Math.abs(t[v * 3 + c]));
    const scale = top / 32767 || 1;
    at = out.writeFloatLE(scale, at);
    for (const v of moved) for (let c = 0; c < 3; c++) at = out.writeInt16LE(Math.round(t[v * 3 + c] / scale), at);
  }
  writeFileSync(join(dir, base, "features.bin"), out);
  console.log(`${base}: ${T} faces, ${N} points, ${(out.length / 1e6).toFixed(2)} MB, (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
}
await browser.close();
process.exit(failed ? 1 : 0);
