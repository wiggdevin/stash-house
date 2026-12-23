# Reopens an exported USDZ with OpenUSD (pxr, bundled with Blender) and samples it, without importing it into
# Blender: what a player reads, not what Blender thinks. Run by the export runner only:
#   blender -b --factory-startup --disable-autoexec --offline-mode --python-exit-code 1 --python readback_usd.py -- query.json out.json
# query.json: {"usdz": path, "frames": [time code], "between": [time code], "shapeFrames": [time code],
#   "members": {key: [joint names]}, "sized": [key], "maxBytes": n}. Time codes may fall between frames.
# out.json, with its numbers in out.json.bin (little-endian 32-bit floats; see `packed`):
#   meta: stage metadata, the revision written on the show, the names of every member root under the show (listed
#     from the package, not from the query) and the number of meshes in the package outside every member root.
#   members (each queried key found under the show): mesh and face counts, skinned meshes bound to the skeleton, the
#     member id and lettering written on the root, the drawn shape at each shape frame (skinned points for meshes bound
#     to a skeleton, as a player deforms them) in the root's own frame with every distinct drawn corner, and at each
#     of `frames` the world position, rotation (xyzw), scale along each axis and the number of its meshes a player
#     would not draw (hidden, or not for rendering), plus, for each requested joint, its world position and its world
#     rotation away from the skeleton's bind pose (xyzw), and for a sized member the joint's whole move from the bind
#     (3x3 rows); the same at each of `between`. Also, as written (not as OpenUSD reads it): how many neighbouring
#     quaternion samples under the root are on opposite sides (`flips`), how many turns are written as angles
#     (`eulers`) and how many time samples fall on no time code of `frames` (`offCodes`).
#   packed: where each member's numbers are in the .bin, in floats: `frames` and `between` start a record per time
#     code, in the query's order (Python and JavaScript write some numbers differently, so nothing is keyed by its
#     text): pos 3, rot 4, scale 3, hidden 1, then per requested joint in the query's order `width` floats (7, or 16
#     for a sized member); `points` is [start, count] per shape frame, count corners of 3 floats.
# Nothing is written when the result would be over maxBytes: the reader says so and stops.
import json
import sys

import numpy as np
from pxr import Gf, Usd, UsdGeom, UsdSkel, Vt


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


def text_attr(prim, name):
    a = prim.GetAttribute("userProperties:" + name)
    # Blender writes the marks of a keyed object at every frame: read the first.
    v = a.Get(Usd.TimeCode.EarliestTime()) if a and a.IsValid() else None
    return v if isinstance(v, str) else None


root = stage.GetDefaultPrim()
show = root.GetChild("Show") if root else None
show = show if show and show.IsValid() else None
roots = [c for c in show.GetChildren() if c.IsA(UsdGeom.Xformable)] if show is not None else []
meta["revision"] = text_attr(show, "stash_revision") if show is not None else None
meta["roots"] = [c.GetName() for c in roots]
inside = set()
for r in roots:
    for p in Usd.PrimRange(r):
        if p.IsA(UsdGeom.Mesh):
            inside.add(p.GetPath())
meta["meshesOutside"] = sum(1 for p in stage.Traverse() if p.IsA(UsdGeom.Mesh) and p.GetPath() not in inside)

skel_cache = UsdSkel.Cache()
predicate = Usd.PrimDefaultPredicate


faces_cache = {}
# The same rule as hasArea in glb/index.ts: a triangle draws nothing unless its smallest height is more than this part of
# both its longest edge and its distance from the origin.
NO_AREA = 1e-6


def triangles_of(prim):
    """A mesh's faces as triangles (a fan for faces with more corners), as an n x 3 array of point indices."""
    path = prim.GetPath()
    if path not in faces_cache:
        mesh = UsdGeom.Mesh(prim)
        counts = np.array(mesh.GetFaceVertexCountsAttr().Get() or [], dtype=np.int64)
        ix = np.array(mesh.GetFaceVertexIndicesAttr().Get() or [], dtype=np.int64)
        if counts.sum() != len(ix) or (len(counts) and counts.min() < 3):
            fail("the faces of %s are malformed" % prim.GetName())
        starts = np.cumsum(counts) - counts
        fans = [np.stack([ix[s], ix[s + k], ix[s + k + 1]], axis=1)
                for k in range(1, int(counts.max()) - 1 if len(counts) else 0)
                for s in [starts[counts > k + 1]]]
        faces_cache[path] = np.concatenate(fans) if fans else np.zeros((0, 3), dtype=np.int64)
    return faces_cache[path]


def grow(box, prim, pts, m, corners=None):
    """Grow a box by the corners of every face that has an area: nothing else is drawn, so nothing else has a size."""
    tri = triangles_of(prim)
    if not len(tri):
        return
    if tri.min() < 0 or tri.max() >= len(pts):
        fail("a face of %s points past its vertices" % prim.GetName())
    # Row vectors, as OpenUSD writes them.
    M = np.array([[m[i][k] for k in range(4)] for i in range(4)], dtype=np.float64)
    p = np.array(pts, dtype=np.float64).reshape(-1, 3) @ M[:3, :3] + M[3, :3]
    c = p[tri]
    ab, ac, bc = c[:, 1] - c[:, 0], c[:, 2] - c[:, 0], c[:, 2] - c[:, 1]
    longest = np.max([np.linalg.norm(e, axis=1) for e in (ab, ac, bc)], axis=0)
    height = np.linalg.norm(np.cross(ab, ac), axis=1) / np.where(longest > 0, longest, 1)
    keep = (longest > 0) & (height > NO_AREA * np.maximum(longest, np.abs(c).max(axis=(1, 2))))
    c = c[keep]
    if not len(c):
        return
    if corners is not None:
        corners.append(p[np.unique(tri[keep])])
    lo, hi = c.min(axis=(0, 1)), c.max(axis=(0, 1))
    for a in range(3):
        box[0][a] = min(box[0][a], float(lo[a]))
        box[1][a] = max(box[1][a], float(hi[a]))


def shape_at(mover, fr):
    """The drawn shape at a time code, in the mover's own frame: skinned meshes as the skeleton deforms them."""
    t = Usd.TimeCode(fr)
    xf = UsdGeom.XformCache(t)
    box = [[float("inf")] * 3, [float("-inf")] * 3]
    corners = []
    done = set()
    for p in Usd.PrimRange(mover):
        if not p.IsA(UsdSkel.Root):
            continue
        skel_root = UsdSkel.Root(p)
        skel_cache.Populate(skel_root, predicate)
        for binding in skel_cache.ComputeSkelBindings(skel_root, predicate):
            sk = binding.GetSkeleton()
            sq = skel_cache.GetSkelQuery(sk)
            xforms = sq.ComputeSkinningTransforms(t)
            # Skinned points are in skeleton space.
            rel, _ = xf.ComputeRelativeTransform(sk.GetPrim(), mover)
            for target in binding.GetSkinningTargets():
                prim = target.GetPrim()
                if not prim.IsA(UsdGeom.Mesh) or xforms is None:
                    continue
                pts = Vt.Vec3fArray(UsdGeom.Mesh(prim).GetPointsAttr().Get(t) or [])
                if not target.ComputeSkinnedPoints(xforms, pts, t):
                    fail("a skinned mesh of %s could not be deformed" % mover.GetName())
                grow(box, prim, pts, rel, corners)
                done.add(prim.GetPath())
    for p in Usd.PrimRange(mover):
        if p.IsA(UsdGeom.Mesh) and p.GetPath() not in done:
            rel, _ = xf.ComputeRelativeTransform(p, mover)
            grow(box, p, UsdGeom.Mesh(p).GetPointsAttr().Get(t) or [], rel, corners)
    if box[0][0] > box[1][0]:
        return None, np.zeros((0, 3))
    c = np.concatenate(corners)
    # Each drawn place once (Blender splits a corner into one vertex per face it meets), every one of them: the check
    # goes both ways, so a corner missing from the package is found however many there are. Kept apart at 1e-7 of a
    # unit in double precision; sent as 32-bit floats, far inside the tolerance they are compared at.
    return {"min": box[0], "max": box[1]}, c[np.unique(np.round(c * 1e7), axis=0, return_index=True)[1]]


def hidden_meshes(mover, t):
    """How many meshes under the root a player would not draw at t: hidden, or for guides and proxies only."""
    n = 0
    for p in Usd.PrimRange(mover):
        if p.IsA(UsdGeom.Mesh):
            im = UsdGeom.Imageable(p)
            if im.ComputeVisibility(t) == UsdGeom.Tokens.invisible or im.ComputePurpose() not in (UsdGeom.Tokens.default_, UsdGeom.Tokens.render):
                n += 1
    return n


QUATS = ("quatf", "quatd", "quath", "quatf[]", "quatd[]", "quath[]")
EULERS = ("rotateX", "rotateY", "rotateZ", "rotateXYZ", "rotateXZY", "rotateYXZ", "rotateYZX", "rotateZXY", "rotateZYX")


def as_written(mover, codes):
    """Turns as the package writes them: neighbouring quaternion samples on opposite sides, and turns kept as angles;
    and time samples on no time code the plan has.

    OpenUSD itself joins two quaternion samples the short way, so a sample on the other side reads back right here, but
    a player that joins them as written spins the part all the way round between them; and one that joins angles turns
    the long way past 180 degrees. A sample at a time the plan has none for moves the part where nothing is checked."""
    flips = eulers = off = 0
    for p in Usd.PrimRange(mover):
        for a in p.GetAttributes():
            ts = a.GetTimeSamples()
            off += sum(1 for t in ts if not near_code(codes, t))
            tn = str(a.GetTypeName())
            if tn in QUATS:
                prev = None
                for t in ts:
                    v = a.Get(Usd.TimeCode(t))
                    # An array is read whole (its parts in OpenUSD's own order; a dot product is the same in any order).
                    q = (np.asarray(v, dtype=np.float64).reshape(-1, 4) if tn.endswith("[]")
                         else np.array([[v.GetReal(), *v.GetImaginary()]], dtype=np.float64))
                    if prev is not None and prev.shape == q.shape:
                        flips += int(np.count_nonzero(np.sum(prev * q, axis=1) < 0))
                    prev = q
        if p.IsA(UsdGeom.Xformable):
            for op in UsdGeom.Xformable(p).GetOrderedXformOps():
                if op.GetOpType().displayName in EULERS and op.GetAttr().GetNumTimeSamples() > 0:
                    eulers += 1
    return flips, eulers, off


def near_code(codes, t):
    """Whether a time sample is one of the plan's time codes (sorted), as written to double precision."""
    i = int(np.searchsorted(codes, t))
    return any(0 <= k < len(codes) and abs(codes[k] - t) <= 1e-9 * max(1.0, abs(t)) for k in (i - 1, i))


def placed(mover, fr):
    """The root's world position, rotation, scale along each of its axes and meshes not drawn, at a time code."""
    t = Usd.TimeCode(fr)
    xf = UsdGeom.XformCache(t)
    m = xf.GetLocalToWorldTransform(mover)
    tr = m.ExtractTranslation()
    r = rot_xyzw(m)
    return xf, [tr[0], tr[1], tr[2], r[0], r[1], r[2], r[3]] + [m.GetRow3(i).GetLength() for i in range(3)] + [hidden_meshes(mover, t)]


def rot_xyzw(m):
    r = m.RemoveScaleShear().ExtractRotationQuat()
    i = r.GetImaginary()
    return [i[0], i[1], i[2], r.GetReal()]


def quats_xyzw(rows):
    """Turns (xyzw) of n matrices given row-vector (as Gf has them), each its nearest rotation (scale and shear taken
    out), as rot_xyzw finds one, all at once."""
    u, _, vt = np.linalg.svd(np.transpose(rows, (0, 2, 1)))
    d = np.sign(np.linalg.det(u @ vt))
    u[:, :, 2] *= d[:, None]
    m = u @ vt
    w = np.sqrt(np.maximum(0.0, 1 + m[:, 0, 0] + m[:, 1, 1] + m[:, 2, 2])) / 2
    x = np.sqrt(np.maximum(0.0, 1 + m[:, 0, 0] - m[:, 1, 1] - m[:, 2, 2])) / 2
    y = np.sqrt(np.maximum(0.0, 1 - m[:, 0, 0] + m[:, 1, 1] - m[:, 2, 2])) / 2
    z = np.sqrt(np.maximum(0.0, 1 - m[:, 0, 0] - m[:, 1, 1] + m[:, 2, 2])) / 2
    x = np.copysign(x, m[:, 2, 1] - m[:, 1, 2])
    y = np.copysign(y, m[:, 0, 2] - m[:, 2, 0])
    z = np.copysign(z, m[:, 1, 0] - m[:, 0, 1])
    return np.stack([x, y, z, w], axis=1)


codes = np.array(sorted(q["frames"]), dtype=np.float64)
times = list(q["frames"]) + list(q.get("between", []))
max_bytes = int(q.get("maxBytes", 256 * 1024 * 1024))
out = {"meta": meta, "members": {}}
chunks = []
used = 0


def take(a, what):
    """Add numbers to the .bin, refusing before the result would be over maxBytes."""
    global used
    a = np.ascontiguousarray(a, dtype="<f4").reshape(-1)
    if (used + a.size) * 4 > max_bytes:
        fail("the read-back of %s would be over %d MB, the most a read-back may be; use fewer or smaller models or a shorter show" % (what, max_bytes // (1024 * 1024)))
    start = used
    chunks.append(a)
    used += a.size
    return start


by_key = {c.GetName(): c for c in roots}
# The size of every record is known before anything is read: refuse a show that cannot be read back whole at once.
need = 0
for key, joint_names in q["members"].items():
    if key in by_key:
        need += len(times) * (11 + len(joint_names) * (16 if key in q.get("sized", []) else 7))
if need * 4 > max_bytes:
    fail("the read-back would be %.0f MB, over the %d MB a read-back may be; use fewer figures, figures with fewer joints or a shorter show" % (need * 4 / 1048576, max_bytes // (1024 * 1024)))

for key, joint_names in q["members"].items():
    mover = by_key.get(key)
    if mover is None:
        continue
    skels = [p for p in Usd.PrimRange(mover) if p.IsA(UsdSkel.Skeleton)]
    want = list(joint_names)
    sized = key in q.get("sized", [])
    skel = None
    for p in skels:
        tokens = [str(t).split("/")[-1] for t in UsdSkel.Skeleton(p).GetJointsAttr().Get() or []]
        if want and set(want).issubset(tokens):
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
    drawn = [shape_at(mover, fr) for fr in q["shapeFrames"]]
    points = [[take(d[1], "the drawn corners of " + key), int(len(d[1]))] for d in drawn]
    width = 16 if sized else 7
    pick = None
    bind = None
    if skel is not None:
        # The bind pose is the skeleton's rest (Blender writes its rest transforms from the pose at export).
        bind = UsdSkel.Skeleton(skel[0]).GetBindTransformsAttr().Get() or []
        if len(bind) != len(skel[1]):
            fail("member %s: the skeleton has no bind pose for every joint" % key)
        index = {n: i for i, n in enumerate(skel[1])}
        pick = np.array([index[n] for n in want], dtype=np.int64)
        bind = np.array([np.array(b, dtype=np.float64) for b in bind])[pick]
        sq = skel_cache.GetSkelQuery(UsdSkel.Skeleton(skel[0]))

    def read_at(fr):
        """The root and every requested joint at a time code, whole frame or not, as one record."""
        xf, entry = placed(mover, fr)
        if pick is None or not len(pick):
            return np.array(entry, dtype=np.float64)
        world = np.array([np.array(w, dtype=np.float64) for w in sq.ComputeJointWorldTransforms(xf)])[pick]
        skel_world = np.array(xf.GetLocalToWorldTransform(skel[0]), dtype=np.float64)
        # Row vectors: a point at the joint's bind goes to where the joint has it now. Bone axes cancel.
        delta = np.linalg.inv(bind @ skel_world) @ world
        rec = [world[:, 3, :3], quats_xyzw(delta[:, :3, :3])]
        if sized:
            # A joint that changes size: its whole move from the bind, turn, size and shear, as the rows of the
            # column-vector matrix (Gf is row-vector, so its transpose).
            rec.append(np.transpose(delta[:, :3, :3], (0, 2, 1)).reshape(-1, 9))
        return np.concatenate([np.array(entry, dtype=np.float64), np.concatenate(rec, axis=1).reshape(-1)])

    flips, eulers, off = as_written(mover, codes)
    frames = take(np.concatenate([read_at(fr) for fr in q["frames"]]) if q["frames"] else np.zeros(0), "the frames of " + key)
    between = take(np.concatenate([read_at(fr) for fr in q.get("between", [])]) if q.get("between") else np.zeros(0), "the frames of " + key)
    out["members"][key] = {
        "meshes": meshes, "faces": faces, "boundMeshes": bound,
        "memberId": text_attr(mover, "stash_member"), "text": text_attr(mover, "stash_text"),
        "shapes": [d[0] for d in drawn],
        "flips": flips, "eulers": eulers, "offCodes": off,
        "packed": {"width": width, "joints": want, "frames": frames, "between": between, "points": points},
    }

out["floats"] = used
with open(argv[1] + ".bin", "wb") as f:
    for c in chunks:
        c.tofile(f)
with open(argv[1], "w", encoding="utf-8") as f:
    json.dump(out, f, allow_nan=False)
