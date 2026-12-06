# MetaHuman bases (import-metahuman)

`build_pack.py` turns a MetaHuman export into an actor pack that plays every clip of the human pack.
**The packs it writes are Epic Games MetaHuman content**, under Epic's MetaHuman / Unreal Engine
licence (https://www.metahuman.com/license), not under Actors' licence. Each pack carries a
`LICENSE-METAHUMAN.md`; keep it with every copy. Like every generated pack they are git-ignored.

## Where the exports come from

UE 5.8 with MetaHuman Creator on Arnd's PC builds a preset (Optimized pipeline, MEDIUM quality) and
exports it (`mh_build_export.py`): `meshes/` (face, body, outfit FBX), `hair_cards/` (groom card
meshes), `textures/` (baked PNG maps, hair atlases), `_actor_material_params.json` (hair colour).
The exports so far are on branches of ArndRosemeier/Solvane, in `calibration/assets/metahuman/`:
`claude/metahuman-lorenzo-raw` (Lorenzo), `claude/metahuman-celeste-raw` (Celeste),
`claude/metahuman-grooms` (88 grooms), `claude/metahuman-lorenzo-high` (HIGH quality).

## Build

Needs Python with `bpy` (Blender 4.2+ as a module), numpy and Pillow, and the human pack
(`npm run import:human`) for the skeleton and clips.

```bash
python tools/import-metahuman/build_pack.py --base <export>/lorenzo_raw \
  --out apps/viewer/public/packs/metahuman-lorenzo --id metahuman-lorenzo [--shapes <dir>]
```

`--shapes` takes a folder of further exports of the same MetaHuman topology, one folder each:
every one becomes a morph target `preset/<folder>`, and pairs `<control>_min` / `<control>_max`
become a body slider `body/<control>-min|max` (listed in `extra.metahuman`).

Open `metahuman.html` in the viewer (`npm run dev`): base, clip, outfit and hair toggles, sliders.

## What it does

- Base shape: the body, the face (skin, eyes, teeth, lashes; the eye shell and tear line are left
  out), then the outfit. The Optimized build cuts the skin away under the outfit, so the outfit is
  part of the base, skinned with its own weights, and follows morphs through its nearest skin
  vertices. A bare body needs an export without an outfit.
- Skeleton: the human pack's 53 bones (names, parents, rolls), each joint the mean of a few
  MetaHuman vertices (a cross-section of the limb; mirrored pairs on the midline where the skin is
  cut away). The 342 body and 875 face joints of MetaHuman fold onto them.
- Hair: each groom's card mesh is a proxy on the head's skin triangles.
- Textures: the baked colour, normal (converted to OpenGL green) and roughness maps; meshes are
  tagged `baked`, which `@actors/three` draws with plain PBR (`createBakedSkinMaterial`) instead of
  the procedural skin. UE puts the body on UDIM tile 1; the builder moves it to tile 0.
