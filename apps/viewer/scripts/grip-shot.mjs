// Stills of a MetaHuman holding a weapon, for checking grips (MetaHuman.hold) against references.
// node scripts/grip-shot.mjs <weapon> <clip|-> <seconds> <out.png> [view] [size]
//   weapon: a stand-in (sword, dagger, greatsword, axe, staff, shield; several with commas) or a .glb URL
//   view: hand (close on the right hand), handl, axis (down the handle), palm, back, body, or x,y,z,tx,ty,tz
// EXTRA="&tilt=30&turn=90" adds hold options to the page URL.
// Needs `npm run dev` and the page's ?base= and ?clips= servers (see clip-reel.mjs); BASE and CLIPS env override them.
import { chromium } from "playwright-core";
const [weapon, clip, t, out, view = "hand", size = "640"] = process.argv.slice(2);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome", args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
page.on("pageerror", (e) => console.error("pageerror", e.message));
page.on("console", (m) => { if (m.type() === "error") console.error("console", m.text()); });
const base = process.env.BASE ?? "http://127.0.0.1:8090/";
const clips = process.env.CLIPS ?? "http://127.0.0.1:8091/index.json";
const url = `http://localhost:5173/metahuman.html?base=${base}&clips=${clips}&character=${process.env.CHARACTER ?? "Mikel"}&weapon=${weapon}${process.env.EXTRA ?? ""}`;
await page.goto(url);
await page.waitForFunction(() => window.metahuman?.mh, null, { timeout: 300000 });
await page.waitForTimeout(1000);
const png = await page.evaluate(async ([clip, t, view, size]) => {
  const { mh, stage, library } = window.metahuman;
  stage.renderer.setAnimationLoop(null);
  stage.renderer.setPixelRatio(1);
  stage.renderer.setSize(+size, +size, false);
  stage.camera.aspect = 1; stage.camera.updateProjectionMatrix();
  if (clip !== "-") { mh.setClipFingers(true); mh.play(await library.loadClip(clip)); }
  else mh.stop();
  const steps = Math.round(+t * 30);
  mh.update(0);
  for (let i = 0; i < steps; i++) mh.update(1 / 30);
  mh.object.updateMatrixWorld(true);
  const THREE = mh.object.position.constructor;
  if (view.startsWith("hand")) {
    const side = view === "handl" ? "l" : "r";
    const h = mh.bones.get(`hand_${side}`).getWorldPosition(new THREE());
    stage.view([h.x + 0.25, h.y + 0.12, h.z + 0.35], [h.x, h.y, h.z]);
  } else if (view === "axis" || view === "palm" || view === "back") {
    // Looking down the handle from the pommel end, or at the palm side.
    const w = mh.holds.holding("r"); w.updateMatrixWorld(true);
    const e = w.matrixWorld.elements;
    const o = new THREE(e[12], e[13], e[14]), y = new THREE(e[4], e[5], e[6]).normalize(), z = new THREE(e[8], e[9], e[10]).normalize();
    const x = new THREE().crossVectors(y, z);
    const eye = view === "axis" ? o.clone().addScaledVector(y, -0.28) : o.clone().addScaledVector(x, view === "palm" ? 0.3 : -0.3);
    stage.camera.up.copy(view === "axis" ? z : y);
    stage.view([eye.x, eye.y, eye.z], [o.x, o.y, o.z]);
  } else if (view === "body") stage.view([1.6, 1.4, 3.2], [0, 1.0, 0]);
  else { const v = view.split(",").map(Number); stage.view(v.slice(0, 3), v.slice(3)); }
  stage.renderer.render(stage.scene, stage.camera);
  return stage.renderer.domElement.toDataURL("image/png");
}, [clip, t, view, size]);
(await import("node:fs")).writeFileSync(out, Buffer.from(png.split(",")[1], "base64"));
await browser.close();
