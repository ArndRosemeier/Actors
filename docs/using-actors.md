# Using Actors in another project

The character generator ships as six installable packages, attached to each [GitHub release](https://github.com/ArndRosemeier/Actors/releases) as npm tarballs. Nothing is on the public npm registry; npm installs straight from the release URL, and no token is needed.

| Package | What it is |
|---|---|
| `@actors/generator` | `Character`, `CharacterStage`, `CharacterEditor`, `createCharacterGenerator` ([README](../packages/generator/README.md)). Pulls in the three below. |
| `@actors/human` | Human sliders, races, robots, expressions, and the `@actors/human/worker` Web Worker entry. |
| `@actors/three` | three.js adapter (materials, skinning, playback), and `loadLibraryAnimal` for the library animals. |
| `@actors/animal` | Generated animals (dog breeds, squirrel, ...) on a shared quadruped rig, the `@actors/animal/worker` entry, and `@actors/animal/library` (catalogue of the private library animals, see below). Install its tarball separately. |
| `@actors/drone` | Procedural drones from building blocks (`@actors/three` has the matching adapter). Install its tarball separately. |
| `@actors/core` | Renderer-free runtime (pack format, morphs, fitting, retargeting). |

## Install

```bash
npm install three https://github.com/ArndRosemeier/Actors/releases/download/v0.9.0/actors-generator-0.9.0.tgz
```

`@actors/generator` depends on the `core`, `human` and `three` tarballs of the same release, so npm fetches them too, and you can import from all four. For animals or drones, add `.../v0.9.0/actors-animal-0.9.0.tgz` or `.../v0.9.0/actors-drone-0.9.0.tgz` to the same command. `three` (0.180 or newer) is a peer dependency, so your app's copy is used. To upgrade, change both version numbers in the URL.

The packages are ES modules with type declarations, built for bundlers (Vite, webpack, esbuild, Rollup). Use `"moduleResolution": "Bundler"` in your `tsconfig.json`.

## Asset files

The packages contain code only. The character data (mesh, morph targets, skins, wardrobe, hair, animations) is a *pack*: a folder with `human/manifest.json` and the files it points to. `Character.load({ pack })` takes the manifest URL. There are three ways to get one:

1. **Hosted (quickest).** Point at the demo's copy, which allows cross-origin requests:
   ```ts
   pack: "https://arndrosemeier.github.io/Actors/packs/human/manifest.json"
   ```
   It always holds the latest `main` build, which can be newer than the package version you installed. Good for prototypes; pin with option 2 for anything you ship.
2. **Download the matching release** into your app's static folder:
   ```bash
   npx actors-packs              # -> public/packs, matching your installed @actors/generator version
   npx actors-packs static/packs # another folder
   ```
   Then use `pack: "/packs/human/manifest.json"`. It runs again only when the version changes, so it can go in a `postinstall` script. Add the folder to `.gitignore`; the archive is large (wardrobe, 64 hairstyles, CMU mocap), but apps fetch most of it lazily (garments, hair and clips load on first use).
3. **Build it yourself** from this repo with `npm run import:human` and copy `apps/viewer/public/packs`.

## Minimal app (Vite)

```ts
import { createCharacterGenerator } from "@actors/generator";
import HumanWorker from "@actors/human/worker?worker"; // optional: shape changes off the main thread

const { character } = await createCharacterGenerator({
  pack: "/packs/human/manifest.json",
  view: document.getElementById("view")!,
  panel: document.getElementById("panel")!, // omit for no controls
  worker: new HumanWorker(),
});
await character.wear("casual");
await character.play("walk");
```

Using your own three.js scene instead of the stage, or three's `WebGPURenderer` (`materials: nodeMaterials` from `@actors/three/webgpu`, three 0.180 or newer): see [packages/generator/README.md](../packages/generator/README.md).

Other bundlers: create the worker with `new Worker(new URL("@actors/human/worker", import.meta.url), { type: "module" })` (webpack 5), or leave `worker` out to evaluate shapes on the main thread.

## Spawning many characters

Characters on the same pack URL share everything loaded for it (pack, morph targets, garments, clips, textures, shaders), so only the first `Character.load` is slow. Keep that first character (or load one behind a loading screen), pass the same `worker` to every character, and call `await character.compile(renderer, camera, scene)` before adding a new one to the scene so its first frame doesn't stall on shader compilation. Details: [packages/generator/README.md](../packages/generator/README.md#spawning-many-characters-quickly).

## Crowd figures: hundreds of people (0.37.0)

A full character keeps its own buffers for every mesh it shows, several MB a person even at the
crowd level. For crowds in the hundreds, keep a small pool of full characters near the camera and
draw everyone else as **crowd figures**: a few bodies baked once (a build in an outfit, its dress
and colours baked in), drawn as instances and animated on the GPU from the same clips. Node
materials (three's `WebGPURenderer`) only.

Since 0.40.0 crowd figures draw through the game's **surface** (`Surface` from
`@futuremagic/stage`, a peer dependency of `@actors/three`): the one shader the game draws every
solid thing with. Their looks, hair pictures, poses and per-man colours are rows of the surface's
tables, so crowds add no shader of their own. Pass the game's own `Surface`, not a new one.

```ts
import { Character, buildCrowdFigures } from "@actors/generator";
import { nodeMaterials } from "@actors/three/webgpu";
import { Surface } from "@futuremagic/stage";

// Any character can be the workbench; it is dressed back as it was afterwards.
const workbench = await Character.load({ pack, renderer, materials: nodeMaterials, worker });
const figures = await buildCrowdFigures(workbench, {
  surface, // the game's Surface (new Surface() if it has none yet)
  builds: { lean: { gender: 1, muscle: 0.6, weight: 0.32 }, stocky: { gender: 1, muscle: 0.75, weight: 0.6, height: 0.4 } },
  kinds: [
    // A build in an outfit; hats and hairstyles worn or not per man; garment groups recoloured per man.
    { id: "seaman-lean", build: "lean", look: { outfit: ["briefs", "navy-shirt", "navy-jacket", "navy-slops", "navy-neckerchief"], garmentColors: { "navy-jacket": "#1f2a44" } },
      options: ["navy-round-hat", "hair-short02", "hair-short-curls"], tints: [["navy-slops"], ["navy-shirt"]], max: 60 },
  ],
  clips: ["idle", "walk", "lean on rail"],
  fps: 30, // bake rate; the GPU interpolates between frames
});
ship.add(figures.object); // or put each kind's mesh (figures.kinds.get(id).mesh) into its own frame
const man = figures.add("seaman-lean", { skin: "#a87a5a", hair: "#3b2417", tints: ["#c9c1ab", "#e8e2d4"], show: ["navy-round-hat", "hair-short02"] });
man.matrix.compose(position, turn, new THREE.Vector3(1.03, 1.03, 1.03)); // 3 % taller than his build
figures.play(man, "walk", { time: 0.4 });       // phase; `fade` cross-fades from what he plays now
// every frame, after placing the men:
figures.update(dt);
```

- One draw (and one shadow draw) per kind, whatever the number of men. Per man the CPU only
  writes his instance (30 floats) and his palette row a frame.
- Every option (hat, hairstyle) is in the kind's mesh for every man; a man who does not wear it
  draws nothing of it, but the GPU still runs its vertices (hair cards are dense). Few options per
  kind cost less GPU; more kinds cost more memory (about 0.7 MB a kind in the navy wardrobe).
- `figures.pose(man, poseOrActor)` poses a man from outside (procedural motion, or a full
  character's bones as they are) through one of `liveSlots` atlas rows.
- **Handing over** between a crowd man and a full character: `crowdToCharacter(figures, man, character)`
  starts the character on the man's clip at his time and fades him out; `characterToCrowd(figures, man, character)`
  gives the man the character's clip and time (or its pose) and fades him in (hide the character
  after the fade). Both use the same skeleton and clips, so they stand in the same pose; the fade
  is a dither, so nothing is sorted. Place the character where the man stands (`man.matrix`).
- **Full characters with only some levels**: `Character.load({ ..., levels: [0, 1] })` makes no
  crowd-level meshes (and `[2]` no full-detail ones), and keeps `setLod` to those levels.
- Shaders: compile the figures' one material behind your loading screen with the rest
  (`renderer.compileAsync(scene, camera)` after adding `figures.object`).
- Check: `node apps/viewer/scripts/crowd-figures.mjs "http://localhost:5173/crowd.html?compare"`
  (two brig crews, a pool of 12, memory and frame cost).

## Application-owned screen textures

Since 0.8.1, `@actors/three` exports `screenPixels(timeSeconds, data?)` and
`SCREEN_TEXTURE_SIZE` (64). The function returns opaque RGBA8 sRGB pixels,
independent of the garment's colour; an optional buffer is filled and returned
in place. Applications managing their own materials can share one texture per
animation phase across many wearers without porting the pattern generator.

```ts
import { screenPixels, SCREEN_TEXTURE_SIZE } from "@actors/three";
import { DataTexture, SRGBColorSpace } from "three";

const pixels = screenPixels(0);
const phaseTexture = new DataTexture(pixels, SCREEN_TEXTURE_SIZE, SCREEN_TEXTURE_SIZE);
phaseTexture.colorSpace = SRGBColorSpace;
phaseTexture.needsUpdate = true;

// In your application's shared-texture update, e.g. at 12 fps:
screenPixels(elapsedSeconds + phaseOffsetSeconds, pixels);
phaseTexture.needsUpdate = true;
```

For a custom pattern or texture manager, the application owns updates, tint
and disposal. For the built-in pattern, use the scene pool below instead.

## Sharing screen textures (0.9.0)

`ScreenTexturePool` shares four phase textures by default. Advance it once per
scene frame, before updating characters. Each visible phase is generated at most
12 times per second, irrespective of the number of garments. Hidden phases do
no pixel work. Emission tint stays on each material.

```ts
import { ScreenTexturePool } from "@actors/three";
import { nodeMaterials } from "@actors/three/webgpu";
import { Character } from "@actors/generator";

const screenTextures = new ScreenTexturePool(4);
const resident = await Character.load({
  pack, renderer, materials: nodeMaterials, screenTextures,
});
// Pass the same screenTextures to all residents in this scene.
// In the scene loop (once, not once per resident):
screenTextures.update(dt);
for (const character of residents) character.update(dt);
renderer.render(scene, camera);
```

For an existing actor, call `character.actor.setScreenTexturePool(screenTextures)`.
Future garments use that pool too. For a low-level actor, use
`new ThreeActor(runtime, nodeMaterials, { screenTextures })`.
Dispose materials/characters normally: a phase texture is released only after
its last material releases it. Separate pools have separate clocks. A paused
wearer sharing a phase still sees changes caused by active wearers; use
`setScreenTexturePool(null)` for independent animation/pause, or stop advancing
the pool to pause the entire scene. Independent animation resumes on its own
material clock when detached.

`CharacterStage` and `createCharacterGenerator` use a four-phase pool by default
and advance it for you. Characters added to the stage join it; removing one
restores its previous pool. Pass `sharedScreenTextures: false` to keep independent
screens. Direct `Character.load`/`ThreeActor` use independent screens unless a
pool is supplied; `shareWith` inherits its character's pool unless overridden.
The pool is renderer-independent and also works with the regular WebGL kit.
Emissive glTF snapshots and the existing flat-colour crowd LOD are unchanged.

## Riding (horses)

The horse pack (`animals.html?animal=horse` in the viewer) has a `saddle` bone where a rider sits and optional tack meshes (`saddlecloth`, `saddle`, `stirrups`, `bridle`, `bit`, tagged `tack`), hidden until you show them. `Mount` (from `@actors/three`) keeps a human on the saddle through every gait, and `RIDE` (from `@actors/human`) is the seated pose:

```ts
import { Mount } from "@actors/three";
import { RIDE } from "@actors/human";

for (const name of ["saddlecloth", "saddle", "stirrups", "bridle", "bit"]) horse.setVisible(name, true);
const mount = new Mount(horse, character.actor, { pose: RIDE });
horse.play(await runtime.loadClip("trot")); // runtime: the horse pack's runtime
// every frame, after both actors' update(dt):
mount.update();
```

## Cows

The cow pack (`animals.html?animal=cow` in the viewer) is a Braunvieh on the horse rig, so it plays the horse's clips except rearing (idle, eat, sleep, walk, trot, gallop, turns, kick, headbutt, get up, death). Its horns are always-on meshes (`horns`, `horn-tips`) sized by the shape: `horns` 0 hides them in the poll, `hornsLong` sweeps them out like a Highland's. The alpine collar and bell (`collar`, `bell`, tagged `tack` and `bell`) are optional and shown by default in the viewer:

```ts
const cow = await Animal.load<CowShape, CowCoat>("./packs/cow/manifest.json");
cow.setPreset("highland"); // braunvieh, holstein, fleckvieh, hereford, angus, jersey, highland, charolais
cow.shape.udder = 0.8; // -1 small .. 1 large
actor.applyShape(await cow.evaluate());
setFurCoat(fur, cow.coat, cow.shape.size); // pied patches, white face, mealy muzzle, switch colour
for (const name of ["collar", "bell"]) actor.setVisible(name, true);
```

## Chickens

The chicken pack (`animals.html?animal=chicken` in the viewer) is a brown laying hen on Mesh2Motion's bird skeleton, with its own clips: idle, walk, run, peck, scratch, flap and sit. `flap` opens the wings (they are separate surfaces, so they lift off the body).

```ts
const hen = await Animal.load<ChickenShape, ChickenCoat>("./packs/chicken/manifest.json");
hen.setPreset("wyandotte"); // brown, leghorn, australorp, barredRock, sussex, buffOrpington, wyandotte, speckledSussex
hen.shape.comb = 1; // -1 low (rose comb) .. 1 tall (Leghorn)
actor.applyShape(await hen.evaluate());
setFurCoat(fur, hen.coat, hen.shape.size); // drawn feathers: lacing, barring, hackle stripes, mottling
actor.play(await runtime.loadClip("peck")); // runtime: the chicken pack's runtime
```

## Deform: giants (0.21.0)

`deform({ recipe, seed, strength })` (from `@actors/core`) turns a recipe, a seed and a strength 0..1 into a **plan** of plain numbers: how much to grow the whole body (`scale`), each body part's length and girth (`parts`), the skin's colour change (`skin`) and how the clips play (`gait`). The same seed and strength always give the same body, and strength 0 changes nothing. The only recipe so far is `giant`: square-cube proportions (thicker legs and neck for the weight, a heavy jaw, a head that lags behind the body), the look of age (duller, a greyed muzzle, scars) and slower, heavier steps (`rate` = 1/sqrt(scale)).

```ts
import { deform } from "@actors/core";
const plan = deform({ recipe: "giant", seed: 7, strength: 0.8 });   // plan.scale about 2.3
```

The plan is applied where the body lives:

- **People:** `Character.set({ deform: { recipe: "giant", seed: 7, strength: 0.8 } })`, laid over the race (a giantkin can be deformed too). It is built with the shape (in the worker), like the race.
- **Generated animals:** `deformShape(animal.shape, plan, deformRanges(animal.kind))` and `deformCoat(animal.coat, plan)` from `@actors/animal`; assign them back to `animal.params`. Grow the animal's group by `plan.scale` yourself (the shape's `size` is capped by each species).
- **Library animals:** `libraryAnimal.setDeform(plan)` bakes the parts' lengths and girths into a copy of the skin and moves the joints out by as much (every clip plays on the new proportions; the bones keep a scale of 1, so no limb shears when it turns), keeps the feet on the ground, tints the materials with a clone shared by every animal of the same tint (no new shader), and slows `play` by `plan.gait.rate`. Scale `libraryAnimal.object` by `plan.scale`. `setDeform(null)` puts it back. Library rigs name their bones differently; `partOfBone` / `classifyBones` find a bone's part by its name (and a bone with no telling name follows its parent).
- **Feet on the ground (library animals):** `libraryAnimal.setGround((x, z) => groundHeight)` keeps the soles on the host's ground after every `update`, for any size, deform or clip: the body leans to the plane through the planted feet, is lifted so no sole sinks, and the leg bones reach (see `FootGrounding` and `FootingOptions`). The soles are read from the skin, so no rig data is needed. Pass null for the dead, flyers and swimmers. `libraryAnimal.feet?.readings` shows where each sole stands over the ground (for a check). Generated actors and people are GPU-skinned and not covered. Clips are read with scale and turn tracks of non-joint nodes dropped (`ignoreBodyTracks`: a clip keying a plain node's scale shrank the whole animal; a clip left with no tracks at all is no motion and is not offered), each foot's sole is measured from its own lowest point (a rest pose may hold one pair of legs higher), a foot (walking or standing) meets the ground with whichever point the clip holds lowest, a foot counts as planted when it is among the lowest of the pose (so a clip that lifts the whole body still grounds), and a ground more than half a body height from the animal is ignored. Set `libraryAnimal.standing = true` while the animal stands about (idle, feeding) and false while it walks or runs: a standing animal has every foot reached down, so an idle clip that dangles a leg does not leave it hovering.
- **Any skeleton:** `deformBones(plan, boneNames, parents)` and `mergeDeform(shapeOptions, plan, names, parents)` give `ShapeOptions` for `ActorRuntime.evaluate`.

`size` makes a giant awe-inspiring rather than only big: `deform({ recipe: "giant", seed: 7, strength: 1, size: 7 })` grows the body 7 times (up to 24, `MAX_GROWTH`). The proportions follow the size by its logarithm (thicker legs, neck and jaw for the weight, up to 2.5 times the recipe), the gait slows by 1/sqrt(size), the skin stays the strength's. Scale `libraryAnimal.object` (or the animal's group) by `plan.scale` as before. A giant's stride is long and slow: `libraryAnimal.strideSpeed(clip)` is the ground speed at which it plays a walk or run at its own gait (the clip's travel grown with the body and its legs, at `plan.gait.rate`), and `libraryAnimal.pace(speed)` plays the current clip as fast as the ground goes by (within half and double its gait), so the feet neither skate nor hang. Move a giant at about its `strideSpeed` and call `pace` every frame it moves; `LibraryAnimal.gaitRate` is the plan's rate.

What may look wrong: long legs slide their feet (no foot planting), held weapons keep their size, and a giant needs room.

## Locomotion for motion matching (0.38.0)

The human pack has a small motion-matching database: 34 CMU motion capture takes of people walking and running, with starts and stops, turns on the spot, sharp and smooth turns, pivots (turning back on a planted foot), walking backwards and sidestepping, a jog from standing and to a stop, a walk into a run, and a run in tight circles (since 0.39.0). Their category is "Motion matching" and they are named `locomotion <CMU id>`, e.g. `locomotion 69_13`. Each is a whole take with its root motion (in hip heights, like every clip; the take starts at the origin facing +Z), not looped and not cut, because motion matching searches every frame.

Every one of these clips carries `def.motion` (`ClipMotion` in `@actors/core`):

- `contacts`: one digit per frame, which feet are planted (0 none, 1 left, 2 right, 3 both), for foot locking and for the foot features of the search.
- `events`: what happens where (`LocomotionEvent`): `"start"`, `"stop"`, `"turn in place"`, `"turn"` (under 120 degrees while moving) and `"pivot"` (120 degrees or more, or a turn so slow it nearly stops), each with `from` and `to` frames (`to` exclusive), the facing change `angle` in degrees (+ = left), `speed` in hip heights per second, `gait` (`"walk"` or `"run"`) and, for starts, stops and turns on the spot, the `foot` that moves first or comes down last.

Everything is found from the motion (hip speed, facing, feet), not hand-marked; the importer logs what it found per take.

For games that play clips instead of matching, the best instance of each kind is also cut out as a named clip (same category, the same `motion` annotation, a one-sentence `description` with its angle, speed and leading foot). Each keeps its root motion, travel and heading change alike, and begins and ends in a real stand or a steady gait: half a second of standing before a start, after a stop and around a turn on the spot, and half a second of walking or running ending on a heel strike around turns and pivots (the run turns and the walk stop are whole short takes, and the sprinter's start ends while still speeding up, where its take ends). Bones keep `_l`/`_r` names and the pelvis carries the root, so they can be mirrored.

| Clip | What | Source |
| --- | --- | --- |
| `walk start`, `walk stop` | standing into a walk and back, straight ahead (about 1 m/s) | CMU 69_01, 16_33 |
| `run start`, `run stop` | a sprinter's start (to about 6 m/s); a sudden stop from a jog (about 3 m/s) | CMU 143_03, 16_57 |
| `turn left 90`, `turn right 90` | a quarter turn on the spot | CMU 69_16, 69_18 |
| `turn left 180`, `turn right 180` | turning round on the spot (two quarter turns in one go) | CMU 69_16, 69_18 |
| `pivot left`, `pivot right` | walking, turning back on a planted foot, walking on | CMU 69_06 |
| `walk turn left`, `walk turn right` | a sharp quarter turn while walking | CMU 16_17, 69_12 |
| `run turn left`, `run turn right` | a sharp quarter turn while running | CMU 16_41, 16_43 |
| `jog start` | standing straight into a jog (to about 2.9 m/s), leaning in before the first step | CMU 104_08 |
| `walk to run` | standing, three walking steps that speed up into a run (to about 3.7 m/s) | CMU 127_04 |
| `run turn back right` | running, turning back to the right in a tight loop (about a metre in radius) and running on | CMU 139_13 |
| `run turn back left` | the same, mirrored left for right | CMU 139_13, mirrored |

```ts
const takes = runtime.clips.filter((c) => c.category === "Motion matching" && c.name.startsWith("locomotion "));
for (const def of takes) {
  const clip = await runtime.loadClip(def.name);
  const { contacts, events } = def.motion!;
  // build the search features (foot positions and velocities, hip velocity, future trajectory) from clip frames
}
const stop = await runtime.loadClip("walk stop"); // or play a transition as a clip
```

Not in the CMU data, so not here: turning back on a planted foot while running (CMU's runners turn back in loops of one to two metres radius, not on the spot) and stops and starts on a slope. `run turn back left` is the only clip made rather than found: CMU's best left turn-back runs on into a figure of eight, so it is the right one mirrored (`mirrorBvh` in the importer). The CMU takes start with a rest-pose frame; these clips drop it.

## Library animals (WildMesh3D, private)

Besides the generated animals, Actors can load 100 ready-made, rigged and animated animals (64 realistic, 36 stylized: wolf, fox, bears, big cats, deer, horse, cow, elephant, birds, fish, ...; 3,744 clips). They are licensed for Arnd's projects only, so the models are **not** in Actors, its releases or its Pages site: they live in the private repository [ArndRosemeier/PrivateAssets](https://github.com/ArndRosemeier/PrivateAssets) (`wildmesh3d/<id>/<id>.glb`). Actors has the loader and a catalogue of names and facts; the [library page](https://arndrosemeier.github.io/Actors/library.html) lists every animal with its clips.

**Get the files into your game.** Add PrivateAssets as a git submodule (needs access to the private repo, also in CI), and copy the animals you use into your public folder before `dev` and `build`:

```bash
git submodule add https://github.com/ArndRosemeier/PrivateAssets.git vendor/private-assets
```

```js
// scripts/library-animals.mjs ("predev" and "prebuild" in package.json)
import { cpSync, rmSync } from "node:fs";
const USED = ["wolf", "deer", "horse"];
rmSync("public/wildmesh3d", { recursive: true, force: true });
for (const id of USED) cpSync(`vendor/private-assets/wildmesh3d/${id}`, `public/wildmesh3d/${id}`, { recursive: true });
```

Put `public/wildmesh3d/` in `.gitignore`. Shipping the animals inside a built game is fine; committing the files to a public repo, or offering them for download on their own, is not. (A git dependency, `npm i -D git+https://github.com/ArndRosemeier/PrivateAssets.git`, works too, but clones all 270 MB into `node_modules`.)

**Load and play.** `loadLibraryAnimal` (from `@actors/three`) loads an animal once and clones it for every further call, so a herd costs one download:

```ts
import { loadLibraryAnimal } from "@actors/three";

const wolf = await loadLibraryAnimal("wolf", { baseUrl: "./wildmesh3d/", rootMotion: "move" });
scene.add(wolf.object);                      // faces +Z; position and turn wolf.object
wolf.play(wolf.clipFor("walk")!, { fade: 0.3 });

// every frame:
const step = wolf.update(dt);                // advances the clip; returns this frame's ground travel
wolf.updateLod(camera);                      // farther away: animation updated less often, no shadows
```

- `clipNames` lists the clips; clip names differ between rigs ("WalkFast_F", "G0_Walk", "walk_fwd_01"), so `clipFor("idle" | "walk" | "trot" | "run" | "eat" | "sit" | "lie" | "attack" | "hit" | "death" | "swim" | "fly")` picks the plain forward loop (skipping transitions, turns and broken partial clips). `play(name, { fade, loop: false, speed })`; `play(null)` stops.
- `rootMotion`: `"in-place"` (default) keeps the animal on `object` and only reports the travel; `"move"` moves `object` along it, turned by the object's rotation; `"keep"` plays the clips as authored. The travel is the clip's root motion where it has one, and otherwise (most clips walk on the spot) estimated from the planted foot sliding back, so `speedOf(name)` gives a ground speed in m/s for every walk, trot and run (wolf walk 2.0, cat walk 0.5, horse gallop 7.2). With "in-place", steer by moving `object` at `speedOf(clip)` yourself.
- `travelled` sums the steps; `height()` and `size` are the bind-pose size; `dispose()` stops the animal and removes it (shared geometry stays loaded; `clearLibraryCache()` forgets the files).

**Pick animals in code** with the catalogue (no files needed), from `@actors/animal/library`:

```ts
import { LIBRARY_ANIMALS, findLibraryAnimals, libraryAnimal, libraryClips } from "@actors/animal/library";

findLibraryAnimals("deer");          // deer, deer-1, female-deer, raindeer-stylized (a reindeer), red-deer-male
findLibraryAnimals("bird stylized"); // by name, group (mammal, bird, reptile, fish, crustacean) and set
libraryAnimal("horse");              // { name, set, group, rig: "G", size: [0.93, 1.95, 2.86], triangles, mb, clips }
libraryClips("horse", /gallop/i);    // clip names
```

Animals with the same `rig` family share bone names, so their clips play on each other (`animal.mixer.clipAction(other.clip("Idle")!)`).

Quirks: the horse and `donkey-1` are big files (13 MB, 288-bone rigs with tack; `donkey-1` is horse-sized); the crow and mammoth were rescaled; a few clips are partial (only some channels, e.g. the buck's "Walk"; `clipFor` skips them, the library page greys them out); clip names are the pack's own, typos included. To preview the models on the library page, serve PrivateAssets' `wildmesh3d/` folder locally (with CORS) and open `library.html?base=<its URL>` from `npm run dev`.

**Herds in a crowd (0.41.0).** A library animal is a SkinnedMesh with its own materials: right for a few, and a shader of its own beside a game's surface. For herds, or a game that draws everything through `@futuremagic/stage`'s surface, add the animal to `CrowdFigures` instead: `addLibrary` takes it apart into crowd pieces (its pictures layers of the surface's albedo array, its clips baked into the pose atlas), so every animal of a kind is an instance of one draw and adds no shader.

```ts
const deer = await loadLibraryAnimal("red-deer-male", { baseUrl: "./wildmesh3d/" }); // "in-place": walks stay on the spot
const kind = figures.addLibrary("stag", deer, {
  clips: { idle: "Idle", graze: "Idle_Eating", walk: "Walk", run: "Sprint" }, // the names men play them by: the library's clips
  skip: /saddle|bridle/i, // meshes left out (a wild horse has no tack)
  max: 24,
});
const stag = figures.add(kind);
stag.matrix.compose(position, turn, new THREE.Vector3(s, s, s)); // the feet stand on the origin
figures.play(stag, "walk", { speed: groundSpeed / (deer.speedOf("Walk") * s) });
```

- It bakes the animal as loaded (its rest pose; a file whose bind pose differs, meshes with their own bind matrices, and plain meshes hung on a bone, such as antlers, all come out as three draws them). The heaviest bones are kept, at most the atlas's `maxBones` (96 by default): every animal in World's set fits but the horse (169 skinning bones with its mane), whose lightest bones then move with the bone above them (a few centimetres off in its mane).
- Its feet stand on the man's origin in the first clip's first frame; its culling reach comes from that frame too. Fur cards and feathers keep their alpha cut and are drawn from both sides.
- Baking takes 20 to 200 ms on the main thread per kind (all of its clips at `fps`); do it when an animal first comes near, not every frame. `setDeform` sizes are not baked, and `pose` refuses a library kind (it plays its baked clips only).


## MetaHumans (Epic, private)

An alternative to the generated humans: the 20 MetaHuman Creator presets (14 women, 6 men) from Unreal Engine 5.8, with their skin, eyes, teeth, hair cards and default outfit, reshaped by MetaHuman Creator's 29 body controls and animated with the human pack's clips. They are Epic MetaHuman content, so they are **not** in Actors' git history or its package releases: they live in [ArndRosemeier/PrivateAssets](https://github.com/ArndRosemeier/PrivateAssets) under `metahuman/` (built from UE exports by `tools/metahuman-build.mjs` there). Ship them only inside a built game, never as files of their own (check Epic's MetaHuman licence terms before a release); copy them into your game the same way as the library animals (submodule, then copy `metahuman/` into `public/` before `dev`/`build`, git-ignored).

```ts
import { ActorRuntime } from "@actors/core";
import { MetaHuman, MetaHumanSet } from "@actors/three";

const set = await MetaHumanSet.load("./metahuman/");          // controls + character list, once per page
const mh = await MetaHuman.load(set, "Sunita", { hair: true, outfit: true });
scene.add(mh.object);                                         // +Y up, faces +Z, metres, feet at the origin
const runtime = await ActorRuntime.shared("./packs/human/manifest.json");
mh.play(await runtime.loadClip("idle"));                      // any retargetable clip of the human pack
// every frame:
mh.update(dt);
```

- **Body controls.** `mh.controls` lists MetaHuman Creator's body measurements (Height, Chest, Waist, Hip, Inseam, Upper Arm Length, ... in cm; Fat, Muscularity and Masculine/Feminine from -2 to 2) with their range and this character's own value. `mh.setBody({ Height: 182, Waist: 80 })` reshapes body, face, hair cards, outfit and skeleton together; a clip keeps playing on the new proportions. Each control moves the body as the single slider does in MetaHuman Creator: MetaHuman's body solver brings the proportions that statistically come with it (a taller body also gets longer legs). Controls add up linearly, which is close to the solver for a few controls at once and drifts for many at their extremes. `setBody({ ...mh.look.body })` goes back to the preset.
- **Outfit.** Presets wear MetaHuman Creator's default garment (T-shirt and shorts). `mh.setOutfit(false)` takes it off; the whole body then shows in the underwear of its skin texture. `mh.hasOutfit` says whether there is one.
- **Hair** are MetaHuman's hair cards (LOD1) for scalp hair, eyebrows, beard and moustache, with the preset's hair colour from MetaHuman's melanin model; `{ hair: false }` leaves them out. Buzz cuts are strands only in MetaHuman (no cards), so for Etta and Sook-ja the build tool paints them into the scalp of the head texture (hair colour, matte). Eyelashes are the face's own lash cards.
- **Animation.** `play(clip)` retargets an Actors clip (UE bone names, which MetaHumans share) onto the MetaHuman skeleton with the `Retargeter`; the pelvis takes the clip's root motion with "drift" (stays near the origin). No facial animation yet (the face is a still).
- **Games that pose the bones themselves** (0.56.1): `mh.skeleton`, `mh.restMatrix(name)`, `mh.fittedSkeleton` with `METAHUMAN_RETARGET`, `mh.meshes`; call `mh.posed()` after posing (holds, skirt capsules, shells). `mh.setGarmentColor(name, colour)` recolours a worn garment.
- **WebGPU** (0.56.0): set `set.materials = metaHumanNodeMaterials` (from `@actors/three/webgpu`) before loading characters; every MetaHuman then draws with node materials, one shared graph per job (skin, hair cards, iris), and Actors garments with the node cloth. `bakeSkin` and the game exporters still need WebGL.
- Cost: about 8 to 14 MB per character (body ~32k vertices, face ~19k, cards ~20k; textures 2K WebP) plus 20 MB of controls. Shape changes run on the CPU (a few ms per `setBody`), skinning on the GPU as usual.

### MetaHumans from parameters (no preset)

`MetaHuman.create(set, spec)` builds a character from MetaHuman Creator's own parameters instead of a preset: the set's `Neutral` character (MetaHuman Creator's blank template) with

- **face**: `set.faceSliders`, MetaHuman Creator's face model compressed to symmetric sliders per face region (`set.faceGroups`: nose, jaw, eyes...), each moving the region as a whole ("up", "forward", "apart", "tilt") or changing its form ("shape 1..n"). 201 sliders in 15 regions; they rebuild MetaHuman Creator's own presets to about 0.5 mm (median). Values are in standard deviations of the face model (0 = the template; presets sit around ±1 to ±2.6, the viewer offers -6..6). `set.randomFace(spread, random, masculine)` draws a plausible face: with the set's face population (face.json `population`: MetaHuman Creator's own presets fitted onto the sliders) it is the mean face, moved by the population's trend for the body's Masculine/Feminine value (negative = masculine; pass `mh.body["Masculine/Feminine"]` so face and body agree), plus a random mix of the presets' faces, so regions that go together stay together, and a little independent variation per slider (`spread` 1 = as varied as the presets). Without a population every slider is drawn on its own, which gives odd faces. `mh.setFace({...})` changes it live (hair cards follow). **Asymmetry** (optional, symmetric by default): every rigid slider and each region's first shape has a left/right slider `<slider>.lr` (kind `"asym"`): + moves the character's left side as the slider does and the right side the opposite way (`"mouth.up.lr": 1` lifts the left mouth corner and lowers the right). They are 0 unless set; `set.randomFace(spread, random, masculine, asymmetry)` draws them with that spread (0.25 reads as a natural, slight asymmetry).
- **simple sliders** (face.json `simple`, metahuman-data-3 and later): `set.simpleSliders` are the things players care about (Feminine, face width and length, jaw, chin, cheekbones, cheeks, forehead, eye size, spacing, height and tilt, brows, nose width, length and bridge, mouth width, lips, ears), each a fixed mix of the face sliders fitted to that feature over the whole head. `set.simpleValues(face)` reads where a face sits (0 = the average of MetaHuman's own faces, -1..1 covers real faces); `set.withSimple(face, { "eyes.size": 0.5 })` returns the face with those set and every other simple value where it was. A character editor can show only these and keep the face sliders for an expert mode. `set.attractiveFace(random, masculine)` is a random face that looks well: near the average face (averageness is the strongest known cue of attractiveness), a bit more typical of its sex, symmetric, no simple value beyond ±0.35. `set.skinLibrary[i].wrinkles` (0 smooth .. 1 most lined) lets a random character pick young skin.
- **body**: the 29 body controls, as for presets. Their own ranges reach far into extremes (Waist up to 160 cm); `await set.bodyRanges()` gives per control the span of the set's characters, padded, for sliders and random bodies. Set a few controls (Height, Masculine/Feminine, Fat, Muscularity): each one brings the proportions that come with it, so setting many measurements at once overshoots.
- **hair**: any groom of MetaHuman Creator's library (`set.hairLibrary`: scalp hair, eyebrows, beards, moustaches) fitted to the Neutral head, in any colour of MetaHuman's melanin model; `mh.setHair(kind, { groom, melanin, redness, white, roughness } | null)`.
- **eyes**: `set.eyeLibrary` (the presets' irises), optionally recoloured: `mh.setEyes({ iris: "Vivian", colour: "#4a77a8" })`.
- **skin**: MetaHuman Creator's skin system: `texture` = the person's skin detail (`set.skinLibrary`, 153 textures with age, freckles, pores), `tone` 0 (light) .. 1 (dark) and `undertone` 0 (warm, golden) .. 1 (rosy), both continuous: `mh.setSkin({ texture: "042", tone: 0.7, undertone: 0.3 })`. The face texture is the texture's detail times a smooth tone ratio from a small grid of UE's synthesized tones (within 2 to 5 of 255 of UE's own result), composed on the CPU (~50 ms); the body texture is tinted to meet the face where the two meshes join (shoulders). `set.skinTones` gives swatches of the tone grid for a picker.

```ts
const mh = await MetaHuman.create(set, {
  face: set.randomFace(1, Math.random, -1.2), // a face that goes with the masculine body below
  body: { Height: 182, "Masculine/Feminine": -1.2 },
  hair: { hair: { groom: "Hair_S_Casual", melanin: 0.8, redness: 0.2, white: 0, roughness: 0.4 } },
  eyes: { iris: "Ada", colour: "#6c8a4e" },
  skin: { texture: "017", tone: 0.35, undertone: 0.5 },
});
const saved = mh.spec; // the parameters as they are now: create(set, saved) makes the same character again
```

### MetaHumans in a game engine

`exportMetaHumanCharacter(mh, { clips: [{ name: "idle", clip }] })` gives a glb of the character without its Actors garments (body mesh named `body`, face, hair, eyes, parts, skeleton in rest pose, the clips baked at 30 fps); `exportMetaHumanGarments(mh)` gives one glb per worn garment (the skeleton and one skinned mesh named after the garment) with `info`: `layer` (drawing order), `tint` (`colour`, `meanLum`: recolour as tint × texel / meanLum, the whole garment), `hidesBodyVertices` (vertices of `body` to drop when all three of a triangle's are hidden) and `joints`. Bind garments to the character's joints by name. `apps/viewer/scripts/mh-export.mjs <metahuman.html?base=...> <outDir> [spec.json]` runs both for a spec (people, build, hair, outfits). Epic MetaHuman content: ship the files inside a built game only.

For an engine with a joint limit (most game engines skin with 64 to 256 joints), `exportMetaHumanForGame(mh, { clips })` returns `{ character, joints, garments }`: the character as one skinned mesh named `body` (body vertices first, so `hidesBodyVertices` still indexes it) on 84 joints (`GAME_JOINTS`: UE's main body joints, fingers, twists, jaw, eyes; other joints are folded into the nearest kept joint above them, or pass `keep`), the clips baked on those joints, and the garments on the same joints. The root stays at the origin unrotated (the Z-up turn is on a `skeleton` node above it) and the pelvis carries the clip's motion. Textures are JPEG or PNG. `GAME=1 node apps/viewer/scripts/mh-export.mjs ...` writes it for a spec. The set's facial expressions come as morph targets of `body` named `blink`, `mouthOpen`, `smile`, `laugh`, `sad`, `angry`, `surprise`, `fear`, `disgust`, `pain` and `shout` (glTF `extras.targetNames`, sparse accessors: only the vertices each one moves), posed on this character's own face; weights 0..1 add up.

More options of `exportMetaHumanForGame` for a game that builds its characters from a few bases:

- **Baked skin** (`bakeSkin`, on by default): the skin's tone, undertone, race tint and pattern and the eyes' colour are drawn into the albedo on the GPU (`mh.bakeSkin()`, in UV space), so a plain glTF material shows the character as the creator does. MetaHuman Creator's outfit placeholder under the body texture is filled from the skin around it, and UV seams are grown so filtering finds skin. Glow (eyes, patterns) is not baked.
- **Face slider morphs** (`faceMorphs: true`): the 22 simple face sliders as morph targets of `body` named `face:<slider>` (`FACE_MORPH_PREFIX`), each one simple unit from the exported face, sparse. A game shows a face as the base plus the weights; brows and beards come with the same targets.
- **Grooms on their own** (`grooms: "separate"`, or `exportMetaHumanGrooms(mh)`): each groom (scalp hair, brows, beard, moustache, and the peoples' leaf hair and crests) as a glb on the same joints, with the face morphs, the card atlas baked to a grey strand shade (`colour`, `factor`: the material factor for that hair colour; `hairColourFactor(hex)` for another), and a thin scalp cap (last primitive, material `scalp`, alpha BLEND, the hair's colour × 0.55) so skin between the cards reads as hair. `character: false` leaves the character out, for garment or groom runs.
- `apps/viewer/scripts/mh-peoples.mjs <metahuman.html?base=...> <outRoot> [people[-f|-m] ...]` writes one such base per people and sex (`<people>-<f|m>/character.glb`, `garments/<id>.glb` + `.json`, `hair/<id>.glb`, `look.json` with the face sliders' population mean and spread, the grooms, colours, material names and palettes); Solvane's character creation mixes them live.
- `apps/viewer/scripts/mh-features.mjs <metahuman.html?base=...> <peoples dir> [people-<f|m> ...]` adds `features.bin` to each of those bases: how the head moves for each of MetaHuman's own faces. A game mixes them into one new face per character, so faces differ as real ones do (Solvane: `game/src/character/features.rs`). It names vertices of `character.glb`, so run it again after every export.

### Facial expressions

`mh.setExpression({ smile: 0.8, blink: 1 })` poses the face with MetaHuman's own face rig: `set.expressions` lists them (blink, mouthOpen, smile, laugh, sad, angry, surprise, fear, disgust, pain, shout), weights 0..1 that add up, names left out go to 0. The set's `expressions.json` holds, per expression, the deltas of MetaHuman's face joints (FACIAL_*) that its face rig gives for a mix of its raw controls (CTRL_expressions.*), read from a character's head DNA (MetaHuman Creator's DCC export) by PrivateAssets' `tools/metahuman-expressions.py`, which reads the DNA file itself and needs no Epic software. Each character poses its own face joints with them (so lids close on its own eyes, the jaw opens about its own hinge) and keeps the result as morph targets on the face, teeth, lashes, brows and beard, made when an expression is first shown and again after a shape change. The creator page has a Face menu (`?expression=smile`). Without `expressions.json` the face stays still.

### Fantasy peoples on MetaHumans

The ten races of `@actors/human` (human, elf, dwarf, halfling, sylvan, giantkin, orc, goblin, drakeborn, umbral) work on MetaHumans too. MetaHuman Creator only makes humans, so the race is a set of shape passes after its body controls and face sliders (`MetaHumanRace`, `mh.setRace(race | null)`, or `spec.race` in `MetaHuman.create`):

```ts
import { metaHumanRace, randomMetaHumanRaceLook } from "@actors/human";
const look = randomMetaHumanRaceLook({ race: "goblin" });           // build, skin, hair, eyes from the race's palettes
const mh = await MetaHuman.create(set, {
  body: look.body,
  skin: { texture: "012", ...look.skin },                           // tint (an orc's green) and pattern (scales, bark)
  eyes: { colour: look.eyes.colour, glow: look.eyes.glow, pupil: look.eyes.pupil },
  race: metaHumanRace({ race: "goblin", size: 0.5 }, look.woman),
});
```

- **Proportions**: length and girth per joint (MetaHuman's main joints; twist, corrective and FACIAL_* joints follow theirs), the head scaled with all of its joints, and the height in metres (`height`, the race's world-bible range at `size`, 7% less for women) or a plain `scale`. Feet stay on the ground; clips, hair cards, Actors garments and shells follow.
- **Face**: offsets on the simple face sliders (`face`) for what real faces do, and **regions** past real faces (`regions`: a face slider group such as `nose`, `jaw`, `chin`, `brows`, `ears` scaled about a pivot and moved, blended in as MetaHuman blends its regions; two-sided regions are mirrored) for a goblin's nose or an orc's jaw. **Pointed ears** (`ear`): the ear pulled into a tip, up and back for elves, out to the side for goblins.
- **Skin, eyes, hair**: `setSkin({ tint: "#5d7a3a" })` moves the skin's mean colour to a colour no human skin has, keeping its detail; `setEyes({ glow: 0.6, pupil: "slit" })` (round, slit, goat, none); `MetaHumanHair.dye` for hair no melanin makes, `hairFromColour(hex)` turns a palette colour into melanin and redness or a dye. `setSkin({ pattern: { kind, strength, colour, glow?, seed? } })` draws a people's skin pattern (`SKIN_PATTERNS`: scales, bark, spots, stripes, tattoos, veins, crystals, freckles; racepatterns.ts) in 3D on the shaped rest pose, so it has no UV seams and stays on the skin in motion; lips (redder than the neck, in the mouth region) stay bare.
- `metaHumanRace({ race, race2, mix, size }, woman)` makes the race from the same tables as the MakeHuman races (bone groups, head scale, ear tips, face features) plus MetaHuman-only face regions; a crossblood blends them. The creator page has a People section (race, crossblood, mix, size) and a race-aware Random.
- **Parts**: horns, tusks, tails, leaf hair and crests come from `@actors/human`'s `buildParts`, the generated humans' builder: `mh.setParts((body) => buildParts(body, look.parts))` (`randomMetaHumanRaceLook` draws `parts` from the race; beards stay MetaHuman grooms). `mh.partsBody()` hands the builder the shaped body (head and body skin, joints by name, eyes, ears, mouth); the parts are rebuilt whenever the shape changes, and a tail gets its own bone chain under the pelvis. Skin-like parts (tail, crest) take the skin's colour and pattern.

### Actors wardrobe on MetaHumans

`await mh.wear(runtime, ["polo", "future-trousers", "biker-boots"])` dresses any MetaHuman (preset or created) in garments of the Actors human pack (`runtime` = `ActorRuntime.shared(".../human/manifest.json")`, names of its meshes with role `garment`). The set's `makehuman.bin` says where every vertex of the pack's base mesh lies on the neutral MetaHuman (bone-by-bone transfer, then onto the skin), so each garment is fitted with its own binding, follows `setBody`/`setFace`, is skinned to the MetaHuman skeleton (skirts with the pack's leg blending and leg capsules), and hides the skin under it. Take MetaHuman Creator's own outfit off for them (`setOutfit(false)`); `wear(runtime, [])` takes them off.

Layers go on in the order of the list (inner first; a garment worn again keeps its new place), with the pack's `layer:<n>` tags first (an open coat is over a tunic whatever the order). Garments have their pack thickness (`inflate`, along smoothed normals, so armour has volume), skin that opaque garments cover all round is not drawn (`mh.garmentSkinCover`, on by default: a hip coming through a robe in a pose shows the robe behind it, not bare skin), and loose cloth of an inner garment that stands out past an outer one at rest is pulled back under it (`tuckLoose` in `shells.ts`). Gloves take the MetaHuman hand's shape (each point to the nearest skin of its own finger or the palm) and hide the hand to their cuff; helmets and hoods are fitted to the head by one affine map, so they keep their shape, and sit just outside the head mesh; a garment tagged `covers:hair` hides scalp hair and the peoples' horns, leaves and crests. Seated or crouching, cloth past a level thigh's knee turns down about it. `apps/viewer/scripts/mh-penetration.mjs` measures poke-through on MetaHumans of every people (`RACES=`, `BODIES=f,m,F,M`, `OUTFITS=`; outfits from `mh-outfits.json`, which has Solvane's armour tiers), `mh-wardrobe.mjs` takes pictures of them.

To preview, open [metahuman.html](https://arndrosemeier.github.io/Actors/metahuman.html) on the Pages site (Arnd decided on 2026-12-06 that the site may serve the files: the Pages build unpacks the archive named in `apps/viewer/metahuman-data.txt`, a `metahuman-data-<n>` release asset made from PrivateAssets' `metahuman/` without `raw/` and `solvane/`), or locally serve PrivateAssets' `metahuman/` folder (with CORS) and open `metahuman.html?base=<its URL>` from `npm run dev`: character (or "(create)" with a random-character button, face sliders per region, skin, hair, eyes), clip, outfit, Actors wardrobe and a slider per body control.

### Clip libraries outside the pack (Mixamo and other mocap)

A game can play clips that are not in the human pack: a **clip library** is a folder with an `index.json` (the pack's `ClipLibrary` format: rigs with bone names and rest directions, clips with file, frames, loop and root motion) and the clip files beside it. Use it for animation you may not redistribute as files, such as Mixamo mocap (licensed for use inside games, not as files of their own): keep the library in a private place (PrivateAssets `mixamo/clips/` for Arnd's projects), copy it into the game like the MetaHuman files, and never commit it to Actors, its releases or Pages.

```ts
import { ClipLibraryClips } from "@actors/core";

const combat = await ClipLibraryClips.load("./mixamo/clips/index.json"); // names: combat.defs
mh.setClipFingers(true);                 // library clips carry finger poses: fists and weapon grips
mh.play(await combat.loadClip("sns attack (2)"));
// or merge them into a runtime: await runtime.addClipLibrary(url), then runtime.loadClip(name)
```

- Rust: `ClipLibraryClips::load(source, "index.json")` or `ActorRuntime::add_clip_library(source, "index.json")` with any `PackSource`.
- **Making one** from rigged glTF files (FBX first through FBX2glTF): `npx tsx tools/import-makehuman/src/import-clips.ts <spec.json>`, where the spec names the source, licence, input folder, output folder and the clips (`{ name, file, animation?, loop, category?, description?, trim? }`). Mixamo bone names (`mixamorig:Hips`...) are mapped to the UE names Actors and MetaHumans share, fingers included; other rigs pass their own map to `importRigClip` (`tools/import-makehuman/src/rigclip.ts`). Rest directions come from the files' own T-pose, root motion is in hip heights, 30 fps.
- **Fingers.** MetaHumans keep their own relaxed hands for the human pack's clips (their finger curls make claws). `mh.setClipFingers(true)` lets a clip's fingers through, which mocap with proper hands (Mixamo) needs for fists and grips; `false` goes back to the bind pose.
- **Looking at them.** `metahuman.html?base=<metahuman files>&clips=<library index.json>` lists the library's clips in the clip menu (`&fingers=0` keeps the hands still). `node apps/viewer/scripts/clip-reel.mjs "<that URL>" <outDir> [--character Mikel] [--only "a,b"] [--size 480x480] [--view x,y,z,tx,ty,tz]` films each clip as an MP4 with a fixed time step (loops twice), for review pages.

### Weapons in the hand

`mh.hold(weapon, mark, options)` puts a weapon or tool in a hand so it is held the way a person holds it: the weapon becomes a child of the hand bone, its grip lies along the closed fist, the fingers close around the handle by its thickness (they wrap a 2.5 cm dagger grip tighter than a 3.5 cm haft), and a second grip brings the other hand to the weapon by arm IK every frame.

```ts
import { readGripMarks } from "@actors/three";

const sword = await new GLTFLoader().loadAsync("weapons/weapon_short_sword_t1.glb");
const marks = readGripMarks(sword.scene);              // the model's "grip", "grip2", "tip", ... nodes
mh.hold(sword.scene, marks.grip!);                     // right hand
mh.hold(greatsword, marks2.grip!, { second: marks2.grip2 });   // left hand on the second grip by IK
mh.hold(shield, shieldMarks.grip!, { hand: "l", strap: shieldMarks.frames.strap }); // on the forearm
mh.hold(sword.scene, marks.grip!, { tilt: 20 });       // wrist cocked as sword clips want it
mh.release("r");                                       // gives the object back (not disposed)
```

- **Grip marks** (the format the weapon models carry): empty glTF nodes in the weapon, each node's frame a mark. `grip`: where the main hand holds, origin at the centre of the handle inside the fist, +Y along the handle toward the business end (blade tip, axe head, staff top, upper bow limb), +Z the leading edge or striking face (bow: toward the target; shield: the outward face). `grip2`: the second hand (near the pommel of a two-hander, further down a staff or spear). glTF extras `{"thickness": 0.031}` on both: the handle's width in metres where the hand sits. Optional: `tip` (end of the blade or head, for trails), `nock` (bow string), `strap` (shield forearm strap), `sheath` (where it hangs on the body). Simplest: model the weapon with `grip` at the origin, the handle along +Y and the edge along +Z. Without a model file, give a `GripMark` `{ point, axis, edge, thickness }` in the weapon's own space.
- **Options:** `hand` ("r" default, "l"), `turn` (degrees about the handle; 180 puts the edge toward the palm), `tilt` (wrist tilt, see below), `reverse` (reverse grip: the business end below the little finger), `second` (the other hand's mark), `secondTurn`, `secondWeight` (0..1: how much the other hand follows, e.g. 0 while a one-handed clip plays with a staff), `strap` (a shield's strap mark), `bow` (a bow's string, see below).
- **Wrist tilt per weapon style:** motion-capture clips made for a weapon in hand cock the wrist differently per style. `tilt` bends the wrist sideways on top of the clip (positive: the business end leans toward the knuckles, as a fighter points a blade at the foe); the grip on the handle stays the same. Measured on the Mixamo clips: swords, great swords, daggers and staves swung two-handed 20°, axes 25°, a staff carried for casting 0°. `node apps/viewer/scripts/grip-style.mjs <weapon> "<stance clips>" "<swing clips>"` scores tilts for a style from the motion alone: how straight the weapon points at the foe in stances, how square the swings cut, whether the edge leads, and how often it passes through the body or the ground.
- **Shields:** pass the `strap` mark (`readGripMarks(...).frames.strap`) and the shield turns on its handle by itself so the strap lies along the forearm toward the elbow and the board against the back of the hand and arm, face out (`fitStrap` in the core). Without a strap (a buckler, a round centre-grip shield) the fist holds it as a weapon, its face along the knuckles.
- **Bows:** `bow: { string, tip, tip2, nock, arrow }`: the bow's string mesh (hidden and drawn live), its `tip`/`tip2`/`nock` marks and an optional arrow (nock at its origin, +Y toward the head). Each frame the string runs from the limb tips through the drawing hand (between the index and middle fingers) while that hand is behind the string within a bow's reach, and the bow turns a little in the fist so the string's plane takes the hand in; it snaps back when the hand lets go. The arrow shows while the string is drawn, its shaft over the bow hand. `holds.drawn("l")` says how far (0..1), e.g. for the game to loose the arrow. Bows go in the left hand; the right hand draws.
- **How the hand closes** (`@actors/core` grip module, the same maths in Rust `actors_core::grip`): the hand's grip frame runs along the knuckles (so the handle lies diagonally across the palm), 1.2 cm palm-side of the knuckle joints plus the handle's radius. Each finger's palm bone cups a little toward the handle, the first bone turns to cross it square (fingers close side by side), then joint by joint each bone turns until it lies against the handle or reaches its limit. The fingers replace the clip's finger pose for that hand while it holds something.
- **Other skeletons:** `new Holds(rig)` from `@actors/three` works for any skeleton with game-engine hand bones (`hand_r`, `index_metacarpal_r`, `index_01_r` ... `thumb_03_r`, `upperarm_l`, `lowerarm_l`); call `holds.update()` each frame after the animation.
- **Checking a grip:** `metahuman.html?...&weapon=sword` (stand-ins: `sword`, `dagger`, `greatsword`, `axe`, `staff`, `shield`, several with commas, or a `.glb` URL; options per weapon after `@`: `l`, `t20` for a tilt, `u90` for a turn, `rev`, e.g. `sword@t20,shield.glb@l`) and `node apps/viewer/scripts/grip-shot.mjs <weapon> <clip> <seconds> <out.png> [hand|axis|palm|back|body]` for stills; clip-reel films with `&weapon=` in its URL.

## Near-future wardrobe and space suit (0.57.0)

Outfit presets `space-suit`, `space-suit-open`, `crew-*`, `fleet-*`, `city-*`, `jungle-*`, `port-crew` and `workshop` (`packages/generator/src/near-future-outfits.ts`), theme `near-future`. The garments combine like all others: `["fine-knit", "crew-jacket", "slim-trousers", "crew-boots"]`. Shirts (`fine-knit`, `plain-shirt`) go under open jackets; closed jackets replace them. Helmet and visor belong together (`suit-helmet`, `suit-visor`); the helmet sits on the suit's neck ring and the head turns inside it. On MetaHumans: `mh.wear(runtime, outfit.garments)` without the underwear, which nobody sees.

They come from AssetGenerator's `tools/tailor` as an archive on the release `tailored-data-<n>` (`TAILORED_DATA` in `tools/import-makehuman/src/tailored.ts`). To change or add one: build it there, make the bundle (`python -m tools.tailor.bundle`), look at it with `npm run import:tailored -- --bundle <folder>` and `node apps/viewer/scripts/outfit-sheet.mjs`, then attach the archive to a new release and change that line.

## Hero costumes

Capes (that swing in Engine), collars, masks, belts and chest emblems with their finishes: see
[hero-costumes.md](hero-costumes.md).

## Licences and credits

Code is MIT. Most assets are CC0, but some garments and hairstyles are **CC-BY**: if your app shows a character wearing one, credit its author. `character.catalog` carries the credit line for those choices (`credit`), and `NOTICE-ASSETS.md` (also inside each package) lists them all. The CMU motion capture data may be used freely but not resold as data. The library animals (WildMesh3D) are not part of Actors: their licence covers Arnd's own projects only (use, modify, sell games with them; don't redistribute or resell the models themselves).

## Publishing a new version (maintainers)

1. Bump `version` in all `packages/*/package.json` (and `tools/*`, `apps/viewer`) (and the `@actors/*` dependency versions) to the same new number; run `npm install` to update the lockfile.
2. Optionally write the release notes in `docs/releases/<version>.md` (what's new, how to use it); they go under the install line on the release page, and editing the file later updates the page on the next push to `main`.
3. Merge to `main`. The Pages workflow builds the packages, checks them in a fresh Vite app (`npm run check:consumer`), and creates release `v<version>` with the six tarballs and `actors-packs-<version>.tar.gz`. A version that already has a release keeps its tarballs; only its notes are refreshed.

Locally, `npm run build:packages` writes the tarballs to `release/`, and `npm run check:consumer [dir]` installs them into a throwaway app and builds it.
