// Shared by the MetaHuman wardrobe scripts (mh-penetration.mjs, mh-wardrobe.mjs): window.__mhMake(race, kind, seed)
// makes a MetaHuman of a people and build on metahuman.html, replacing the page's own (no hair, no outfit), and
// window.__layers / window.__human are the Actors modules the scripts need.
const root = new URL("../../../", import.meta.url).pathname.replace(/\/$/, "");

/** kind: f (woman), m (man), F / M (heavy). A people other than human also gets its skin and parts (horns, tails). */
export async function installMake(page) {
  await page.evaluate(async (root) => {
    window.__human = await import(`/@fs${root}/packages/human/src/index.ts`);
    window.__layers = await import(`/@fs${root}/packages/three/src/layers.ts`);
    window.__mhMake = async (race, kind, seed) => {
      const { mh: old, set, stage } = window.metahuman;
      let s = seed >>> 0;
      const r = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
      const woman = kind.toLowerCase() === "f";
      const heavy = kind === "F" || kind === "M";
      const masc = woman ? 1.0 : -1.1;
      const height = woman ? 167 : 181;
      const body = { "Masculine/Feminine": masc, Height: height, Inseam: height * 0.475, Fat: heavy ? 0.9 : -0.3, Muscularity: woman ? 0.1 : 0.7 };
      const people = { race, race2: null, mix: 0.5, size: 0.5 };
      const other = race !== "human";
      const look = other ? window.__human.randomMetaHumanRaceLook(people, r, woman) : undefined;
      const spec = {
        face: set.attractiveFace(r, masc),
        body,
        race: other ? window.__human.metaHumanRace(people, woman) : undefined,
        skin: look && set.skinLibrary.length ? { texture: set.skinLibrary[0].id, ...look.skin } : undefined,
        outfit: false,
      };
      const mh = await old.constructor.create(set, spec);
      if (look?.parts) mh.setParts((b) => window.__human.buildParts(b, look.parts));
      old.object.visible = false;
      window.__mhRemove?.();
      if (window.metahuman.made) window.metahuman.made.dispose();
      window.__mhRemove = stage.add({ object: mh.object, update: (dt) => mh.update(dt) });
      mh.setOutfit(false);
      window.metahuman.mh = mh;
      window.metahuman.made = mh;
      return mh.body["Height"];
    };
  }, root);
}
