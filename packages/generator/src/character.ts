import * as THREE from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { type ActorShape, type Clip, type Fetcher, type MessagePortLike, deform, ease } from "@actors/core";
import { ADULT_MIN_AGE, BEARD_REGION, BEARD_STYLES, beardPaint, BLINK, eyeCentres, HORN_STYLES, TAIL_STYLES, EXPRESSIONS, type FaceFrame, FaceAnimator, Human, type VisemeKey, wrinkleWeights, shapeModifiers, type HumanParams, MAX_AGE, type PartsConfig, type RaceId, raceScale, sanitizeRace, type CostumeParts, costumeHidesHair, emblemTexture } from "@actors/human";
import { type ActorMaterialKit, type ScreenTexturePool, IRIS_PRESETS, PUPILS, SKIN_PATTERNS, ThreeActor, bakeLookForExport, cutHemsForExport } from "@actors/three";
import { type ThemeFilter, filterCatalog } from "./themes";
import { type AllowOptions, type HeightRange, allowCatalog, heightFit } from "./allow";
import { type CharacterCatalog, type CharacterConfig, PAINTED_BROWS, ROBOT_FINISHES, type RandomOptions, type RobotLook, type SkeletalLook, type CostumeLook, COSTUME_DYED_PATTERN, COSTUME_FINISHES, COSTUME_PART_FINISH, costumeDyesSolid, sanitizeCostume, buildCatalog, defaultConfig, fitConfig, concealedGarments, outfitGarments, randomConfig, resolveOutfit, sanitizeRobotLook, sanitizeSkeletalLook } from "./catalog";

/** A change to a character. `body`, `robotLook`, `skeletalLook` and `costume` are merged into the current values; every other field replaces the current value. */
export type CharacterPatch = Partial<Omit<CharacterConfig, "body" | "robotLook" | "skeletalLook" | "costume">> & { body?: Partial<HumanParams>; robotLook?: Partial<RobotLook>; skeletalLook?: Partial<SkeletalLook>; costume?: Partial<CostumeLook> };

export interface CharacterOptions {
  /** URL of the pack's manifest.json (e.g. "/packs/human/manifest.json"). */
  pack: string;
  /** The renderer the character is drawn with (the WebGL kit blends the photo skins with it). */
  renderer: unknown;
  /**
   * How the character is drawn: `webglMaterials` (default, for THREE.WebGLRenderer)
   * or `nodeMaterials` from `@actors/three/webgpu` (for three's WebGPURenderer).
   */
  materials?: ActorMaterialKit;
  /** Shared screen phases; advance once per scene frame before character updates. */
  screenTextures?: ScreenTexturePool | null;
  /**
   * Optional Web Worker running `@actors/human/worker`, so shape changes never
   * block rendering. With Vite: `import HumanWorker from "@actors/human/worker?worker"`.
   */
  worker?: MessagePortLike;
  /** Starting look; missing fields use the defaults. */
  config?: CharacterPatch;
  /**
   * Narrows what the character offers (and what its editor and `randomize` pick from), e.g. a
   * game that leaves out fantasy outfits or CC-BY garments. Gets the pack's whole catalog.
   */
  catalog?: (catalog: CharacterCatalog) => CharacterCatalog;
  /**
   * Only the options that fit these themes (garments, hairstyles, races, outfit presets, robots and
   * skeletons; see `THEMES` and `filterCatalog`), applied before `catalog`.
   */
  themes?: ThemeFilter;
  /**
   * What a game lets its players make: races (and robots, skeletons), clothing categories and a
   * height range in meters (see `AllowOptions`, `ALLOW_PRESETS`). Applied after `themes`, before `catalog`.
   */
  allow?: AllowOptions;
  /** Also list the pack's large clip libraries (e.g. 2,548 CMU motions; default true). Only their index is loaded up front. */
  clipLibraries?: boolean;
  fetcher?: Fetcher;
  /**
   * Reuse another character's loaded pack (and worker) instead of loading it
   * again: for crowds. `pack`, `fetcher` and `clipLibraries` are then ignored. With `worker`
   * too, the new character shapes in that worker instead of the other one's, and characters
   * sharing with it later use it as well: one lead per worker makes a worker pool.
   */
  shareWith?: Character;
  /**
   * The detail levels this character can be drawn at (indices into `lods`; default all). Meshes of
   * other levels are never made: a character a game only shows near the camera (`[0, 1]`) holds no
   * crowd mesh, one only shown far off no subdivided body. See `ThreeActor.levels`.
   */
  levels?: readonly number[];
}

/** Procedural skin tones from light to dark, as sRGB (the colours one sees; `new Color(r, g, b)` would read them as linear and turn them almost white). */
const SKIN_TONES = [[0.93, 0.76, 0.66], [0.78, 0.57, 0.43], [0.5, 0.33, 0.22], [0.25, 0.15, 0.1]].map(([r, g, b]) => new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace));

/** The procedural skin colour for `skinTone` (0 = light .. 1 = dark). */
export function skinToneColor(tone: number): THREE.Color {
  const f = Math.min(1, Math.max(0, tone)) * (SKIN_TONES.length - 1);
  const i = Math.min(SKIN_TONES.length - 2, Math.floor(f));
  return SKIN_TONES[i].clone().lerp(SKIN_TONES[i + 1], f - i);
}

/**
 * A complete, animated character: body shape, skin, eyes, hair, eyebrows,
 * outfit, anatomy, animation and facial expression, all driven by one
 * JSON-serialisable `CharacterConfig`.
 *
 * ```ts
 * const character = await Character.load({ pack: "/packs/human/manifest.json", renderer });
 * scene.add(character.object);
 * await character.set({ body: { gender: 1, muscle: 0.7 }, outfit: ["tshirt", "jeans"], animation: "walk" });
 * // every frame:
 * character.update(dt);
 * ```
 */
export class Character {
  readonly actor: ThreeActor;
  readonly catalog: CharacterCatalog;
  /** Lower bound of each detail modifier (-1 two-sided, 0 one-sided), for the shape sliders. */
  private get modifierRanges(): Map<string, number> {
    return (this.ranges ??= new Map(this.catalog.details.map((d) => [d.id, d.min])));
  }
  private ranges?: Map<string, number>;
  private cfg: CharacterConfig;
  private shape?: ActorShape;
  private readonly listeners = new Set<(config: CharacterConfig) => void>();
  private applied = { shape: "", face: "", parts: "", animation: undefined as string | null | undefined };
  /** Meshes the current shape was fitted for (see `ThreeActor.neededMeshes`). */
  private fittedNames = new Set<string>();
  private running: Promise<void> = Promise.resolve();
  private waiting?: Promise<void>;
  private time = 0;
  /** How far the robot's soles reach below the body (it stands on them). */
  private lift = 0;
  private nextBlink = 2;
  /** Face rig state (see `CharacterConfig.faceRig`): unit order, the expression fading in and the one fading out. */
  private face: { units: string[]; index: Map<string, number>; from: Float32Array; to: Float32Array; t: number; blink: Float32Array; extra: Float32Array | null; out: Float32Array } | null = null;
  /** The living face (see `CharacterConfig.faceAnimation`), and where the eyes look now (pitch, for the lids). */
  private animator: FaceAnimator | null = null;
  private eyePitch = 0;
  private gazeOverride: THREE.Vector3 | THREE.Object3D | null | undefined = undefined;
  private readonly gazePoint = new THREE.Vector3();
  /** Face-unit weights of this frame, for the wrinkles (reused). */
  private readonly wrinkleUnits: Record<string, number> = {};
  private readonly wrinkleOut: [number, number, number] = [0, 0, 0];
  /** The camera a living face looks at with `gaze: "camera"` (default: `lodCamera`). */
  camera?: THREE.Camera;
  /** Seconds an expression takes to blend into the next one with the face rig. */
  expressionFade = 0.35;
  /** Freezes the animation (see `seek`). */
  paused = false;
  /** Milliseconds the last shape update took. */
  lastUpdateMs = 0;
  /** Standing height of the current shape in meters (0 before the first shape). */
  height = 0;
  /** The height range the body is kept in (see `AllowOptions.height`), and the scale that does it now. */
  private range?: HeightRange;
  private fit = 1;
  private readonly shapeListeners = new Set<(height: number) => void>();

  private constructor(
    readonly human: Human,
    private readonly renderer: unknown,
    materials?: ActorMaterialKit,
    narrow?: (catalog: CharacterCatalog) => CharacterCatalog,
    screenTextures?: ScreenTexturePool | null,
    themes?: ThemeFilter,
    allow?: AllowOptions,
    levels?: readonly number[],
  ) {
    // three's WebGPURenderer can draw with a reversed depth buffer (garment offsets then flip).
    const reversedDepth = (renderer as { reversedDepthBuffer?: boolean } | null)?.reversedDepthBuffer === true;
    this.actor = new ThreeActor(human.runtime, materials, { screenTextures, reversedDepth, levels });
    const built = buildCatalog(human, Object.keys(IRIS_PRESETS));
    const themed = themes ? filterCatalog(built, themes) : built;
    const all = allow ? allowCatalog(themed, allow) : themed;
    this.catalog = narrow ? narrow(all) : all;
    this.range = this.catalog.height;
    this.cfg = defaultConfig(this.catalog);
  }

  static async load(options: CharacterOptions): Promise<Character> {
    if (options.shareWith) {
      const human = Human.share(options.shareWith.human);
      // Its own worker: the lead of a worker pool (crowd members then share with one of the leads).
      if (options.worker) await human.useWorker(options.worker);
      const c = new Character(human, options.renderer, options.materials ?? options.shareWith.actor.kit, options.catalog, options.screenTextures === undefined ? options.shareWith.actor.screenTextures : options.screenTextures, options.themes, options.allow, options.levels);
      await c.set(options.config ?? {});
      return c;
    }
    const human = await Human.load(options.pack, options.fetcher);
    if (options.clipLibraries !== false) await Promise.all((human.runtime.manifest.clipLibraries ?? []).map((l) => human.runtime.loadClipLibrary(l.name)));
    if (options.worker) await human.useWorker(options.worker);
    const c = new Character(human, options.renderer, options.materials, options.catalog, options.screenTextures, options.themes, options.allow, options.levels);
    await c.set(options.config ?? {});
    return c;
  }

  /** The scene object to add to your scene. */
  get object(): THREE.Object3D {
    return this.actor.object;
  }

  /** A copy of the current configuration (save it as JSON and pass it to `set` to restore the character). */
  get config(): CharacterConfig {
    return structuredClone(this.cfg);
  }

  /** Called after every change, with the new configuration. Returns an unsubscribe function. */
  onChange(listener: (config: CharacterConfig) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The standing height range in meters the body is kept in (undefined: any height). */
  get heightRange(): HeightRange | undefined {
    return this.range && { ...this.range };
  }

  /**
   * Keeps the body between `min` and `max` meters from now on: a body outside is scaled as a whole to
   * the nearest limit (see `AllowOptions.height`). Undefined: any height.
   */
  setHeightRange(range: HeightRange | undefined): Promise<void> {
    this.range = range && { ...range };
    return this.sync();
  }

  /** Called after every new body shape, with the standing height in meters. Returns an unsubscribe function. */
  onShape(listener: (height: number) => void): () => void {
    this.shapeListeners.add(listener);
    return () => this.shapeListeners.delete(listener);
  }

  /** Applies a change. Resolves once the character shows it (shape, skin, clip loaded). */
  set(patch: CharacterPatch): Promise<void> {
    const body = { ...this.cfg.body, ...patch.body };
    body.ageYears = Math.min(MAX_AGE, Math.max(ADULT_MIN_AGE, body.ageYears));
    const defined = Object.fromEntries(Object.entries(structuredClone(patch)).filter(([, v]) => v !== undefined));
    const robotLook = sanitizeRobotLook({ ...this.cfg.robotLook, ...patch.robotLook });
    const skeletalLook = sanitizeSkeletalLook({ ...this.cfg.skeletalLook, ...patch.skeletalLook });
    const costume = sanitizeCostume({ ...this.cfg.costume, ...patch.costume });
    // Robot and skeleton exclude each other: turning one on turns the other off.
    const robot = !!(patch.robot ?? (patch.skeletal ? false : this.cfg.robot));
    const skeletal = !robot && !!(patch.skeletal ?? this.cfg.skeletal);
    // Only the races, robots and skeletons the catalog offers.
    this.cfg = fitConfig(this.catalog, { ...this.cfg, ...defined, body, robotLook, skeletalLook, costume, robot, skeletal, outfit: this.normalizeOutfit(patch.outfit ?? this.cfg.outfit) });
    const race = sanitizeRace({ race: this.cfg.race, race2: this.cfg.race2, mix: this.cfg.raceMix, size: this.cfg.raceSize, youth: this.cfg.youth });
    Object.assign(this.cfg, { race: race.race, race2: race.race2, raceMix: race.race2 ? race.mix : this.cfg.raceMix, raceSize: race.size, youth: race.youth ?? 0 });
    // A child never shows anatomy.
    if (this.cfg.youth > 0) this.cfg.anatomy = false;
    const c = this.cfg, clamp01 = (v: number) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
    if (!BEARD_STYLES.includes(c.beard)) c.beard = "none";
    if (!HORN_STYLES.includes(c.horns)) c.horns = "none";
    if (!TAIL_STYLES.includes(c.tail)) c.tail = "none";
    Object.assign(c, { hornSize: clamp01(c.hornSize), tusks: clamp01(c.tusks), tailLength: clamp01(c.tailLength), stubble: clamp01(c.stubble ?? 0) });
    this.applyLook();
    const done = this.sync();
    for (const l of this.listeners) l(this.config);
    return done;
  }

  /** Back to the default character (keeps the animation). */
  reset(): Promise<void> {
    const d = defaultConfig(this.catalog);
    return this.set({ ...d, animation: this.cfg.animation });
  }

  /**
   * Turns the character into a typical-looking member of `race` (random within
   * the race's ranges and palettes); gender, outfit and animation are kept.
   */
  async setRace(race: RaceId): Promise<CharacterConfig> {
    return this.randomize({ race, outfit: false, gender: this.cfg.body.gender < 0.5 ? "female" : "male" });
  }

  /** A random adult character; see `RandomOptions`. Returns the new configuration. */
  async randomize(options: RandomOptions = {}): Promise<CharacterConfig> {
    const next = randomConfig(this.catalog, this.cfg, options);
    await this.set(next);
    return this.config;
  }

  /** Dresses the character in a preset from `catalog.outfits` ("nude", "casual", …). */
  wear(outfitId: string): Promise<void> {
    const preset = this.catalog.outfits.find((o) => o.id === outfitId);
    if (!preset) throw new Error(`Unknown outfit ${outfitId}`);
    return this.set({ outfit: outfitGarments(preset, this.cfg.body), garmentColors: { ...this.cfg.garmentColors, ...preset.colors } });
  }

  /**
   * Plays a clip from `catalog.animations` (looping), or the bind pose for null. `fade` (seconds) cross-fades
   * from the clip playing now; 0 cuts.
   */
  play(animation: string | null, fade = 0): Promise<void> {
    this.fade = fade;
    return this.set({ animation });
  }

  /** Cross-fade (seconds) for the next clip change (`play`). */
  private fade = 0;

  /**
   * Detail level: a fixed level (0 = full detail; see `lods`) or "auto", which
   * picks the level from the distance to `lodCamera` every frame.
   */
  lodMode: number | "auto" = 0;
  /** Camera for `lodMode` "auto" (the generator sets its stage camera). */
  lodCamera?: THREE.Camera;
  /** > 1 keeps detail longer in "auto" mode, < 1 drops it sooner. */
  lodBias = 1;

  /** The pack's detail levels (name, switch distance, bones kept). */
  get lods() {
    return this.actor.lods;
  }

  /** The level drawn now. */
  get lod(): number {
    return this.actor.lod;
  }

  /** Sets `lodMode`: a fixed detail level, or "auto". Switching is instant. */
  setLod(mode: number | "auto"): void {
    this.lodMode = mode;
    if (mode !== "auto") this.actor.setLod(mode);
    else if (this.lodCamera) this.actor.updateLod(this.lodCamera, this.lodBias);
    for (const l of this.listeners) l(this.config);
  }

  /** Advances animation, blinking and cloth colliders. Call once per frame. */
  update(dt: number): void {
    if (this.lodMode === "auto" && this.lodCamera) this.actor.updateLod(this.lodCamera, this.lodBias);
    // Off screen the animation runs at a lower rate (ThreeActor.offscreenStep; far levels: animationSteps).
    if (this.lodCamera) this.actor.setOnScreen(this.actor.inView(this.lodCamera));
    this.time += dt;
    this.actor.update(this.paused ? 0 : dt);
    const a = this.animator;
    let b: number;
    let frame: FaceFrame | null = null;
    if (a) {
      // Living face: blinks, saccades, idle movement, lip-sync; the eyes turn toward the gaze target.
      frame = a.update(dt, this.eyePitch);
      b = frame.blink;
      if (this.actor.eyesEnabled) this.eyePitch = this.actor.aimEyes(this.gazeTarget(), frame.yaw, frame.pitch, dt).pitch;
    } else {
      // Blink: ~150 ms close/open every 2-6 s.
      const t = this.time;
      if (t > this.nextBlink + 0.15) this.nextBlink = t + 2 + Math.random() * 4;
      b = Math.max(0, this.cfg.blink && t > this.nextBlink ? Math.sin(((t - this.nextBlink) / 0.15) * Math.PI) : 0);
    }
    const f = this.face;
    if (!f) {
      this.actor.setMorphWeight("blink", b);
      if (this.cfg.wrinkles) this.updateWrinkles(null, frame);
      return;
    }
    f.t = Math.min(1, f.t + (this.expressionFade > 0 ? dt / this.expressionFade : 1));
    const e = ease(f.t);
    const k = this.cfg.expressionIntensity;
    // The living face brings its own lids (blink and gaze follow), so the plain blink is left out then.
    const bk = frame ? 0 : b;
    for (let i = 0; i < f.out.length; i++) {
      const w = (f.from[i] + (f.to[i] - f.from[i]) * e) * k + f.blink[i] * bk + (f.extra?.[i] ?? 0);
      f.out[i] = w;
    }
    if (frame)
      for (const u in frame.units) {
        const i = f.index.get(u);
        if (i !== undefined) f.out[i] += frame.units[u];
      }
    this.actor.setFaceUnits(f.out);
    if (this.cfg.wrinkles) this.updateWrinkles(f, null);
  }

  /** Wrinkle depth from this frame's face units (the rig's), or the expression preset and the living face's units. */
  private updateWrinkles(f: { units: string[]; out: Float32Array } | null, frame: FaceFrame | null): void {
    const u = this.wrinkleUnits, c = this.cfg;
    for (const k in u) u[k] = 0;
    if (f) for (let i = 0; i < f.units.length; i++) u[f.units[i]] = f.out[i];
    else {
      const preset = EXPRESSIONS[c.expression] ?? {};
      for (const k in preset) u[k] = preset[k] * c.expressionIntensity;
      if (frame) for (const k in frame.units) u[k] = (u[k] ?? 0) + frame.units[k];
    }
    const w = wrinkleWeights(u, c.youth > 0 ? ADULT_MIN_AGE : c.body.ageYears, this.wrinkleOut);
    this.actor.setWrinkles(w[0], w[1], w[2]);
  }

  /** World point the eyes look at now, or null for straight ahead. */
  private gazeTarget(): THREE.Vector3 | null {
    const o = this.gazeOverride;
    if (o === null) return null;
    if (o instanceof THREE.Vector3) return o;
    if (o) return o.getWorldPosition(this.gazePoint);
    const cam = this.cfg.gaze === "camera" ? (this.camera ?? this.lodCamera) : undefined;
    return cam ? cam.getWorldPosition(this.gazePoint) : null;
  }

  /**
   * Where a living face looks: a world point or an object (followed every frame), null for
   * straight ahead, undefined to go back to the config's `gaze`.
   */
  lookAt(target: THREE.Vector3 | THREE.Object3D | null | undefined): void {
    this.gazeOverride = target;
  }

  /**
   * Speaks a line with lip-sync (rough English letter rules); returns its length in seconds.
   * Needs `faceAnimation` and `faceRig`. Pair it with your own audio, or use `speak` with a
   * viseme track from a TTS engine for exact timing.
   */
  say(text: string, rate = 1): number {
    return this.animator?.say(text, rate) ?? 0;
  }

  /** Plays a viseme track (see `VISEMES`, times in seconds from now); returns its length. Needs `faceAnimation` and `faceRig`. */
  speak(track: VisemeKey[]): number {
    return this.animator?.speak(track) ?? 0;
  }

  /** Stops `say`/`speak`. */
  stopSpeaking(): void {
    this.animator?.stopSpeaking();
  }

  /** Voice loudness 0..1 (e.g. from an audio analyser) moving the jaw; 0 when silent. Needs `faceAnimation` and `faceRig`. */
  setVoiceLevel(level: number): void {
    this.animator?.setVoiceLevel(level);
  }

  /** The living face's animator (null while `faceAnimation` is off), for its options and `speechIntensity`. */
  get faceAnimator(): FaceAnimator | null {
    return this.animator;
  }

  /** The face rig's unit names (empty while `faceRig` is off or not built yet). */
  faceUnits(): string[] {
    return this.face?.units ?? [];
  }

  /**
   * Extra face-unit weights added on top of the expression and blink every frame, by unit name
   * (see `faceUnits`); null clears them. Only with `faceRig` on. For lip-sync, gaze or your own
   * face animation.
   */
  setFaceUnits(units: Record<string, number> | null): void {
    const f = this.face;
    if (!f) return;
    if (!units) {
      f.extra = null;
      return;
    }
    f.extra ??= new Float32Array(f.units.length);
    f.extra.fill(0);
    for (const [u, w] of Object.entries(units)) {
      const i = f.index.get(u);
      if (i !== undefined) f.extra[i] = w;
    }
  }

  /** Unit weights of an expression preset in the face rig's order. */
  private unitArray(units: Record<string, number>, order: Map<string, number>): Float32Array {
    const a = new Float32Array(order.size);
    for (const [u, w] of Object.entries(units)) {
      const i = order.get(u);
      if (i !== undefined) a[i] = w;
    }
    return a;
  }

  /** Jumps the animation to a time in seconds and pauses it; null resumes. */
  seek(seconds: number | null): void {
    this.paused = seconds !== null;
    const action = this.actor.currentAction;
    if (action && seconds !== null) {
      action.time = seconds;
      this.actor.update(0);
    }
  }

  /** Play clips with root motion (moving through the scene) instead of in place. */
  set rootMotion(on: boolean) {
    this.actor.inPlace = !on;
    this.applied.animation = undefined;
    void this.sync();
  }

  get rootMotion(): boolean {
    return !this.actor.inPlace;
  }

  /** Loads (once) a clip by name. */
  loadClip(name: string): Promise<Clip> {
    return this.human.runtime.loadClip(name);
  }

  /**
   * The visible character as binary glTF (mesh, rig, garments, hair) with
   * animations baked for its current shape: "all" clips of the pack (default; plus the playing
   * clip if it comes from a clip library such as CMU, whose thousands of motions stay out),
   * "current", or a list of names.
   */
  async exportGlb(animations: "all" | "current" | string[] = "all"): Promise<ArrayBuffer> {
    await this.running;
    const current = this.cfg.animation ? [this.cfg.animation] : [];
    const own = this.catalog.animations.filter((a) => !a.library).map((a) => a.id);
    const names = animations === "all" ? [...new Set([...own, ...current])] : animations === "current" ? current : animations;
    // A few downloads at a time: thousands at once fail with ERR_INSUFFICIENT_RESOURCES.
    const clips: THREE.AnimationClip[] = new Array(names.length);
    let next = 0;
    const worker = async () => {
      while (next < names.length) {
        const i = next++;
        clips[i] = this.actor.toThreeClip(await this.loadClip(names[i]));
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, names.length) }, worker));
    // The exporter redraws normal maps through a canvas, which raw-data textures (the generated fabric and frame maps) can't do: swap in canvas copies.
    const swapped: [THREE.MeshStandardMaterial, THREE.Texture][] = [];
    this.actor.object.traverse((o) => {
      for (const m of ([] as THREE.Material[]).concat((o as THREE.Mesh).material ?? []) as THREE.MeshStandardMaterial[]) {
        const copy = m.normalMap ? drawableTexture(m.normalMap) : null;
        if (!copy) continue;
        swapped.push([m, m.normalMap!]);
        m.normalMap = copy;
      }
    });
    // Skin tone, tints, iris colour and lash alpha are computed in shader code glTF can't carry: bake them into
    // base colour textures (WebGL materials only; the node materials of the WebGPU kit aren't baked yet).
    const gl = this.renderer as THREE.WebGLRenderer | null;
    const restoreLook = gl && (gl as { isWebGLRenderer?: boolean }).isWebGLRenderer && typeof document !== "undefined" ? bakeLookForExport(this.actor.object, gl) : null;
    // Garment hems are cut per pixel by a clip attribute: cut the triangles instead.
    const restoreHems = cutHemsForExport(this.actor.object);
    try {
      return (await new GLTFExporter().parseAsync(this.actor.object, { binary: true, animations: clips, onlyVisible: true })) as ArrayBuffer;
    } finally {
      restoreHems();
      restoreLook?.();
      for (const [m, t] of swapped) m.normalMap = t;
    }
  }

  /**
   * Compiles the character's shaders ahead of time, without drawing it, so the
   * frame that first shows it doesn't stall (three's `renderer.compileAsync`;
   * WebGL compiles in parallel where the browser supports it). Pass the camera
   * and scene you will draw it in (their lights are part of the shaders). Only
   * the first character with a given garment, hair or add-on kind compiles
   * anything: later ones reuse the same shaders.
   */
  async compile(renderer: unknown, camera: THREE.Camera, scene?: THREE.Object3D): Promise<void> {
    await this.running;
    const r = renderer as { compileAsync?: (object: THREE.Object3D, camera: THREE.Camera, scene?: THREE.Object3D | null) => Promise<unknown> };
    await r.compileAsync?.(this.actor.object, camera, scene ?? null);
  }

  /** Removes the character from its parent and frees its GPU resources (textures shared with other characters stay). */
  dispose(): void {
    this.actor.dispose();
    this.actor.object.removeFromParent();
    this.actor.object.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry.dispose();
      for (const m of ([] as THREE.Material[]).concat(mesh.material)) m.dispose();
    });
  }

  // --- internals ---------------------------------------------------------------

  private normalizeOutfit(outfit: string[]): string[] {
    return resolveOutfit(this.catalog, outfit);
  }

  /** Everything that needs no new shape: visibility, colours, eyes, morph weights. */
  /** Whether a worn garment (a closed helmet, a hood) hides the hair. */
  private hidesHair(): boolean {
    return costumeHidesHair(this.costumeParts()) || this.catalog.garments.some((g) => g.hidesHair && this.cfg.outfit.includes(g.id));
  }

  /** The generated parts this look wears (not for robots and skeletons, whose parts are their own). */
  /** Standing height of a shape in meters (as `ThreeActor.height` measures it). */
  private bodyHeight(shape: ActorShape): number {
    const body = this.human.runtime.meshes.find((m) => m.def.role === "body" && !m.stencil);
    if (!body) return 0;
    let min = Infinity, max = -Infinity;
    for (const v of body.map) {
      const y = shape.positions[v * 3 + 1];
      if (y < min) min = y;
      if (y > max) max = y;
    }
    return max - min;
  }

  private partsConfig(): Omit<PartsConfig, "scale"> {
    const c = this.cfg;
    const hair = (c.hair === "leaves" || c.hair === "crest") && !this.hidesHair() ? c.hair : "none";
    const rgb = new THREE.Color(c.hornColor ?? "#d9cfb4").convertLinearToSRGB();
    return { seed: c.seed, horns: c.horns, hornSize: c.hornSize, hornColor: [rgb.r, rgb.g, rgb.b], tusks: c.tusks, tail: c.tail, tailLength: c.tailLength, beard: c.beard, hair, costume: this.costumeParts() };
  }

  /** The costume's geometry (its colours are set on the materials, so recolouring builds nothing). */
  private costumeParts(): CostumeParts | undefined {
    const k = sanitizeCostume(this.cfg.costume);
    if (k.cape === "none" && k.mask === "none" && k.belt === "none" && k.emblem === "none") return undefined;
    const white: [number, number, number] = [1, 1, 1];
    return { cape: k.cape, collar: k.collar, capeColor: white, liningColor: white, mask: k.mask, maskColor: white, belt: k.belt, beltColor: white, buckleColor: white, emblem: k.emblem, symbol: k.symbol, emblemSize: k.emblemSize, rimColor: white };
  }

  private emblemKey = "";
  private emblemMap: THREE.DataTexture | null = null;

  /** Colours, finishes and the emblem texture of the costume parts and garments. */
  private applyCostume(): void {
    const k = sanitizeCostume(this.cfg.costume);
    const a = this.actor;
    const colors: Record<string, string> = { cape: k.capeColor, "cape-lining": k.liningColor, mask: k.maskColor, belt: k.beltColor, buckle: k.buckleColor, "emblem-rim": k.rimColor };
    for (const [name, color] of Object.entries(colors)) a.setPartColorByName(name, color);
    for (const name of ["cape", "cape-lining", "mask", "belt", "buckle", "emblem", "emblem-rim"]) {
      const f = COSTUME_FINISHES[k.finishes[name === "cape-lining" ? "cape" : name === "emblem-rim" ? "rim" : name] ?? COSTUME_PART_FINISH[name]];
      a.setMeshMaterial(name, { metalness: f.metalness, roughness: f.roughness, clearcoat: f.clearcoat, sheen: f.sheen });
    }
    for (const g of this.cfg.outfit) {
      const fin = k.finishes[g];
      a.setGarmentPattern(g, costumeDyesSolid(fin) ? COSTUME_DYED_PATTERN : 1);
      if (fin) {
        const f = COSTUME_FINISHES[fin];
        a.setMeshMaterial(g, { metalness: f.metalness, roughness: f.roughness, clearcoat: f.clearcoat, sheen: f.sheen });
      }
    }
    if (k.emblem !== "none") {
      const key = JSON.stringify([k.emblem, k.symbol, k.emblemColor, k.symbolColor]);
      if (key !== this.emblemKey || !this.emblemMap) {
        const rgb = (hex: string): [number, number, number] => {
          const c = new THREE.Color(hex).convertLinearToSRGB();
          return [c.r, c.g, c.b];
        };
        const size = 256;
        this.emblemMap?.dispose();
        const tex = new THREE.DataTexture(emblemTexture({ shape: k.emblem, symbol: k.symbol, plate: rgb(k.emblemColor), ink: rgb(k.symbolColor) }, size), size, size, THREE.RGBAFormat);
        tex.colorSpace = THREE.SRGBColorSpace;
        // Row 0 is the top of the emblem; the plate's v points up.
        tex.flipY = true;
        tex.magFilter = THREE.LinearFilter;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.generateMipmaps = true;
        tex.needsUpdate = true;
        this.emblemMap = tex;
        this.emblemKey = key;
      }
      a.setPartMap("emblem", this.emblemMap);
    }
  }

  private applyLook(): void {
    this.actor.batch(() => this.applyLookNow());
  }

  private applyLookNow(): void {
    const c = this.cfg;
    const a = this.actor;
    // Underwear under outer clothes is not drawn at all, so it can't peek through them.
    const concealed = concealedGarments(this.catalog, c.outfit);
    // Garments on the same layer are drawn in outfit order (inner first), so they don't cut through each other.
    a.setGarmentOrder(c.outfit);
    for (const g of this.catalog.garments) {
      a.setVisible(g.id, c.outfit.includes(g.id));
      a.setConcealed(g.id, concealed.includes(g.id));
      a.setGarmentColor(g.id, c.garmentColors[g.id] ?? null);
    }
    // Covering underwear that isn't drawn still hides the female detail painted on the skin.
    const concealedCover = this.catalog.garments.some((g) => g.coversAnatomy && concealed.includes(g.id));
    // Closed helmets and hoods hide the hair, which would poke through them.
    const hatHides = this.hidesHair();
    for (const h of this.catalog.hair) a.setVisible(h.id, h.id === c.hair && !hatHides);
    for (const b of this.catalog.brows) a.setVisible(b.id, b.id === c.brows && !costumeHidesHair(this.costumeParts()));
    if (this.human.runtime.meshes.some((m) => m.def.name === "body-low")) {
      a.setVisible("body", c.detail === "high");
      a.setVisible("body-low", c.detail === "low");
    }
    const male = c.body.gender >= 0.5;
    a.setVisible("genitals-male", c.anatomy && male);
    // Robots: the generated parts stand in for every pack mesh. Skeletons keep their clothes.
    a.hidePackMeshes(c.robot ? true : c.skeletal ? "body" : false);
    // One visibility pass for the whole look (and the meshes now worn exist from here on).
    a.flushVisibility();
    a.skin.uBrowDensity.value = c.brows === PAINTED_BROWS ? 0.92 : 0;
    a.setHairColor(c.hairColor);
    // Generated beards and leaves take the hair colour (or the hair mesh's own colour).
    const hairMat = c.hair ? (a.meshes.get(c.hair)?.material as THREE.Material | undefined) : undefined;
    const natural = (hairMat?.userData.meanColor as THREE.Color | undefined)?.getHexString();
    const beardColor = c.hairColor ?? (natural ? `#${natural}` : "#3b2a1e");
    a.setPartColor(["hair", "leaf", "fur"], beardColor);
    // Under a beard the skin is painted with dense stubble in the beard's region, so its ragged edge never shows bare skin.
    const paint = c.robot || c.skeletal ? null : beardPaint(c.beard);
    if (paint) a.skin.uStubble.value.set(Math.max(paint.amount, c.stubble), BEARD_REGION[c.beard], c.seed * 31, paint.blur);
    else a.skin.uStubble.value.set(c.stubble, 0, c.seed * 31, 0);
    a.skin.uStubbleColor.value.set(beardColor).multiplyScalar(0.55);
    a.setPartColor(["horn"], c.hornColor ?? "#d9cfb4");
    if (c.eyeColor) a.setIris(irisFromColor(c.eyeColor));
    else if (IRIS_PRESETS[c.eyes]) a.setIris(c.eyes);
    const custom = c.skinColor ? new THREE.Color(c.skinColor) : null;
    a.setSkinTone(custom ?? skinToneColor(c.skinTone));
    // Photo skin: scale its channels so its mean colour becomes the custom colour.
    const ref = custom && c.skin === "photo" ? this.human.skinTextureTone(c.body) : null;
    if (custom && ref) {
      const lin = new THREE.Color().setRGB(ref[0], ref[1], ref[2], THREE.SRGBColorSpace);
      a.skin.uAlbedoTint.value.setRGB(custom.r / Math.max(lin.r, 1e-3), custom.g / Math.max(lin.g, 1e-3), custom.b / Math.max(lin.b, 1e-3));
    } else a.skin.uAlbedoTint.value.setRGB(1, 1, 1);
    // Race pattern and eyes.
    const glow = c.skinPattern === "veins" ? 0.6 + c.eyeGlow * 0.6 : c.skinPattern === "crystals" ? 0.4 : 0;
    a.skin.uPattern.value.set(SKIN_PATTERNS[c.skinPattern] ?? 0, c.patternStrength, c.seed * 97, glow);
    if (c.patternColor) a.skin.uAccent.value.set(c.patternColor);
    else a.skin.uAccent.value.copy(a.skin.uTone.value).multiplyScalar(0.3);
    a.eye.uPupil.value.set(PUPILS[c.pupil] ?? 0, 0.5, c.eyeGlow, 0);
    a.skin.uFemale.value = concealedCover ? 0 : c.anatomy && !male ? 1 : 0;
    a.setMorphWeight("expression", c.expressionIntensity);
    if (!c.robot && !c.skeletal) this.applyCostume();
    if (c.robot) {
      const r = c.robotLook, f = ROBOT_FINISHES[r.finish];
      a.setPartColor(["plate"], r.paint);
      a.setPartColor(["trim"], r.trim);
      a.setPartColor(["frame"], r.frame);
      a.setPartColor(["joint"], r.metal);
      a.setPartColor(["glow"], r.glow);
      // Visor glass: near black with a hint of the light colour.
      a.setPartColor(["visor"], new THREE.Color(r.glow).multiplyScalar(0.04));
      a.setPartMaterial(["plate", "trim"], { metalness: f.metalness, roughness: f.roughness, clearcoat: f.clearcoat, clearcoatRoughness: f.clearcoatRoughness });
      a.setPartMaterial(["glow"], { emissiveIntensity: r.glowStrength * 3.2 });
    } else if (c.skeletal) {
      const k = c.skeletalLook;
      a.setPartColor(["bone"], k.bone);
      a.setPartColor(["glow"], k.glow);
      a.setPartMaterial(["bone"], { roughness: 0.3 + k.dryness * 0.6, clearcoat: 0.35 * (1 - k.dryness) });
      a.setPartMaterial(["glow"], { emissiveIntensity: k.glowStrength * 3.2 });
    }
  }

  /** Brings shape, face, skin and clip up to date with the config; overlapping calls are merged. */
  private sync(): Promise<void> {
    if (!this.waiting) {
      const job = this.running.then(() => {
        this.waiting = undefined;
        return this.reconcile();
      });
      this.waiting = job;
      this.running = job.catch(() => {});
    }
    return this.waiting;
  }

  private async reconcile(): Promise<void> {
    const c = this.cfg;
    const h = this.human;
    // Garments and hairstyles with their own data file are loaded the first time they are worn.
    const lazy = new Set(h.runtime.manifest.meshes.filter((m) => m.blob).map((m) => m.name));
    // (Also those the main thread already has: this character's worker may not, when characters share a pack through several workers.)
    const worn = new Set([...c.outfit, c.hair ?? ""].filter((g) => lazy.has(g)));
    await h.loadMeshes([...worn]);
    // Every worn mesh this actor has no scene mesh for yet: also those another character sharing the
    // pack loaded first (loadMeshes only returns what this call loaded).
    const added = this.actor.newMeshes(h.runtime.meshes.filter((m) => worn.has(m.def.name)));
    if (added.length) {
      this.actor.addMeshes(added);
      this.applied.shape = ""; // the next shape must include the new garments
      // They can be shown now (the look was applied before their data existed), so the shape fits them.
      this.applyLook();
    }
    const r = c.robotLook;
    // Robot parts are built with the shape (in the worker when there is one).
    const robotConfig = c.robot ? { head: r.head, ears: r.ears, plating: r.plating, thickness: r.thickness, core: r.core } : null;
    const k = c.skeletalLook;
    const skeletalConfig = c.skeletal && !c.robot ? { robust: k.robust, wear: k.wear, missing: k.missing, jaw: k.jaw, eyes: k.eyes, heart: k.heart, seed: c.seed } : null;
    const shapeKey = JSON.stringify([c.body, c.details, c.shape, c.race, c.race2, c.raceMix, c.raceSize, c.youth, c.deform ?? null, robotConfig, skeletalConfig, this.range ?? null]);
    // Only what is worn is fitted; wearing something the last shape left out needs a new one.
    const needed = this.actor.neededMeshes();
    const unfitted = !!this.shape && needed.some((n) => !this.fittedNames.has(n));
    if (shapeKey !== this.applied.shape || unfitted) {
      h.robotConfig = robotConfig;
      h.skeletalConfig = skeletalConfig;
      h.fit = needed;
      const t0 = performance.now();
      // A skeleton has no soft tissue: it is built from an average-build body of the same height and proportions.
      h.params = skeletalConfig ? { ...c.body, weight: 0.5, muscle: 0.5, cupSize: 0, firmness: 0.5 } : c.youth > 0 ? childParams(c.body, c.youth) : { ...c.body };
      h.race = sanitizeRace({ race: c.race, race2: c.race2, mix: c.raceMix, size: c.raceSize, youth: c.youth });
      h.modifierValues = shapeModifiers(c.shape ?? {}, c.details, this.modifierRanges);
      h.deform = c.deform ? deform(c.deform) : null;
      // The parts and face deltas asked for below, built in the worker with the shape (when there is one).
      const units = EXPRESSIONS[c.expression] ?? {};
      const rig = c.faceRig && !c.robot && !c.skeletal;
      h.extras = c.robot || c.skeletal ? null : { parts: this.partsConfig(), faces: rig ? [] : [...(Object.keys(units).length ? [{ units }] : []), { units: BLINK }], rig };
      h.fitScale = this.fit;
      this.shape = await h.evaluate(this.shape);
      // Outside the height range: the whole body scaled to the nearest limit (once more, with the right scale).
      const fit = this.range ? heightFit(this.bodyHeight(this.shape) / this.fit, this.range) : 1;
      if (Math.abs(fit - this.fit) > 1e-4) {
        h.fitScale = this.fit = fit;
        this.shape = await h.evaluate(this.shape);
      }
      const shape = this.shape;
      this.fittedNames = new Set(needed.filter((n) => {
        const m = h.runtime.meshes.find((x) => x.def.name === n);
        if (!m) return false;
        if (m.stencil) return shape.meshes.has(n);
        return m.def.source.kind === "base" || shape.proxies.has(m.def.source.proxy);
      }));
      this.actor.applyShape(this.shape);
      this.actor.object.position.y = this.actor.groundOffset() + (c.robot || c.skeletal ? this.lift : 0);
      this.height = this.actor.height();
      // Pattern space: feet at 0, body scale, head joint (skin patterns stay sized and placed per body).
      const sk = this.shape.skeleton;
      const head = sk ? sk.heads[sk.names.indexOf("head")] : undefined;
      const ground = this.actor.groundOffset();
      this.actor.skin.uBind.value.set(ground, raceScale(h.race) * (h.deform?.scale ?? 1) * this.fit, head ? head[1] + ground : 1.55, head ? -head[2] : 0);
      // Face frame for painted stubble (same space as the patterns).
      const eyes = eyeCentres(this.shape, h.runtime.meshes);
      if (eyes) {
        const [l, r] = eyes;
        this.actor.skin.uFace.value.set((l[0] + r[0]) / 2, (l[1] + r[1]) / 2 + ground, -(l[2] + r[2]) / 2, Math.hypot(l[0] - r[0], l[1] - r[1], l[2] - r[2]));
      }
      // Joints for the skin detail's flush (one side; the shader mirrors it). Same space as the patterns.
      const s = this.actor.skin, bone = (n: string) => (sk ? sk.heads[sk.names.indexOf(n)] : undefined);
      const at = (out: THREE.Vector4, p: number[] | undefined, radius: number) => (p ? out.set(Math.abs(p[0]), p[1] + ground, -p[2], radius) : out.set(0, 0, 0, 0));
      const k = this.height / 1.7;
      at(s.uKnee.value, bone("calf_l"), 0.065 * k);
      at(s.uElbow.value, bone("lowerarm_l"), 0.05 * k);
      const wrist = bone("hand_l"), elbow = bone("lowerarm_l");
      // The hand's centre: past the wrist, along the forearm.
      at(s.uHand.value, wrist && elbow ? wrist.map((v, i) => v + (v - elbow[i]) * 0.3) : undefined, 0.1 * k);
      this.applied.shape = shapeKey;
      for (const l of this.shapeListeners) l(this.height);
      this.lastUpdateMs = performance.now() - t0;
      this.applyLook();
    }
    const partsKey = c.robot
      ? shapeKey
      : c.skeletal
        ? JSON.stringify([shapeKey, c.horns, c.hornSize, c.hornColor, c.tusks])
        : JSON.stringify([shapeKey, c.hair, this.hidesHair(), c.beard, c.horns, c.hornSize, c.tusks, c.tail, c.tailLength, c.seed, this.costumeParts() ?? null]);
    if (partsKey !== this.applied.parts && this.shape && c.robot) {
      this.applied.parts = partsKey;
      const robot = h.robotParts ?? h.robot(this.shape, r);
      this.lift = robot.lift;
      this.actor.setParts(robot.parts);
      this.actor.object.position.y = this.actor.groundOffset() + this.lift;
      this.applyLook();
    } else if (partsKey !== this.applied.parts && this.shape && c.skeletal) {
      const bones = h.skeletalParts ?? h.skeletal(this.shape, skeletalConfig ?? {});
      // Horns and tusks are bone too: a horned race keeps them.
      const rgb = new THREE.Color(c.hornColor ?? "#d9cfb4").convertLinearToSRGB();
      const extra = c.horns !== "none" || c.tusks > 0 ? await h.parts(this.shape, { seed: c.seed, horns: c.horns, hornSize: c.hornSize, hornColor: [rgb.r, rgb.g, rgb.b], tusks: c.tusks, tail: "none", tailLength: 0, beard: "none", hair: "none" }) : [];
      this.lift = bones.lift;
      this.actor.setParts([...bones.parts, ...extra]);
      this.applied.parts = partsKey;
      this.actor.object.position.y = this.actor.groundOffset() + this.lift;
      this.applyLook();
    } else if (partsKey !== this.applied.parts && this.shape) {
      this.actor.object.position.y = this.actor.groundOffset();
      // Its own task: the shape and look above are already a frame's worth of work.
      await nextTask();
      this.actor.setParts(await h.parts(this.shape, this.partsConfig()));
      this.applied.parts = partsKey;
      this.applyLook();
    }
    const rigged = c.faceRig && !c.robot && !c.skeletal;
    const faceKey = `${shapeKey}|${rigged ? "rig" : c.expression}`;
    if (rigged && faceKey !== this.applied.face && this.shape) {
      await nextTask();
      const rig = await h.faceRig(this.shape);
      const old = this.face;
      this.actor.setMorph("expression", null);
      this.actor.setMorph("blink", null);
      this.actor.setFaceRig(rig);
      // The rig's CPU copy is 7 MB a character and three keeps it after the upload: upload now, let go.
      this.actor.releaseFaceRigData(this.renderer);
      const index = new Map(rig.units.map((u, i) => [u, i]));
      const to = this.unitArray(EXPRESSIONS[c.expression] ?? {}, index);
      // Keep a blend in progress across a shape change (same pack, same unit order).
      this.face = old && old.units.length === rig.units.length ? { ...old, units: rig.units, index } : { units: rig.units, index, from: to.slice(), to, t: 1, blink: this.unitArray(BLINK, index), extra: null, out: new Float32Array(rig.units.length) };
      this.applied.face = faceKey;
    } else if (!rigged && this.face) {
      this.face = null;
      this.actor.setFaceRig(null);
    }
    if (this.face) {
      const target = this.unitArray(EXPRESSIONS[c.expression] ?? {}, this.face.index);
      if (target.some((w, i) => w !== this.face!.to[i])) {
        // Start the next blend from where the face is now.
        const f = this.face, e = ease(f.t);
        for (let i = 0; i < f.from.length; i++) f.from[i] += (f.to[i] - f.from[i]) * e;
        f.to = target;
        f.t = 0;
      }
    }
    if (!rigged && faceKey !== this.applied.face && this.shape) {
      await nextTask();
      const units = EXPRESSIONS[c.expression] ?? {};
      this.actor.setMorph("expression", Object.keys(units).length ? await h.faceDelta(this.shape, units) : null);
      this.actor.setMorph("blink", await h.faceDelta(this.shape, BLINK));
      this.actor.setMorphWeight("expression", c.expressionIntensity);
      this.applied.face = faceKey;
    }
    if (!c.wrinkles) this.actor.setWrinkles(0, 0, 0);
    this.actor.skin.uDetail.value = c.skinDetail ? 1 : 0;
    this.actor.skin.uWet.value = c.skinWetness ?? 0;
    this.actor.tuckCovered = c.clothTuck;
    this.actor.clothMotion = c.clothMotion;
    const living = c.faceAnimation && !c.robot && !c.skeletal;
    if (living && !this.animator) this.animator = new FaceAnimator();
    else if (!living && this.animator) {
      this.animator = null;
      this.actor.aimEyes(null);
    }
    if (this.animator) {
      this.animator.options.blink = c.blink;
      if (this.shape) this.actor.enableEyes();
    }
    await this.actor.setSkinTextures(this.renderer, c.skin === "photo" ? h.skinTextures() : null);
    if (c.animation !== this.applied.animation) {
      const fade = this.fade;
      this.fade = 0;
      // Done only once it plays: a clip that failed to load is tried again with the next change.
      this.applied.animation = c.animation;
      const clip = c.animation
        ? await this.loadClip(c.animation).catch((e: unknown) => {
            if (this.applied.animation === c.animation) this.applied.animation = undefined;
            throw e;
          })
        : null;
      this.actor.play(clip, { fade });
    }
  }
}

/** Resolves in a new task, so the browser can draw a frame between two pieces of work. */
const nextTask = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const drawable = new WeakMap<THREE.Texture, THREE.Texture>();

/** A canvas-backed copy of a raw RGBA data texture (null if the texture is already drawable). */
function drawableTexture(t: THREE.Texture): THREE.Texture | null {
  const img = t.image as { data?: ArrayBufferView; width: number; height: number } | undefined;
  if (!img?.data || !(img.data instanceof Uint8Array) || img.data.length !== img.width * img.height * 4 || typeof document === "undefined") return null;
  let copy = drawable.get(t);
  if (!copy) {
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    canvas.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(img.data.buffer, img.data.byteOffset, img.data.length), img.width, img.height), 0, 0);
    copy = new THREE.CanvasTexture(canvas);
    copy.wrapS = t.wrapS;
    copy.wrapT = t.wrapT;
    copy.repeat.copy(t.repeat);
    copy.offset.copy(t.offset);
    copy.channel = t.channel;
    copy.colorSpace = t.colorSpace;
    drawable.set(t, copy);
  }
  return copy;
}

/** Iris shader factors (hue, saturation and lightness gain on the iris texture) for an sRGB colour. */
export function irisFromColor(hex: string): { hue: number; sat: number; light: number } {
  const hsl = { h: 0, s: 0, l: 0 };
  const c = new THREE.Color(hex);
  const srgb = c.clone().convertLinearToSRGB();
  const max = Math.max(srgb.r, srgb.g, srgb.b), min = Math.min(srgb.r, srgb.g, srgb.b);
  c.getHSL(hsl, THREE.SRGBColorSpace);
  const sat = max > 0 ? (max - min) / max : 0;
  // The iris texture is a mid brown (value ~0.35, saturation ~0.6).
  return { hue: hsl.h, sat: Math.min(1.4, Math.max(0.15, sat / 0.6)), light: Math.min(2.6, Math.max(0.4, max / 0.35)) };
}

/** A child's body on the adult model: the youngest face, a flat chest, slight and little muscle (see YOUTH). */
function childParams(body: HumanParams, youth: number): HumanParams {
  const t = Math.min(1, youth * 2); // full child build from youth 0.5 (about ten) down
  const lerp = (a: number, b: number) => a + (b - a) * t;
  return { ...body, ageYears: ADULT_MIN_AGE, cupSize: lerp(body.cupSize, 0), firmness: lerp(body.firmness, 0.5), muscle: lerp(body.muscle, 0.2), weight: lerp(body.weight, 0.4), proportions: lerp(body.proportions, 0.5) };
}
