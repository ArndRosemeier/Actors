// Films clips on a MetaHuman, frame by frame (fixed time step, so the same every run), one MP4 per clip.
// Usage: node scripts/clip-reel.mjs <metahuman.html URL with ?base=...&clips=...> <outDir> [--character Name]
//        [--only "clip a,clip b"] [--size 640x640] [--fps 30] [--view x,y,z,tx,ty,tz] [--no-fingers] [--resume]
// --resume skips clips whose MP4 is already there.
// The clips move the fingers (MetaHuman.setClipFingers) unless --no-fingers.
// Needs ffmpeg on the PATH. Without --only it films every clip of the ?clips library.
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const positional = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
const [url, out = "reel"] = positional;
if (!url) throw new Error("usage: clip-reel.mjs <url> <outDir>");
const [w, h] = opt("size", "640x640").split("x").map(Number);
const fps = Number(opt("fps", "30"));
const view = opt("view", "1.9,1.35,3.4,0,0.95,0").split(",").map(Number);
const fingers = !args.includes("--no-fingers");
const resume = args.includes("--resume");
const only = opt("only", "")?.split(",").map((s) => s.trim()).filter(Boolean);
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome",
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--mute-audio"],
});
const page = await browser.newPage({ viewport: { width: w + 340, height: h } });
page.on("pageerror", (e) => console.error("page error:", String(e)));
const character = opt("character");
await page.goto(character ? `${url}&character=${encodeURIComponent(character)}` : url);
await page.waitForFunction(() => window.metahuman?.mh, null, { timeout: 300000 });
await page.waitForTimeout(1500);

// Take the loop over: no real-time updates, a fixed canvas size, our camera.
const names = await page.evaluate(([w, h, view]) => {
  const { stage, library } = window.metahuman;
  stage.renderer.setAnimationLoop(null);
  stage.renderer.setPixelRatio(1);
  stage.renderer.setSize(w, h, false);
  stage.camera.aspect = w / h;
  stage.camera.updateProjectionMatrix();
  stage.view(view.slice(0, 3), view.slice(3));
  return library ? library.defs.map((d) => d.name) : [];
}, [w, h, view]);
const clips = only?.length ? only : names;

for (const name of clips) {
  const file = join(out, `${name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.mp4`);
  if (resume && existsSync(file)) continue;
  const info = await page.evaluate(async ([name, fingers]) => {
    const { mh, library } = window.metahuman;
    const clip = await library.loadClip(name);
    mh.setClipFingers(fingers);
    mh.play(clip);
    return { frames: clip.def.frameCount, fps: clip.def.fps, loop: clip.def.loop };
  }, [name, fingers]);
  // Short loops play twice, long ones (over 4 s) once; one-shots once with half a second held at the end.
  const length = (info.frames - 1) / info.fps;
  const seconds = info.loop ? (length > 4 ? length : length * 2) : length + 0.5;
  const count = Math.max(2, Math.round(seconds * fps));
  const dir = join(out, "frames");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (let f = 0; f < count; f++) {
    const png = await page.evaluate((dt) => {
      const { mh, stage } = window.metahuman;
      if (dt > 0) mh.update(dt);
      stage.renderer.render(stage.scene, stage.camera);
      return stage.renderer.domElement.toDataURL("image/png");
    }, f === 0 ? 0 : 1 / fps);
    writeFileSync(join(dir, `${String(f).padStart(4, "0")}.png`), Buffer.from(png.split(",")[1], "base64"));
  }
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-framerate", String(fps), "-i", join(dir, "%04d.png"), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "26", "-movflags", "+faststart", file]);
  console.log(`${name}: ${count} frames -> ${file}`);
}
rmSync(join(out, "frames"), { recursive: true, force: true });
await browser.close();
