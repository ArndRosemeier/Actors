// Stand-in weapons for trying grips before the real models exist: plain shapes at real sizes, each with
// its grip marks (see docs/using-actors.md, "Weapons in the hand"). The weapon's own space: the main grip
// at the origin, +Y along the handle toward the business end, +Z the leading edge.
import * as THREE from "three";
import type { GripMark } from "@actors/core";
import type { HoldOptions } from "@actors/three";

export interface StandIn {
  object: THREE.Object3D;
  mark: GripMark;
  options: HoldOptions;
}

const steel = new THREE.MeshStandardMaterial({ color: new THREE.Color("#b8bcc4"), metalness: 0.9, roughness: 0.3 });
const leather = new THREE.MeshStandardMaterial({ color: new THREE.Color("#4a2e1c"), roughness: 0.8 });
const wood = new THREE.MeshStandardMaterial({ color: new THREE.Color("#6b4a2b"), roughness: 0.7 });
const brass = new THREE.MeshStandardMaterial({ color: new THREE.Color("#b08a3c"), metalness: 0.8, roughness: 0.4 });

function part(geo: THREE.BufferGeometry, mat: THREE.Material, y: number, z = 0): THREE.Mesh {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(0, y, z);
  m.castShadow = true;
  return m;
}
const handle = (length: number, thickness: number, from: number, mat = leather) =>
  part(new THREE.CylinderGeometry(thickness / 2, thickness / 2, length, 16), mat, from + length / 2);
const mark = (y: number, thickness: number): GripMark => ({ point: [0, y, 0], axis: [0, 1, 0], edge: [0, 0, 1], thickness });

/** A blade: flat faces toward ±X, edges toward ±Z, tapering to a point at the top. */
function blade(length: number, width: number, thickness: number, from: number): THREE.Mesh {
  const s = new THREE.Shape();
  s.moveTo(-width / 2, 0);
  s.lineTo(width / 2, 0);
  s.lineTo(width * 0.4, length * 0.85);
  s.lineTo(0, length);
  s.lineTo(-width * 0.4, length * 0.85);
  s.closePath();
  const geo = new THREE.ExtrudeGeometry(s, { depth: thickness, bevelEnabled: true, bevelThickness: thickness / 2, bevelSize: thickness * 0.4, bevelSegments: 1 });
  geo.translate(0, 0, -thickness / 2);
  geo.rotateY(Math.PI / 2); // width along Z (the edges), thickness along X
  const m = new THREE.Mesh(geo, steel);
  m.position.y = from;
  m.castShadow = true;
  return m;
}

function sword(gripLength: number, thickness: number, bladeLength: number, bladeWidth: number, guard: number): THREE.Group {
  const g = new THREE.Group();
  const half = gripLength / 2;
  g.add(handle(gripLength, thickness, -half));
  g.add(part(new THREE.BoxGeometry(0.025, 0.022, guard), steel, half + 0.011)); // cross-guard along the edges
  g.add(part(new THREE.SphereGeometry(thickness * 0.85, 12, 8), steel, -half - thickness * 0.6)); // pommel
  g.add(blade(bladeLength, bladeWidth, 0.006, half + 0.022));
  return g;
}

/** Wrist tilts (HoldOptions.tilt) measured with scripts/grip-style.mjs on the Mixamo clips of each style. */
export const STAND_INS: Record<string, () => StandIn> = {
  /** Arming sword: 10 cm grip, 3.2 cm thick, 75 cm blade. */
  sword: () => ({ object: sword(0.1, 0.032, 0.75, 0.045, 0.2), mark: mark(0, 0.032), options: { tilt: 20 } }),
  /** Dagger: 9.5 cm grip, 2.8 cm thick, 25 cm blade. */
  dagger: () => ({ object: sword(0.095, 0.028, 0.25, 0.035, 0.09), mark: mark(0, 0.028), options: { tilt: 20 } }),
  /** Great sword: 24 cm grip, the right hand at the guard and the left at the pommel. */
  greatsword: () => {
    const g = new THREE.Group();
    g.add(handle(0.26, 0.034, -0.2));
    g.add(part(new THREE.BoxGeometry(0.03, 0.025, 0.3), steel, 0.072));
    g.add(part(new THREE.SphereGeometry(0.03, 12, 8), steel, -0.22));
    g.add(blade(1.15, 0.055, 0.007, 0.085));
    return { object: g, mark: mark(0, 0.034), options: { second: mark(-0.11, 0.034), tilt: 20 } };
  },
  /** Axe: 60 cm haft, 3.4 cm thick, a head at the top. */
  axe: () => {
    const g = new THREE.Group();
    g.add(handle(0.62, 0.034, -0.1, wood));
    const head = part(new THREE.BoxGeometry(0.012, 0.12, 0.16), steel, 0.45, 0.07);
    g.add(head);
    return { object: g, mark: mark(0, 0.034), options: { tilt: 25 } };
  },
  /** Quarterstaff: 1.8 m, 3.2 cm thick; the hands 45 cm apart. */
  staff: () => {
    const g = new THREE.Group();
    g.add(handle(1.8, 0.032, -0.95, wood));
    g.add(part(new THREE.SphereGeometry(0.035, 12, 8), brass, 0.87));
    return { object: g, mark: mark(0, 0.032), options: { second: mark(-0.45, 0.032), tilt: 20 } };
  },
  /** The dagger in the left hand (dual wield). */
  daggerl: () => ({ ...STAND_INS.dagger(), options: { hand: "l", tilt: 20 } }),
  /** The staff in one hand (the magic pack's clips carry it one-handed). */
  staff1: () => ({ ...STAND_INS.staff(), options: {} }),
  /** Round shield, 60 cm, held in the left hand by a grip across its centre; +Z (the face) outward. */
  shield: () => {
    const g = new THREE.Group();
    const board = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.02, 40), wood);
    board.rotation.x = Math.PI / 2;
    board.position.z = 0.035;
    board.castShadow = true;
    g.add(board);
    const boss = new THREE.Mesh(new THREE.SphereGeometry(0.06, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2), steel);
    boss.rotation.x = Math.PI / 2;
    boss.position.z = 0.045;
    g.add(boss);
    g.add(handle(0.11, 0.03, -0.055, leather));
    return { object: g, mark: mark(0, 0.03), options: { hand: "l" } };
  },
};

/** An arrow for a bow's string: 75 cm, its nock at the origin and the head along +Y. */
export function arrow(): THREE.Object3D {
  const g = new THREE.Group();
  g.add(part(new THREE.CylinderGeometry(0.004, 0.004, 0.72, 6), wood, 0.36));
  g.add(part(new THREE.ConeGeometry(0.009, 0.05, 8), steel, 0.745));
  for (let i = 0; i < 3; i++) {
    const fletch = part(new THREE.BoxGeometry(0.001, 0.1, 0.014), leather, 0.08);
    fletch.rotation.y = (i * Math.PI * 2) / 3;
    fletch.position.set(Math.sin(fletch.rotation.y) * 0.008, 0.08, Math.cos(fletch.rotation.y) * 0.008);
    g.add(fletch);
  }
  return g;
}
