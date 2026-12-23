# Damages one member of an exported package in one way, for read-back tests. Run by Blender's Python (it carries pxr):
#   blender -b --factory-startup --python-exit-code 1 --python damage_usd.py -- in.usdz out.usdz kind member_N
# kinds: euler (turns written as angles), flip (one turn sample on the far side), invisible (a mesh hidden),
# shown (never hidden), uneven (stretched along one axis at one sample), unheld (samples between frames removed),
# points (drawn points moved), corner (every copy of one corner moved onto a neighbouring corner), nudge (one joint
# moved between two frames: a time sample added halfway, a quarter of the skeleton's reach off where the two join),
# jointflip (one joint's turn on the far side at one sample of the skeleton's animation).
import os
import sys
import tempfile

from pxr import Gf, Sdf, Usd, UsdGeom, UsdSkel, UsdUtils

src, dst, kind, key = sys.argv[sys.argv.index("--") + 1:]
work = tempfile.mkdtemp()
flat = os.path.join(work, "stage.usdc")
Usd.Stage.Open(src).Export(flat)
stage = Usd.Stage.Open(flat)
show = stage.GetDefaultPrim().GetChild("Show")
mover = show.GetChild(key)
assert mover.IsValid(), key
xf = UsdGeom.Xformable(mover)
ops = {op.GetOpType(): op for op in xf.GetOrderedXformOps()}
orient, scale = ops.get(UsdGeom.XformOp.TypeOrient), ops.get(UsdGeom.XformOp.TypeScale)


def meshes():
    return [p for p in Usd.PrimRange(mover) if p.IsA(UsdGeom.Mesh)]


if kind == "euler":
    attr = orient.GetAttr()
    samples = [(t, attr.Get(t)) for t in attr.GetTimeSamples()]
    order = [op for op in xf.GetOrderedXformOps() if op.GetOpType() != UsdGeom.XformOp.TypeOrient]
    euler = xf.AddRotateXYZOp(opSuffix="angles")
    for t, q in samples:
        r = Gf.Rotation(Gf.Quatd(q))
        # As Blender wrote turns before: X, Y, Z angles, each in -180..180.
        a = r.Decompose(Gf.Vec3d(0, 0, 1), Gf.Vec3d(0, 1, 0), Gf.Vec3d(1, 0, 0))
        euler.Set(Gf.Vec3f(a[2], a[1], a[0]), t)
    at = [i for i, op in enumerate(xf.GetOrderedXformOps()) if op.GetOpType() == UsdGeom.XformOp.TypeOrient][0]
    order.insert(at, euler)
    xf.SetXformOpOrder(order)
    mover.RemoveProperty(attr.GetName())
elif kind == "flip":
    attr = orient.GetAttr()
    ts = attr.GetTimeSamples()
    t = ts[len(ts) // 2]
    attr.Set(-attr.Get(t), t)
elif kind == "invisible":
    UsdGeom.Imageable(meshes()[0]).MakeInvisible()
elif kind == "shown":
    attr = scale.GetAttr()
    for t in attr.GetTimeSamples():
        attr.Set(Gf.Vec3f(1, 1, 1), t)
elif kind == "uneven":
    attr = scale.GetAttr()
    ts = attr.GetTimeSamples()
    t = ts[len(ts) // 2]
    v = attr.Get(t)
    attr.Set(Gf.Vec3f(v[0], v[1], v[2] * 0.5), t)
elif kind == "unheld":
    for p in Usd.PrimRange(mover):
        for a in p.GetAttributes():
            for t in a.GetTimeSamples():
                if t != int(t):
                    a.ClearAtTime(t)
elif kind == "points":
    for p in meshes():
        a = UsdGeom.Mesh(p).GetPointsAttr()
        for t in a.GetTimeSamples() or [Usd.TimeCode.Default()]:
            pts = a.Get(t)
            lo = [min(x[k] for x in pts) for k in range(3)]
            hi = [max(x[k] for x in pts) for k in range(3)]
            # Every other point lifted by 2% of the mesh's size: the outline barely changes, the points do.
            d = 0.02 * max(hi[k] - lo[k] for k in range(3))
            a.Set(type(pts)([Gf.Vec3f(x[0], x[1] + d * (i % 2), x[2]) for i, x in enumerate(pts)]), t)
elif kind == "corner":
    # The outline and every remaining point stay where they were: only a corner is missing.
    for p in meshes():
        a = UsdGeom.Mesh(p).GetPointsAttr()
        for t in a.GetTimeSamples() or [Usd.TimeCode.Default()]:
            pts = a.Get(t)
            c0 = pts[0]
            c1 = next(x for x in pts if sum(1 for k in range(3) if abs(x[k] - c0[k]) > 1e-7) == 1)
            a.Set(type(pts)([Gf.Vec3f(c1) if (x - c0).GetLength() < 1e-7 else x for x in pts]), t)
        break
elif kind == "nudge":
    anim = next(UsdSkel.Animation(p) for p in Usd.PrimRange(mover) if p.IsA(UsdSkel.Animation))
    tr = anim.GetTranslationsAttr()
    ts = sorted({t for a in (tr, anim.GetRotationsAttr(), anim.GetScalesAttr()) for t in a.GetTimeSamples()})
    t0, t1 = ts[len(ts) // 2], ts[len(ts) // 2 + 1]
    t = (t0 + t1) / 2
    # Every channel written halfway as OpenUSD joins it there (and at both frames, so an unsampled channel stays put),
    # so only the one joint moves, and only between the two.
    for a in (tr, anim.GetRotationsAttr(), anim.GetScalesAttr()):
        vs = [(x, a.Get(Usd.TimeCode(x))) for x in (t0, t, t1)]
        for x, v in vs:
            a.Set(v, x)
    v = tr.Get(Usd.TimeCode(t))
    reach = max(x.GetLength() for x in v)
    k = len(v) - 1
    v[k] = v[k] + Gf.Vec3f(0.25 * reach, 0, 0)
    tr.Set(v, t)
    print("NUDGED %s at %g by %g" % (anim.GetJointsAttr().Get()[k], t, 0.25 * reach))
elif kind == "jointflip":
    anim = next(UsdSkel.Animation(p) for p in Usd.PrimRange(mover) if p.IsA(UsdSkel.Animation))
    rot = anim.GetRotationsAttr()
    ts = rot.GetTimeSamples()
    t = ts[len(ts) // 2]
    v = rot.Get(Usd.TimeCode(t))
    k = len(v) - 1
    v[k] = -v[k]
    rot.Set(v, t)
else:
    raise SystemExit("unknown damage: " + kind)
stage.GetRootLayer().Save()
if not UsdUtils.CreateNewUsdzPackage(Sdf.AssetPath(flat), dst):
    raise SystemExit("could not write the package")
