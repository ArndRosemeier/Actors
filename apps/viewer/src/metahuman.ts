// MetaHumans: Epic's MetaHuman Creator characters as an alternative to the generated humans, reshaped by
// MetaHuman Creator's body controls and animated with the Actors clips. The characters are Epic MetaHuman
// content from the PrivateAssets repo (metahuman/), never in this repo's git history. The Pages build unpacks them
// into metahuman/ next to this page (apps/viewer/metahuman-data.txt); locally, open this page with
// ?base=<url of a served PrivateAssets metahuman/ folder> (e.g. `npx http-server <PrivateAssets>/metahuman --cors -p 8090`).
import * as THREE from "three";
import { STAND_INS, arrow } from "./standins";
import { ActorRuntime, ClipLibraryClips } from "@actors/core";
import { CharacterStage, OUTFITS, outfitGarments } from "@actors/generator";
import { type PartsConfig, RACES, RACE_IDS, type RaceId, type RaceSettings, buildParts, metaHumanRace, randomMetaHumanRaceLook } from "@actors/human";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { type HoldOptions, METAHUMAN_PUPILS, MetaHuman, MetaHumanSet, readGripMarks, type MetaHumanHair, type MetaHumanHairKind, type MetaHumanPupil, type MetaHumanSpec, SKIN_PATTERNS, type SkinPatternId, hairFromColour } from "@actors/three";
import { FLATTERING, RACE_BEARDS, RACE_BROWS, RACE_GROOMS } from "./metahumanGrooms";

const params = new URLSearchParams(location.search);
// ?base= wins; otherwise the files the Pages build unpacks next to this page (metahuman/), if any.
const HOSTED = `${import.meta.env.BASE_URL}metahuman/`;
const panel = document.getElementById("panel")!;
const view = document.getElementById("view")!;
const PACK = `${import.meta.env.BASE_URL}packs/human/manifest.json`;

panel.className = "dog-panel mh-panel";
// The body controls shown first; the measurements sit folded below them.
const MAIN_BODY = ["Height", "Inseam", "Masculine/Feminine", "Fat", "Muscularity"];
const MAIN_RANGE: Record<string, { min: number; max: number }> = {
  Height: { min: 148, max: 198 },
  Inseam: { min: 60, max: 110 }, // leg length: MetaHuman allows 48..110 cm; its presets sit at 64..79
  "Masculine/Feminine": { min: -2, max: 2 },
  Fat: { min: -2, max: 2 },
  Muscularity: { min: -2, max: 2 },
};
// Simple mode (the default): the body controls players care about, with plain names.
const SIMPLE_BODY: [string, string][] = [
  ["Height", "Height"],
  ["Inseam", "Leg length"],
  ["Masculine/Feminine", "Feminine"],
  ["Fat", "Weight"],
  ["Muscularity", "Muscle"],
  ["Across Shoulder", "Shoulders"],
  ["Chest", "Chest / bust"], // chest circumference: bust size on women, chest mass on men
  ["Underbust", "Ribcage"], // under the chest: the ribcage's width (it pulls the chest a little with it)
  ["Hip", "Hips"],
];
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

void (async () => {
  const base = params.get("base") ?? (await fetch(HOSTED + "index.json").then((r) => (r.ok && (r.headers.get("content-type") ?? "").includes("json") ? HOSTED : null)).catch(() => null));
  if (base) return start(base);
  panel.innerHTML = `<h1>MetaHumans</h1>
    <p class="note">Epic's MetaHuman Creator characters (the 20 presets of UE 5.8) with MetaHuman Creator's body controls, animated with the Actors clips.
    The characters are Epic MetaHuman content from the PrivateAssets repo (<code>metahuman/</code>); this build has no copy of them.</p>
    <p class="note">To preview: serve PrivateAssets' <code>metahuman/</code> folder (e.g. <code>npx http-server metahuman --cors -p 8090</code>)
    and open this page with <code>?base=http://localhost:8090/</code>.</p>`;
})();

async function start(baseUrl: string): Promise<void> {
  // `?webgpu` draws with three's WebGPURenderer and the node kit (metaHumanNodeMaterials), `?webgpu-gl` with its WebGL 2 backend.
  const gpu = params.has("webgpu") ? "webgpu" : params.has("webgpu-gl") ? "webgpu-gl" : "webgl";
  const stage = await CharacterStage.create(view, { renderer: gpu });
  if (params.has("offscreen") && gpu !== "webgl") offscreen(stage.renderer as unknown as WebGPURendererLike);
  // ?clips=<url of a clip library index> adds its clips (a private library, e.g. PrivateAssets' Mixamo clips) to the menu.
  const clipsUrl = params.get("clips");
  const [set, runtime, library] = await Promise.all([
    MetaHumanSet.load(baseUrl).then(async (set) => {
      if (gpu !== "webgl") set.materials = (await import("@actors/three/webgpu")).metaHumanNodeMaterials;
      return set;
    }),
    ActorRuntime.shared(PACK).catch(() => undefined),
    clipsUrl ? ClipLibraryClips.load(clipsUrl).catch((e) => (console.error(e), undefined)) : undefined,
  ]);
  // body sliders span where people are (the characters' range, padded), not the controls' far extremes
  const ranges = await set.bodyRanges();
  const libraryNames = new Set((library?.defs ?? []).map((c) => c.name));
  const clips = [...(library?.defs ?? []).map((c) => c.name), ...(runtime?.clipDefs ?? []).map((c) => c.name).filter((n) => !libraryNames.has(n))];
  // "Create": a character from parameters (MetaHuman Creator's face model, body controls, hair library, eyes)
  const CREATE = "(create)";
  const canCreate = set.characters.includes("Neutral") && set.faceSliders.length > 0;
  const choices = [...(canCreate ? [CREATE] : []), ...set.characters.filter((c) => c !== "Neutral")];
  let id = params.get("character") && choices.includes(params.get("character")!) ? params.get("character")! : choices[0];
  // the people (race, or two for a crossblood) of "(create)" characters; ?race=elf starts with one
  const startRace = params.get("race") as RaceId | null;
  let people: RaceSettings = { race: startRace && RACE_IDS.includes(startRace) ? startRace : "human", race2: null, mix: 0.5, size: 0.5 };
  let spec: Spec = randomSpec(set, false, people);
  let clipName = params.get("clip") ?? (clips.includes("idle") ? "idle" : clips[0]);
  // a facial expression of the set (expressions.json), ?expression=smile; "" = none
  let expression = params.get("expression") ?? "";
  let current: MetaHuman | undefined;
  let remove: (() => void) | undefined;
  let ticket = 0;
  let outfit = params.get("outfit") !== "0";
  // symmetric by default: the left/right sliders show (and random characters use them) only when this is on
  let asymmetry = false;
  // simple sliders (things players care about, each moving many of MetaHuman's own) or every control
  let simple = params.get("simple") !== "0";

  async function show(): Promise<void> {
    const t = ++ticket;
    status("loading " + id + "...");
    const mh = id === CREATE ? await MetaHuman.create(set, { ...spec, outfit }) : await MetaHuman.load(set, id);
    if (t !== ticket) return mh.dispose();
    if (id === CREATE) setParts(mh, spec);
    remove?.();
    current?.dispose();
    current = mh;
    mh.setOutfit(outfit);
    if (expression) mh.setExpression({ [expression]: 1 });
    remove = stage.add({ object: mh.object, update: (dt) => mh.update(dt) });
    // ?weapon=sword (or several: sword,shield) puts stand-in weapons in the hands (see standins.ts).
    // A .glb URL loads a real weapon model with its grip marks (glTF nodes "grip", "grip2", "strap", bows'
    // "tip", "tip2", "nock" and "string"). Options per weapon after "@": l or r (hand), t<deg> (wrist tilt),
    // u<deg> (turn about the handle), rev (reverse grip): sword@t20,shield.glb@l. &tilt=, &turn= and
    // &reverse=1 apply to every weapon, &hand= to the models.
    const how: HoldOptions = {};
    for (const k of ["tilt", "turn"] as const) if (params.has(k)) how[k] = +params.get(k)!;
    if (params.get("reverse") === "1") how.reverse = true;
    for (const item of (params.get("weapon") ?? "").split(",").filter(Boolean)) {
      const [entry, ...opts] = item.split("@");
      const own: HoldOptions = { ...how };
      for (const o of opts) {
        if (o === "l" || o === "r") own.hand = o;
        else if (o === "rev") own.reverse = true;
        else if (o[0] === "t") own.tilt = +o.slice(1);
        else if (o[0] === "u") own.turn = +o.slice(1);
      }
      if (STAND_INS[entry]) {
        const w = STAND_INS[entry]();
        mh.hold(w.object, w.mark, { ...w.options, ...own });
      } else if (/\.glb$/i.test(entry)) {
        const gltf = await new GLTFLoader().loadAsync(entry);
        const marks = readGripMarks(gltf.scene);
        if (marks.grip) {
          // A bow (string, tips and nock marked) goes in the left hand; the right hand draws its string.
          const f = marks.frames;
          const bow = f.tip && f.tip2 && f.nock ? { string: gltf.scene.getObjectByName("string") ?? undefined, tip: f.tip, tip2: f.tip2, nock: f.nock, arrow: arrow() } : undefined;
          const hand = own.hand ?? (params.get("hand") === "l" || (bow && params.get("hand") !== "r") ? "l" : "r");
          mh.hold(gltf.scene, marks.grip, { second: marks.grip2, strap: f.strap, bow, ...own, hand });
        }
      }
    }
    await play();
    stage.view([1.3, 1.35, 3.6], [0, 0.92, 0]);
    render();
    status("");
    (window as unknown as { metahuman: unknown }).metahuman = { mh, set, stage, runtime, library };
  }

  async function play(): Promise<void> {
    if (!current) return;
    if (!clipName || (!runtime && !libraryNames.has(clipName))) return current.stop();
    // Clips of an added library have real hand capture (Mixamo): they move the fingers. ?fingers=0 keeps them still.
    current.setClipFingers(libraryNames.has(clipName) && params.get("fingers") !== "0");
    current.play(await (libraryNames.has(clipName) ? library!.loadClip(clipName) : runtime!.loadClip(clipName)));
  }

  function status(text: string): void {
    const el = panel.querySelector("[data-status]");
    if (el) el.textContent = text;
  }

  function render(): void {
    const mh = current;
    panel.innerHTML = `<h1>MetaHumans</h1>
      <p class="note">Epic MetaHuman content, under Epic's MetaHuman licence terms. "(create)" builds a character from MetaHuman Creator's own parameters, no preset. Body controls as in MetaHuman Creator: each slider also brings the proportions that statistically come with it.</p>
      <p class="note" data-status></p>
      <h2>Character</h2>
      <select data-character>${choices.map((c) => `<option ${c === id ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
      ${id === CREATE ? `<div class="mh-row"><button data-random title="A random, well-proportioned, good-looking character">Random character</button> <button data-save title="Download this character's parameters as JSON">Save</button> <button data-load title="Load a saved character (.json)">Load</button><input type="file" accept=".json,application/json" data-load-file hidden></div>` : ""}
      <label class="mh-check" title="On: a few sliders for what players care about (eye size, jaw width, weight, ...), each moving many of MetaHuman's own controls. Off: every MetaHuman control."><input type="checkbox" data-simple ${simple ? "checked" : ""}> Simple sliders</label>
      <h2>Motion</h2>
      <select data-clip><option value="">(rest pose)</option>${clips.map((c) => `<option ${c === clipName ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
      ${set.expressions.length ? `<label title="MetaHuman's own face rig, posed on this face"><span>Face</span><select data-expression><option value="">(neutral)</option>${set.expressions.map((e) => `<option value="${esc(e.name)}" ${e.name === expression ? "selected" : ""}>${esc(e.label)}</option>`).join("")}</select><span></span></label>` : ""}
      ${wardrobeSection(mh)}
      ${mh?.hasOutfit ? `<label class="mh-check"><input type="checkbox" data-outfit ${outfit ? "checked" : ""}> Outfit (MetaHuman Creator's default garment)</label>` : ""}
      ${faceSection(mh)}
      ${id === CREATE ? lookSection(mh) : ""}
      <h2>Body <button data-reset style="float:right;font-size:11px;padding:1px 7px">reset</button></h2>
      ${simple ? simpleBody(mh) : `${(mh?.controls ?? []).filter((c) => MAIN_BODY.includes(c.name)).map((c) => bodySlider(c)).join("")}
      <details data-group="measurements" ${panel.querySelector("details[data-group=measurements][open]") ? "open" : ""}><summary>Measurements</summary>
      <p class="note">MetaHuman Creator's measurements. Each one also brings the proportions that usually come with it, so the other numbers here don't follow: change one or two, not all.</p>
      ${(mh?.controls ?? []).filter((c) => !MAIN_BODY.includes(c.name)).map((c) => bodySlider(c)).join("")}
      </details>`}`;
    panel.querySelector<HTMLSelectElement>("[data-character]")!.onchange = (e) => {
      id = (e.target as HTMLSelectElement).value;
      const url = new URL(location.href);
      url.searchParams.set("character", id);
      history.replaceState(null, "", url);
      void show();
    };
    panel.querySelector<HTMLSelectElement>("[data-clip]")!.onchange = (e) => {
      clipName = (e.target as HTMLSelectElement).value;
      void play();
    };
    const exprSelect = panel.querySelector<HTMLSelectElement>("[data-expression]");
    if (exprSelect)
      exprSelect.onchange = () => {
        expression = exprSelect.value;
        mh?.setExpression(expression ? { [expression]: 1 } : {});
      };
    const outfitBox = panel.querySelector<HTMLInputElement>("[data-outfit]");
    if (outfitBox)
      outfitBox.onchange = () => {
        outfit = outfitBox.checked;
        mh?.setOutfit(outfit);
      };
    panel.querySelector<HTMLButtonElement>("[data-reset]")!.onclick = () => {
      if (!mh) return;
      mh.setBody({ ...mh.look.body });
      render();
    };
    let pending = 0;
    // Save / load: a character is its parameters (mh.spec); create(set, spec) makes it again.
    panel.querySelector<HTMLButtonElement>("[data-save]")?.addEventListener("click", () => {
      if (!mh) return;
      const blob = new Blob([JSON.stringify({ metahuman: 1, ...mh.spec, parts: spec.parts, leafColour: spec.leafColour, people, wear: mh.garments }, null, 1)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "metahuman-character.json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
    const loadFile = panel.querySelector<HTMLInputElement>("[data-load-file]");
    panel.querySelector<HTMLButtonElement>("[data-load]")?.addEventListener("click", () => loadFile?.click());
    if (loadFile)
      loadFile.onchange = async () => {
        const file = loadFile.files?.[0];
        if (!file) return;
        try {
          const { metahuman: _v, wear, people: savedPeople, ...saved } = JSON.parse(await file.text()) as Spec & { metahuman?: number; wear?: string[]; people?: RaceSettings };
          spec = saved;
          people = savedPeople ?? { race: "human", race2: null, mix: 0.5, size: 0.5 };
          outfit = saved.outfit !== false;
          await show();
          if (wear?.length && runtime) await current?.wear(runtime, wear);
          render();
        } catch (e) {
          status("could not load: " + (e as Error).message);
        }
      };
    panel.querySelectorAll<HTMLButtonElement>("[data-face-group-random]").forEach((b) =>
      b.addEventListener("click", (e) => {
        e.preventDefault(); // inside <summary>: don't fold
        if (!mh) return;
        const group = b.dataset.faceGroupRandom!;
        const face = randomFace(mh);
        mh.setFace(Object.fromEntries(set.faceSliders.filter((f) => f.group === group).map((f) => [f.name, face[f.name]])));
        render();
      }),
    );
    panel.querySelector<HTMLButtonElement>("[data-random]")?.addEventListener("click", () => {
      spec = randomSpec(set, asymmetry, people);
      void show();
    });
    panel.querySelectorAll<HTMLSelectElement>("[data-groom]").forEach((sel) => {
      sel.onchange = () => {
        const kind = sel.dataset.groom as MetaHumanHairKind;
        void mh?.setHair(kind, sel.value ? { ...hairColour(mh), groom: sel.value } : null);
      };
    });
    panel.querySelectorAll<HTMLInputElement>("[data-hair-colour]").forEach((input) => {
      input.oninput = () => {
        if (!mh) return;
        const c = { ...hairColour(mh), [input.dataset.hairColour!]: Number(input.value) };
        for (const [kind, h] of Object.entries(mh.hair)) if (h) void mh.setHair(kind as MetaHumanHairKind, { ...h, ...c });
      };
    });
    const wardrobe = panel.querySelector<HTMLSelectElement>("[data-wardrobe]");
    const wardrobeOutfit = panel.querySelector<HTMLSelectElement>("[data-wardrobe-outfit]");
    if (wardrobe && runtime)
      wardrobe.onchange = () => {
        // layers in the order they were put on: what is worn keeps its place, new picks go on top
        const picked = [...wardrobe.selectedOptions].map((o) => o.value);
        const names = [...(mh?.garments ?? []).filter((g) => picked.includes(g)), ...picked.filter((g) => !mh?.garments.includes(g))];
        dress(names);
      };
    if (wardrobe && wardrobeOutfit)
      wardrobeOutfit.onchange = () => {
        const preset = OUTFITS.find((o) => o.id === wardrobeOutfit.value);
        if (!preset || !mh) return;
        const woman = (mh.body["Masculine/Feminine"] ?? 0) > 0;
        const have = new Set([...wardrobe.options].map((o) => o.value));
        const names = outfitGarments(preset, { gender: woman ? 0 : 1 }).filter((g) => have.has(g));
        for (const o of wardrobe.options) o.selected = names.includes(o.value);
        dress(names);
      };
    function dress(names: string[]) {
      if (!runtime) return;
      {
        if (names.length && outfit) {
          outfit = false;
          mh?.setOutfit(false);
          const box = panel.querySelector<HTMLInputElement>("[data-outfit]");
          if (box) box.checked = false;
        }
        status("dressing...");
        void mh?.wear(runtime, names).then(() => status(""));
      }
    }
    const skinSel = panel.querySelector<HTMLSelectElement>("[data-skin]");
    if (skinSel) skinSel.onchange = () => void mh?.setSkin({ texture: skinSel.value });
    for (const el of panel.querySelectorAll<HTMLInputElement>("[data-skin-tone]"))
      el.oninput = () => void mh?.setSkin({ [el.dataset.skinTone as "tone" | "undertone"]: Number(el.value) });
    const iris = panel.querySelector<HTMLSelectElement>("[data-iris]");
    if (iris) iris.onchange = () => void mh?.setEyes({ iris: iris.value });
    const irisColour = panel.querySelector<HTMLInputElement>("[data-iris-colour]");
    const irisOn = panel.querySelector<HTMLInputElement>("[data-iris-on]");
    if (irisColour && irisOn) irisColour.oninput = irisOn.onchange = () => void mh?.setEyes({ colour: irisOn.checked ? irisColour.value : null });
    // People: a new race (or crossblood) makes a new random character of it; the mix and size reshape this one
    const raceSel = panel.querySelector<HTMLSelectElement>("[data-race]");
    const race2Sel = panel.querySelector<HTMLSelectElement>("[data-race2]");
    if (raceSel && race2Sel)
      raceSel.onchange = race2Sel.onchange = () => {
        people = { ...people, race: raceSel.value as RaceId, race2: (race2Sel.value || null) as RaceId | null };
        const url = new URL(location.href);
        url.searchParams.set("race", people.race);
        history.replaceState(null, "", url);
        spec = randomSpec(set, asymmetry, people);
        void show();
      };
    for (const el of panel.querySelectorAll<HTMLInputElement>("[data-people]"))
      el.oninput = () => {
        people = { ...people, [el.dataset.people as "mix" | "size"]: Number(el.value) };
        cancelAnimationFrame(pending);
        pending = requestAnimationFrame(() => mh?.setRace(metaHumanRace(people, (mh.body["Masculine/Feminine"] ?? 0) > 0)));
      };
    const tintOn = panel.querySelector<HTMLInputElement>("[data-tint-on]");
    const tint = panel.querySelector<HTMLInputElement>("[data-tint]");
    if (tintOn && tint) tintOn.onchange = tint.oninput = () => void mh?.setSkin({ tint: tintOn.checked ? tint.value : null });
    const patKind = panel.querySelector<HTMLSelectElement>("[data-pattern]");
    const patStrength = panel.querySelector<HTMLInputElement>("[data-pattern-strength]");
    const patGlow = panel.querySelector<HTMLInputElement>("[data-pattern-glow]");
    const patColour = panel.querySelector<HTMLInputElement>("[data-pattern-colour]");
    if (patKind && patStrength && patGlow && patColour)
      patKind.onchange = patStrength.oninput = patGlow.oninput = patColour.oninput = () =>
        void mh?.setSkin({
          pattern:
            patKind.value === "none"
              ? null
              : { kind: patKind.value as SkinPatternId, strength: Number(patStrength.value), glow: Number(patGlow.value), colour: patColour.value, seed: mh?.skin?.pattern?.seed ?? 0 },
        });
    const glow = panel.querySelector<HTMLInputElement>("[data-eye-glow]");
    if (glow) glow.oninput = () => void mh?.setEyes({ glow: Number(glow.value) });
    const pupil = panel.querySelector<HTMLSelectElement>("[data-pupil]");
    if (pupil) pupil.onchange = () => void mh?.setEyes({ pupil: pupil.value as MetaHumanPupil });
    const dyeOn = panel.querySelector<HTMLInputElement>("[data-dye-on]");
    const dye = panel.querySelector<HTMLInputElement>("[data-dye]");
    if (dyeOn && dye)
      dyeOn.onchange = dye.oninput = () => {
        if (!mh) return;
        for (const [kind, h] of Object.entries(mh.hair)) if (h) void mh.setHair(kind as MetaHumanHairKind, { ...h, dye: dyeOn.checked ? dye.value : undefined });
      };
    panel.querySelector<HTMLButtonElement>("[data-face-random]")?.addEventListener("click", () => {
      if (!mh) return;
      mh.setFace(randomFace(mh));
      render();
    });
    const simpleBox = panel.querySelector<HTMLInputElement>("[data-simple]");
    if (simpleBox)
      simpleBox.onchange = () => {
        simple = simpleBox.checked;
        render();
      };
    panel.querySelectorAll<HTMLInputElement>("[data-simple-face]").forEach((input) => {
      input.oninput = () => {
        const v = Number(input.value);
        (input.nextElementSibling as HTMLElement).textContent = pct(v);
        cancelAnimationFrame(pending);
        pending = requestAnimationFrame(() => {
          if (!mh) return;
          const face = { ...mh.look.face, ...mh.face };
          mh.setFace(set.withSimple(face, { [input.dataset.simpleFace!]: v }));
        });
      };
    });
    const asymBox = panel.querySelector<HTMLInputElement>("[data-asymmetry]");
    if (asymBox)
      asymBox.onchange = () => {
        asymmetry = asymBox.checked;
        if (!asymmetry && mh) mh.setFace(Object.fromEntries(set.faceSliders.filter((f) => f.kind === "asym").map((f) => [f.name, 0])));
        render();
      };
    panel.querySelector<HTMLButtonElement>("[data-face-reset]")?.addEventListener("click", () => {
      if (!mh) return;
      mh.setFace(Object.fromEntries(set.faceSliders.map((f) => [f.name, mh.look.face?.[f.name] ?? 0])));
      render();
    });
    panel.querySelectorAll<HTMLInputElement>("[data-face]").forEach((input) => {
      input.oninput = () => {
        const v = Number(input.value);
        (input.nextElementSibling as HTMLElement).textContent = v.toFixed(2);
        cancelAnimationFrame(pending);
        pending = requestAnimationFrame(() => mh?.setFace({ [input.dataset.face!]: v }));
      };
    });
    panel.querySelectorAll<HTMLInputElement>("[data-control]").forEach((input) => {
      input.oninput = () => {
        const out = input.nextElementSibling as HTMLElement;
        const v = Number(input.value);
        out.textContent = v.toFixed(Number(input.step) < 0.1 ? 2 : 1);
        cancelAnimationFrame(pending);
        pending = requestAnimationFrame(() => mh?.setBody({ [input.dataset.control!]: v }));
      };
    });
  }

  /** A face that looks well (the creator's random), with left/right differences when Asymmetry is on. */
  function randomFace(mh: MetaHuman): Record<string, number> {
    const face = set.attractiveFace(Math.random, mh.body["Masculine/Feminine"] ?? 0);
    if (!asymmetry) return face;
    const lr = set.randomFace(1, Math.random, 0, 0.25);
    for (const f of set.faceSliders) if (f.kind === "asym") face[f.name] = lr[f.name];
    return face;
  }

  /** Simple mode's body: the controls players care about, with plain names. */
  function simpleBody(mh: MetaHuman | undefined): string {
    const byName = new Map((mh?.controls ?? []).map((c) => [c.name, c]));
    return SIMPLE_BODY.map(([name, label]) => byName.get(name) && bodySlider(byName.get(name)!, label))
      .filter(Boolean)
      .join("");
  }

  /** One body control slider over where people are (MetaHumanSet.bodyRanges; the main four symmetric). */
  function bodySlider(c: MetaHuman["controls"][number], name?: string): string {
    const r = MAIN_RANGE[c.name] ?? ranges[c.name] ?? c;
    const min = Math.min(r.min, c.value), max = Math.max(r.max, c.value);
    const step = c.max - c.min > 10 ? 0.5 : 0.05;
    const label = name ?? (c.name === "Inseam" ? "Leg length" : c.name);
    return `<label title="${esc(c.name)}: ${min.toFixed(1)} … ${max.toFixed(1)} (MetaHuman allows ${c.min} … ${c.max}; this character: ${c.own})"><span>${esc(label)}</span>
      <input type="range" min="${min}" max="${max}" step="${step}" value="${c.value}" data-control="${esc(c.name)}"><span>${c.value.toFixed(step < 0.1 ? 2 : 1)}</span></label>`;
  }

  /** People: the race (and a second one for a crossblood) of a created character. */
  function peopleSection(): string {
    const opt = (id: RaceId | "", now: RaceId | null) => `<option value="${id}" ${id === (now ?? "") ? "selected" : ""}>${id ? esc(RACES[id].name) : "(none)"}</option>`;
    const r = RACES[people.race];
    return `<h2>People</h2>
      <label title="${esc(r.description)}"><span>Race</span><select data-race>${RACE_IDS.map((id) => opt(id, people.race)).join("")}</select><span></span></label>
      <label title="A crossblood: proportions blend by the mix, each trait (skin, eyes, hair) comes from one parent"><span>Crossblood</span><select data-race2>${opt("", people.race2)}${RACE_IDS.filter((id) => id !== people.race).map((id) => opt(id, people.race2)).join("")}</select><span></span></label>
      ${people.race2 ? `<label><span>Mix</span><input type="range" min="0" max="1" step="0.01" value="${people.mix}" data-people="mix"><span></span></label>` : ""}
      <label title="Where in the race's height range (${r.heightM[0]}..${r.heightM[1]} m)"><span>Race size</span><input type="range" min="0" max="1" step="0.01" value="${people.size}" data-people="size"><span></span></label>`;
  }

  /** The Actors human pack's garments, fitted onto the MetaHuman (ctrl-click for several). */
  function wardrobeSection(mh: MetaHuman | undefined): string {
    if (!mh || !runtime) return "";
    const garments = runtime.manifest.meshes.filter((m) => m.role === "garment").map((m) => m.name).sort();
    const worn = new Set(mh.garments);
    const have = new Set(garments);
    const outfits = OUTFITS.filter((o) => o.garments.length > 1 && o.garments.every((g) => have.has(g)));
    return `<h2>Actors wardrobe</h2><label><span>Outfit</span><select data-wardrobe-outfit><option value="">(pick one, or garments below)</option>${outfits
      .map((o) => `<option value="${esc(o.id)}" title="${esc(o.description ?? "")}">${esc(o.label)}</option>`)
      .join("")}</select><span></span></label><select multiple size="7" data-wardrobe style="width:100%">${garments
      .map((g) => `<option ${worn.has(g) ? "selected" : ""}>${esc(g)}</option>`)
      .join("")}</select>`;
  }

  /** Create mode: hair from the library (per kind) with one colour, eyes from the iris library with a recolour. */
  function lookSection(mh: MetaHuman | undefined): string {
    if (!mh) return "";
    const c = hairColour(mh);
    const kinds: [MetaHumanHairKind, string][] = [["hair", "Hair"], ["eyebrows", "Eyebrows"], ["beard", "Beard"], ["mustache", "Moustache"]];
    const grooms = kinds
      .map(([kind, label]) => {
        const lib = set.hairLibrary.filter((g) => g.kind === kind);
        const now = mh.hair[kind]?.groom ?? "";
        return `<label><span>${label}</span><select data-groom="${kind}"><option value="">(none)</option>${lib
          .map((g) => `<option ${g.groom === now ? "selected" : ""} value="${esc(g.groom)}">${esc(g.groom.replace(/^(Hair|Eyebrows|Beard|Mustache)_/, ""))}</option>`)
          .join("")}</select><span></span></label>`;
      })
      .join("");
    const colour = (["melanin", "redness", "white"] as const)
      .map((k) => `<label><span>${k}</span><input type="range" min="0" max="1" step="0.01" value="${c[k]}" data-hair-colour="${k}"><span></span></label>`)
      .join("") +
      `<label class="mh-check" title="A colour no natural hair has (leaves, violet, blue-silver): it replaces melanin and redness"><input type="checkbox" data-dye-on ${c.dye ? "checked" : ""}> Dye <input type="color" data-dye value="${c.dye ?? "#4f7a3a"}"></label>`;
    const eyes = set.eyeLibrary.length
      ? `<h2>Eyes</h2><label><span>Iris</span><select data-iris>${set.eyeLibrary
          .map((e) => `<option ${e.id === mh.eyes.iris ? "selected" : ""} value="${esc(e.id)}" style="background:${e.swatch}">${esc(e.id)}</option>`)
          .join("")}</select><span></span></label>
         <label class="mh-check"><input type="checkbox" data-iris-on ${mh.eyes.colour ? "checked" : ""}> Recolour <input type="color" data-iris-colour value="${mh.eyes.colour ?? "#4a77a8"}"></label>
         <label title="The iris shines by itself (umbrals, drakeborn)"><span>Glow</span><input type="range" min="0" max="1" step="0.01" value="${mh.eyes.glow ?? 0}" data-eye-glow><span></span></label>
         <label><span>Pupil</span><select data-pupil>${METAHUMAN_PUPILS.map((p) => `<option ${p === (mh.eyes.pupil ?? "round") ? "selected" : ""}>${p}</option>`).join("")}</select><span></span></label>`
      : "";
    const sk = mh.skin ?? { texture: "000", tone: 0.5, undertone: 0.5 };
    const skin = set.skinLibrary.length
      ? `<h2>Skin</h2><label><span>Texture</span><select data-skin>${set.skinLibrary
          .map((k) => `<option ${k.id === sk.texture ? "selected" : ""} value="${esc(k.id)}" style="background:${k.swatch}">${esc(k.id)}</option>`)
          .join("")}</select><span></span></label>
         <label><span>Tone</span><input type="range" min="0" max="1" step="0.01" value="${sk.tone}" data-skin-tone="tone"><span></span></label>
         <label><span>Undertone</span><input type="range" min="0" max="1" step="0.01" value="${sk.undertone}" data-skin-tone="undertone"><span></span></label>
         <label class="mh-check" title="A colour no human skin has (an orc's green, an umbral's lavender): the skin's mean colour becomes it, its detail stays"><input type="checkbox" data-tint-on ${sk.tint ? "checked" : ""}> Colour <input type="color" data-tint value="${sk.tint ?? "#6b8a46"}"></label>
         <label title="A people's skin: scales, bark, veins, crystals..."><span>Pattern</span><select data-pattern>${Object.keys(SKIN_PATTERNS)
           .map((p) => `<option ${p === (sk.pattern?.kind ?? "none") ? "selected" : ""}>${p}</option>`)
           .join("")}</select><span></span></label>
         <label><span>Strength</span><input type="range" min="0" max="1" step="0.01" value="${sk.pattern?.strength ?? 0.6}" data-pattern-strength><span></span></label>
         <label><span>Glow</span><input type="range" min="0" max="1.5" step="0.01" value="${sk.pattern?.glow ?? 0}" data-pattern-glow><span></span></label>
         <label class="mh-check">Pattern colour <input type="color" data-pattern-colour value="${sk.pattern?.colour ?? "#3a2a1a"}"></label>`
      : "";
    return `${peopleSection()}${skin}<h2>Hair</h2>${grooms}${colour}${eyes}`;
  }

  /** Face sliders by region (folded), symmetric; values in standard deviations of MetaHuman's own faces. */
  function faceSection(mh: MetaHuman | undefined): string {
    if (!mh || !set.faceSliders.length) return "";
    const open = new Set([...panel.querySelectorAll<HTMLDetailsElement>("details[data-group][open]")].map((d) => d.dataset.group));
    const head = `<h2>Face <span style="float:right"><button data-face-random title="A random, good-looking face" style="font-size:11px;padding:1px 7px">random</button> <button data-face-reset style="font-size:11px;padding:1px 7px">reset</button></span></h2>`;
    if (simple && set.simpleSliders.length) {
      const values = set.simpleValues({ ...mh.look.face, ...mh.face });
      const groups = [...new Set(set.simpleSliders.map((s) => s.group))];
      const first = !panel.querySelector("details[data-group^='simple:']");
      return head + groups
        .map((g, i) => `<details data-group="simple:${esc(g)}" ${open.has("simple:" + g) || (first && i === 0) ? "open" : ""}><summary>${esc(g)}</summary>${set.simpleSliders
          .filter((s) => s.group === g)
          .map((s) => {
            const v = values[s.name] ?? 0;
            return `<label title="${esc(s.label)}: 0 = an average face, ±100 = the far ends of real faces"><span>${esc(s.label)}</span><input type="range" min="${Math.min(-1, v)}" max="${Math.max(1, v)}" step="0.01" value="${v}" data-simple-face="${esc(s.name)}"><span>${pct(v)}</span></label>`;
          })
          .join("")}</details>`)
        .join("");
    }
    const groups = set.faceGroups
      .map((g) => {
        const sliders = set.faceSliders.filter((f) => f.group === g.name && (asymmetry || f.kind !== "asym"));
        if (!sliders.length) return "";
        return `<details data-group="${esc(g.name)}" ${open.has(g.name) ? "open" : ""}><summary>${esc(g.label)} <button data-face-group-random="${esc(g.name)}" title="A random ${esc(g.label.toLowerCase())} that fits this face's kind" style="float:right;font-size:10px;padding:0 6px">random</button></summary>${sliders
          .map((f) => {
            const v = mh.face[f.name] ?? 0;
            const label = f.name.slice(f.name.indexOf(".") + 1).replace(/\.lr$/, " L/R");
            return `<label title="${esc(f.name)} (${f.kind})"><span>${esc(label)}</span><input type="range" min="-3" max="3" step="0.05" value="${v}" data-face="${esc(f.name)}"><span>${v.toFixed(2)}</span></label>`;
          })
          .join("")}</details>`;
      })
      .join("");
    const asymToggle = set.hasAsymmetry
      ? `<label class="mh-check" title="Left/right sliders (L/R): + moves the character's left side as the slider does and the right side the other way. Off: the face stays symmetric (they go to 0)."><input type="checkbox" data-asymmetry ${asymmetry ? "checked" : ""}> Asymmetry</label>`
      : "";
    return `${asymToggle}${head}${groups}`;
  }

  render();
  await show();
}

const pct = (v: number) => `${v > 0 ? "+" : ""}${Math.round(v * 100)}`;

function hairColour(mh: MetaHuman): Pick<MetaHumanHair, "melanin" | "redness" | "white" | "roughness" | "dye"> {
  const h: Omit<MetaHumanHair, "groom"> = mh.hair.hair ?? mh.hair.eyebrows ?? mh.hair.beard ?? { melanin: 0.6, redness: 0.25, white: 0, roughness: 0.4 };
  return { melanin: h.melanin, redness: h.redness, white: h.white, roughness: h.roughness, ...(h.dye ? { dye: h.dye } : {}) };
}

/** A character of the creator: MetaHuman's parameters plus the people's generated parts (horns, tusks, tail, leaves, crest). */
type Spec = MetaHumanSpec & { parts?: PartsConfig | null; leafColour?: string };

/** Horns, tusks, tails, leaf hair and crests from @actors/human's part builder; leaves in the hair colour. */
function setParts(mh: MetaHuman, spec: Spec): void {
  const config = spec.parts;
  if (!config) return mh.setParts(null);
  const leaf = spec.leafColour ? ([1, 3, 5].map((i) => parseInt(spec.leafColour!.slice(i, i + 2), 16) / 255) as [number, number, number]) : undefined;
  mh.setParts((body) => buildParts(body, config).map((p) => (p.kind === "leaf" && leaf ? { ...p, color: leaf } : p)));
}

/**
 * A random character of a people (not plain human): the race's build, skin, hair and eye distributions
 * (@actors/human randomMetaHumanRaceLook) on a good-looking face, with the race's shape (metaHumanRace).
 */
function randomRaceSpec(set: MetaHumanSet, people: RaceSettings, asym: boolean): Spec {
  const r = Math.random;
  const pick = <T>(a: T[]): T | undefined => a[Math.floor(r() * a.length)];
  const look = randomMetaHumanRaceLook(people, r);
  const have = new Set(set.hairLibrary.map((g) => g.groom));
  const from = (list: string[] | undefined) => pick((list ?? []).filter((g) => have.has(g)));
  const colour = { ...hairFromColour(look.hair), white: look.grey, roughness: 0.4 };
  const hair: MetaHumanSpec["hair"] = {};
  const scalp = from(RACE_GROOMS[look.hairStyle]);
  if (scalp) hair.hair = { groom: scalp, ...colour };
  const brows = from(RACE_BROWS[look.browStyle]);
  if (brows) hair.eyebrows = { groom: brows, ...colour };
  if (look.beard && RACE_BEARDS[look.beardStyle]) {
    const [kind, list] = RACE_BEARDS[look.beardStyle];
    const g = from(list);
    if (g) hair[kind] = { groom: g, ...colour };
  }
  const smooth = set.skinLibrary.filter((t) => t.wrinkles === undefined || t.wrinkles < 0.35);
  const face = set.attractiveFace(r, look.body["Masculine/Feminine"]);
  if (asym) {
    const lr = set.randomFace(1, r, 0, 0.25);
    for (const f of set.faceSliders) if (f.kind === "asym") face[f.name] = lr[f.name];
  }
  return {
    face,
    body: look.body,
    hair,
    eyes: { iris: pick(set.eyeLibrary)?.id, colour: look.eyes.colour, glow: look.eyes.glow, pupil: look.eyes.pupil },
    skin: smooth.length ? { texture: pick(smooth)!.id, ...look.skin } : undefined,
    race: metaHumanRace(people, look.woman),
    parts: look.parts,
    leafColour: look.hair,
  };
}

/**
 * A random character that looks well: a face close to the average of MetaHuman's own (MetaHumanSet.attractiveFace),
 * clearly a man or a woman, fit, well-proportioned (legs a little long), smooth skin, natural hair colour. Players
 * who want a plain, odd or old character have the sliders.
 */
function randomSpec(set: MetaHumanSet, asym = false, people?: RaceSettings): Spec {
  if (people && (people.race !== "human" || people.race2)) return randomRaceSpec(set, people, asym);
  const r = Math.random;
  const pick = <T>(a: T[]): T | undefined => a[Math.floor(r() * a.length)];
  const masc = (r() < 0.5 ? -1 : 1) * (0.6 + r() * 1.0); // Masculine/Feminine: negative = masculine
  const height = 173 - masc * 5 + (r() + r() - 1) * 12;
  // a few controls only: each one brings the proportions that come with it, so setting many at once overshoots
  const body: Record<string, number> = {
    "Masculine/Feminine": masc,
    Height: height,
    // leg length: MetaHuman's presets have rather short legs (inseam 0.40..0.46 of height); slightly long legs look well
    Inseam: height * (0.465 + r() * 0.03),
    Fat: -0.8 + r() * 1.1,
    Muscularity: masc < 0 ? 0.2 + r() * 1.0 : -0.3 + r() * 0.9,
  };
  // skin tone and hair melanin go together loosely (dark skin rarely has light hair); smooth, young skin
  const tone = r();
  const smooth = set.skinLibrary.filter((t) => t.wrinkles === undefined || t.wrinkles < 0.35);
  const skin = smooth.length ? { texture: pick(smooth)!.id, tone, undertone: r() } : undefined;
  const melanin = Math.min(0.97, Math.max(0.15 + r() * 0.85, 0.3 + tone * 0.65));
  const colour = { melanin, redness: r() * r() * (1 - melanin) * 0.9, white: 0, roughness: 0.4 };
  // grooms that flatter (no mohawks, thinning hair or scraggly beards); the rest stay in the menus
  const groom = (kind: MetaHumanHairKind, list: string[]) => {
    const all = set.hairLibrary.filter((g) => g.kind === kind).map((g) => g.groom);
    const nice = all.filter((g) => list.includes(g));
    return pick(nice.length ? nice : all);
  };
  const woman = masc > 0;
  const hair: MetaHumanSpec["hair"] = {};
  const scalp = r() < (woman ? 1 : 0.95) ? groom("hair", woman ? FLATTERING.hairWomen : FLATTERING.hairMen) : undefined;
  if (scalp) hair.hair = { groom: scalp, ...colour };
  const brows = groom("eyebrows", woman ? FLATTERING.browsWomen : FLATTERING.browsMen);
  if (brows) hair.eyebrows = { groom: brows, ...colour };
  if (!woman && r() < 0.35) {
    const b = groom("beard", FLATTERING.beards);
    if (b) hair.beard = { groom: b, ...colour };
  } else if (!woman && r() < 0.1) {
    const m = groom("mustache", FLATTERING.mustaches);
    if (m) hair.mustache = { groom: m, ...colour };
  }
  const face = set.attractiveFace(r, masc);
  if (asym) {
    const lr = set.randomFace(1, r, 0, 0.25);
    for (const f of set.faceSliders) if (f.kind === "asym") face[f.name] = lr[f.name];
  }
  const recolour = r() < 0.4 ? pick(["#4a77a8", "#6c8a4e", "#7b8b93", "#8a6d3b", "#3f6f86"]) : null;
  return { face, body, hair, eyes: { iris: pick(set.eyeLibrary)?.id, colour: recolour ?? null }, skin };
}

type WebGPURendererLike = { getDrawingBufferSize(v: THREE.Vector2): THREE.Vector2; setOutputRenderTarget(rt: THREE.RenderTarget): void; readRenderTargetPixelsAsync(rt: THREE.RenderTarget, x: number, y: number, w: number, h: number): Promise<ArrayBufferView> };

/**
 * Test aid (`&offscreen`, WebGPU only): the picture goes into a render target and `window.grabFrame()` returns it as a
 * PNG data URL. Headless Chrome on a software GPU loses the WebGPU device on the first canvas present.
 */
function offscreen(renderer: WebGPURendererLike): void {
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const rt = new THREE.RenderTarget(size.x, size.y);
  (renderer as unknown as { _samples: number })._samples = 0; // a multisampled output never read back on the software GPU
  renderer.setOutputRenderTarget(rt);
  // A frame every 3 s: the software GPU takes seconds per frame, and frames queued faster than that are all drawn
  // before a read-back gets its turn.
  const r = renderer as unknown as { render: (...a: unknown[]) => unknown };
  const draw = r.render.bind(renderer);
  let last = -Infinity;
  r.render = (...a: unknown[]) => {
    if (performance.now() - last < 3000) return;
    last = performance.now();
    return draw(...a);
  };
  let lost = "";
  (renderer as unknown as { backend: { device?: { lost: Promise<{ message: string }> } } }).backend.device?.lost.then((e) => (lost = e.message || "lost"));
  (window as unknown as { gpuInfo: () => unknown }).gpuInfo = () => ({ ...(renderer as unknown as { info: { render: object } }).info.render, lost, backend: (renderer as unknown as { backend: { isWebGPUBackend?: boolean } }).backend.isWebGPUBackend });
  (window as unknown as { grabFrame: () => Promise<string> }).grabFrame = async () => {
    // stop drawing first: on the software GPU the read-back never got a turn while frames kept coming
    (renderer as unknown as { setAnimationLoop(cb: null): void }).setAnimationLoop(null);
    await new Promise((r) => setTimeout(r, 2000));
    const w = rt.width, h = rt.height;
    const raw = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, w, h);
    const c = document.createElement("canvas");
    (c.width = w), (c.height = h);
    const ctx = c.getContext("2d")!;
    const img = ctx.createImageData(w, h);
    // Half floats (the renderer's output target) or bytes; WebGPU pads each row to 256 bytes.
    const half = raw instanceof Uint16Array, f32 = raw instanceof Float32Array;
    const n = (raw as unknown as ArrayLike<number>).length, stride = n >= w * h * 4 + 1 && h > 1 ? Math.round((n - w * 4) / (h - 1)) : w * 4; // the last row is not padded
    const val = (i: number) => {
      const x = (raw as unknown as ArrayLike<number>)[i];
      return half ? THREE.DataUtils.fromHalfFloat(x) : f32 ? x : x / 255;
    };
    const lin = half || f32; // linear values: to sRGB for the picture
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        for (let k = 0; k < 3; k++) {
          let v = Math.min(1, Math.max(0, val(y * stride + x * 4 + k)));
          if (lin) v = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
          img.data[(y * w + x) * 4 + k] = Math.round(v * 255);
        }
    for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
    (window as unknown as { grabInfo: unknown }).grabInfo = { type: raw.constructor.name, n, w, h };
    ctx.putImageData(img, 0, 0);
    return c.toDataURL("image/png");
  };
}
