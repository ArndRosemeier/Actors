/**
 * Crowd figures: many people drawn from a few baked bodies.
 *
 * A full `ThreeActor` keeps its own vertex buffers for every mesh and level (several MB a person),
 * which is right for the few people near the camera and far too much for two ships' crews. A crowd
 * figure is the crowd level's merged mesh (`LodDef.merge`: body, garments and hair in one draw)
 * baked once per *kind* (a build in an outfit) in its bind pose, and drawn as instances:
 *
 * - **Builds** (`addBuild`): a body shape. Its clips are baked once into the game's pose atlas
 *   (per frame, the skinning matrix of each bone the crowd level keeps), so every man
 *   of every kind on that build animates on the GPU from the same rows, at no CPU cost a man.
 *   The bones and clips are the full character's own (`ThreeActor.toThreeClip`), so a full
 *   character and a crowd figure playing the same clip at the same time stand in the same pose.
 * - **Kinds** (`addKind`): the merged mesh of a build in an outfit, garment colours baked into its
 *   vertices, plus optional pieces each man shows or not (hats, hairstyles: `CrowdKindOptions.options`).
 *   One draw call and one shadow draw per kind, whatever the number of men.
 * - **Men** (`add`): an instance of a kind with its own place, height (the matrix's scale), skin,
 *   hair and up to three garment-group colours, the pieces it shows, its clip and phase, a
 *   cross-fade between two clips, and an opacity for handing over to a full character (dithered,
 *   so nothing is sorted). A man can also take a pose from outside (`pose`, `poseFrom`: a procedural
 *   climb, a full character's skeleton) through a few live rows of the atlas.
 *
 * They are drawn by the game's surface (`@futuremagic/stage` `Surface`: the one shader for every solid
 * thing): a kind is a `SurfaceDraw`, a man its instance (his place, his two poses and his opacity),
 * his colours and the pieces he shows a row of the surface's palette, the builds' clips and live poses
 * frames of its pose atlas, the hair cards' textures layers of its albedo array. `update` writes them
 * each frame. So people cost no shader of their own.
 */
import * as THREE from "three";
import { AT, INSTANCE_STRIDE, PALETTE_TEXELS, writePose, type Surface, type SurfaceDraw } from "@futuremagic/stage";
import { lodBoneMap, type Pose } from "@actors/core";
import type { PlayableClip, ThreeActor } from "./index";
import type { LibraryAnimal } from "./library";
import { keepJoints, librarySkin } from "./crowdLibrary";

/** Colour slot of a figure vertex (the surface's `slot`): its baked colour, the man's skin, hair, or one of his three garment-group colours. */
export const CROWD_SLOT = { baked: 0, skin: 1, hair: 2, tint: 3 } as const;
/** Most garment groups a kind recolours per man. */
export const CROWD_TINTS = 3;
/** Most optional pieces in one kind (bits of a float, exact to 24). */
export const CROWD_OPTIONS = 20;
/** The bind pose, baked with every build as a one-frame clip (what a man playing nothing stands in). */
export const CROWD_BIND = "(bind)";
/** Alpha below which a hair card's texel is cut (as the crowd level's hair). */
const HAIR_CUT = 0.35;
/** The colour of a piece's inside (its back faces), linear: dark, as the inside of a sleeve. */
const INSIDE = [0.05, 0.03, 0.03] as const;
/** The looks every figure's pieces take (white: the colour is the vertex's or the man's), by role. */
const LOOKS = { body: "crowd skin", eyes: "crowd eye", cloth: "crowd cloth" } as const;

/** One piece of a figure: a vertex range of a crowd mesh (or an extra mesh), in the bind pose of its build. */
export interface CrowdPiece {
  /** The pack mesh it came from (garment, hair, body or eyes). */
  name: string;
  role: string;
  positions: Float32Array;
  normals: Float32Array;
  uv: Float32Array;
  /** Linear RGB per vertex. */
  colors: Float32Array;
  /** 1 where the vertex shows the skin. */
  skin: Float32Array;
  /** Hem cut (cut away where the interpolated value is below 0). */
  clip: Float32Array;
  /** Pack bone indices and weights, four per vertex. */
  joints: Uint16Array;
  weights: Float32Array;
  indices: Uint32Array;
  /** Hair cards: the texture whose alpha cuts them. */
  hairMap: THREE.Texture | null;
  /** A picture the piece is coloured by, times `colors` (a library animal's coat; glTF UVs): a layer of the surface's albedo array. */
  map?: THREE.Texture | null;
  /** With `map`: its texels with an alpha below this are cut away (fur cards, feathers); 0 or none: nothing is cut. */
  alphaCut?: number;
  /** With `map`: its back faces are drawn too, their normals turned round (a card seen from both sides). */
  twoSided?: boolean;
}

/** A body shape and its clips baked into the pose atlas. */
export interface CrowdBuild {
  readonly name: string;
  /** Pack bone of each atlas bone (the crowd level's bones). */
  readonly bones: number[];
  /** Per pack bone: its atlas bone (itself or its nearest kept ancestor). */
  readonly boneOf: Int32Array;
  /** Pack skeleton: names and parents, bind-pose locals and inverse bind matrices (root space), for live poses. */
  readonly names: string[];
  readonly parents: Int32Array;
  readonly restPositions: Float32Array;
  readonly restRotations: Float32Array;
  readonly inverses: Float32Array;
  /** Lowest point of the body below the root: the figure's feet stand at the man's origin. */
  readonly ground: number;
  /** Clips by name: first atlas frame, frame count and seconds. */
  readonly clips: Map<string, { frames: Float32Array; first: number; count: number; duration: number; loop: boolean }>;
  /** A library animal's (`addLibrary`): it plays its baked clips only (`pose` refuses it). */
  readonly library?: boolean;
}

/** A baked figure: one draw per kind. */
export interface CrowdKind {
  readonly name: string;
  readonly build: CrowdBuild;
  /** Its instances on the surface, and their mesh. */
  readonly draw: SurfaceDraw;
  readonly mesh: THREE.Mesh;
  /** Optional piece names: bit `i` of a man's `show` mask is `options[i]`. */
  readonly options: string[];
  /** Hair textures the figure's cards are cut by (each a layer of the surface's albedo array). */
  readonly hairMaps: THREE.Texture[];
  /** Its first row of the figures' palette rows, and the most men of this kind. */
  readonly first: number;
  readonly max: number;
  /** Men of this kind, in row order. */
  readonly men: CrowdMan[];
  /** Bytes of its geometry. */
  readonly bytes: number;
  /** How far a man of scale 1 reaches from his origin (half-widths x and z, height y), for culling the kind. */
  readonly reach: THREE.Vector3;
}

/** What a man looks like within his kind. Colours are as `THREE.Color` takes them (hex strings are sRGB). */
export interface CrowdLook {
  skin?: THREE.ColorRepresentation;
  hair?: THREE.ColorRepresentation;
  /** Colours of the kind's garment groups (`CrowdKindOptions.tints`), in order. */
  tints?: THREE.ColorRepresentation[];
  /** Optional pieces he shows (names from the kind's `options`). */
  show?: readonly string[];
}

interface ClipState {
  name: string;
  time: number;
  speed: number;
}

/** What fades out: a clip, or the man's live pose ("live", whose slot is kept until the fade ends). */
type Fading = ClipState | "live";

/** One man of a kind (see `CrowdFigures.add`). */
export class CrowdMan {
  /** His place in the kind's mesh frame: position, turn and scale (a height 3 % above his build's is a scale of 1.03). Call `CrowdFigures.update` after changing it. */
  readonly matrix = new THREE.Matrix4();
  /** @internal Row within his kind. */
  row = 0;
  /** @internal The clip he plays (null while posed from outside). */
  clip: ClipState | null = null;
  /** @internal What fades out, and how far the fade has come (0..1) over `fadeTime`. */
  from: Fading | null = null;
  /** @internal */
  blend = 0;
  /** @internal */
  fadeTime = 0;
  /** @internal Live atlas slot, or -1. */
  live = -1;
  /** @internal Opacity now, where it goes, and its change a second. */
  opacity = 1;
  target = 1;
  rate = 0;
  /** @internal Linear colours: skin, hair, tints. */
  readonly colors = new Float32Array(3 * (2 + CROWD_TINTS));
  /** @internal */
  mask = 0;
  /** @internal */
  removed = false;

  constructor(readonly kind: CrowdKind) {}

  /** The clip he plays and how far into it (seconds), or null when posed from outside (`pose`). Start a full character there to hand him over. */
  get playing(): { clip: string; time: number } | null {
    return this.clip ? { clip: this.clip.name, time: this.clip.time } : null;
  }

  /** How much of him is drawn (0..1; see `CrowdFigures.fade`). */
  get shown(): number {
    return this.opacity;
  }
}

export interface CrowdFiguresOptions {
  /** Instance rows for all kinds together (each kind reserves `max` of them). Default 512. */
  capacity?: number;
  /** Atlas rows for poses set from outside (`pose`), one per posed man. Default 64. */
  liveSlots?: number;
  /** Clips are baked at this many frames a second; the GPU interpolates between them. Default 30. */
  fps?: number;
  /** The game's surface (`@futuremagic/stage`), which draws every kind. */
  surface: Surface;
}

export interface CrowdKindOptions {
  /** Pieces each man may show or not (hats, hairstyles; by piece name). Hidden unless a man's look shows them. */
  options?: readonly string[];
  /** Up to three groups of piece names whose colour each man sets (`CrowdLook.tints`). */
  tints?: readonly (readonly string[])[];
  /** Most men of this kind. Default 64. */
  max?: number;
  /** Casts the sun's shadow. Default true. */
  castShadow?: boolean;
  /** How far a man of scale 1 reaches from his origin: half-widths x and z, height y (culling). Default a person's (1.2, 2.2, 1.2). */
  reach?: readonly [number, number, number];
}

/** A library animal as a kind (`CrowdFigures.addLibrary`). */
export interface CrowdLibraryOptions {
  /** The clips men will play, by the name they play them by: the library clip's name (`LibraryAnimal.clipNames`, `clipFor`). */
  clips: Readonly<Record<string, string>>;
  /** Clips (by the names above) that play once and hold their last frame (a fall). */
  once?: readonly string[];
  /** Meshes left out, by their name or their material's (a horse's saddle and bridle). */
  skip?: RegExp;
  /** Most animals of this kind. Default 64. */
  max?: number;
  /** Casts the sun's shadow. Default true. */
  castShadow?: boolean;
}

const _m = new THREE.Matrix4(), _r = new THREE.Matrix4(), _q = new THREE.Quaternion(), _p = new THREE.Vector3(), _s = new THREE.Vector3(1, 1, 1), _c = new THREE.Color();
const _box = new THREE.Box3();

/** Many people drawn from a few baked figures (see the file comment). */
export class CrowdFigures {
  /** Every kind's mesh is in here; move a kind's mesh elsewhere (a ship's group) to give its men that frame. */
  readonly object = new THREE.Group();
  readonly builds = new Map<string, CrowdBuild>();
  readonly kinds = new Map<string, CrowdKind>();
  readonly surface: Surface;
  readonly fps: number;
  readonly capacity: number;
  readonly liveSlots: number;
  /** The first of the figures' `capacity` palette rows, and of their `liveSlots` atlas frames for live poses. */
  readonly paletteFirst: number;
  readonly liveFirst: number;
  /** Atlas frames the builds' clips take. */
  private bakedFrames = 0;
  private rows = 0;
  private readonly freeLive: number[] = [];
  /** Albedo layers of the library animals' pictures, by name. */
  private readonly pictures = new Map<string, number>();
  /** Pictures (hair maps, library coats) whose layers wait for their images; `alpha`: only the alpha is kept (hair). */
  private readonly hairToDraw: { layer: number; map: THREE.Texture; alpha: boolean }[] = [];

  constructor(options: CrowdFiguresOptions) {
    this.capacity = options.capacity ?? 512;
    this.liveSlots = options.liveSlots ?? 64;
    this.fps = options.fps ?? 30;
    this.surface = options.surface;
    this.object.name = "crowd figures";
    this.paletteFirst = this.surface.palette.alloc(this.capacity);
    this.liveFirst = this.surface.atlas.alloc(this.liveSlots);
    for (let i = this.liveSlots - 1; i >= 0; i--) this.freeLive.push(i);
    const looks = this.surface.looks;
    for (const name of Object.values(LOOKS)) if (!looks.has(name)) looks.add({ name, color: "#ffffff", roughness: 0.8 });
  }

  /**
   * Bakes a build from `actor` as it is shaped now: its crowd level's bones, its inverse bind
   * matrices and `clips` (by the names men will play them by), each sampled at `fps`.
   * `loop`: clips that play once and hold their last frame are listed in `once`.
   */
  addBuild(name: string, actor: ThreeActor, clips: Record<string, PlayableClip>, options: { once?: readonly string[] } = {}): CrowdBuild {
    const fitted = actor.fittedSkeleton;
    const skeleton = actor.skeleton;
    const def = actor.runtime.manifest.skeleton;
    if (!fitted || !skeleton || !def) throw new Error("addBuild: the actor has no fitted skeleton yet (apply a shape first)");
    const level = actor.lods.findIndex((l) => l.merge);
    const map = lodBoneMap(def, actor.lods[level]);
    const n = fitted.names.length;
    const bones: number[] = [];
    const boneOf = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const to = map ? map[i] : i;
      if (to === i) {
        boneOf[i] = bones.length;
        bones.push(i);
      } else boneOf[i] = boneOf[to];
    }
    const restPositions = new Float32Array(n * 3), restRotations = new Float32Array(n * 4), inverses = new Float32Array(n * 16);
    for (let i = 0; i < n; i++) {
      restPositions.set(fitted.localPositions[i], i * 3);
      restRotations.set(fitted.localRotations[i], i * 4);
      skeleton.boneInverses[i].toArray(inverses, i * 16);
    }
    const build: CrowdBuild = {
      name, bones, boneOf, names: [...fitted.names], parents: Int32Array.from(fitted.parents), restPositions, restRotations, inverses,
      ground: actor.groundOffset(), clips: new Map(),
    };
    // Sample each clip with a mixer of our own, then put the actor's bones back as they were.
    const saved = actor.bones.slice(0, n).map((b) => [b.position.clone(), b.quaternion.clone()] as const);
    const root = actor.object;
    const mixer = new THREE.AnimationMixer(root);
    const rootInverse = new THREE.Matrix4();
    const bind = new Float32Array(bones.length * 12);
    _m.identity();
    _m.elements[13] = build.ground;
    for (let b = 0; b < bones.length; b++) writeRows(_m, bind, b * 12);
    build.clips.set(CROWD_BIND, { frames: bind, first: 0, count: 1, duration: 0, loop: true });
    for (const [clipName, clip] of Object.entries(clips)) {
      const three = actor.toThreeClip(clip);
      const action = mixer.clipAction(three);
      action.play();
      const loop = !options.once?.includes(clipName);
      const count = Math.max(1, Math.round(three.duration * this.fps) + (loop ? 0 : 1));
      const frames = new Float32Array(count * bones.length * 12);
      for (let f = 0; f < count; f++) {
        action.time = Math.min(three.duration, f / this.fps);
        mixer.update(0);
        root.updateMatrixWorld(true);
        rootInverse.copy(root.matrixWorld).invert();
        bones.forEach((i, b) => {
          // Root space, feet on the man's origin: lift by the ground offset.
          _m.multiplyMatrices(rootInverse, actor.bones[i].matrixWorld).multiply(skeleton.boneInverses[i]);
          _m.elements[13] += build.ground;
          writeRows(_m, frames, (f * bones.length + b) * 12);
        });
      }
      action.stop();
      mixer.uncacheClip(three);
      build.clips.set(clipName, { frames, first: 0, count, duration: three.duration, loop });
    }
    this.intoAtlas(build);
    actor.bones.slice(0, n).forEach((b, i) => {
      b.position.copy(saved[i][0]);
      b.quaternion.copy(saved[i][1]);
    });
    root.updateMatrixWorld(true);
    this.builds.set(name, build);
    return build;
  }

  /**
   * Adds a library animal (`loadLibraryAnimal`, as loaded: in its rest pose, rootMotion "in-place" so the walks stay on
   * the spot) as a build and a kind of the same name: its meshes (but `skip`'s), coloured by their pictures, and its
   * `clips` baked at `fps`. Its heaviest bones are kept, at most the atlas's `maxBones`; a bone left out moves with the
   * nearest kept one above it. The animal's feet stand at a man's origin (in the first clip's first frame), so place a
   * man where the ground is and scale him to the animal's size; its ground speed in a walk is the library animal's
   * `speedOf(clip)` times his scale. Bones' sizes set by `setDeform` are not baked.
   */
  addLibrary(name: string, animal: LibraryAnimal, options: CrowdLibraryOptions): CrowdKind {
    const names = Object.keys(options.clips);
    if (!names.length) throw new Error(`addLibrary: ${name} has no clips to bake`);
    for (const n of names) if (!animal.clip(options.clips[n])) throw new Error(`addLibrary: ${animal.id} has no clip "${options.clips[n]}" (for ${n})`);
    const model = animal.model;
    const saved: [THREE.Object3D, THREE.Vector3, THREE.Quaternion, THREE.Vector3][] = [];
    model.traverse((o) => saved.push([o, o.position.clone(), o.quaternion.clone(), o.scale.clone()]));
    animal.object.updateMatrixWorld(true);
    const { pieces, joints } = librarySkin(animal, options.skip);
    const { kept, boneOf } = keepJoints(joints, this.surface.atlas.maxBones);
    const n = joints.length, count = kept.length;
    const parents = new Int32Array(n).fill(-1), restPositions = new Float32Array(n * 3), restRotations = new Float32Array(n * 4), inverses = new Float32Array(n * 16);
    joints.forEach((j, i) => {
      parents[i] = joints.findIndex((p) => p.bone === j.bone.parent);
      j.bone.position.toArray(restPositions, i * 3);
      j.bone.quaternion.toArray(restRotations, i * 4);
      j.post.toArray(inverses, i * 16);
    });
    // Each clip a frame at a time: the kept joints' skinning matrices in the animal's space.
    const mixer = new THREE.AnimationMixer(model);
    const sample = (out: Float32Array, at: number) => {
      model.updateMatrixWorld(true);
      kept.forEach((j, b) => {
        _m.multiplyMatrices(joints[j].pre, joints[j].bone.matrixWorld).multiply(joints[j].post);
        writeRows(_m, out, at + b * 12);
      });
    };
    const clips: CrowdBuild["clips"] = new Map();
    for (const clipName of names) {
      const clip = animal.clip(options.clips[clipName])!;
      const action = mixer.clipAction(clip);
      action.play();
      const loop = !options.once?.includes(clipName);
      const frames = Math.max(1, Math.round(clip.duration * this.fps) + (loop ? 0 : 1));
      const data = new Float32Array(frames * count * 12);
      for (let f = 0; f < frames; f++) {
        action.time = Math.min(clip.duration, f / this.fps);
        mixer.update(0);
        sample(data, f * count * 12);
      }
      action.stop();
      clips.set(clipName, { frames: data, first: 0, count: frames, duration: clip.duration, loop });
    }
    mixer.uncacheRoot(model);
    for (const [o, p, q, s] of saved) (o.position.copy(p), o.quaternion.copy(q), o.scale.copy(s));
    model.updateMatrixWorld(true);
    // The feet on the man's origin: the lowest point in the first clip's first frame; how far it reaches from there.
    const first = clips.get(names[0])!.frames;
    let low = Infinity, high = -Infinity, wide = 0;
    for (const p of pieces) {
      for (let v = 0; v < p.positions.length / 3; v++) {
        _p.set(0, 0, 0);
        for (let k = 0; k < 4; k++) {
          const w = p.weights[v * 4 + k];
          if (!w) continue;
          const o = boneOf[p.joints[v * 4 + k]] * 12, x = p.positions[v * 3], y = p.positions[v * 3 + 1], z = p.positions[v * 3 + 2];
          _p.x += w * (first[o] * x + first[o + 1] * y + first[o + 2] * z + first[o + 3]);
          _p.y += w * (first[o + 4] * x + first[o + 5] * y + first[o + 6] * z + first[o + 7]);
          _p.z += w * (first[o + 8] * x + first[o + 9] * y + first[o + 10] * z + first[o + 11]);
        }
        low = Math.min(low, _p.y);
        high = Math.max(high, _p.y);
        wide = Math.max(wide, Math.abs(_p.x), Math.abs(_p.z));
      }
    }
    const ground = -low;
    for (const c of clips.values()) for (let i = 7; i < c.frames.length; i += 12) c.frames[i] += ground;
    _m.identity();
    _m.elements[13] = ground;
    const bind = new Float32Array(count * 12);
    for (let b = 0; b < count; b++) writeRows(_m, bind, b * 12);
    clips.set(CROWD_BIND, { frames: bind, first: 0, count: 1, duration: 0, loop: true });
    const build: CrowdBuild = {
      name, bones: kept, boneOf, names: joints.map((j) => j.bone.name), parents, restPositions, restRotations, inverses, ground, clips, library: true,
    };
    this.intoAtlas(build);
    this.builds.set(name, build);
    // Room for the clips' reach beyond the first frame's (a stride, a head thrown up).
    const reach = wide * 1.25;
    return this.addKind(name, build, pieces, { max: options.max, castShadow: options.castShadow, reach: [reach, (high - low) * 1.25, reach] });
  }

  /** Puts a build's clips into the surface's pose atlas, a frame a row (their `first` frames). */
  private intoAtlas(build: CrowdBuild): void {
    const bones = build.bones.length;
    let frames = 0;
    for (const c of build.clips.values()) frames += c.count;
    let at = this.surface.atlas.alloc(frames);
    this.bakedFrames += frames;
    for (const c of build.clips.values()) {
      c.first = at;
      for (let f = 0; f < c.count; f++) this.surface.atlas.writeFrame(at + f, c.frames.subarray(f * bones * 12, (f + 1) * bones * 12));
      at += c.count;
    }
  }

  /**
   * Adds a kind: `pieces` (from `crowdPieces`, all of one build's shape) merged into one mesh.
   * Pieces named in `options` are shown per man; the body's skin, the hair and the `tints` groups
   * take each man's colours, every other piece keeps its baked colour.
   */
  addKind(name: string, build: string | CrowdBuild, pieces: readonly CrowdPiece[], options: CrowdKindOptions = {}): CrowdKind {
    const b = typeof build === "string" ? this.builds.get(build) : build;
    if (!b) throw new Error(`addKind: no build ${String(build)}`);
    const max = options.max ?? 64;
    if (this.rows + max > this.capacity) throw new Error(`addKind: ${name} needs ${max} rows, ${this.capacity - this.rows} are left (raise capacity)`);
    const optionNames = [...(options.options ?? [])].filter((o) => pieces.some((p) => p.name === o));
    if (optionNames.length > CROWD_OPTIONS) throw new Error(`addKind: at most ${CROWD_OPTIONS} options`);
    const hairMaps: THREE.Texture[] = [];
    const surfacePieces = pieces.map((p) => {
      const count = p.positions.length / 3;
      const group = (options.tints ?? []).findIndex((g) => g.includes(p.name));
      const option = optionNames.indexOf(p.name);
      if (p.hairMap && !hairMaps.includes(p.hairMap)) hairMaps.push(p.hairMap);
      const slot = new Float32Array(count), part = new Float32Array(count).fill(option + 1), joints = new Float32Array(count * 4);
      for (let i = 0; i < count; i++) {
        slot[i] = p.skin[i] > 0.5 ? CROWD_SLOT.skin : p.role === "hair" ? CROWD_SLOT.hair : group >= 0 && group < CROWD_TINTS ? CROWD_SLOT.tint + group : CROWD_SLOT.baked;
        for (let k = 0; k < 4; k++) {
          const j = p.joints[i * 4 + k];
          // Bones the pack skeleton does not have (eye bones, add-on chains) follow the head.
          joints[i * 4 + k] = j < b.boneOf.length ? b.boneOf[j] : b.boneOf[Math.max(0, b.names.indexOf("head"))];
        }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(p.positions, 3));
      g.setAttribute("normal", new THREE.BufferAttribute(p.normals, 3));
      g.setAttribute("uv", new THREE.BufferAttribute(p.uv, 2));
      g.setAttribute("color", new THREE.BufferAttribute(p.colors, 3));
      g.setAttribute("keep", new THREE.BufferAttribute(p.clip, 1));
      g.setAttribute("slot", new THREE.BufferAttribute(slot, 1));
      g.setAttribute("part", new THREE.BufferAttribute(part, 1));
      g.setAttribute("skinIndex", new THREE.BufferAttribute(joints, 4));
      g.setAttribute("skinWeight", new THREE.BufferAttribute(p.weights, 4));
      g.setIndex(new THREE.BufferAttribute(p.indices, 1));
      // Hair cards are in twice already, once turned round; everything else shows its dark inside from behind.
      if (p.hairMap) return { geometry: g, look: this.hairLook(p.hairMap) };
      // A pictured piece (a library animal's coat): a closed skin, or a card drawn from both sides.
      if (p.map) return { geometry: g, look: this.pictureLook(p.map, p.alphaCut ?? 0), ...(p.twoSided ? { twoSided: true as const } : {}) };
      return { geometry: g, look: this.surface.looks.id(p.role === "body" ? LOOKS.body : p.role === "eyes" ? LOOKS.eyes : LOOKS.cloth), twoSided: { inside: INSIDE } };
    });
    const draw = this.surface.draw(surfacePieces, max);
    const mesh = draw.mesh;
    mesh.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 0);
    mesh.geometry.boundingBox = new THREE.Box3();
    mesh.frustumCulled = true;
    mesh.name = `crowd figure ${name}`;
    mesh.castShadow = options.castShadow ?? true;
    mesh.receiveShadow = true;
    mesh.visible = false;
    const bytes = new Set(Object.values(mesh.geometry.attributes).map((a) => (a as THREE.InterleavedBufferAttribute).data)).values().next().value!.array.byteLength;
    const reach = new THREE.Vector3(...(options.reach ?? [1.2, 2.2, 1.2]));
    const kind: CrowdKind = { name, build: b, draw, mesh, options: optionNames, hairMaps, first: this.rows, max, men: [], bytes, reach };
    this.rows += max;
    this.kinds.set(name, kind);
    this.object.add(mesh);
    return kind;
  }

  /** A new man of `kind` (playing nothing until `play` or `pose`), at the origin until his `matrix` is set. */
  add(kind: string | CrowdKind, look: CrowdLook = {}): CrowdMan {
    const k = typeof kind === "string" ? this.kinds.get(kind) : kind;
    if (!k) throw new Error(`add: no kind ${String(kind)}`);
    if (k.men.length >= k.max) throw new Error(`add: kind ${k.name} is full (${k.max} men)`);
    const man = new CrowdMan(k);
    man.row = k.men.length;
    k.men.push(man);
    k.mesh.visible = true;
    this.setLook(man, { skin: "#c89a7a", hair: "#3b2417", ...look });
    return man;
  }

  /** Takes a man away (the last man of his kind takes his row). */
  remove(man: CrowdMan): void {
    if (man.removed) return;
    const men = man.kind.men;
    const last = men.pop()!;
    if (last !== man) {
      men[man.row] = last;
      last.row = man.row;
    }
    this.freeSlot(man);
    man.removed = true;
    if (!men.length) man.kind.mesh.visible = false;
  }

  /** Changes how a man looks (fields left out keep their values). */
  setLook(man: CrowdMan, look: CrowdLook): void {
    const put = (c: THREE.ColorRepresentation | undefined, at: number) => {
      if (c === undefined) return;
      _c.set(c);
      man.colors[at] = _c.r;
      man.colors[at + 1] = _c.g;
      man.colors[at + 2] = _c.b;
    };
    put(look.skin, 0);
    put(look.hair, 3);
    look.tints?.slice(0, CROWD_TINTS).forEach((c, i) => put(c, 6 + i * 3));
    if (look.show) {
      man.mask = 0;
      for (const s of look.show) {
        const i = man.kind.options.indexOf(s);
        if (i >= 0) man.mask += 2 ** i;
      }
    }
  }

  /** Clip names a man of `kind` can play. */
  clipsOf(kind: string | CrowdKind): string[] {
    const k = typeof kind === "string" ? this.kinds.get(kind) : kind;
    return k ? [...k.build.clips.keys()].filter((c) => c !== CROWD_BIND) : [];
  }

  /**
   * Plays a baked clip, from `time` seconds (default: where the clip he plays now is, as a share of
   * its length: a walk goes into a run step for step). `fade` seconds cross-fades from what he
   * plays now (a clip, or a pose from outside). `speed` scales its rate (default 1).
   */
  play(man: CrowdMan, clip: string, options: { time?: number; fade?: number; speed?: number } = {}): void {
    const c = man.kind.build.clips.get(clip);
    if (!c) throw new Error(`play: ${man.kind.build.name} has no clip ${clip}`);
    const before = man.clip;
    const beforeLen = before ? man.kind.build.clips.get(before.name)!.duration : 0;
    const time = options.time ?? (before && beforeLen > 0 ? ((before.time % beforeLen) / beforeLen) * c.duration : 0);
    const now: Fading | null = before ?? (man.live >= 0 ? "live" : null);
    this.startFade(man, now, options.fade ?? 0);
    if (man.from !== "live") this.freeSlot(man);
    man.clip = { name: clip, time, speed: options.speed ?? 1 };
  }

  /** Jumps a man's clip to `time` seconds (e.g. to match a full character he takes over from). */
  seek(man: CrowdMan, time: number): void {
    if (man.clip) man.clip.time = time;
  }

  /**
   * Poses a man from outside, once (call again whenever the pose changes): `pose` on his build's
   * skeleton (`Retargeter.sampleInto`, a `PoseMixer`...), or another actor's bones as they are now
   * (`ThreeActor`: a full character handing him over in the same pose). Uses one of `liveSlots`.
   */
  pose(man: CrowdMan, source: Pose | ThreeActor, options: { fade?: number } = {}): void {
    if (man.kind.build.library) throw new Error(`pose: ${man.kind.build.name} is a library animal, which plays its baked clips only`);
    if (man.live < 0) {
      const slot = this.freeLive.pop();
      if (slot === undefined) throw new Error(`pose: all ${this.liveSlots} live slots are in use`);
      man.live = slot;
      this.startFade(man, man.clip, options.fade ?? 0);
    } else if (man.from === "live") man.from = null;
    man.clip = null;
    const b = man.kind.build;
    const actor = "bones" in source ? source : null;
    const pose = actor ? null : (source as Pose);
    const world = livePose(b, (i, pos, rot) => {
      if (actor) {
        pos.copy(actor.bones[i].position);
        rot.copy(actor.bones[i].quaternion);
        return;
      }
      rot.fromArray(pose!.rotations, i * 4);
      if (i === pose!.rootIndex) pos.fromArray(pose!.root);
      else pos.fromArray(b.restPositions, i * 3);
    });
    const frame = this.liveFirst + man.live;
    b.bones.forEach((i, k) => {
      _m.fromArray(world, i * 16).multiply(_r.fromArray(b.inverses, i * 16));
      _m.elements[13] += b.ground;
      this.surface.atlas.write(frame, k, _m);
    });
  }

  /** Copies a full character's pose onto a man (see `pose`), e.g. right before it hands him back to the crowd. */
  poseFrom(man: CrowdMan, actor: ThreeActor): void {
    this.pose(man, actor);
  }

  /** Fades a man in or out (opacity 0..1) over `seconds` (0: at once). The fade is dithered, so it costs no sorting. */
  fade(man: CrowdMan, opacity: number, seconds = 0): void {
    man.target = THREE.MathUtils.clamp(opacity, 0, 1);
    if (seconds <= 0) {
      man.opacity = man.target;
      man.rate = 0;
    } else man.rate = Math.abs(man.target - man.opacity) / seconds;
  }

  /** Advances every man's clip and fades by `dt` seconds and writes their instances and palette rows (once a frame, after placing them). */
  update(dt: number): void {
    for (const kind of this.kinds.values()) {
      const g = kind.mesh.geometry;
      kind.draw.count = kind.men.length;
      _box.makeEmpty();
      let scale = 0;
      for (const man of kind.men) {
        this.step(man, dt);
        this.write(man);
        _box.expandByPoint(_p.setFromMatrixPosition(man.matrix));
        scale = Math.max(scale, man.matrix.getMaxScaleOnAxis());
      }
      // Culling: a sphere round every man (a body reaches about 1.2 m from its feet, more with arms up: the kind's reach).
      if (!_box.isEmpty()) {
        _box.expandByVector(_p.copy(kind.reach).multiplyScalar(scale));
        _box.getBoundingSphere(g.boundingSphere!);
        g.boundingBox!.copy(_box);
      }
      kind.draw.send();
    }
    this.surface.palette.send();
    this.surface.atlas.send();
    if (this.hairToDraw.length) this.drawHair();
  }

  /** Bytes the figures hold: kinds' geometry, their atlas frames, their instances and palette rows (textures the hair cards share with full characters are not counted). */
  memory(): { geometry: number; atlas: number; instances: number } {
    let geometry = 0;
    for (const k of this.kinds.values()) geometry += k.bytes;
    const frames = this.bakedFrames + this.liveSlots;
    return { geometry, atlas: frames * this.surface.atlas.maxBones * 48, instances: this.capacity * (INSTANCE_STRIDE * 4 + PALETTE_TEXELS * 16) };
  }

  /** Frees the kinds' geometry (the surface keeps its tables and material: the game's). */
  dispose(): void {
    for (const k of this.kinds.values()) k.mesh.geometry.dispose();
  }

  /** Atlas frame of a clip time (fractional: the material interpolates). */
  private frameAt(build: CrowdBuild, s: ClipState): [number, number, number] {
    const c = build.clips.get(s.name)!;
    let f = c.count > 1 ? s.time * this.fps : 0;
    if (c.loop) f = ((f % c.count) + c.count) % c.count;
    else f = THREE.MathUtils.clamp(f, 0, c.count - 1);
    const f0 = Math.floor(f);
    const f1 = c.loop ? (f0 + 1) % c.count : Math.min(c.count - 1, f0 + 1);
    return [c.first + f0, c.first + f1, f - f0];
  }

  private step(man: CrowdMan, dt: number): void {
    if (man.clip) man.clip.time += dt * man.clip.speed;
    if (man.from) {
      if (man.from !== "live") man.from.time += dt * man.from.speed;
      man.blend += man.fadeTime > 0 ? dt / man.fadeTime : 1;
      if (man.blend >= 1) {
        // A live pose that faded out gives its slot back (unless he is posed from outside again).
        if (man.from === "live" && man.clip) this.freeSlot(man);
        man.from = null;
        man.blend = 0;
      }
    }
    if (man.opacity !== man.target) {
      const d = man.rate * dt;
      man.opacity = man.opacity < man.target ? Math.min(man.target, man.opacity + d) : Math.max(man.target, man.opacity - d);
      if (!man.rate) man.opacity = man.target;
    }
  }

  /** Writes a man's instance (place, poses, opacity, palette row) and his palette row (colours, pieces shown). */
  private write(man: CrowdMan): void {
    const d = man.kind.draw.data, i = man.row, o = i * INSTANCE_STRIDE, row = this.paletteFirst + man.kind.first + man.row;
    d.set(man.matrix.elements, o + AT.matrix);
    d[o + AT.row] = row;
    const b = man.kind.build;
    const live = (slot: number): [number, number, number] => [this.liveFirst + slot, this.liveFirst + slot, 0];
    // Pose A is what he plays now, pose B what fades out (weight 1 - blend).
    const none = this.frameAt(b, { name: CROWD_BIND, time: 0, speed: 0 });
    const a = man.clip ? this.frameAt(b, man.clip) : man.live >= 0 ? live(man.live) : none;
    const bf = man.from === "live" ? live(man.live) : man.from ? this.frameAt(b, man.from) : none;
    writePose(d, i, a[0], a[1], a[2], man.from ? 1 - man.blend : 0, bf[0], bf[1], bf[2]);
    d[o + AT.opacity] = man.opacity;
    const c = man.colors;
    this.surface.palette.set(row, { skin: c.subarray(0, 3), hair: c.subarray(3, 6), tints: [c.subarray(6, 9), c.subarray(9, 12), c.subarray(12, 15)], shows: man.mask });
  }

  /**
   * The look of hair cards cut by `map`'s alpha: a layer of the surface's albedo array (white: the man's hair colour
   * shows), drawn once the map's image has loaded (`update`; the cards are clear until then).
   */
  private hairLook(map: THREE.Texture): number {
    const name = `crowd hair ${map.uuid}`, looks = this.surface.looks;
    if (looks.has(name)) return looks.id(name);
    const layer = this.surface.albedo.reserve(name);
    this.hairToDraw.push({ layer, map, alpha: true });
    return looks.add({ name, color: "#ffffff", roughness: 0.8, albedo: layer, alphaCut: HAIR_CUT });
  }

  /**
   * The look of a piece coloured by `map` (a library animal's coat, times the vertex colour), cut where its alpha is
   * below `cut` (0: nowhere): a layer of the surface's albedo array, drawn once the map's image has loaded.
   */
  private pictureLook(map: THREE.Texture, cut: number): number {
    const name = `crowd picture ${map.uuid} ${cut}`, layerName = `crowd picture ${map.uuid}`, looks = this.surface.looks;
    if (looks.has(name)) return looks.id(name);
    let layer = this.pictures.get(layerName);
    if (layer === undefined) {
      layer = this.surface.albedo.reserve(layerName);
      this.pictures.set(layerName, layer);
      this.hairToDraw.push({ layer, map, alpha: false });
    }
    // Fur and feathers are rough and not shiny.
    return looks.add({ name, color: "#ffffff", roughness: 0.85, albedo: layer, alphaCut: cut });
  }

  /** Draws the hair maps whose images have loaded into their layers. */
  private drawHair(): void {
    for (let k = this.hairToDraw.length - 1; k >= 0; k--) {
      const { layer, map, alpha } = this.hairToDraw[k];
      const image = map.image as (CanvasImageSource & { width: number; height: number }) | undefined;
      if (!image?.width) continue;
      this.surface.albedo.draw(layer, image, alpha);
      this.hairToDraw.splice(k, 1);
    }
  }

  /** Starts fading out `now` (what he shows) over `seconds`; 0 or nothing to fade cuts. */
  private startFade(man: CrowdMan, now: Fading | null, seconds: number): void {
    man.from = seconds > 0 && now ? (now === "live" ? "live" : { ...now }) : null;
    man.blend = 0;
    man.fadeTime = man.from ? seconds : 0;
  }

  /** Frees a man's live slot. */
  private freeSlot(man: CrowdMan): void {
    if (man.live < 0) return;
    this.freeLive.push(man.live);
    man.live = -1;
  }
}

/** World (root-space) matrices of a build's pack bones for a pose given bone by bone (`set` fills each bone's local position and rotation). */
function livePose(b: CrowdBuild, set: (i: number, pos: THREE.Vector3, rot: THREE.Quaternion) => void): Float32Array {
  const n = b.names.length;
  const world = new Float32Array(n * 16);
  for (let i = 0; i < n; i++) {
    set(i, _p, _q);
    _m.compose(_p, _q, _s);
    const parent = b.parents[i];
    if (parent >= 0) _m.premultiply(_r.fromArray(world, parent * 16));
    _m.toArray(world, i * 16);
  }
  return world;
}


/** Writes a matrix's top three rows (12 floats) at `o`. */
function writeRows(m: THREE.Matrix4, out: Float32Array, o: number): void {
  const e = m.elements;
  for (let r = 0; r < 3; r++) {
    out[o + r * 4] = e[r];
    out[o + r * 4 + 1] = e[4 + r];
    out[o + r * 4 + 2] = e[8 + r];
    out[o + r * 4 + 3] = e[12 + r];
  }
}

/**
 * The pieces of `actor`'s crowd mesh as it is dressed now (body, garments, textured hair), plus its
 * eyes, each in the bind pose with its colour (garment tint or mean colour, flat eye colour) baked
 * in. The actor must be shaped and drawn at a merging level (see `LodDef.merge`); turn on
 * `crowdSkirts` first so coat tails and skirts are merged too.
 */
export function crowdPieces(actor: ThreeActor, options: { eyeColor?: THREE.ColorRepresentation } = {}): CrowdPiece[] {
  const crowd = actor.crowdMesh();
  if (!crowd) throw new Error("crowdPieces: the actor is not drawn at a merging level");
  const g = crowd.mesh.geometry;
  const pos = g.getAttribute("position").array as Float32Array, nor = g.getAttribute("normal").array as Float32Array;
  const uv = g.getAttribute("uv").array as Float32Array, col = g.getAttribute("color").array as Float32Array;
  const skinAttr = g.getAttribute("crowdSkin") as THREE.InterleavedBufferAttribute, clipAttr = g.getAttribute("crowdClip") as THREE.InterleavedBufferAttribute;
  const hairAttr = g.getAttribute("crowdHair") as THREE.InterleavedBufferAttribute;
  const joints = g.getAttribute("skinIndex").array as Uint16Array, weights = g.getAttribute("skinWeight").array as Float32Array;
  const index = g.index!.array as Uint32Array;
  const out: CrowdPiece[] = [];
  for (const part of crowd.parts) {
    const { offset, count } = part;
    const tris: number[] = [];
    for (let t = 0; t < index.length; t += 3) if (index[t] >= offset && index[t] < offset + count) tris.push(index[t] - offset, index[t + 1] - offset, index[t + 2] - offset);
    const skin = new Float32Array(count), clip = new Float32Array(count);
    let hair = 0;
    for (let i = 0; i < count; i++) {
      skin[i] = skinAttr.getX(offset + i);
      clip[i] = clipAttr.getX(offset + i);
      hair = Math.max(hair, hairAttr.getX(offset + i));
    }
    out.push({
      name: part.name, role: part.role,
      positions: pos.slice(offset * 3, (offset + count) * 3), normals: nor.slice(offset * 3, (offset + count) * 3),
      uv: uv.slice(offset * 2, (offset + count) * 2), colors: col.slice(offset * 3, (offset + count) * 3), skin, clip,
      joints: joints.slice(offset * 4, (offset + count) * 4), weights: weights.slice(offset * 4, (offset + count) * 4),
      indices: Uint32Array.from(tris), hairMap: hair > 0 ? actor.crowdHairMaps[hair - 1] ?? null : null,
    });
  }
  hideUnderSkirts(actor, out);
  // The eyes are their own mesh even at the crowd level (the crowd body has open sockets).
  const eye = new THREE.Color(options.eyeColor ?? "#3a302a");
  for (const [name, mesh] of actor.meshes) {
    if (!mesh.visible || mesh === crowd.mesh || !mesh.geometry.index) continue;
    if (actor.runtime.meshes.find((m) => m.def.name === name)?.def.role !== "eyes") continue;
    const eg = mesh.geometry;
    const n = eg.getAttribute("position").count;
    const sj = eg.getAttribute("skinIndex"), sw = eg.getAttribute("skinWeight");
    if (!sj || !sw) continue;
    const colors = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) colors.set([eye.r, eye.g, eye.b], i * 3);
    out.push({
      name, role: "eyes",
      positions: (eg.getAttribute("position").array as Float32Array).slice(), normals: (eg.getAttribute("normal").array as Float32Array).slice(),
      uv: (eg.getAttribute("uv")?.array as Float32Array | undefined)?.slice() ?? new Float32Array(n * 2), colors,
      skin: new Float32Array(n), clip: new Float32Array(n).fill(1),
      joints: Uint16Array.from(sj.array as ArrayLike<number>), weights: Float32Array.from(sw.array as ArrayLike<number>),
      indices: Uint32Array.from(eg.index!.array as ArrayLike<number>), hairMap: null,
    });
  }
  return out;
}

/** How far above a skirt's hem the legs under it are kept, m (a stride lifts the hem off the shin). */
const HEM_KEEP = 0.12;
/** Thighs and calves: what a skirt hangs over. */
const LEG_BONE = /^(thigh|calf)_/, THIGH_BONE = /^thigh_/;

/**
 * A figure's skirts and coat tails are merged and follow the bones as they are baked, without the leg
 * colliders a full character's cloth has, so in a stride or a wide stance the legs came out through them.
 * The body's legs where a skirt hangs over them (vertices that follow a thigh or a calf, a hand's breadth
 * above its lowest hem and higher) are cut away: under a skirt nothing shows anyway. The shins just above
 * the hem stay, so a boot never stands apart from the leg in a stride; of garments, only what follows a
 * thigh is cut (hose under a tunic's skirt), so boots stay on.
 */
export function hideUnderSkirts(actor: Pick<ThreeActor, "runtime">, pieces: CrowdPiece[]): void {
  const manifest = actor.runtime.manifest, bones = manifest.skeleton?.bones.map((b) => b.name) ?? [];
  const skirted = (name: string): boolean => {
    const src = actor.runtime.meshes.find((m) => m.def.name === name)?.def.source;
    return src?.kind === "proxy" && !!manifest.proxies.find((p) => p.name === src.proxy)?.legBlend;
  };
  let hem = Infinity;
  for (const p of pieces) if (p.role === "garment" && skirted(p.name)) for (let i = 1; i < p.positions.length; i += 3) hem = Math.min(hem, p.positions[i]);
  if (hem === Infinity) return;
  const cut = hem + HEM_KEEP;
  for (const p of pieces) {
    if ((p.role !== "body" && p.role !== "garment") || skirted(p.name)) continue;
    const legs = p.role === "body" ? LEG_BONE : THIGH_BONE;
    for (let v = 0; v < p.clip.length; v++) {
      if (p.positions[v * 3 + 1] <= cut) continue;
      let most = 0, bone = -1;
      for (let k = 0; k < 4; k++) if (p.weights[v * 4 + k] > most) { most = p.weights[v * 4 + k]; bone = p.joints[v * 4 + k]; }
      if (bone >= 0 && legs.test(bones[bone] ?? "")) p.clip[v] = -1;
    }
  }
}
