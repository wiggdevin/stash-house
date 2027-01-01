// Rig detection and calibration. A skeleton alone earns "detected"; only a calibrated humanoid is "ready" to animate.
// A detected skeleton that is itself understood (valid joints, unique names) is kept, so it can play its own clips.
// Every refusal is a plain reason. Assumptions made on the way (shape instead of names, facing) are kept in notes.
import { normNumber } from "./hash.ts";
import { add, dist, len, mfromTRS, minvert, mmul, norm, poseApply, qmul, qrot, scale, sub, type Mat4 } from "./math.ts";
import type { Hand, HumanoidRig, Joint, JointPose, Limb, Pose, Quat, RigStatus, Skeleton, Vec3 } from "./types.ts";

export type SkeletonJointInput = {
  name: string;
  parent: number | null;
  translation: Vec3;
  rotation: Quat;
  scale: Vec3;
  inverseBind: readonly number[];
};
export type SkeletonInput = {
  joints: readonly SkeletonJointInput[];
  /** Per joint: does any vertex carry weight for it? Absent means unknown (not checked). */
  weighted?: readonly boolean[];
};

export const MAX_JOINTS = 256;
const SIDES: readonly Hand[] = ["left", "right"];

export type Global = { pos: Vec3; rot: Quat; scale: number };

/** Parents-first order; null when the parent links are broken or cyclic. */
export function topoOrder(parents: readonly (number | null)[]): number[] | null {
  const n = parents.length, order: number[] = [], state = new Uint8Array(n);
  const visit = (i: number): boolean => {
    if (state[i] === 2) return true;
    if (state[i] === 1) return false;
    state[i] = 1;
    const p = parents[i];
    if (p !== null && p !== undefined) { if (!Number.isInteger(p) || p < 0 || p >= n || !visit(p)) return false; }
    state[i] = 2;
    order.push(i);
    return true;
  };
  for (let i = 0; i < n; i++) if (!visit(i)) return null;
  return order;
}

/**
 * Forward kinematics in model space (model units). `locals` defaults to the rest pose. A pose whose joints carry sizes
 * has no single scale per joint and is refused: compose it with jointMatrices.
 */
export function globals(joints: readonly Joint[], locals?: readonly Pose[], order?: readonly number[]): Global[] {
  if (hasSize(locals)) throw new Error("this pose changes joint sizes: compose it with jointMatrices");
  return chainGlobals(joints, locals, order);
}

/** The rigid chain of turns, places and rest scales, any sizes ignored: for callers that read only the turns of a sized pose. */
export function chainGlobals(joints: readonly Joint[], locals?: readonly Pose[], order?: readonly number[]): Global[] {
  const ord = order ?? topoOrder(joints.map((j) => j.parent)) ?? [];
  const out = new Array<Global>(joints.length);
  for (const i of ord) {
    const j = joints[i]!, l = locals?.[i] ?? j.restLocal;
    if (j.parent === null) out[i] = { pos: l.positionM, rot: l.rotation, scale: j.scale };
    else {
      const p = out[j.parent]!;
      out[i] = { pos: add(p.pos, qrot(p.rot, scale(l.positionM, p.scale))), rot: qmul(p.rot, l.rotation), scale: p.scale * j.scale };
    }
  }
  return out;
}

/** Does any joint carry a size? Only a skeleton's clip that changes a joint's size gives one. */
export const hasSize = (locals: readonly JointPose[] | undefined): boolean => !!locals && locals.some((l) => l.size !== undefined);

/**
 * Sizes kept no smaller than `min` on each axis for these joints: the floor an exported package keys (see plan.ts).
 * `fold`, per joint, is the even scale of the nodes folded into its size (glb scaleFloor's `folds`): the package keys
 * each bone's own size, so a joint's size is kept no smaller than `min` times its fold.
 */
export type SizeFloor = { min: number; joints: ReadonlySet<number>; fold?: readonly number[] };

/**
 * Model-space joint matrices, composed as glTF composes nodes: parent x T x R x S, with no scale compensation, so a
 * turned joint under an unevenly sized parent is sheared as the file shears it. A joint without a size has its rest
 * scale. With `floor`, those joints' sizes are kept no smaller than its minimum (what a package draws).
 */
export function jointMatrices(joints: readonly Joint[], locals?: readonly JointPose[], order?: readonly number[], floor?: SizeFloor): Mat4[] {
  const ord = order ?? topoOrder(joints.map((j) => j.parent)) ?? [];
  const out = new Array<Mat4>(joints.length);
  for (const i of ord) {
    const j = joints[i]!, l = locals?.[i] ?? j.restLocal;
    let s: Vec3 = (l as JointPose).size ?? [j.scale, j.scale, j.scale];
    if (floor?.joints.has(i)) {
      const f = floor.min * (floor.fold?.[i] ?? 1);
      s = [Math.max(s[0], f), Math.max(s[1], f), Math.max(s[2], f)];
    }
    const m = mfromTRS(l.positionM, l.rotation, s);
    out[i] = j.parent === null ? m : mmul(out[j.parent]!, m);
  }
  return out;
}

/** Joint positions in model space: the matrices' when a joint carries a size, else the rigid chain's (as before). */
export function jointPositions(joints: readonly Joint[], locals?: readonly JointPose[], order?: readonly number[]): Vec3[] {
  if (!hasSize(locals)) return chainGlobals(joints, locals, order).map((g) => g.pos);
  return jointMatrices(joints, locals, order).map((m) => [m[12]!, m[13]!, m[14]!]);
}

function distToSegment(p: Vec3, a: Vec3, b: Vec3): number {
  const ab = sub(b, a), l2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1] + (p[2] - a[2]) * ab[2]) / l2)) : 0;
  return dist(p, add(a, scale(ab, t)));
}

// ---- Naming schemes ------------------------------------------------------------------------------------------------

type Part = "upperArm" | "lowerArm" | "hand" | "upperLeg" | "lowerLeg" | "foot";
const PARTS: Record<Part, readonly string[]> = {
  upperArm: ["arm", "upperarm", "uparm"],
  lowerArm: ["forearm", "lowerarm", "elbow"],
  hand: ["hand", "wrist"],
  upperLeg: ["upleg", "upperleg", "thigh"],
  lowerLeg: ["leg", "lowerleg", "shin", "calf", "knee"],
  foot: ["foot", "ankle"],
};
const PELVIS = ["hips", "pelvis", "hip"];

/** Lower-case core name and side, with common rig prefixes and separators removed. */
export function parseJointName(raw: string): { core: string; side: Hand | null } {
  let s = raw.split(/[:|]/).pop() ?? raw;
  s = s.replace(/^(def|org|mch|bip0?1|j_bip_[clr]|b_|bn_)[\s._-]*/i, "");
  // camelCase and PascalCase: insert separators so "LeftForeArm" -> "left_fore_arm".
  s = s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  const tokens = s.split(/[\s._-]+/).filter(Boolean);
  let side: Hand | null = null;
  const rest: string[] = [];
  tokens.forEach((t, i) => {
    if (t === "left" || ((t === "l") && (i === 0 || i === tokens.length - 1))) side = side ?? "left";
    else if (t === "right" || ((t === "r") && (i === 0 || i === tokens.length - 1))) side = side ?? "right";
    else rest.push(t);
  });
  return { core: rest.join("").replace(/\d+$/, ""), side };
}

export type Calibration = { status: RigStatus; reasons: string[] };

type Chain = { upper: number; lower: number; end: number };

function isAncestor(parents: readonly (number | null)[], anc: number, j: number): boolean {
  let p = parents[j] ?? null, hops = 0;
  while (p !== null && hops++ < MAX_JOINTS) { if (p === anc) return true; p = parents[p] ?? null; }
  return false;
}

function byNames(joints: readonly Joint[]): { chains: Partial<Record<`${Hand}:${"arm" | "leg"}`, Chain>>; pelvis: number | null; reasons: string[]; found: number } {
  const slots = new Map<string, number[]>();
  const pelvis: number[] = [];
  joints.forEach((j, i) => {
    const { core, side } = parseJointName(j.name);
    if (side === null) { if (PELVIS.includes(core)) pelvis.push(i); return; }
    for (const [part, names] of Object.entries(PARTS) as [Part, readonly string[]][]) if (names.includes(core)) slots.set(`${side}:${part}`, [...(slots.get(`${side}:${part}`) ?? []), i]);
  });
  const reasons: string[] = [];
  const one = (key: string, label: string): number | null => {
    const xs = slots.get(key) ?? [];
    if (xs.length > 1) { reasons.push(`more than one joint could be the ${label} (${xs.map((i) => joints[i]!.name).join(", ")})`); return null; }
    return xs[0] ?? null;
  };
  const chains: Partial<Record<`${Hand}:${"arm" | "leg"}`, Chain>> = {};
  let found = 0;
  for (const side of SIDES) {
    const ua = one(`${side}:upperArm`, `${side} upper arm`), la = one(`${side}:lowerArm`, `${side} forearm`), h = one(`${side}:hand`, `${side} hand`);
    const ul = one(`${side}:upperLeg`, `${side} thigh`), ll = one(`${side}:lowerLeg`, `${side} shin`), f = one(`${side}:foot`, `${side} foot`);
    found += [ua, la, h, ul, ll, f].filter((x) => x !== null).length;
    if (ua !== null && la !== null && h !== null) chains[`${side}:arm`] = { upper: ua, lower: la, end: h };
    if (ul !== null && ll !== null && f !== null) chains[`${side}:leg`] = { upper: ul, lower: ll, end: f };
  }
  return { chains, pelvis: pelvis.length === 1 ? pelvis[0]! : null, reasons, found };
}

/** Shape fallback: two-bone chains found from the joint positions alone, sides from the member's X axis. */
function byShape(joints: readonly Joint[], mem: readonly Vec3[], heightModel: number): { chains: Partial<Record<`${Hand}:${"arm" | "leg"}`, Chain>>; pelvis: number | null; reasons: string[] } {
  const parents = joints.map((j) => j.parent);
  const children = joints.map((_, i) => joints.flatMap((j, c) => (j.parent === i ? [c] : [])));
  const descendants = (i: number): number[] => [i, ...children[i]!.flatMap(descendants)];
  const H = heightModel;
  const minY = (i: number) => Math.min(...descendants(i).map((d) => mem[d]![1]));
  const maxY = (i: number) => Math.max(...descendants(i).map((d) => mem[d]![1]));
  const reasons: string[] = [];
  // Pelvis: a joint whose child subtrees include two that reach the floor and one that reaches up.
  const pelvisCands = joints.map((_, i) => i).filter((i) => {
    const cs = children[i]!;
    const down = cs.filter((c) => minY(c) < mem[i]![1] - 0.3 * H && maxY(c) <= mem[i]![1] + 0.05 * H);
    const up = cs.filter((c) => maxY(c) > mem[i]![1] + 0.2 * H);
    return down.length === 2 && up.length >= 1;
  });
  if (pelvisCands.length !== 1) {
    reasons.push(pelvisCands.length === 0 ? "no hips found: no joint splits into two legs and a spine" : "more than one joint looks like the hips");
    return { chains: {}, pelvis: null, reasons };
  }
  const pelvis = pelvisCands[0]!;
  const pathTo = (from: number, to: number): number[] => {
    const p: number[] = [];
    let c: number | null = to;
    while (c !== null && c !== from) { p.unshift(c); c = parents[c] ?? null; }
    return c === from ? p : [];
  };
  const bestTriple = (path: readonly number[], minSeg: number): Chain | null => {
    let best: { c: Chain; score: number } | null = null;
    for (let a = 0; a < path.length; a++) for (let b = a + 1; b < path.length; b++) for (let c = b + 1; c < path.length; c++) {
      const l1 = dist(mem[path[a]!]!, mem[path[b]!]!), l2 = dist(mem[path[b]!]!, mem[path[c]!]!);
      if (l1 < minSeg || l2 < minSeg) continue;
      // Joints skipped between the three must lie on the bone they are skipped from (twist joints), not off it.
      const offLine = (from: number, to: number) => path.slice(from + 1, to).some((j) => distToSegment(mem[j]!, mem[path[from]!]!, mem[path[to]!]!) > 0.02 * H);
      if (offLine(a, b) || offLine(b, c)) continue;
      const score = Math.abs(Math.log(l1 / l2)) - 0.001 * (l1 + l2) / H;
      if (!best || score < best.score) best = { c: { upper: path[a]!, lower: path[b]!, end: path[c]! }, score };
    }
    return best?.c ?? null;
  };
  const chains: Partial<Record<`${Hand}:${"arm" | "leg"}`, Chain>> = {};
  const lowestLeaf = (root: number) => descendants(root).reduce((a, b) => (mem[b]![1] < mem[a]![1] ? b : a));
  for (const c of children[pelvis]!.filter((c) => minY(c) < mem[pelvis]![1] - 0.3 * H)) {
    const leaf = lowestLeaf(c);
    // Ignore the toe so the ankle ends the chain: drop trailing joints that sit within 4% of the floor beyond the first.
    const path = [c, ...pathTo(c, leaf)];
    const trimmed = path.filter((j, k) => k === 0 || mem[j]![1] > 0.035 * H || k === path.findIndex((x) => mem[x]![1] <= 0.035 * H));
    const chain = bestTriple(trimmed.length >= 3 ? trimmed : path, 0.12 * H);
    if (!chain) continue;
    const side: Hand = mem[chain.end]![0] >= 0 ? "left" : "right";
    if (chains[`${side}:leg`]) { reasons.push("both legs sit on the same side of the body"); continue; }
    chains[`${side}:leg`] = chain;
  }
  // Arms: in the upper subtree, the two branches that reach furthest out to each side.
  const upper = children[pelvis]!.filter((c) => maxY(c) > mem[pelvis]![1] + 0.2 * H);
  const upperJoints = upper.flatMap(descendants);
  for (const side of SIDES) {
    const sign = side === "left" ? 1 : -1;
    const cands = upperJoints.filter((j) => mem[j]![0] * sign > 0.08 * H && children[j]!.length === 0);
    if (!cands.length) continue;
    const leaf = cands.reduce((a, b) => (mem[b]![0] * sign > mem[a]![0] * sign ? b : a));
    // Walk up from the leaf to where the chain leaves the body centre line.
    const path = pathTo(pelvis, leaf).filter((j) => Math.abs(mem[j]![0]) > 0.02 * H);
    const chain = bestTriple(path, 0.08 * H);
    if (chain) chains[`${side}:arm`] = chain;
  }
  return { chains, pelvis, reasons };
}

/**
 * The joint a clip's sideways travel is taken from. Only joints that move the mesh count: `unweighted` lists the
 * joints no vertex follows (control roots, helpers), and a branch with no weighted joint is ignored. Descending from the
 * root of the tree with the most weighted joints (the lowest index on a tie), the first joint with more than one
 * weighted branch below it; when the path stops branching, the first weighted joint on it, or that root. Without
 * weights (or when none is weighted) every joint counts, which is the plain shape rule.
 */
export function skeletonAnchor(joints: readonly { parent: number | null }[], unweighted: readonly number[] = []): number {
  const n = joints.length;
  const off = new Set(unweighted.filter((i) => i >= 0 && i < n));
  if (off.size >= n) off.clear();
  const children = joints.map(() => [] as number[]);
  joints.forEach((j, i) => { if (j.parent !== null) children[j.parent]?.push(i); });
  const order = topoOrder(joints.map((j) => j.parent));
  if (!order) return 0;
  /** Weighted joints in each joint's subtree, children before parents. */
  const drawn = joints.map((_, i) => (off.has(i) ? 0 : 1));
  for (let k = order.length - 1; k >= 0; k--) { const i = order[k]!, p = joints[i]!.parent; if (p !== null) drawn[p]! += drawn[i]!; }
  let root = -1, best = -1;
  joints.forEach((j, i) => { if (j.parent === null && drawn[i]! > best) { best = drawn[i]!; root = i; } });
  if (root < 0) return 0;
  let at = root, first = off.has(root) ? -1 : root;
  for (let hops = 0; hops <= n; hops++) {
    const cs = children[at]!.filter((c) => drawn[c]! > 0);
    if (cs.length > 1) return at;
    if (cs.length === 0) return first >= 0 ? first : root;
    at = cs[0]!;
    if (first < 0 && !off.has(at)) first = at;
  }
  return root;
}

export type DetectOptions = {
  /** Model-to-member rotation and translation (model units), from the asset profile. */
  modelToMember: Pose;
  /** Model height (model units). */
  nativeHeight: number;
};

/** Validate a skeleton and calibrate it as a humanoid, or say plainly why not. */
export function detectRig(input: SkeletonInput, opts: DetectOptions): RigStatus {
  const n = input.joints.length;
  if (n === 0) return { status: "none" };
  // Until the joints themselves are understood there is no skeleton to keep; after that every refusal keeps it, unless
  // its stored form would not hold (`unstored`), whose reasons then come first.
  let skeleton: Skeleton | undefined;
  let unstored: string[] = [];
  const refuse = (reasons: string[]): RigStatus => ({ status: "detected", reasons: [...unstored, ...reasons].slice(0, 6), jointCount: n, ...(skeleton ? { skeleton } : {}) });
  if (n > MAX_JOINTS) return refuse([`${n} joints is more than the ${MAX_JOINTS} this stage can pose`]);
  const parents = input.joints.map((j) => j.parent);
  const order = topoOrder(parents);
  if (!order) return refuse(["the joint hierarchy loops back on itself or points at a missing joint"]);
  const reasons: string[] = [];
  const joints: Joint[] = input.joints.map((j) => {
    const [sx, sy, sz] = j.scale;
    if (sx <= 0 || sy <= 0 || sz <= 0) reasons.push(`joint "${j.name}" is mirrored with a negative scale`);
    else if (Math.abs(sx - sy) > 1e-4 * sx || Math.abs(sx - sz) > 1e-4 * sx) reasons.push(`joint "${j.name}" is stretched unevenly`);
    if (j.inverseBind.length !== 16 || !j.inverseBind.every(Number.isFinite) || !minvert(j.inverseBind)) reasons.push(`joint "${j.name}" has a broken bind matrix`);
    return { name: j.name, parent: j.parent, restLocal: { positionM: j.translation, rotation: j.rotation }, scale: Math.abs(sx), inverseBind: j.inverseBind };
  });
  if (reasons.length) return refuse(reasons.slice(0, 6));
  // What the snapshot stores is these numbers on the 1e-9 grid, and it checks them again. A joint whose size rounds to
  // zero is refused by every stored profile, so no rig is understood. A bind matrix that stops inverting once rounded
  // matters only to a skeleton kept for clips (a calibrated figure is judged on the matrix as read, as before).
  const zeroSized = joints.flatMap((j) => (normNumber(j.scale) > 0 ? [] : [`joint "${j.name}" is too small to store: its scale rounds to zero`]));
  if (zeroSized.length) return refuse(zeroSized.slice(0, 6));
  unstored = joints.flatMap((j) => (minvert(j.inverseBind.map(normNumber)) ? [] : [`joint "${j.name}" has a bind matrix that no longer inverts once stored`])).slice(0, 6);
  const g = globals(joints, undefined, order);
  const m2m = opts.modelToMember;
  const mem = g.map((x) => poseApply(m2m, x.pos)); // member axes, model units
  const H = opts.nativeHeight;
  if (!(H > 0)) return refuse(["the model has no height"]);
  // Clips are matched to joints by name: a skeleton with two joints of one name cannot play them.
  if (new Set(joints.map((j) => j.name)).size === n && !unstored.length) {
    const unweighted = input.weighted ? joints.flatMap((_, i) => (input.weighted![i] === false ? [i] : [])) : [];
    skeleton = { joints, anchor: skeletonAnchor(joints, unweighted), ...(unweighted.length ? { unweighted } : {}) };
  }

  const notes: string[] = [];
  let found = byNames(joints);
  let scheme = "names";
  const complete = (c: typeof found.chains) => SIDES.every((s) => c[`${s}:arm`] && c[`${s}:leg`]);
  if (!complete(found.chains)) {
    const shape = byShape(joints, mem, H);
    if (complete(shape.chains)) {
      scheme = "shape";
      notes.push("arms and legs were found from the skeleton's shape, not its joint names");
      notes.push("left and right assume the model faces the viewer");
      found = { chains: shape.chains, pelvis: shape.pelvis, reasons: [], found: 0 };
    } else {
      const missing = SIDES.flatMap((s) => (["arm", "leg"] as const).filter((l) => !found.chains[`${s}:${l}`] && !shape.chains[`${s}:${l}`]).map((l) => `${s} ${l}`));
      return refuse([...found.reasons, ...shape.reasons, ...(missing.length ? [`no ${missing.join(", ")} found`] : [])].slice(0, 6));
    }
  }
  const chains = found.chains as Record<`${Hand}:${"arm" | "leg"}`, Chain>;
  // Pelvis: named, else the closest common ancestor of both thighs.
  let pelvis = found.pelvis;
  if (pelvis === null || !isAncestor(parents, pelvis, chains["left:leg"].upper) || !isAncestor(parents, pelvis, chains["right:leg"].upper)) {
    let p: number | null = parents[chains["left:leg"].upper] ?? null;
    while (p !== null && !isAncestor(parents, p, chains["right:leg"].upper)) p = parents[p] ?? null;
    if (p === null) return refuse(["the two legs do not share a hip joint"]);
    pelvis = p;
  }
  for (const side of SIDES) for (const limb of ["arm", "leg"] as const) {
    const c = chains[`${side}:${limb}`];
    const label = `${side} ${limb}`;
    if (!isAncestor(parents, c.upper, c.lower) || !isAncestor(parents, c.lower, c.end)) reasons.push(`the ${label} joints are not one connected chain`);
    if (dist(mem[c.upper]!, mem[c.lower]!) < 0.03 * H || dist(mem[c.lower]!, mem[c.end]!) < 0.03 * H) reasons.push(`the ${label} has a bone too short to bend`);
    const sx = mem[c.end]![0], sign = side === "left" ? 1 : -1;
    if (sx * sign <= 0) reasons.push(`the ${label} is on the wrong side; the model may face away from the viewer`);
    if (input.weighted) for (const j of [c.upper, c.lower, c.end]) if (input.weighted[j] === false) reasons.push(`the ${label} joint "${joints[j]!.name}" moves no part of the mesh`);
  }
  for (const side of SIDES) {
    const leg = chains[`${side}:leg`];
    if (mem[leg.end]![1] >= mem[leg.upper]![1]) reasons.push(`the ${side} foot is not below the hip`);
  }
  if (reasons.length) return refuse([...new Set(reasons)].slice(0, 6));

  const limb = (c: Chain, hint: Vec3): Limb => ({ ...c, bendHint: hint });
  const legLen = SIDES.reduce((a, s) => { const c = chains[`${s}:leg`]; return a + dist(mem[c.upper]!, mem[c.lower]!) + dist(mem[c.lower]!, mem[c.end]!); }, 0) / 2;
  const children = joints.map((_, i) => joints.flatMap((j, c) => (j.parent === i ? [c] : [])));
  const socket = (side: Hand): Pose => {
    const c = chains[`${side}:arm`];
    const kids = children[c.end]!;
    const grip = kids.length ? Math.max(...kids.map((k) => dist(mem[k]!, mem[c.end]!))) * 0.5 : dist(mem[c.lower]!, mem[c.end]!) * 0.3;
    // Canonical forearm frame: +Y runs from the hand back toward the elbow; the grip sits beyond the wrist.
    return { positionM: [0, -grip, 0], rotation: [0, 0, 0, 1] };
  };
  const rig: HumanoidRig = {
    joints,
    pelvis,
    arms: { left: limb(chains["left:arm"], norm([0.25, -0.1, -1])), right: limb(chains["right:arm"], norm([-0.25, -0.1, -1])) },
    legs: { left: limb(chains["left:leg"], [0, 0, 1]), right: limb(chains["right:leg"], [0, 0, 1]) },
    handSockets: { left: socket("left"), right: socket("right") },
    stride: 1.1 * legLen,
    maxStride: 1.6 * legLen,
    scheme,
    notes,
  };
  return { status: "ready", rig };
}

export const legLength = (rig: HumanoidRig, side: Hand = "left"): number => {
  const g = globals(rig.joints);
  const c = rig.legs[side];
  return dist(g[c.upper]!.pos, g[c.lower]!.pos) + dist(g[c.lower]!.pos, g[c.end]!.pos);
};
export const armLength = (rig: HumanoidRig, side: Hand = "left"): number => {
  const g = globals(rig.joints);
  const c = rig.arms[side];
  return dist(g[c.upper]!.pos, g[c.lower]!.pos) + dist(g[c.lower]!.pos, g[c.end]!.pos);
};
export const vecLen = len;
export const sub3 = sub;
