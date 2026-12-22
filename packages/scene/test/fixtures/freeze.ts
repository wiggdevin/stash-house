// A package rewritten as OpenUSD's sparse writer left it: one joint of one skeleton holds a frame's size for several frames.

/** Rewrites a package: one joint of one skeleton holds frame `from - 1`'s size through frame `to`, as the sparse writer did. */
export const FREEZE = `
import os, sys, shutil, zipfile
from pxr import Sdf, Usd, UsdSkel, UsdUtils
src, dst, joint, f0, f1 = sys.argv[sys.argv.index("--") + 1:]
f0, f1 = int(f0), int(f1)
work = dst + ".dir"
with zipfile.ZipFile(src) as z:
    root = z.namelist()[0]
    z.extractall(work)
st = Usd.Stage.Open(os.path.join(work, root))
hit = 0
for p in st.Traverse():
    if not p.IsA(UsdSkel.Animation):
        continue
    a = UsdSkel.Animation(p)
    names = [str(t).split("/")[-1] for t in a.GetJointsAttr().Get()]
    if joint not in names:
        continue
    k, attr = names.index(joint), a.GetScalesAttr()
    held = attr.Get(f0 - 1)[k]
    for f in range(f0, f1 + 1):
        v = list(attr.Get(f))
        v[k] = held
        attr.Set(v, f)
    hit += 1
assert hit == 1, hit
st.GetRootLayer().Save()
assert UsdUtils.CreateNewUsdzPackage(Sdf.AssetPath(os.path.join(work, root)), dst)
shutil.rmtree(work)
`;
