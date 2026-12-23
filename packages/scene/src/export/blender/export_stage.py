# Fixed export script for Stash Stage. Run by the export runner only:
#   blender -b --factory-startup --disable-autoexec --offline-mode --python-exit-code 1 --python export_stage.py -- data.json outdir
# Input is data only (numbers, names made by the adapter, GLB files the adapter wrote). Nothing here runs code from the input.
# Every pose comes from the evaluator; this script only places it. It fails loudly (nonzero exit) on any mismatch.
import json
import math
import os
import sys

import bpy
import numpy as np
from mathutils import Matrix, Quaternion, Vector

# Equal to MAX_DATA_BYTES in plan.ts, which refuses a larger file first with a plain reason.
MAX_DATA_BYTES = 96 * 1024 * 1024


def fail(msg):
    sys.stderr.write("STAGE-EXPORT-ERROR: " + msg + "\n")
    sys.stderr.flush()
    sys.exit(3)


argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
if len(argv) != 2:
    fail("expected: -- data.json outdir")
data_path, out_dir = argv
if os.path.getsize(data_path) > MAX_DATA_BYTES:
    fail("the data file is too large")
with open(data_path, "r", encoding="utf-8") as f:
    data = json.load(f)
if data.get("version") != 2:
    fail("unknown data version")

bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene
sc.render.fps = int(data["fps"])
sc.render.fps_base = 1.0
frames = int(data["frames"])
# Where each sample goes (see ExportData.codes in plan.ts): one time code per sample, in order. Sample i is keyed at
# Blender frame i and moved to its code when the package is finished. Every whole frame of the show is one of them; the
# rest sit a thousandth of a frame (one tick of the stage's clock) before a jump, so a player keeps the pose from before
# the jump until just before it.
codes = data.get("codes")
num = lambda h: isinstance(h, (int, float)) and not isinstance(h, bool) and math.isfinite(h)
if not isinstance(codes, list) or len(codes) != frames or not all(num(c) for c in codes):
    fail("the time codes are not one number per sample")
codes = [float(c) for c in codes]
if frames < 1 or frames > 24 * 61 + 1 + 2 * 24 * 60:
    fail("frame count out of range")
last = codes[-1]
# In order from 0, ending on a whole frame, with every whole frame of the show among them.
if codes[0] != 0 or any(b <= a for a, b in zip(codes, codes[1:])) or last != int(last) or last > 24 * 61 or not set(range(int(last) + 1)) <= set(codes):
    fail("the time codes are not in order inside the show")
last = int(last)
sc.frame_start = 0
sc.frame_end = frames - 1
sc.unit_settings.system = "METRIC"
sc.unit_settings.scale_length = 1.0

show = bpy.data.objects.new("Show", None)
sc.collection.objects.link(show)
# Written into the package so the readback can tell this stage from any other version of it.
show["stash_revision"] = str(data["revision"])
stats = {"members": {}, "notes": []}
# Per armature whose joints change size, per bone: the scale keyed at every frame (see finish).
sized_scales = {}
max_tex = int(data["maxTexturePx"])


def rows4(r):
    return Matrix((r[0:4], r[4:8], r[8:12], r[12:16]))


def key_object(o, mover):
    o.rotation_mode = "QUATERNION"
    prev = None
    for f, v in enumerate(mover):
        q = Quaternion((v[3], v[4], v[5], v[6]))
        if prev is not None and prev.dot(q) < 0:
            q.negate()
        prev = q
        o.location = (v[0], v[1], v[2])
        o.rotation_quaternion = q
        o.scale = (v[7], v[7], v[7])
        o.keyframe_insert("location", frame=f)
        o.keyframe_insert("rotation_quaternion", frame=f)
        o.keyframe_insert("scale", frame=f)


def triangles_of(objs):
    dg = bpy.context.evaluated_depsgraph_get()
    # The glTF importer adds a display shape for bones; it is not part of the model and is not exported.
    shapes = {pb.custom_shape for o in objs if o.type == "ARMATURE" for pb in o.pose.bones if pb.custom_shape}
    n = 0
    for o in objs:
        if o.type != "MESH" or o in shapes:
            continue
        e = o.evaluated_get(dg)
        me = e.to_mesh()
        me.calc_loop_triangles()
        n += len(me.loop_triangles)
        e.to_mesh_clear()
    return n


def textures_of(objs):
    seen, out = set(), []
    for o in objs:
        if o.type != "MESH":
            continue
        for slot in o.material_slots:
            mat = slot.material
            if not mat or not mat.node_tree:
                continue
            for node in mat.node_tree.nodes:
                img = getattr(node, "image", None)
                if node.type != "TEX_IMAGE" or img is None or img.name in seen:
                    continue
                seen.add(img.name)
                w, h = int(img.size[0]), int(img.size[1])
                entry = {"width": w, "height": h}
                if max(w, h) > max_tex:
                    k = max_tex / max(w, h)
                    img.scale(max(1, round(w * k)), max(1, round(h * k)))
                    img.pack()
                    entry = {"width": int(img.size[0]), "height": int(img.size[1]), "downscaledFrom": [w, h]}
                out.append(entry)
    return out


def bone_order(arm):
    order, seen = [], set()

    def visit(b):
        if b.name in seen:
            return
        if b.parent is not None:
            visit(b.parent)
        seen.add(b.name)
        order.append(b)

    for b in arm.data.bones:
        visit(b)
    return order


def pose_node_rest(arm, scales):
    """Pose every bone at the glTF node rest pose, with node scale.

    The importer gives bones the node rest without any scale (positions from unscaled offsets) and puts node scale on
    the pose instead; a file with clips also leaves the pose of their first frame. Set every bone explicitly: no
    offset, no turn, and the node's own scale, which the bone's children inherit. Nodes scaled to near zero hide parts.
    """
    for pb in arm.pose.bones:
        pb.rotation_mode = "QUATERNION"
        pb.location = (0.0, 0.0, 0.0)
        pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        s = scales.get(pb.name)
        pb.scale = (float(s[0]), float(s[1]), float(s[2])) if s else (1.0, 1.0, 1.0)


def animate_skeleton(m, arm, full):
    """Key the evaluator's joint motion. `full` is each bone's armature-space matrix at the node rest pose with scale."""
    j = m["joints"]
    names = j["names"]
    index = {n: k for k, n in enumerate(names)}
    bones = arm.data.bones
    for n in names:
        if n not in bones:
            fail("%s: joint %s did not arrive as a bone" % (m["key"], n))
    A0 = arm.matrix_world.copy()
    A0i = A0.inverted()
    # The node rest pose must put every joint where the evaluator thinks it is (C * model rest).
    worst = 0.0
    for n, head in zip(names, j["restHeads"]):
        got = A0 @ full[n].translation
        worst = max(worst, (got - Vector(head)).length)
    if worst > j["tolerance"]:
        fail("%s: imported skeleton differs from the calibrated one by %.6g model units" % (m["key"], worst))
    order = bone_order(arm)
    # Joints that hide a part by shrinking it, keyed no smaller than OpenUSD can read back (see MIN_JOINT_SCALE in plan.ts).
    floor = j["minScale"]
    # Joint (or nearest joint ancestor) driving each bone; bones above every joint stay at rest.
    driver = {}
    for b in order:
        if b.name in index:
            driver[b.name] = index[b.name]
        else:
            driver[b.name] = driver.get(b.parent.name) if b.parent is not None else None
    rest = {b.name: b.matrix_local.copy() for b in order}
    if "kept" in j:
        return animate_sized(m, arm, full, order, driver, index, rest, floor, A0)
    pbs = arm.pose.bones
    prevq = {}
    for f in range(frames):
        deltas = j["delta"][f]
        P = {}
        for b in order:
            k = driver[b.name]
            X = rows4(deltas[k]) if k is not None else Matrix.Identity(4)
            # The delta moves the joint away from its scaled node rest, not from the importer's unscaled bone rest.
            P[b.name] = A0i @ X @ A0 @ full[b.name]
            if b.parent is not None:
                basis = rest[b.name].inverted() @ rest[b.parent.name] @ P[b.parent.name].inverted() @ P[b.name]
            else:
                basis = rest[b.name].inverted() @ P[b.name]
            loc, rot, scl = basis.decompose()
            q = prevq.get(b.name)
            if q is not None and q.dot(rot) < 0:
                rot.negate()
            prevq[b.name] = rot
            pb = pbs[b.name]
            pb.location = loc
            pb.rotation_quaternion = rot
            pb.scale = [max(x, floor[b.name]) for x in scl] if b.name in floor else scl
            pb.keyframe_insert("location", frame=f)
            pb.keyframe_insert("rotation_quaternion", frame=f)
            pb.keyframe_insert("scale", frame=f)


def np_rows(r):
    return np.array(r, dtype=np.float64).reshape(4, 4)


def np_mat(M):
    return np.array([list(row) for row in M], dtype=np.float64)


def animate_sized(m, arm, full, order, driver, index, rest, floor, A0):
    """Key a skeleton whose clips change joint sizes, from each joint's whole matrix (`kept`, import space).

    Blender's matrices are single precision, and a delta from a joint at a tiny rest scale loses the joint's place, so
    the poses are composed here in double precision and only each bone's own local motion goes to Blender.
    """
    j = m["joints"]
    A0n = np_mat(A0)
    A0in = np.linalg.inv(A0n)
    rest_w = [np_rows(r) for r in j["rest"]]
    if len(rest_w) != len(j["names"]):
        fail("%s: the skeleton's rest does not match its joints" % m["key"])
    rest_wi = [np.linalg.inv(r) for r in rest_w]
    # Each bone in its driving joint's frame at rest. A joint's own bone is the joint turned (the importer's bone axes)
    # with its head on the joint (checked above): kept a pure turn, its place cannot drift by the rest scale's inverse.
    rel = {}
    axes = 0.0
    for b in order:
        k = driver[b.name]
        if k is None:
            rel[b.name] = None
            continue
        here = rest_wi[k] @ (A0n @ np_mat(full[b.name]))
        if b.name in index:
            u, _, vt = np.linalg.svd(here[:3, :3])
            turn = u @ vt
            if np.linalg.det(turn) < 0:
                fail("%s: bone %s is mirrored against its joint" % (m["key"], b.name))
            axes = max(axes, float(np.abs(here[:3, :3] - turn).max()))
            here = np.eye(4)
            here[:3, :3] = turn
        rel[b.name] = here
    if axes > 1e-3:
        fail("%s: a bone's axes are not its joint's, turned (off by %.3g)" % (m["key"], axes))
    rest_n = {n: np_mat(M) for n, M in rest.items()}
    rest_ni = {n: np.linalg.inv(M) for n, M in rest_n.items()}
    full_n = {n: np_mat(M) for n, M in full.items()}
    pbs = arm.pose.bones
    if arm.name in sized_scales:
        fail("%s: two skeletons share the name %s" % (m["key"], arm.name))
    keyed = sized_scales[arm.name] = {b.name: [] for b in order}
    prevq = {}
    worst = 0.0
    worst_at = None
    for f in range(frames):
        kept = j["kept"][f]
        P = {}
        for b in order:
            k = driver[b.name]
            # Bones above every joint stay at rest.
            P[b.name] = full_n[b.name] if k is None else A0in @ np_rows(kept[k]) @ rel[b.name]
            if b.parent is not None:
                basis = rest_ni[b.name] @ rest_n[b.parent.name] @ np.linalg.inv(P[b.parent.name]) @ P[b.name]
            else:
                basis = rest_ni[b.name] @ P[b.name]
            loc, rot, scl = Matrix(basis.tolist()).decompose()
            # A bone keys a place, a turn and a size along its own axes: anything else (shear) would be lost silently.
            back = np_mat(Matrix.LocRotScale(loc, rot, scl))
            size = max(abs(scl[0]), abs(scl[1]), abs(scl[2]), 1e-12)
            err = float(np.abs(back[:3, :3] - basis[:3, :3]).max()) / size
            if err > worst:
                worst, worst_at = err, (b.name, f)
            q = prevq.get(b.name)
            if q is not None and q.dot(rot) < 0:
                rot.negate()
            prevq[b.name] = rot
            pb = pbs[b.name]
            pb.location = loc
            pb.rotation_quaternion = rot
            pb.scale = [max(x, floor[b.name]) for x in scl] if b.name in floor else scl
            pb.keyframe_insert("location", frame=f)
            pb.keyframe_insert("rotation_quaternion", frame=f)
            pb.keyframe_insert("scale", frame=f)
            keyed[b.name].append(tuple(float(x) for x in pb.scale))
    if worst > 1e-4:
        fail("%s: bone %s cannot keep its shape at frame %d (it would shear by %.3g)" % (m["key"], worst_at[0], worst_at[1], worst))


def add_model(m):
    key = m["key"]
    path = os.path.join(os.path.dirname(data_path), m["glb"])
    before = set(bpy.data.objects)
    actions_before = set(bpy.data.actions)
    # Bones at the node rest pose, the same rest the evaluator calibrates against. Guessing a bind pose from the
    # inverse bind matrices mis-scales rigs whose skeleton sits under a scaled node (centimetre rigs).
    bpy.ops.import_scene.gltf(filepath=path, guess_original_bind_pose=False)
    new = [o for o in bpy.data.objects if o not in before]
    if not new:
        fail("%s: the model imported nothing" % key)
    for a in [a for a in bpy.data.actions if a not in actions_before]:
        bpy.data.actions.remove(a)
    for o in new:
        if o.animation_data:
            o.animation_data_clear()
    # A part parented to a bone: Blender draws it from the bone's tip, so the importer moves it back by the bone's
    # length. But it gives the bone the file's length divided by the skeleton's largest scale, and moves the part back
    # by the file's length: under a scaled skeleton (a centimetre rig) the part lands off by the difference, 0.99 of
    # the bone's length for a scale of 0.01. Move it back by the bone's own length. (Its clip keys are dropped above.)
    for o in new:
        p = o.parent
        if o.parent_type == "BONE" and p is not None and p.type == "ARMATURE" and o.parent_bone in p.data.bones:
            # A skeleton mirrored along all three axes has no positive scale to divide by, and the importer's length
            # for it is neither this rule's nor its size's (both measured 1 to 2 mm off on a small figure), so such a
            # part cannot be placed where the model draws it.
            if max(p.scale) <= 0:
                fail("%s: a part hangs from a joint of a skeleton mirrored along all three axes, which Blender's importer places off where the model draws it" % key)
            o.location.y -= p.data.bones[o.parent_bone].length * (1.0 - max(p.scale))
    # Every skeleton starts at its node rest pose, whatever the importer left on it.
    scales = m.get("nodeScales", {})
    for o in new:
        if o.type == "ARMATURE":
            pose_node_rest(o, scales)
    mover = bpy.data.objects.new(key, None)
    mover["stash_member"] = str(m["id"])
    fit = bpy.data.objects.new(key + "_fit", None)
    sc.collection.objects.link(mover)
    sc.collection.objects.link(fit)
    mover.parent = show
    fit.parent = mover
    fit.matrix_basis = rows4(m["fit"])
    arm = None
    if "joints" in m:
        first = m["joints"]["names"][0]
        arms = [o for o in new if o.type == "ARMATURE" and first in o.data.bones]
        if len(arms) != 1:
            fail("%s: expected one skeleton holding the calibrated joints, found %d" % (key, len(arms)))
        arm = arms[0]
    bpy.context.view_layer.update()
    # Record the skeleton's import placement before reparenting; armature space is unchanged by the reparent.
    if arm is not None:
        full = {pb.name: pb.matrix.copy() for pb in arm.pose.bones}
        animate_skeleton(m, arm, full)
    for o in new:
        if o.parent is None:
            o.parent = fit
            o.matrix_parent_inverse = Matrix.Identity(4)
    key_object(mover, m["mover"])
    stats["members"][m["id"]] = {
        "key": key,
        "triangles": triangles_of(new),
        "joints": len(arm.data.bones) if arm else sum(len(o.data.bones) for o in new if o.type == "ARMATURE"),
        "textures": textures_of(new),
    }


def add_text(m):
    key = m["key"]
    cu = bpy.data.curves.new(key + "_curve", "FONT")
    cu.body = m["text"]
    cu.align_x = "CENTER"
    cu.size = 1.0
    cu.extrude = 0.06
    src = bpy.data.objects.new(key + "_src", cu)
    sc.collection.objects.link(src)
    bpy.context.view_layer.update()
    dg = bpy.context.evaluated_depsgraph_get()
    me = bpy.data.meshes.new_from_object(src.evaluated_get(dg))
    bpy.data.objects.remove(src)
    bpy.data.curves.remove(cu)
    if len(me.vertices) == 0:
        fail("%s: the lettering produced no shape" % key)
    xs = [v.co.x for v in me.vertices]
    ys = [v.co.y for v in me.vertices]
    zs = [v.co.z for v in me.vertices]
    h = max(ys) - min(ys)
    c = Vector(((max(xs) + min(xs)) / 2, min(ys), (max(zs) + min(zs)) / 2))
    s = float(m["heightM"]) / h
    # Font lies in XY facing +Z; stand it up facing the viewer (-Y), feet at the origin.
    me.transform(Matrix.Rotation(math.radians(90), 4, "X") @ Matrix.Scale(s, 4) @ Matrix.Translation(-c))
    mat = bpy.data.materials.new(key + "_mat")
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (*m["color"], 1.0)
    me.materials.append(mat)
    mover = bpy.data.objects.new(key, None)
    mover["stash_member"] = str(m["id"])
    mover["stash_text"] = str(m["text"])
    sc.collection.objects.link(mover)
    mover.parent = show
    ob = bpy.data.objects.new(key + "_text", me)
    sc.collection.objects.link(ob)
    ob.parent = mover
    key_object(mover, m["mover"])
    width = (max(xs) - min(xs)) * s
    stats["members"][m["id"]] = {"key": key, "triangles": triangles_of([ob]), "joints": 0, "textures": [], "textWidthM": width}


for m in data["members"]:
    if m["kind"] == "model":
        add_model(m)
    elif m["kind"] == "text":
        add_text(m)
    else:
        fail("unknown member kind")

sc.frame_set(0)
usdz = os.path.join(out_dir, "stage.usdz")
bpy.ops.wm.usd_export(
    filepath=usdz,
    export_animation=True,
    export_armatures=True,
    export_materials=True,
    generate_preview_surface=True,
    convert_orientation=True,
    export_custom_properties=True,
    export_global_up_selection="Y",
    export_global_forward_selection="NEGATIVE_Z",
    # Turns as quaternions (an orient op), never Euler angles: a player joins two Euler samples angle by angle, which
    # spins a turn that crosses 180 degrees the long way round between two frames.
    xform_op_mode="TOS",
)
if not os.path.exists(usdz):
    fail("the USDZ was not written")


def finish(path):
    """Rewrite the package's motion with OpenUSD where Blender's writer cannot say it; the package is unpacked,
    rewritten and packed again.

    - Joint scales: Blender writes a skeleton's scales as half floats through OpenUSD's sparse writer, which treats a
      change below about 0.01 as none and holds the earlier size: a slow or small change of size would play frozen.
      Each skeleton that changes size gets one sample per frame instead.
    - Samples: sample i is keyed at frame i and moved to its time code (data codes), so a member shown at a cut, or a
      step key, keeps its old value until one tick before it and does not grow or turn over the frame before it.
    - Turns: every quaternion sample is put on the same side as the one before it, in time order. Both are one turn,
      but a player that joins them without taking the short way spins the member all the way round between them.
    """
    import shutil
    import zipfile
    from pxr import Gf, Sdf, Usd, UsdSkel, UsdUtils, Vt
    work = os.path.join(out_dir, "_dense")
    if os.path.exists(work):
        shutil.rmtree(work)
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        for n in names:
            if os.path.isabs(n) or ".." in n.replace("\\", "/").split("/"):
                fail("the USDZ holds a file outside itself")
        z.extractall(work)
    root = os.path.join(work, names[0])
    stage = Usd.Stage.Open(root)
    done = set()
    for p in stage.Traverse():
        if not p.IsA(UsdSkel.Skeleton):
            continue
        # The armature is the skeleton's SkelRoot, named as the armature; its bones are the exporter's own names.
        sr = p.GetParent()
        while sr and not sr.IsA(UsdSkel.Root):
            sr = sr.GetParent()
        name = sr.GetName() if sr else None
        if name not in sized_scales:
            continue
        if name in done:
            fail("the skeleton %s appears twice in the package" % name)
        keyed = sized_scales[name]
        src = UsdSkel.BindingAPI(p).GetAnimationSourceRel().GetTargets()
        anim = UsdSkel.Animation(stage.GetPrimAtPath(src[0])) if len(src) == 1 else None
        if not anim:
            fail("the skeleton %s has no animation in the package" % name)
        joints = [str(t).split("/")[-1] for t in anim.GetJointsAttr().Get() or []]
        # Every joint is one of its bones, each written once, and every bone is a joint: nothing is left as thinned.
        if sorted(joints) != sorted(keyed) or len(set(joints)) != len(joints):
            fail("the skeleton %s does not hold the joints that were keyed" % name)
        if any(len(v) != frames for v in keyed.values()):
            fail("the skeleton %s was not keyed on every frame" % name)
        attr = anim.GetScalesAttr()
        for f in range(frames):
            attr.Set(Vt.Vec3hArray([Gf.Vec3h(*keyed[n][f]) for n in joints]), Usd.TimeCode(f))
        done.add(name)
    if done != set(sized_scales):
        fail("a skeleton that changes size was not found in the package")
    if len(stage.GetLayerStack(includeSessionLayers=False)) != 1:
        fail("the package's motion is not all in one layer")
    for p in stage.Traverse():
        for a in p.GetAttributes():
            ts = a.GetTimeSamples()
            if not ts:
                continue
            # Every sample Blender wrote is one of the plan's (a whole Blender frame inside the samples), moved to its code
            # in order; a code is never before the frame it moves from, so the latest go first and none is overwritten.
            if any(t != int(t) or not (0 <= t < frames) for t in ts):
                fail("%s has a sample outside the show" % a.GetPath())
            vals = [(int(t), a.Get(Usd.TimeCode(t))) for t in ts]
            for t in ts:
                a.ClearAtTime(Usd.TimeCode(t))
            for i, v in vals:
                a.Set(v, Usd.TimeCode(codes[i]))
            tn = a.GetTypeName()
            if tn.scalarType in (Sdf.ValueTypeNames.Quatf, Sdf.ValueTypeNames.Quatd, Sdf.ValueTypeNames.Quath):
                same_side(a, tn.isArray)
    stage.SetEndTimeCode(last)
    stage.GetRootLayer().Save()
    os.remove(path)
    if not UsdUtils.CreateNewUsdzPackage(Sdf.AssetPath(root), path):
        fail("the USDZ could not be packed again")
    shutil.rmtree(work)


def same_side(a, is_array):
    """Put each quaternion sample of an attribute on the same side as the sample before it, in time order."""
    prev = None
    for t in a.GetTimeSamples():
        v = a.Get(Usd.TimeCode(t))
        qs = list(v) if is_array else [v]
        if prev is not None and len(prev) == len(qs):
            flipped = False
            for i, q in enumerate(qs):
                p = prev[i]
                if p.GetReal() * q.GetReal() + Gf.Dot(p.GetImaginary(), q.GetImaginary()) < 0:
                    qs[i] = -q
                    flipped = True
            if flipped:
                a.Set(type(v)(qs) if is_array else qs[0], Usd.TimeCode(t))
        prev = qs


from pxr import Gf, Usd  # noqa: E402  (Blender's own OpenUSD, used by finish and same_side)

finish(usdz)
stats["blender"] = bpy.app.version_string
with open(os.path.join(out_dir, "stats.json"), "w", encoding="utf-8") as f:
    json.dump(stats, f)
