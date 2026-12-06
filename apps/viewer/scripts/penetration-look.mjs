import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
const [json, prefix = "screenshots/penlook"] = process.argv.slice(2);
const rows = JSON.parse(readFileSync(json, "utf8"));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/opt/pw-browsers/chromium", args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
await page.goto("http://localhost:5173/");
await page.waitForFunction(() => window.__actors?.ready, null, { timeout: 180000 });
let n = 0;
for (const r of rows) {
  r.noClear = !!process.env.NOCLEAR;
  r.dist = Number(process.env.DIST ?? 0.7);
  await page.evaluate(async (r) => {
    window.__actors.character.actor.layerFit = !r.noClear;
    const { character, stage } = window.__actors;
    await character.set({ body: { gender: r.body === "f" ? 0.1 : 0.9, ageYears: 30, muscle: 0.5, weight: 0.5 }, details: {} });
    await character.wear(r.outfit);
    await character.set({ animation: r.clip });
    const d = character.actor.currentAction?.getClip().duration ?? 1;
    character.seek(d * r.at);
    character.update(0);
    const [x, y, z] = r.worst;
    const l = Math.hypot(x, z) || 1;
    stage.view([x + (x / l) * r.dist, y + 0.15, z + (z / l) * r.dist], [x, y, z]);
  }, r);
  await page.waitForTimeout(1500);
  const file = `${prefix}-${n++}-${r.inside}-${r.around}.png`;
  await page.screenshot({ path: file, clip: { x: 320, y: 0, width: 960, height: 900 } });
  console.log(file);
}
await browser.close();
