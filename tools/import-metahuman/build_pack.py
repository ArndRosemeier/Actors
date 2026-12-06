"""Build an actor pack from a MetaHuman export (Epic MetaHuman content).

Run with Blender's Python (bpy 4.2 or newer as a module, or `blender -b -P`):

    python tools/import-metahuman/build_pack.py --base <raw export> --out apps/viewer/public/packs/metahuman \
        [--shapes <dir of presets>] [--human apps/viewer/public/packs/human]

`--base` is a folder as `mh_build_export.py` on the MetaHuman PC writes it (INDEX.md, meshes/,
hair_cards/, textures/, _actor_material_params.json). The pack it writes is a normal actor pack:

* base shape = the MetaHuman body (LOD0 of the Optimized build) followed by its face (skin, eyes,
  teeth, lashes); the eye shell and tear line are left out;
* the skeleton is the human pack's (same bone names, parents and rolls), with every joint placed
  on the MetaHuman as the mean of a few of its vertices, so all of the human pack's clips play on it
  (the manifest's clips point into `../human/`);
* skin weights: MetaHuman's 342 body and 875 face joints folded onto those bones;
* the outfit and every groom (hair cards) are proxies bound to body or head triangles, so they follow
  every morph;
* morph targets: every preset in `--shapes` (a folder per preset with the same Optimized face and
  body FBX) as `preset/<name>`, and body controls `body/<control>` from `<control>_min/_max` pairs;
  `extra.metahuman` lists them for sliders;
* textures: the baked skin, eye, teeth and hair maps, as the meshes' `color`, `normal` and `maskA`
  (roughness in G) with the tag `baked`, which `@actors/three` draws with plain PBR materials.

Everything it writes is derived from Epic Games' MetaHuman content and stays under Epic's licence;
the pack gets a LICENSE-METAHUMAN.md saying so.
"""
import argparse
import glob
import json
import os
import shutil
import struct
import sys

import bpy
import bmesh
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from PIL import Image

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
ap = argparse.ArgumentParser()
ap.add_argument("--base", required=True)
ap.add_argument("--out", required=True)
ap.add_argument("--human", default=os.path.join(os.path.dirname(__file__), "../../apps/viewer/public/packs/human"))
ap.add_argument("--shapes", default=None)
ap.add_argument("--id", default=None)
args = ap.parse_args(argv)
R = os.path.abspath(args.base) + "/"
T = R + "textures/"
OUT = os.path.abspath(args.out) + "/"
os.makedirs(OUT + "textures", exist_ok=True)
os.makedirs(OUT + "targets", exist_ok=True)
human = json.load(open(os.path.join(args.human, "manifest.json")))


# ------------------------------------------------------------------ import
def one(folder, pattern):
    hits = sorted(glob.glob(folder + pattern))
    if not hits:
        raise SystemExit(f"no {pattern} in {folder}")
    return hits[0]


def imp(path):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.fbx(filepath=path)
    return [o for o in bpy.data.objects if o not in before]


def bake_world(o):
    """Apply the cm->m scale of the FBX root to the object's own data."""
    mw = o.matrix_world.copy()
    o.parent = None
    o.matrix_world = mw
    bpy.ops.object.select_all(action='DESELECT')
    o.select_set(True)
    bpy.context.view_layer.objects.active = o
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)


def load_character(folder, with_extras):
    """Body, face (LOD0) and its armature; with_extras: the outfit and grooms too."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    body_objs = imp(one(folder, "meshes/SKM_*BodyMesh.fbx"))
    face_objs = imp(one(folder, "meshes/SKM_*FaceMesh.fbx"))
    arm = [o for o in body_objs if o.type == 'ARMATURE'][0]
    face_arm = [o for o in face_objs if o.type == 'ARMATURE'][0]
    body = [o for o in body_objs if o.type == 'MESH' and o.name.endswith("_LOD0")][0]
    face = [o for o in face_objs if o.type == 'MESH' and o.name.endswith("_LOD0")][0]
    keep = [body, face]
    cloth, grooms = None, {}
    if with_extras:
        outfit = glob.glob(folder + "meshes/*Outfit*.fbx")
        if outfit:
            cloth = [o for o in imp(outfit[0]) if o.type == 'MESH' and o.name.endswith("_LOD0")][0]
            keep.append(cloth)
        for path in sorted(glob.glob(folder + "hair_cards/*_Group*_LOD0.fbx")):
            stem = os.path.basename(path).split("_Card")[0]
            group = os.path.basename(path).split("_Group")[1].split("_")[0]
            grooms[(stem, group)] = [o for o in imp(path) if o.type == 'MESH'][0]
            keep.append(grooms[(stem, group)])
    face_parents = {b.name: (b.parent.name if b.parent else None) for b in face_arm.data.bones}
    for o in list(bpy.data.objects):
        if o.type == 'MESH' and o not in keep:
            bpy.data.objects.remove(o)
    for o in keep:
        bake_world(o)
    bake_world(arm)
    joints = {b.name: np.array(b.head_local) for b in arm.data.bones}
    parents = {b.name: (b.parent.name if b.parent else None) for b in arm.data.bones}
    for k, v in face_parents.items():
        parents.setdefault(k, v)
    return dict(arm=arm, body=body, face=face, cloth=cloth, grooms=grooms, joints=joints, parents=parents)


def to_pack(p):
    """Blender (Z up, -Y forward) -> pack (Y up, +Z forward)."""
    p = np.asarray(p, dtype=np.float64)
    return np.stack([p[..., 0], p[..., 2], -p[..., 1]], -1)


def positions(o):
    co = np.zeros(len(o.data.vertices) * 3)
    o.data.vertices.foreach_get("co", co)
    return to_pack(co.reshape(-1, 3))


def vertex_uvs(o):
    """One UV per vertex (the FBX splits vertices at UV seams, so each has one)."""
    uv = np.zeros((len(o.data.vertices), 2))
    lay = o.data.uv_layers.active.data
    for lp in o.data.loops:
        uv[lp.vertex_index] = lay[lp.index].uv
    return uv


# ------------------------------------------------------------------ the base character
C = load_character(R, True)
body, face = C["body"], C["face"]

# Face parts by where they sit (the FBX's slot names do not match its polygons).
slots = {}
for p in face.data.polygons:
    slots.setdefault(p.material_index, []).append(np.array(p.center))
info = {i: (len(c), np.mean(c, 0), np.min(c, 0), np.max(c, 0)) for i, c in slots.items()}
FACE_PART = {}
skin_i = max(info, key=lambda i: info[i][0])
FACE_PART[skin_i] = "skin"
rest = [i for i in info if i != skin_i]
eyes = [i for i in rest if info[i][3][0] - info[i][2][0] < 0.05 and abs(info[i][1][0]) > 0.015]
for i in eyes:
    FACE_PART[i] = "eye_l" if info[i][1][0] > 0 else "eye_r"
eye_z = np.mean([info[i][1][2] for i in eyes])
rest = [i for i in rest if i not in eyes]
teeth = [i for i in rest if info[i][1][2] < eye_z - 0.03]
if teeth:
    FACE_PART[max(teeth, key=lambda i: info[i][0])] = "teeth"
spans = [i for i in rest if i not in teeth]
if spans:
    FACE_PART[min(spans, key=lambda i: info[i][2][1])] = "lashes"
print("face parts", {i: FACE_PART.get(i, "dropped") for i in info})

nb, nf = len(body.data.vertices), len(face.data.vertices)
BASE_UV = {"body": (vertex_uvs(body), positions(body)), "face": (vertex_uvs(face), positions(face))}
# The outfit is part of the base shape, skinned with its own MetaHuman weights: the Optimized build
# cuts the skin away under it, so there is no torso to bind it to as a proxy.
cloth = C["cloth"]
nc = len(cloth.data.vertices) if cloth is not None else 0
base = np.concatenate([positions(body), positions(face)] + ([positions(cloth)] if cloth is not None else [])).astype(np.float32)
NV = len(base)
NS = nb + nf  # skin vertices (body and face) come first

# ------------------------------------------------------------------ skeleton
HB = human["skeleton"]["bones"]
H_NAMES = [b["name"] for b in HB]
# MetaHuman bone -> human pack bone (anything not listed folds into its nearest listed ancestor)
MH2H = {"pelvis": "pelvis", "spine_01": "spine_01", "spine_02": "spine_01", "spine_03": "spine_02",
        "spine_04": "spine_03", "spine_05": "spine_03", "neck_01": "neck_01", "neck_02": "neck_01", "head": "head"}
for s in "lr":
    for n in ("clavicle", "upperarm", "lowerarm", "hand", "thigh", "calf", "foot", "ball"):
        MH2H[f"{n}_{s}"] = f"{n}_{s}"
    for f in ("thumb", "index", "middle", "ring", "pinky"):
        for i in (1, 2, 3):
            MH2H[f"{f}_{i:02d}_{s}"] = f"{f}_{i:02d}_{s}"
MH2H = {k: v for k, v in MH2H.items() if v in H_NAMES}
# where each human joint (bone head) sits on the MetaHuman
HEAD_AT = {h: mh for mh, h in MH2H.items() if h not in ("spine_01", "spine_03", "neck_01") or mh in ("spine_01", "spine_04", "neck_01")}
parents = C["parents"]


def mapped(name):
    while name and name not in MH2H:
        name = parents.get(name)
    return MH2H.get(name, "pelvis")


# skin weights per base vertex onto human bones
def weights_of(o):
    names = {g.index: mapped(g.name) for g in o.vertex_groups}
    rows = []
    for v in o.data.vertices:
        acc = {}
        for ge in v.groups:
            if ge.weight > 0:
                n = names[ge.group]
                acc[n] = acc.get(n, 0.0) + ge.weight
        rows.append(acc)
    return rows


W = weights_of(body) + weights_of(face) + (weights_of(cloth) if cloth is not None else [])
skinJ = np.zeros((NV, 4), np.uint16)
skinW = np.zeros((NV, 4), np.float32)
dominant = []
for i, acc in enumerate(W):
    top = sorted(acc.items(), key=lambda kv: -kv[1])[:4] or [("pelvis", 1.0)]
    s = sum(w for _, w in top)
    for k, (n, w) in enumerate(top):
        skinJ[i, k] = H_NAMES.index(n)
        skinW[i, k] = w / s
    dominant.append(top[0][0])
dominant = np.array(dominant)
skin_face_verts = np.zeros(NV, bool)
for p in face.data.polygons:
    if FACE_PART.get(p.material_index) == "skin":
        skin_face_verts[[nb + v for v in p.vertices]] = True
skin_verts = skin_face_verts.copy()
skin_verts[:nb] = True


def greedy_units(units, p, keep_min=2, tol=0.0015):
    """Drop whole units (vertex groups) one at a time while that brings their mean closer to p."""
    units = [list(u) for u in units]
    S = np.array([base[u].sum(0) for u in units])
    N = np.array([len(u) for u in units], float)
    alive = np.ones(len(units), bool)
    tot, cnt = S.sum(0), N.sum()
    e = np.linalg.norm(tot / cnt - p)
    while alive.sum() > keep_min and e > tol:
        idx = np.nonzero(alive)[0]
        errs = np.linalg.norm((tot - S[idx]) / (cnt - N[idx])[:, None] - p, axis=1)
        k = int(np.argmin(errs))
        if errs[k] >= e:
            break
        alive[idx[k]] = False
        tot, cnt, e = tot - S[idx[k]], cnt - N[idx[k]], errs[k]
    return sorted(int(v) for i in np.nonzero(alive)[0] for v in units[i]), float(e)


MIRROR = None


def mirror_of():
    """Each skin vertex's mirror image across x = 0 (MetaHuman is symmetric)."""
    from mathutils.kdtree import KDTree
    vs = np.nonzero(skin_verts)[0]
    kd = KDTree(len(vs))
    for i in vs:
        kd.insert(Vector(base[i]), int(i))
    kd.balance()
    m = np.full(NV, -1)
    for i in vs:
        co, j, d = kd.find(Vector((-base[i, 0], base[i, 1], base[i, 2])))
        if d < 0.002:
            m[i] = j
    return m


def joint_ref(p, axis, bones, band=0.012, keep_min=4):
    """Vertices whose mean is (close to) p: a cross-section of the limb at p, trimmed to centre it.
    Where the body is cut away (MetaHuman removes skin under the outfit), any skin around p, in
    mirrored pairs on the midline, so the joint follows the surface it sits between."""
    global MIRROR
    axis = axis / (np.linalg.norm(axis) + 1e-12)
    cand = np.nonzero(skin_verts & np.isin(dominant, bones))[0]
    best = ([], 1e9)
    for b in (band, band * 2, band * 4):
        ring = cand[np.abs((base[cand] - p) @ axis) < b]
        ring = ring[np.linalg.norm(base[ring] - p, axis=1) < 0.2]
        if len(ring) >= keep_min:
            r = greedy_units([[v] for v in ring], p, keep_min)
            if r[1] < best[1]:
                best = r
            if r[1] < 0.003:
                return r
    midline = abs(p[0]) < 0.01
    if midline and MIRROR is None:
        MIRROR = mirror_of()
    for radius in (0.12, 0.2, 0.3, 0.45):
        near = np.nonzero(skin_verts & (np.linalg.norm(base - p, axis=1) < radius))[0]
        if midline:
            units = [[v, MIRROR[v]] for v in near if base[v, 0] > 0.002 and MIRROR[v] >= 0]
            units += [[v] for v in near if abs(base[v, 0]) <= 0.002]
        else:
            units = [[v] for v in near]
        if len(units) < 2:
            continue
        r = greedy_units(units, p, 2)
        if r[1] < best[1]:
            best = r
        if r[1] < 0.004:
            break
    return best


def extreme(bones, direction, depth=0.004):
    """The vertices furthest along `direction` among those of the bones (tips: fingers, toes, skull)."""
    cand = np.nonzero(skin_verts & np.isin(dominant, bones))[0]
    t = base[cand] @ direction
    return sorted(int(v) for v in cand[t > t.max() - depth])


mh_j = {k: to_pack(v) for k, v in C["joints"].items()}
human_rest = {}
hblob = open(os.path.join(args.human, human["blob"]), "rb").read()
hpos = np.frombuffer(hblob, np.float32, human["basePositions"]["count"], human["basePositions"]["offset"]).reshape(-1, 3)
for b in HB:
    human_rest[b["name"]] = (hpos[b["head"]["vertices"]].mean(0), hpos[b["tail"]["vertices"]].mean(0))
children = {b["name"]: [c["name"] for c in HB if c["parent"] == i] for i, b in enumerate(HB)}

bones_out, report = [], []
head_pos = {}
for i, b in enumerate(HB):
    n = b["name"]
    if n in HEAD_AT:
        head_pos[n] = mh_j[HEAD_AT[n]]
    elif n == "Root":
        head_pos[n] = None
    else:
        raise SystemExit(f"no MetaHuman joint for {n}")
for i, b in enumerate(HB):
    n = b["name"]
    hh, ht = human_rest[n]
    hdir = (ht - hh) / (np.linalg.norm(ht - hh) + 1e-9)
    own = [n] + [c for c in children[n]]
    par = [HB[b["parent"]]["name"]] if b["parent"] >= 0 else []
    if n == "Root":
        sole = [k for k in ("foot_l", "foot_r", "ball_l", "ball_r") if k in H_NAMES]
        low = np.nonzero(skin_verts & np.isin(dominant, sole))[0]
        low = low[base[low, 1] < base[low, 1].min() + 0.01]
        head = sorted(int(v) for v in low)
        heel = low[base[low, 2] < np.quantile(base[low, 2], 0.2)] if hdir[2] < 0 else low[base[low, 2] > np.quantile(base[low, 2], 0.8)]
        tail = sorted(int(v) for v in heel)
        bones_out.append(dict(name=n, parent=b["parent"], head={"vertices": head}, tail={"vertices": tail}, roll=b["roll"]))
        continue
    p = head_pos[n]
    # tail: the head of the child the human rig's tail sits on, else a tip of the bone's own vertices
    kids = [c for c in children[n] if np.linalg.norm(human_rest[c][0] - ht) < 0.004]
    tail_p = head_pos[kids[0]] if kids else None
    axis = (tail_p - p) if tail_p is not None else hdir
    hv, he = joint_ref(p, axis, own + par)
    if tail_p is not None:
        tv, te = joint_ref(tail_p, axis, own + [kids[0]] + children.get(kids[0], []))
    else:
        tv = extreme([n], axis / np.linalg.norm(axis)) if n != "head" else extreme(["head"], np.array([0, 1.0, 0]))
        te = 0.0
    report.append((n, round(he * 1000, 1), round(te * 1000, 1), len(hv), len(tv)))
    bones_out.append(dict(name=n, parent=b["parent"], head={"vertices": hv}, tail={"vertices": tv}, roll=b["roll"]))
bad = [r for r in report if r[1] > 8]
print("joints placed; worst head errors (mm):", sorted(report, key=lambda r: -r[1])[:6])

# ------------------------------------------------------------------ blob writer
class Blob:
    def __init__(self):
        self.parts, self.size = [], 0

    def add(self, typ, arr):
        dt = {"f32": np.float32, "u32": np.uint32, "u16": np.uint16, "i16": np.int16, "u8": np.uint8}[typ]
        a = np.ascontiguousarray(np.asarray(arr).ravel(), dt)
        ref = {"offset": self.size, "count": int(a.size), "type": typ}
        b = a.tobytes()
        pad = (-len(b)) % 4
        self.parts.append(b + b"\0" * pad)
        self.size += len(b) + pad
        return ref

    def write(self, path):
        with open(path, "wb") as f:
            for p in self.parts:
                f.write(p)


blob = Blob()


def render_mesh(o, offset, polys, uv_name=None):
    """Split at UV seams: render vertices (base index, uv) and triangles."""
    uvl = (o.data.uv_layers[uv_name] if uv_name else o.data.uv_layers.active).data
    key_of, base_idx, uvs, tris = {}, [], [], []
    for p in polys:
        ids = []
        for li in p.loop_indices:
            v = o.data.loops[li].vertex_index
            u = uvl[li].uv
            k = (v, round(u[0], 5), round(u[1], 5))
            if k not in key_of:
                key_of[k] = len(base_idx)
                base_idx.append(offset + v)
                uvs.append((u[0], u[1]))  # three loads pack textures with flipY, so v stays up
            ids.append(key_of[k])
        for t in range(1, len(ids) - 1):
            # Blender winding is counter-clockwise like glTF; the axis swap keeps handedness.
            tris.append((ids[0], ids[t], ids[t + 1]))
    uvs = np.array(uvs, np.float32)
    # UE lays the body out on UDIM tile 1 (u in 1..2); renderers clamp, so move each mesh to tile 0.
    if len(uvs):
        uvs -= np.floor(uvs.mean(0))
    return np.array(base_idx), uvs, np.array(tris, np.uint32)


# ------------------------------------------------------------------ textures
def rgba(n):
    return np.array(Image.open(T + n + ".png").convert("RGBA")).astype(np.float32) / 255


def save(a, name, fmt="jpg"):
    a = (np.clip(a, 0, 1) * 255).astype(np.uint8)
    path = f"textures/{name}.{fmt}"
    im = Image.fromarray(a)
    im.save(OUT + path, quality=90) if fmt == "jpg" else im.save(OUT + path, optimize=True)
    return path


def normal_gl(n):
    a = rgba(n)[..., :3]
    x = a[..., 0] * 2 - 1
    y = -(a[..., 1] * 2 - 1)
    z = np.sqrt(np.clip(1 - x * x - y * y, 0, 1))
    return save(np.stack([x, y, z], -1) * 0.5 + 0.5, n + "_n")


def rough(n, scale=1.06):
    a = rgba(n)
    r = np.clip(a[..., 1] * scale, 0.05, 1)
    return save(np.stack([np.ones_like(r), r, np.zeros_like(r)], -1), n + "_mr")


def color(n, size=None):
    im = Image.open(T + n + ".png").convert("RGB")
    if size and im.size[0] > size:
        im = im.resize((size, size), Image.LANCZOS)
    path = f"textures/{n}.jpg"
    im.save(OUT + path, quality=90)
    return path


def eye_tex(side):
    s = rgba(f"T_EyeSclera{side}_BC")[..., :3]
    i = rgba(f"T_EyeIris{side}_BC")[..., :3]
    h, w, _ = s.shape
    yy, xx = np.mgrid[:h, :w]
    r = np.hypot(xx - w / 2 + 0.5, yy - h / 2 + 0.5) / w
    RI = 0.16
    u = np.clip((xx - w / 2) / w / RI * 0.5 + 0.5, 0, 1) * (w - 1)
    v = np.clip((yy - h / 2) / h / RI * 0.5 + 0.5, 0, 1) * (h - 1)
    iris = i[v.astype(int), u.astype(int)]
    g = iris.mean(-1, keepdims=True)
    iris = (g + (iris - g) * 0.7) * 0.85
    t = np.clip((RI - r) / 0.012, 0, 1)[..., None]
    ring = np.clip(1 - np.abs(r - RI * 0.97) / 0.012, 0, 1)[..., None]
    return save((s * (1 - t) + iris * t) * (1 - 0.45 * ring), f"eye_{side}")


PARAMS = json.load(open(R + "_actor_material_params.json"))


def groom_params(kind):
    key = {"Goatee": "Beard"}.get(kind, kind)
    for k in (key, kind, "Beard", "Hair"):
        for m in PARAMS.get(k, {}).get("materials", []):
            sc = m.get("scalars", {})
            mel = sc.get("hairMelanin") or sc.get("HairMelanin")
            if mel:
                return mel, sc.get("hairRedness") or sc.get("HairRedness") or 0.0, sc.get("WhiteAmount", 0.0)
    return 0.5, 0.2, 0.0


def melanin_rgb(mel, red):
    light = np.array([0.62, 0.48, 0.32])
    dark = np.array([0.035, 0.028, 0.024])
    t = mel ** 0.7
    return (light * (1 - t) + dark * t) * np.array([1 + 0.6 * red, 1 + 0.1 * red, 1 - 0.3 * red])


def hair_tex(stem):
    kind = stem.split("_")[0]
    mel, red, white = groom_params(kind)
    a = rgba(f"{stem}_CardsAtlas_Attribute")
    cov, seed = a[..., 0], a[..., 2]
    col = melanin_rgb(mel, red) * (0.8 + 0.4 * a[..., 1:2])
    grey = np.clip((seed - (1 - white)) / 0.05, 0, 1)[..., None]
    col = col * (1 - grey) + np.array([0.62, 0.60, 0.58]) * grey
    alpha = np.clip(cov * (3.0 if kind == "Eyebrows" else 1.8), 0, 1)
    mean = (col * alpha[..., None]).sum((0, 1)) / max(alpha.sum(), 1)
    return save(np.concatenate([col, alpha[..., None]], -1), stem + "_cards", "png"), [float(x) for x in mean]


# ------------------------------------------------------------------ meshes
meshes = []


def add_mesh(name, o, offset, polys, role, kind, textures=None, tags=None, source=None, rough_v=None, color_v=None):
    bi, uv, tris = render_mesh(o, offset, polys)
    m = {"name": name, "source": source or {"kind": "base"}, "role": role,
         "baseIndex": blob.add("u32", bi), "uv": blob.add("f32", uv), "indices": blob.add("u32", tris),
         "material": {"kind": kind}}
    if rough_v is not None:
        m["material"]["roughness"] = rough_v
    if color_v is not None:
        m["material"]["color"] = color_v
    if textures:
        m["textures"] = textures
    if tags:
        m["tags"] = tags
    meshes.append(m)
    return m


add_mesh("body", body, 0, list(body.data.polygons), "body", "skin",
         {"color": color("T_Body_BC", 4096), "normal": normal_gl("T_Body_N"), "maskA": rough("T_Body_SRMF")}, ["baked"])
fp = lambda part: [p for p in face.data.polygons if FACE_PART.get(p.material_index) == part]
add_mesh("face", face, nb, fp("skin"), "body", "skin",
         {"color": color("T_Head_LOD3_BC"), "normal": normal_gl("T_Head_LOD3_N"), "maskA": rough("T_Head_LOD3_SRMF")}, ["baked", "face"])
add_mesh("eye_l", face, nb, fp("eye_l"), "eyes", "eye", {"color": eye_tex("L")}, ["baked"], rough_v=0.12)
add_mesh("eye_r", face, nb, fp("eye_r"), "eyes", "eye", {"color": eye_tex("R")}, ["baked"], rough_v=0.12)
add_mesh("teeth", face, nb, fp("teeth"), "bodypart", "teeth", {"color": color("T_Teeth_BC"), "normal": normal_gl("T_Teeth_N")}, ["baked"], rough_v=0.2)
lash = rgba(os.path.basename(sorted(glob.glob(T + "T_Eyelashes_*_Coverage.png"))[0])[:-4])[..., 0]
lash_tex = save(np.concatenate([np.full(lash.shape + (3,), 0.06), np.clip(lash * 2, 0, 1)[..., None]], -1), "lashes", "png")
add_mesh("lashes", face, nb, fp("lashes"), "bodypart", "hair", {"color": lash_tex}, ["lashes"], color_v=[0.06, 0.05, 0.05])

# ------------------------------------------------------------------ proxies (outfit, grooms)
proxies = []
tri_cache = {}


def surface(region):
    """Base triangles of a region ('body' or 'head') for binding proxies."""
    if region in tri_cache:
        return tri_cache[region]
    tris = []
    for p in body.data.polygons if region == "body" else fp("skin"):
        off = 0 if region == "body" else nb
        vs = [off + v for v in p.vertices]
        for t in range(1, len(vs) - 1):
            tris.append((vs[0], vs[t], vs[t + 1]))
    tris = np.array(tris)
    bvh = BVHTree.FromPolygons([tuple(map(float, v)) for v in base], [tuple(map(int, t)) for t in tris])
    tri_cache[region] = (tris, bvh)
    return tri_cache[region]


def bary(p, a, b, c):
    v0, v1, v2 = b - a, c - a, p - a
    d00, d01, d11 = v0 @ v0, v0 @ v1, v1 @ v1
    d20, d21 = v2 @ v0, v2 @ v1
    den = d00 * d11 - d01 * d01 or 1e-12
    v = (d11 * d20 - d01 * d21) / den
    w = (d00 * d21 - d01 * d20) / den
    return np.array([1 - v - w, v, w])


def scale_refs(region):
    vs = np.nonzero(skin_face_verts if region == "head" else skin_verts)[0]
    refs = []
    for axis in range(3):
        a, b = vs[np.argmin(base[vs, axis])], vs[np.argmax(base[vs, axis])]
        refs.append([int(a), int(b), float(abs(base[b, axis] - base[a, axis]))])
    return refs


def add_proxy(name, o, region, role, kind, textures=None, tags=None, color_v=None, rough_v=None):
    tris, bvh = surface(region)
    P = positions(o).astype(np.float64)
    refs = np.zeros((len(P), 3), np.uint32)
    ws = np.zeros((len(P), 3), np.float32)
    offs = np.zeros((len(P), 3), np.float32)
    for i, p in enumerate(P):
        loc, nrm, idx, dist = bvh.find_nearest(Vector(p))
        t = tris[idx]
        w = bary(np.array(loc), *base[t].astype(np.float64))
        refs[i], ws[i] = t, w
        offs[i] = p - (w[0] * base[t[0]] + w[1] * base[t[1]] + w[2] * base[t[2]])
    proxies.append({"name": name, "vertexCount": len(P), "refs": blob.add("u32", refs), "weights": blob.add("f32", ws),
                    "offsets": blob.add("f32", offs), "scaleRefs": scale_refs(region)})
    add_mesh(name, o, 0, list(o.data.polygons), role, kind, textures, tags, {"kind": "proxy", "proxy": name}, rough_v, color_v)


if cloth is not None:
    shape = os.path.basename(sorted(glob.glob(T + "DG_bodyShape*_Shirt_AO.png"))[0]).split("_")[1]
    ao = {part: save(np.repeat(0.50 * (0.35 + 0.65 * rgba(f"DG_{shape}_{part}_AO")[..., :1]), 3, -1), f"cloth_{part}")
          for part in ("Shirt", "Short")}
    shirt_i = {i for i, m in enumerate(cloth.data.materials) if "Shirt" in m.name}
    add_mesh("shirt", cloth, NS, [p for p in cloth.data.polygons if p.material_index in shirt_i], "garment", "cloth",
             {"color": ao["Shirt"], "normal": normal_gl(f"DG_{shape}_Shirt_Normal")}, ["fabric:knit", "metahuman-outfit"], rough_v=0.85)
    add_mesh("shorts", cloth, NS, [p for p in cloth.data.polygons if p.material_index not in shirt_i], "garment", "cloth",
             {"color": ao["Short"], "normal": normal_gl(f"DG_{shape}_Short_Normal")}, ["fabric:smooth", "metahuman-outfit"], rough_v=0.85)
hair_cache = {}
for (stem, group), o in C["grooms"].items():
    if stem not in hair_cache:
        hair_cache[stem] = hair_tex(stem)
    tex, mean = hair_cache[stem]
    kind = stem.split("_")[0]
    tags = ["brows"] if kind == "Eyebrows" else (["beard"] if kind in ("Mustache", "Goatee", "Beard") else ["scalp"])
    add_proxy(stem.lower() + ("" if group == "0" else f"_{group}"), o, "head", "hair", "hair", {"color": tex}, tags, color_v=mean)

# ------------------------------------------------------------------ morph targets
TARGET_MAGIC = 0x54474141


def encode_target(delta):
    """Sparse int16 target (see packages/core/src/target.ts)."""
    mag = np.abs(delta).max(1)
    idx = np.nonzero(mag > 1e-5)[0]
    if len(idx) == 0:
        return None
    d = delta[idx]
    scale = float(np.abs(d).max() / 32767) or 1.0
    dense = len(idx) > NV * 0.6
    if dense:
        idx = np.arange(NV)
        d = delta
    q = np.round(d / scale).astype(np.int16)
    head = struct.pack("<IIIIf", TARGET_MAGIC, 1, len(idx), 1 if dense else 0, scale)
    return head + (b"" if dense else idx.astype(np.uint32).tobytes()) + q.tobytes()


targets, sliders, presets = [], [], []




def matched(o, base_o, key):
    """Positions of `o` in the vertex order of `base_o`: the same MetaHuman topology, but the FBX
    may split a few more or fewer vertices, so vertices are matched by UV (then by position)."""
    pos = positions(o)
    if len(o.data.vertices) == len(base_o[1]):
        return pos
    from mathutils.kdtree import KDTree
    uv, (buv, bpos) = vertex_uvs(o), base_o
    kd = KDTree(len(uv))
    for i, (u, v) in enumerate(uv):
        kd.insert((u, v, 0.0), i)
    kd.balance()
    out = np.zeros_like(bpos)
    for i, (u, v) in enumerate(buv):
        hits = kd.find_n((u, v, 0.0), 4)
        near = [h for h in hits if h[2] < hits[0][2] + 1e-6]
        j = min(near, key=lambda h: np.linalg.norm(pos[h[1]] - bpos[i]))[1]
        out[i] = pos[j]
    print(f"  {key}: matched {len(uv)} vertices to {len(buv)} by UV")
    return out


def shape_of(folder):
    S = load_character(folder, False)
    return np.concatenate([matched(S["body"], BASE_UV["body"], "body"), matched(S["face"], BASE_UV["face"], "face")]).astype(np.float32)


OUTFIT_IDW = None


def outfit_follow(skin_delta):
    """Outfit vertex deltas from the nearest skin vertices' (inverse distance weighted)."""
    global OUTFIT_IDW
    if OUTFIT_IDW is None:
        from mathutils.kdtree import KDTree
        kd = KDTree(NS)
        for i in range(NS):
            if skin_verts[i]:
                kd.insert(Vector(base[i]), i)
        kd.balance()
        idx = np.zeros((nc, 8), int)
        w = np.zeros((nc, 8))
        for j in range(nc):
            hits = kd.find_n(Vector(base[NS + j]), 8)
            idx[j] = [h[1] for h in hits]
            d = np.array([h[2] for h in hits]) + 0.01
            w[j] = (1 / d ** 2) / (1 / d ** 2).sum()
        OUTFIT_IDW = (idx, w)
    idx, w = OUTFIT_IDW
    return (skin_delta[idx] * w[..., None]).sum(1)


def add_target(name, group, pos):
    """pos: body and face positions of the shape (the outfit follows them)."""
    delta = pos - base[:NS]
    if nc:
        delta = np.concatenate([delta, outfit_follow(delta)])
    data = encode_target(delta.astype(np.float32))
    if data is None:
        return False
    file = f"targets/{name.replace('/', '__')}.bin"
    open(OUT + file, "wb").write(data)
    targets.append({"name": name, "group": group, "file": file, "count": int(struct.unpack_from("<I", data, 8)[0])})
    return True


if args.shapes:
    folders = sorted(d for d in glob.glob(os.path.join(args.shapes, "*/")) if glob.glob(d + "meshes/SKM_*FaceMesh.fbx"))
    controls = {}
    for d in folders:
        name = os.path.basename(d.rstrip("/"))
        if name.endswith("_min") or name.endswith("_max"):
            controls.setdefault(name[:-4], {})[name[-3:]] = d
            continue
        pos = shape_of(d)
        if pos is not None and add_target(f"preset/{name}", "preset", pos):
            presets.append(name)
    for ctrl, ends in sorted(controls.items()):
        for end, d in ends.items():
            pos = shape_of(d)
            if pos is not None:
                add_target(f"body/{ctrl}-{end}", "body", pos)
        sliders.append({"name": ctrl, "min": f"body/{ctrl}-min" if "min" in ends else None, "max": f"body/{ctrl}-max" if "max" in ends else None})
    print("targets", len(targets), "presets", len(presets), "controls", len(sliders))

# ------------------------------------------------------------------ manifest
skin = {"joints": blob.add("u16", skinJ), "weights": blob.add("f32", skinW)}
base_ref = blob.add("f32", base)
name = args.id or "metahuman"
blob.write(OUT + "base.bin")
clips = []
for c in human.get("clips", []):
    c = dict(c)
    c["file"] = "../human/" + c["file"]
    clips.append(c)
libs = [dict(l, file="../human/" + l["file"]) for l in human.get("clipLibraries", [])]
manifest = {
    "format": "actors-pack", "version": 1, "id": name, "species": "human", "units": "meters",
    "source": {"name": "Epic Games MetaHuman (" + os.path.basename(R.rstrip("/")) + ")",
               "license": "Epic MetaHuman / Unreal Engine EULA (not CC0): see LICENSE-METAHUMAN.md",
               "url": "https://www.metahuman.com/license"},
    "blob": "base.bin", "vertexCount": int(NV), "basePositions": base_ref,
    "meshes": meshes, "proxies": proxies,
    "skeleton": {"name": "human (MetaHuman joints)", "bones": bones_out}, "skin": skin,
    "targets": targets, "clips": clips,
    "extra": {"metahuman": {"base": os.path.basename(R.rstrip("/")), "presets": presets, "sliders": sliders,
                            "faceVertexOffset": int(nb)}},
}
if libs:
    manifest["clipLibraries"] = libs
json.dump(manifest, open(OUT + "manifest.json", "w"), indent=1)
open(OUT + "LICENSE-METAHUMAN.md", "w").write(
    "# MetaHuman content\n\nEverything in this folder (meshes, skin weights, morph targets, textures) is derived from\n"
    "Epic Games' MetaHuman content (MetaHuman Creator in Unreal Engine 5.8 and its Core Data). It is not\n"
    "covered by the Actors licence: it stays under Epic's MetaHuman / Unreal Engine licence\n"
    "(https://www.metahuman.com/license). Keep this note with every copy.\n")
print("pack", OUT, "vertices", NV, "meshes", len(meshes), "proxies", len(proxies), "bones", len(bones_out),
      "base.bin", blob.size // 1024, "KiB")
