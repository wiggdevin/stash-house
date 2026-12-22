# Reopens an exported USDZ with OpenUSD (pxr, bundled with Blender) and samples transforms, without importing it into
# Blender: what a player reads, not what Blender thinks. Run by the export runner only:
#   blender -b --factory-startup --disable-autoexec --offline-mode --python-exit-code 1 --python readback_usd.py -- query.json out.json
# query.json: {"usdz": path, "frames": [int], "members": {key: [joint names]}}
# out.json per member: mesh and face counts, skinned meshes bound to the skeleton, and per frame the world position,
# rotation (xyzw) and scale of the member root plus the world position of each requested joint.
import json
import sys

from pxr import Gf, Usd, UsdGeom, UsdSkel


def fail(msg):
    sys.stderr.write("STAGE-READBACK-ERROR: " + msg + "\n")
    sys.exit(3)


argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
if len(argv) != 2:
    fail("expected: -- query.json out.json")
with open(argv[0], "r", encoding="utf-8") as f:
    q = json.load(f)
try:
    stage = Usd.Stage.Open(q["usdz"])
except Exception:
    stage = None
if stage is None:
    fail("the package did not open")

meta = {
    "upAxis": str(UsdGeom.GetStageUpAxis(stage)),
    "metersPerUnit": UsdGeom.GetStageMetersPerUnit(stage),
    "timeCodesPerSecond": stage.GetTimeCodesPerSecond(),
    "startTimeCode": stage.GetStartTimeCode(),
    "endTimeCode": stage.GetEndTimeCode(),
    "defaultPrim": str(stage.GetDefaultPrim().GetPath()) if stage.GetDefaultPrim() else None,
}

by_name = {}
for prim in stage.Traverse():
    by_name.setdefault(prim.GetName(), []).append(prim)

skel_cache = UsdSkel.Cache()
out = {"meta": meta, "members": {}}
for key, joint_names in q["members"].items():
    prims = [p for p in by_name.get(key, []) if p.IsA(UsdGeom.Xformable)]
    if len(prims) != 1:
        fail("member %s: expected one prim, found %d" % (key, len(prims)))
    mover = prims[0]
    skels = [p for p in Usd.PrimRange(mover) if p.IsA(UsdSkel.Skeleton)]
    want = set(joint_names)
    skel = None
    for p in skels:
        tokens = [str(t).split("/")[-1] for t in UsdSkel.Skeleton(p).GetJointsAttr().Get() or []]
        if want and want.issubset(tokens):
            skel = (p, tokens)
    if want and skel is None:
        fail("member %s: no skeleton holds the requested joints" % key)
    bound = 0
    meshes = 0
    faces = 0
    for p in Usd.PrimRange(mover):
        if p.IsA(UsdGeom.Mesh):
            meshes += 1
            faces += len(UsdGeom.Mesh(p).GetFaceVertexCountsAttr().Get() or [])
        if p.IsA(UsdGeom.Mesh) and p.HasAPI(UsdSkel.BindingAPI):
            targets = UsdSkel.BindingAPI(p).GetSkeletonRel().GetTargets()
            if skel is not None and skel[0].GetPath() in targets:
                bound += 1
    # The member's rest geometry in its own frame (Blender axes, Z up) at frame 0: every mesh point through the
    # transforms between the mesh and the member root, without the member root's own transform.
    xf0 = UsdGeom.XformCache(Usd.TimeCode(0))
    lo = [float("inf")] * 3
    hi = [float("-inf")] * 3
    for p in Usd.PrimRange(mover):
        if not p.IsA(UsdGeom.Mesh):
            continue
        rel, _ = xf0.ComputeRelativeTransform(p, mover)
        for v in UsdGeom.Mesh(p).GetPointsAttr().Get(Usd.TimeCode(0)) or []:
            w = rel.Transform(Gf.Vec3d(v[0], v[1], v[2]))
            for a in range(3):
                lo[a] = min(lo[a], w[a])
                hi[a] = max(hi[a], w[a])
    bounds = {"min": lo, "max": hi} if lo[0] <= hi[0] else None
    frames = {}
    for fr in q["frames"]:
        xf = UsdGeom.XformCache(Usd.TimeCode(fr))
        m = xf.GetLocalToWorldTransform(mover)
        t = m.ExtractTranslation()
        sx = m.GetRow3(0).GetLength()
        r = m.RemoveScaleShear().ExtractRotationQuat()
        i = r.GetImaginary()
        entry = {"pos": [t[0], t[1], t[2]], "rot": [i[0], i[1], i[2], r.GetReal()], "scale": sx, "joints": {}}
        if skel is not None:
            sq = skel_cache.GetSkelQuery(UsdSkel.Skeleton(skel[0]))
            world = sq.ComputeJointWorldTransforms(xf)
            for name, w in zip(skel[1], world):
                if name in want:
                    p = w.ExtractTranslation()
                    entry["joints"][name] = [p[0], p[1], p[2]]
        frames[str(fr)] = entry
    out["members"][key] = {"meshes": meshes, "faces": faces, "boundMeshes": bound, "bounds": bounds, "frames": frames}

with open(argv[1], "w", encoding="utf-8") as f:
    json.dump(out, f, allow_nan=False)
