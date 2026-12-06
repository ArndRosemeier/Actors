// node /tmp/shot.mjs out.png body outfit clip at [layerFit 0|1] [views...]
import { chromium } from "playwright-core";
const [out, body, outfit, clip, at, fit = "1"] = process.argv.slice(2);
const browser = await chromium.launch({ executablePath: "/opt/pw-browsers/chromium", args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
await page.goto(process.env.URL ?? "http://localhost:5173/");
await page.waitForFunction(() => window.__actors?.ready, null, { timeout: 180000 });
const views = JSON.parse(process.env.VIEWS ?? '[[[0.9,0.9,2.4],[0,0.7,0]],[[-2.2,0.9,0.9],[0,0.7,0]]]');
const shots = [];
for (const [pos, look] of views) {
  await page.evaluate(async ({ body, outfit, clip, at, fit, pos, look }) => {
    const { character, stage } = window.__actors;
    character.actor.layerFit = fit === "1";
    await character.set({ body: { gender: body === "f" ? 0.1 : 0.9, ageYears: 30, muscle: 0.5, weight: 0.5 }, details: {} });
    await character.wear(outfit);
    character.actor.clothMotion = false;
    await character.set({ animation: clip });
    const d = character.actor.currentAction?.getClip().duration ?? 1;
    character.seek(d * Number(at));
    character.update(0);
    stage.view(pos, look);
  }, { body, outfit, clip, at, fit, pos, look });
  await page.waitForTimeout(1200);
  const f = `${out}-${shots.length}.png`;
  await page.screenshot({ path: f, clip: { x: 320, y: 0, width: 960, height: 900 } });
  shots.push(f);
}
console.log(shots.join(" "));
await browser.close();
