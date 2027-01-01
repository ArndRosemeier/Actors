// One sheet of outfit presets in chosen clips, for looking at fit and motion. Start the viewer first.
// node apps/viewer/scripts/outfit-sheet.mjs <out.png> <ids|prefix-*> [clip@share,...] [f,m] [front,side,back] [near: metres from the chest]
import { chromium } from "playwright-core";

const [out, want, clips = "idle@0.5", bodies = "f,m", views = "front", near] = process.argv.slice(2);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? "/opt/pw-browsers/chromium",
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const size = [Number(process.env.W ?? 420), Number(process.env.H ?? 760)];
const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
page.on("pageerror", (e) => console.error("page:", e.message));
page.on("console", (m) => m.type() === "error" && console.error("page:", m.text()));
await page.goto(process.env.URL_ ?? "http://localhost:5173/");
await page.waitForFunction(() => window.__actors?.ready, undefined, { timeout: 120000 });
await page.addStyleTag({ content: "body > *:not(:has(canvas)):not(canvas), aside, nav, #panel, .panel { visibility: hidden !important } canvas { visibility: visible !important; position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important }" });
const ids = await page.evaluate((w) => window.__actors.character.catalog.outfits.map((o) => o.id).filter((id) => w.split(",").some((p) => (p.endsWith("*") ? id.startsWith(p.slice(0, -1)) : p === id))), want);
const shots = [];
for (const id of ids)
  for (const b of bodies.split(","))
    for (const clip of clips.split(",")) {
      const [name, at = 0.5] = clip.split("@");
      await page.evaluate(async ([id, b, name, at]) => {
        const { character } = window.__actors;
        const f = b === "f";
        await character.set({ body: { gender: f ? 0.1 : 0.9, ageYears: 34, muscle: 0.5, weight: 0.5 }, hair: f ? "hair-bob-curled" : "hair-short02", animation: name, blink: false });
        if (new URL(location).searchParams.get("nofit")) character.actor.layerFit = false;
        await character.wear(id);
        await character.set({});
        character.seek((character.actor.currentAction?.getClip().duration ?? 1) * at);
        character.update?.(0);
      }, [id, b, name, Number(at)]);
      for (const v of views.split(",")) {
        await page.evaluate(([v, near]) => {
          const { stage } = window.__actors;
          const a = { front: 0.35, side: 1.57, back: 2.9 }[v], d = near || 3.9, y = near ? 1.35 : 0.92;
          stage.view([Math.sin(a) * d, y + (near ? 0.1 : 0.25), Math.cos(a) * d], [0, y, 0]);
        }, [v, Number(near ?? 0)]);
        await page.waitForTimeout(650);
        shots.push((await page.screenshot({ type: "jpeg", quality: 92 })).toString("base64"));
      }
    }
const cols = Number(process.env.COLS ?? Math.min(shots.length, 6));
await page.setViewportSize({ width: cols * size[0], height: Math.ceil(shots.length / cols) * size[1] });
await page.setContent(`<body style="margin:0;display:grid;grid-template-columns:repeat(${cols},${size[0]}px)">${shots.map((s) => `<img src="data:image/jpeg;base64,${s}">`).join("")}`);
await page.waitForTimeout(300);
await page.screenshot({ path: out });
await browser.close();
console.log(`${shots.length} pictures (${ids.join(", ")}) in ${out}`);
