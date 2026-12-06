// MetaHumans: Epic's MetaHuman Creator characters as an alternative to the generated humans, reshaped by
// MetaHuman Creator's body controls and animated with the Actors clips. The characters are Epic MetaHuman
// content, kept in the private PrivateAssets repo (metahuman/) and never part of this site: open this page
// with ?base=<url of a served PrivateAssets metahuman/ folder> (e.g. `npx http-server <PrivateAssets>/metahuman --cors -p 8090`).
import { ActorRuntime } from "@actors/core";
import { CharacterStage } from "@actors/generator";
import { MetaHuman, MetaHumanSet } from "@actors/three";

const params = new URLSearchParams(location.search);
const base = params.get("base");
const panel = document.getElementById("panel")!;
const view = document.getElementById("view")!;
const PACK = `${import.meta.env.BASE_URL}packs/human/manifest.json`;

panel.className = "dog-panel mh-panel";
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

if (!base) {
  panel.innerHTML = `<h1>MetaHumans</h1>
    <p class="note">Epic's MetaHuman Creator characters (the 20 presets of UE 5.8) with MetaHuman Creator's body controls, animated with the Actors clips.
    The characters are Epic MetaHuman content and live in the private PrivateAssets repo (<code>metahuman/</code>), never on this site.</p>
    <p class="note">To preview: serve PrivateAssets' <code>metahuman/</code> folder (e.g. <code>npx http-server metahuman --cors -p 8090</code>)
    and open this page with <code>?base=http://localhost:8090/</code>.</p>`;
} else void start(base);

async function start(baseUrl: string): Promise<void> {
  const stage = new CharacterStage(view);
  const [set, runtime] = await Promise.all([MetaHumanSet.load(baseUrl), ActorRuntime.shared(PACK).catch(() => undefined)]);
  const clips = (runtime?.clipDefs ?? []).map((c) => c.name);
  let id = params.get("character") && set.characters.includes(params.get("character")!) ? params.get("character")! : set.characters[0];
  let clipName = params.get("clip") ?? (clips.includes("idle") ? "idle" : clips[0]);
  let current: MetaHuman | undefined;
  let remove: (() => void) | undefined;
  let ticket = 0;
  let outfit = params.get("outfit") !== "0";

  async function show(): Promise<void> {
    const t = ++ticket;
    status("loading " + id + "...");
    const mh = await MetaHuman.load(set, id);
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
    (window as unknown as { metahuman: unknown }).metahuman = { mh, set, stage };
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
      <p class="note">MetaHuman Creator presets (Epic MetaHuman content, private PrivateAssets repo). Body controls as in MetaHuman Creator: each slider also brings the proportions that statistically come with it.</p>
      <p class="note" data-status></p>
      <h2>Character</h2>
      <select data-character>${set.characters.map((c) => `<option ${c === id ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
      <h2>Motion</h2>
      <select data-clip><option value="">(rest pose)</option>${clips.map((c) => `<option ${c === clipName ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
      ${mh?.hasOutfit ? `<label class="mh-check"><input type="checkbox" data-outfit ${outfit ? "checked" : ""}> Outfit (MetaHuman Creator's default garment)</label>` : ""}
      <h2>Body <button data-reset style="float:right;font-size:11px;padding:1px 7px">reset</button></h2>
      ${(mh?.controls ?? [])
        .map((c) => {
          const step = c.max - c.min > 10 ? 0.5 : 0.05;
          return `<label title="${esc(c.name)}: ${c.min} … ${c.max} (this character: ${c.own})"><span>${esc(c.name)}</span>
            <input type="range" min="${c.min}" max="${c.max}" step="${step}" value="${c.value}" data-control="${esc(c.name)}"><span>${c.value.toFixed(step < 0.1 ? 2 : 1)}</span></label>`;
        })
        .join("")}`;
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

  render();
  await show();
}
