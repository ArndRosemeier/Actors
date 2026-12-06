// MetaHuman bases (packs built by tools/import-metahuman from Epic MetaHuman content): pick a base,
// morph it with the MetaHuman presets and body sliders, play the human pack's clips.
// `?base=metahuman-celeste`, `?clip=walk`, `?preset=<name>&amount=0.5`.
import { ActorRuntime, type ActorShape } from "@actors/core";
import { CharacterStage } from "@actors/generator";
import { ThreeActor } from "@actors/three";

interface MetaHumanExtra {
  base: string;
  presets: string[];
  sliders: { name: string; min: string | null; max: string | null }[];
}

const params = new URLSearchParams(location.search);
const BASES = ["metahuman-lorenzo", "metahuman-celeste"];
const panel = document.getElementById("panel")!;
const stage = await CharacterStage.create(document.getElementById("view")!, {});
// `?face` looks at the face from close by; the default shows the whole figure.
if (params.has("face")) stage.view([0.25, 1.62, 0.75], [0, 1.6, 0]);
else stage.view([0.8, 1.2, 3.4], [0, 0.95, 0]);

let runtime: ActorRuntime;
let actor: ThreeActor | undefined;
let removeActor: (() => void) | undefined;
let shape: ActorShape | undefined;
const weights = new Map<string, number>();
let clipName = params.get("clip") ?? "idle"; // `?clip=` (empty): the bind pose
let busy: Promise<void> = Promise.resolve();

function el<T extends HTMLElement = HTMLElement>(tag: string, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): T {
  const e = Object.assign(document.createElement(tag), props) as T;
  e.append(...kids);
  return e;
}

async function reshape(): Promise<void> {
  const job = busy.then(async () => {
    shape = await runtime.evaluate(weights, shape);
    actor!.applyShape(shape);
  });
  busy = job.catch(() => {});
  return job;
}

async function play(name: string | null): Promise<void> {
  clipName = name ?? "";
  actor!.play(name ? await runtime.loadClip(name) : null, { fade: 0.25 });
}

async function load(base: string): Promise<void> {
  removeActor?.();
  actor?.dispose();
  runtime = await ActorRuntime.load(`${import.meta.env.BASE_URL}packs/${base}/manifest.json`);
  actor = new ThreeActor(runtime, stage.materials);
  shape = undefined;
  weights.clear();
  const preset = params.get("preset");
  if (preset) weights.set(`preset/${preset}`, Number(params.get("amount") ?? 1));
  await reshape();
  removeActor = stage.add(actor);
  await play(runtime.manifest.clips?.some((c) => c.name === clipName) ? clipName : null);
  build(base);
}

function slider(label: string, min: number, max: number, value: number, set: (v: number) => void): HTMLElement {
  const out = el("span", { textContent: value.toFixed(2) });
  const input = el<HTMLInputElement>("input", { type: "range", min: String(min), max: String(max), step: "0.01", value: String(value) });
  input.addEventListener("input", () => {
    out.textContent = Number(input.value).toFixed(2);
    set(Number(input.value));
    void reshape();
  });
  return el("label", { className: "row" }, el("span", { textContent: label }), input, out);
}

function build(base: string): void {
  const extra = runtime.manifest.extra?.metahuman as MetaHumanExtra | undefined;
  panel.replaceChildren();
  panel.append(el("h1", { textContent: "MetaHuman base" }));
  panel.append(el("p", { className: "note", textContent: "Epic Games MetaHuman content, under Epic's MetaHuman licence (not CC0). Clips from the human pack." }));
  const pick = el<HTMLSelectElement>("select");
  for (const b of BASES) pick.append(el("option", { value: b, textContent: b.replace("metahuman-", ""), selected: b === base }));
  pick.addEventListener("change", () => void load(pick.value));
  panel.append(el("label", { className: "row" }, el("span", { textContent: "Base" }), pick));

  const clips = el<HTMLSelectElement>("select");
  clips.append(el("option", { value: "", textContent: "(bind pose)" }));
  for (const c of runtime.manifest.clips ?? []) clips.append(el("option", { value: c.name, textContent: c.name, selected: c.name === clipName }));
  clips.addEventListener("change", () => void play(clips.value || null));
  panel.append(el("label", { className: "row" }, el("span", { textContent: "Clip" }), clips));

  const toggles = el("div");
  for (const m of runtime.manifest.meshes.filter((m) => m.role === "garment" || (m.role === "hair" && !m.tags?.includes("lashes")))) {
    const box = el<HTMLInputElement>("input", { type: "checkbox", checked: true });
    box.addEventListener("change", () => actor!.setVisible(m.name, box.checked));
    toggles.append(el("label", { className: "row" }, box, el("span", { textContent: m.name })));
  }
  panel.append(el("h2", { textContent: "Show" }), toggles);

  if (extra?.presets.length) {
    panel.append(el("h2", { textContent: "Face and body presets" }));
    for (const p of extra.presets) panel.append(slider(p, 0, 1, weights.get(`preset/${p}`) ?? 0, (v) => weights.set(`preset/${p}`, v)));
  }
  if (extra?.sliders.length) {
    panel.append(el("h2", { textContent: "Body" }));
    for (const s of extra.sliders)
      panel.append(
        slider(s.name, -1, 1, 0, (v) => {
          if (s.min) weights.set(s.min, Math.max(0, -v));
          if (s.max) weights.set(s.max, Math.max(0, v));
        }),
      );
  }
  if (!extra?.presets.length && !extra?.sliders.length) panel.append(el("p", { className: "note", textContent: "This pack has no morph targets yet." }));
}

try {
  await load(BASES.includes(params.get("base") ?? "") ? params.get("base")! : BASES[0]);
} catch (e) {
  // MetaHuman packs are built locally from Epic's MetaHuman content; they are not on the public site.
  panel.replaceChildren(el("h1", { textContent: "MetaHuman base" }), el("p", { className: "note", textContent: `No MetaHuman pack here (${(e as Error).message}). Build one with tools/import-metahuman (see its README).` }));
}
// Test hooks (used by the headless smoke test).
Object.assign(window, { __actors: { get actor() { return actor; }, stage, ready: true } });
