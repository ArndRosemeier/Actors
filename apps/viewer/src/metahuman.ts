// MetaHumans: Epic's MetaHuman Creator characters as an alternative to the generated humans, reshaped by
// MetaHuman Creator's body controls and animated with the Actors clips. The characters are Epic MetaHuman
// content from the PrivateAssets repo (metahuman/), never in this repo's git history. The Pages build unpacks them
// into metahuman/ next to this page (apps/viewer/metahuman-data.txt); locally, open this page with
// ?base=<url of a served PrivateAssets metahuman/ folder> (e.g. `npx http-server <PrivateAssets>/metahuman --cors -p 8090`).
import { ActorRuntime } from "@actors/core";
import { CharacterStage } from "@actors/generator";
import { MetaHuman, MetaHumanSet, type MetaHumanHair, type MetaHumanHairKind, type MetaHumanSpec } from "@actors/three";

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
  const stage = new CharacterStage(view);
  const [set, runtime] = await Promise.all([MetaHumanSet.load(baseUrl), ActorRuntime.shared(PACK).catch(() => undefined)]);
  // body sliders span where people are (the characters' range, padded), not the controls' far extremes
  const ranges = await set.bodyRanges();
  const clips = (runtime?.clipDefs ?? []).map((c) => c.name);
  // "Create": a character from parameters (MetaHuman Creator's face model, body controls, hair library, eyes)
  const CREATE = "(create)";
  const canCreate = set.characters.includes("Neutral") && set.faceSliders.length > 0;
  const choices = [...(canCreate ? [CREATE] : []), ...set.characters.filter((c) => c !== "Neutral")];
  let id = params.get("character") && choices.includes(params.get("character")!) ? params.get("character")! : choices[0];
  let spec: MetaHumanSpec = randomSpec(set);
  let clipName = params.get("clip") ?? (clips.includes("idle") ? "idle" : clips[0]);
  let current: MetaHuman | undefined;
  let remove: (() => void) | undefined;
  let ticket = 0;
  let outfit = params.get("outfit") !== "0";
  // symmetric by default: the left/right sliders show (and random characters use them) only when this is on
  let asymmetry = false;

  async function show(): Promise<void> {
    const t = ++ticket;
    status("loading " + id + "...");
    const mh = id === CREATE ? await MetaHuman.create(set, { ...spec, outfit }) : await MetaHuman.load(set, id);
    if (t !== ticket) return mh.dispose();
    remove?.();
    current?.dispose();
    current = mh;
    mh.setOutfit(outfit);
    remove = stage.add({ object: mh.object, update: (dt) => mh.update(dt) });
    await play();
    stage.view([1.3, 1.35, 3.6], [0, 0.92, 0]);
    render();
    status("");
    (window as unknown as { metahuman: unknown }).metahuman = { mh, set, stage, runtime };
  }

  async function play(): Promise<void> {
    if (!current) return;
    if (!runtime || !clipName) return current.stop();
    current.play(await runtime.loadClip(clipName));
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
      ${id === CREATE ? `<div class="mh-row"><button data-random>Random character</button> <button data-save title="Download this character's parameters as JSON">Save</button> <button data-load title="Load a saved character (.json)">Load</button><input type="file" accept=".json,application/json" data-load-file hidden></div>` : ""}
      <h2>Motion</h2>
      <select data-clip><option value="">(rest pose)</option>${clips.map((c) => `<option ${c === clipName ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
      ${wardrobeSection(mh)}
      ${mh?.hasOutfit ? `<label class="mh-check"><input type="checkbox" data-outfit ${outfit ? "checked" : ""}> Outfit (MetaHuman Creator's default garment)</label>` : ""}
      ${faceSection(mh)}
      ${id === CREATE ? lookSection(mh) : ""}
      <h2>Body <button data-reset style="float:right;font-size:11px;padding:1px 7px">reset</button></h2>
      ${(mh?.controls ?? []).filter((c) => MAIN_BODY.includes(c.name)).map(bodySlider).join("")}
      <details data-group="measurements" ${panel.querySelector("details[data-group=measurements][open]") ? "open" : ""}><summary>Measurements</summary>
      <p class="note">MetaHuman Creator's measurements. Each one also brings the proportions that usually come with it, so the other numbers here don't follow: change one or two, not all.</p>
      ${(mh?.controls ?? []).filter((c) => !MAIN_BODY.includes(c.name)).map(bodySlider).join("")}
      </details>`;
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
      const blob = new Blob([JSON.stringify({ metahuman: 1, ...mh.spec, wear: mh.garments }, null, 1)], { type: "application/json" });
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
          const { metahuman: _v, wear, ...saved } = JSON.parse(await file.text()) as MetaHumanSpec & { metahuman?: number; wear?: string[] };
          spec = saved;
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
        const face = set.randomFace(1, Math.random, mh.body["Masculine/Feminine"] ?? 0, asymmetry ? 0.25 : 0);
        mh.setFace(Object.fromEntries(set.faceSliders.filter((f) => f.group === group).map((f) => [f.name, face[f.name]])));
        render();
      }),
    );
    panel.querySelector<HTMLButtonElement>("[data-random]")?.addEventListener("click", () => {
      spec = randomSpec(set, asymmetry);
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
    if (wardrobe && runtime)
      wardrobe.onchange = () => {
        const names = [...wardrobe.selectedOptions].map((o) => o.value);
        if (names.length && outfit) {
          outfit = false;
          mh?.setOutfit(false);
          const box = panel.querySelector<HTMLInputElement>("[data-outfit]");
          if (box) box.checked = false;
        }
        status("dressing...");
        void mh?.wear(runtime, names).then(() => status(""));
      };
    const skinSel = panel.querySelector<HTMLSelectElement>("[data-skin]");
    if (skinSel) skinSel.onchange = () => void mh?.setSkin({ texture: skinSel.value });
    for (const el of panel.querySelectorAll<HTMLInputElement>("[data-skin-tone]"))
      el.oninput = () => void mh?.setSkin({ [el.dataset.skinTone as "tone" | "undertone"]: Number(el.value) });
    const iris = panel.querySelector<HTMLSelectElement>("[data-iris]");
    if (iris) iris.onchange = () => void mh?.setEyes({ iris: iris.value });
    const irisColour = panel.querySelector<HTMLInputElement>("[data-iris-colour]");
    const irisOn = panel.querySelector<HTMLInputElement>("[data-iris-on]");
    if (irisColour && irisOn) irisColour.oninput = irisOn.onchange = () => void mh?.setEyes({ colour: irisOn.checked ? irisColour.value : null });
    panel.querySelector<HTMLButtonElement>("[data-face-random]")?.addEventListener("click", () => {
      if (!mh) return;
      mh.setFace(set.randomFace(1, Math.random, mh.body["Masculine/Feminine"] ?? 0, asymmetry ? 0.25 : 0));
      render();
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

  /** One body control slider over where people are (MetaHumanSet.bodyRanges; the main four symmetric). */
  function bodySlider(c: MetaHuman["controls"][number]): string {
    const r = MAIN_RANGE[c.name] ?? ranges[c.name] ?? c;
    const min = Math.min(r.min, c.value), max = Math.max(r.max, c.value);
    const step = c.max - c.min > 10 ? 0.5 : 0.05;
    const label = c.name === "Inseam" ? "Leg length" : c.name;
    return `<label title="${esc(c.name)}: ${min.toFixed(1)} … ${max.toFixed(1)} (MetaHuman allows ${c.min} … ${c.max}; this character: ${c.own})"><span>${esc(label)}</span>
      <input type="range" min="${min}" max="${max}" step="${step}" value="${c.value}" data-control="${esc(c.name)}"><span>${c.value.toFixed(step < 0.1 ? 2 : 1)}</span></label>`;
  }

  /** The Actors human pack's garments, fitted onto the MetaHuman (ctrl-click for several). */
  function wardrobeSection(mh: MetaHuman | undefined): string {
    if (!mh || !runtime) return "";
    const garments = runtime.manifest.meshes.filter((m) => m.role === "garment").map((m) => m.name).sort();
    const worn = new Set(mh.garments);
    return `<h2>Actors wardrobe</h2><select multiple size="7" data-wardrobe style="width:100%">${garments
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
      .join("");
    const eyes = set.eyeLibrary.length
      ? `<h2>Eyes</h2><label><span>Iris</span><select data-iris>${set.eyeLibrary
          .map((e) => `<option ${e.id === mh.eyes.iris ? "selected" : ""} value="${esc(e.id)}" style="background:${e.swatch}">${esc(e.id)}</option>`)
          .join("")}</select><span></span></label>
         <label class="mh-check"><input type="checkbox" data-iris-on ${mh.eyes.colour ? "checked" : ""}> Recolour <input type="color" data-iris-colour value="${mh.eyes.colour ?? "#4a77a8"}"></label>`
      : "";
    const sk = mh.skin ?? { texture: "000", tone: 0.5, undertone: 0.5 };
    const skin = set.skinLibrary.length
      ? `<h2>Skin</h2><label><span>Texture</span><select data-skin>${set.skinLibrary
          .map((k) => `<option ${k.id === sk.texture ? "selected" : ""} value="${esc(k.id)}" style="background:${k.swatch}">${esc(k.id)}</option>`)
          .join("")}</select><span></span></label>
         <label><span>Tone</span><input type="range" min="0" max="1" step="0.01" value="${sk.tone}" data-skin-tone="tone"><span></span></label>
         <label><span>Undertone</span><input type="range" min="0" max="1" step="0.01" value="${sk.undertone}" data-skin-tone="undertone"><span></span></label>`
      : "";
    return `${skin}<h2>Hair</h2>${grooms}${colour}${eyes}`;
  }

  /** Face sliders by region (folded), symmetric; values in standard deviations of MetaHuman's own faces. */
  function faceSection(mh: MetaHuman | undefined): string {
    if (!mh || !set.faceSliders.length) return "";
    const open = new Set([...panel.querySelectorAll<HTMLDetailsElement>("details[data-group][open]")].map((d) => d.dataset.group));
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
    return `${asymToggle}<h2>Face <span style="float:right"><button data-face-random style="font-size:11px;padding:1px 7px">random</button> <button data-face-reset style="font-size:11px;padding:1px 7px">reset</button></span></h2>${groups}`;
  }

  render();
  await show();
}

function hairColour(mh: MetaHuman): Pick<MetaHumanHair, "melanin" | "redness" | "white" | "roughness"> {
  const h = mh.hair.hair ?? mh.hair.eyebrows ?? { melanin: 0.6, redness: 0.25, white: 0, roughness: 0.4 };
  return { melanin: h.melanin, redness: h.redness, white: h.white, roughness: h.roughness };
}

/** A random character: face, a few body proportions, skin, hair from the library and its colour, eyes. */
function randomSpec(set: MetaHumanSet, asym = false): MetaHumanSpec {
  const r = Math.random;
  const pick = <T>(a: T[]): T | undefined => a[Math.floor(r() * a.length)];
  const masc = r() * 3.2 - 1.6; // Masculine/Feminine: negative = masculine
  // a few controls only: each one brings the proportions that come with it, so setting many at once overshoots
  const body: Record<string, number> = {
    "Masculine/Feminine": masc,
    Height: 168 + (r() + r() - 1) * 16 - masc * 7,
    // leg length: MetaHuman's presets have rather short legs (inseam 0.40..0.46 of height); lean longer
    Inseam: 78 + (r() + r() - 1) * 10,
    Fat: (r() + r() - 1) * 1.8,
    Muscularity: (r() + r() - 1) * 1.6,
  };
  // skin tone and hair melanin go together loosely (dark skin rarely has light hair)
  const tone = r();
  const skin = set.skinLibrary.length ? { texture: pick(set.skinLibrary)!.id, tone, undertone: r() } : undefined;
  const melanin = Math.min(0.97, Math.max(0.15 + r() * 0.85, tone * 0.9));
  const colour = { melanin, redness: r() * r() * 0.8, white: r() < 0.2 ? r() * 0.8 : 0, roughness: 0.4 };
  const groom = (kind: MetaHumanHairKind) => pick(set.hairLibrary.filter((g) => g.kind === kind))?.groom;
  const hair: MetaHumanSpec["hair"] = {};
  const scalp = r() < 0.92 ? groom("hair") : undefined;
  if (scalp) hair.hair = { groom: scalp, ...colour };
  const brows = groom("eyebrows");
  if (brows) hair.eyebrows = { groom: brows, ...colour };
  if (masc < -0.3 && r() < 0.5) {
    const b = groom("beard");
    if (b) hair.beard = { groom: b, ...colour };
  } else if (masc < -0.3 && r() < 0.3) {
    const m = groom("mustache");
    if (m) hair.mustache = { groom: m, ...colour };
  }
  const recolour = r() < 0.4 ? pick(["#4a77a8", "#6c8a4e", "#7b8b93", "#8a6d3b", "#3f6f86"]) : null;
  return { face: set.randomFace(1, r, masc, asym ? 0.25 : 0), body, hair, eyes: { iris: pick(set.eyeLibrary)?.id, colour: recolour ?? null }, skin };
}
