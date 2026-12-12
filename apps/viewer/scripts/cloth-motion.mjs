// Exercise the live pose path without the penetration meter's frozen cloth.
// Usage: CHROMIUM_PATH=... node scripts/cloth-motion.mjs [viewer URL]
import { chromium } from "playwright-core";
import assert from "node:assert/strict";

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
try {
  const page = await browser.newPage({ viewport: { width: 500, height: 600 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", e => { if (e.type() === "error") errors.push(e.text()); });
  await page.goto(process.argv[2] ?? "http://localhost:5173/");
  await page.waitForFunction(() => window.__actors?.ready, null, { timeout: 180000 });
  const result = await page.evaluate(async () => {
    const { character, stage } = window.__actors;
    stage.renderer.setAnimationLoop(null);
    const actor = character.actor;
    actor.clothMotion = true;
    await character.set({ body: { gender: 0.1, ageYears: 30, weight: 0.5, muscle: 0.5 }, details: {} });
    await character.wear("med-archer");
    const poses = [];
    for (const clip of ["walk", "sit", "crouch", "walk"]) {
      await character.set({ animation: clip });
      for (let i = 0; i < 30; i++) {
        character.update(1 / 30);
        const a = actor.colliders.uCapA.value[0];
        poses.push([a.x, a.y, a.z, a.w, actor.colliders.uSway.value.length()]);
      }
      stage.renderer.render(stage.scene, stage.camera);
    }
    const radii = poses.map(p => p[3]);
    await character.wear("long-skirt");
    await character.set({ animation: "walk" });
    character.update(1 / 30);
    const bare = actor.colliders.uCapA.value[0].w;
    return {
      samples: poses.length, finite: poses.flat().every(Number.isFinite),
      min: Math.min(...radii), max: Math.max(...radii), afterChange: bare,
      sway: Math.max(...poses.map(p => p[4])),
    };
  });
  console.log(result);
  assert.deepEqual(errors, []);
  assert.ok(result.finite && result.min > 0 && result.sway > 0);
  assert.ok(result.max > result.min && result.max > result.afterChange && result.afterChange > 0);
} finally {
  await browser.close();
}
