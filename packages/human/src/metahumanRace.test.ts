import { describe, expect, it } from "vitest";
import { RACES, RACE_IDS } from "./races";
import { METAHUMAN_MAIN_JOINTS, metaHumanRace, randomMetaHumanRaceLook } from "./metahumanRace";

describe("races on a MetaHuman", () => {
  it("gives every race a shape within its world-bible height", () => {
    for (const id of RACE_IDS) {
      const lo = metaHumanRace({ race: id, size: 0 }), hi = metaHumanRace({ race: id, size: 1 });
      expect(lo.height).toBeCloseTo(RACES[id].heightM[0], 5);
      expect(hi.height).toBeCloseTo(RACES[id].heightM[1], 5);
      expect(metaHumanRace({ race: id, size: 1 }, true).height).toBeLessThan(hi.height);
      for (const n of Object.keys(lo.bones)) expect(METAHUMAN_MAIN_JOINTS).toContain(n);
      // adults only: no race's head grows past the cap that keeps small peoples from reading as children
      expect(lo.bones.head?.len ?? 1).toBeLessThanOrEqual(1.1);
    }
    expect(metaHumanRace({ race: "elf" }).ear!.amount).toBeGreaterThan(0.03);
    expect(metaHumanRace({ race: "human" }).ear).toBeUndefined();
    expect(metaHumanRace({ race: "goblin" }).regions.nose.scale![2]).toBeGreaterThan(1.5);
  });
  it("blends a crossblood halfway", () => {
    const half = metaHumanRace({ race: "human", race2: "dwarf", mix: 0.5 });
    expect(half.bones.thigh_l.len).toBeCloseTo(0.9, 5);
    expect(half.name).toBe("Human-Dwarf");
  });
  it("draws looks from the race's own palettes, repeatably", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const orc = randomMetaHumanRaceLook({ race: "orc" }, rnd, false);
    expect(orc.skin.tint).toMatch(/^#/); // green, not a human tone
    const human = randomMetaHumanRaceLook({ race: "dwarf" }, rnd, false);
    expect(human.skin.tint).toBeNull();
    seed = 7;
    expect(randomMetaHumanRaceLook({ race: "orc" }, rnd, false)).toEqual(orc);
  });
  it("gives each people its skin pattern", () => {
    let seed = 11;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const drake = randomMetaHumanRaceLook({ race: "drakeborn" }, rnd);
    expect(drake.skin.pattern?.kind).toBe("scales"); // the only pattern drakeborn have
    expect(drake.skin.pattern?.colour).toMatch(/^#[0-9a-f]{6}$/);
    const umbrals = Array.from({ length: 20 }, () => randomMetaHumanRaceLook({ race: "umbral" }, rnd).skin.pattern);
    const veins = umbrals.filter((p) => p?.kind === "veins");
    expect(veins.length).toBeGreaterThan(5);
    expect(veins.every((p) => p!.glow > 0.5)).toBe(true); // veins shine
  });
});
