# Reopens an exported USDZ with OpenUSD (pxr, bundled with Blender) and samples transforms, without importing it into
# Blender: what a player reads, not what Blender thinks. Run by the export runner only:
#   blender -b --factory-startup --disable-autoexec --offline-mode --python-exit-code 1 --python readback_usd.py -- query.json out.json
# query.json: {"usdz": path, "frames": [int], "members": {key: [joint names]}}
import json
import sys

from pxr import Usd, UsdGeom, UsdSkel


def fail(msg):
    sys.stderr.write("STAGE-READBACK-ERROR: " + msg + "\n")
    sys.exit(3)


argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
if len(argv) != 2:
    fail("expected: -- query.json out.json")
with open(argv[0], "r", encoding="utf-8") as f:
    q = json.load(f)
stage = Usd.Stage.Open(q["usdz"])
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
    for p in Usd.PrimRange(mover):
        if p.IsA(UsdGeom.Mesh) and p.HasAPI(UsdSkel.BindingAPI):
            targets = UsdSkel.BindingAPI(p).GetSkeletonRel().GetTargets()
            if skel is not None and skel[0].GetPath() in targets:
                bound += 1
    frames = {}
    for fr in q["frames"]:
        xf = UsdGeom.XformCache(Usd.TimeCode(fr))
        m = xf.GetLocalToWorldTransform(mover)
        t = m.ExtractTranslation()
        sx = m.GetRow3(0).GetLength()
        entry = {"pos": [t[0], t[1], t[2]], "scale": sx, "joints": {}}
        if skel is not None:
            sq = skel_cache.GetSkelQuery(UsdSkel.Skeleton(skel[0]))
            world = sq.ComputeJointWorldTransforms(xf)
            for name, w in zip(skel[1], world):
                if name in want:
                    p = w.ExtractTranslation()
                    entry["joints"][name] = [p[0], p[1], p[2]]
        frames[str(fr)] = entry
    out["members"][key] = {"boundMeshes": bound, "frames": frames}

with open(argv[1], "w", encoding="utf-8") as f:
    json.dump(out, f)
