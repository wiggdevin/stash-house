// Continuity checks. Pure. Each result is confirmed, possible or unverified; missing evidence is never a pass.
// Transforms come from the evaluator. Anything only a render can show (colour on screen, readable text, occlusion)
// comes from optional evidence; without it the result is "unverified", never silence.
import { bake, clipSamplesOf, diagnosticsOf, jointWorldPositions, profileOf, rigOf, timelineOf, type Baked } from "./evaluate.ts";
import { add, cross, dot, len, norm, qrot, scale, sub } from "./math.ts";
import { globals } from "./rig.ts";
import type { EditOp } from "./ops.ts";
import type { Confidence, Id, Need, Pose, SceneInput, SceneIssue, Vec3 } from "./types.ts";

export type Rgb = readonly [number, number, number];
export type CheckEvidence = {
  /** Visible foreground colour of members in a render under the intended light, sRGB 0..1. */
  colors?: Readonly<Record<Id, Rgb>>;
  /** Text read back from a render of each lettering member (by OCR or by a person). */
  renderedText?: Readonly<Record<Id, string>>;
  /** Smallest visible fraction (0..1) of each member over the sampled viewpoints, from a depth-tested render. */
  visibleFraction?: Readonly<Record<Id, number>>;
};

export type CheckOptions = { trianglesPerMember?: number };

/** Thresholds, stated once. Lengths are relative to the member's height unless they say otherwise. */
export const CHECK_TOLERANCES = {
  /** Faster than this many body heights per second between two frames is a jump. */
  teleportHeightsPerS: 6,
  /** Above or below the surface by more than this fraction of height (and 0.5 mm) is floating or sinking. */
  groundFraction: 0.03,
  groundMinM: 0.0005,
  /** A held object moving more than this fraction of its height at a handover means the hands did not meet. */
  handoverJumpFraction: 0.25,
  /** Lettering shorter than this fraction of the view height is too small to read. */
  letteringViewFraction: 0.02,
  /** Colour difference (CIE76 delta E) below which two members look alike. */
  minDeltaE: 20,
  /** Tilt from upright beyond this is tipped over; beyond 120 degrees, upside down. */
  tippedDeg: 60,
  /** Smallest visible fraction before a needed member counts as hidden behind something. */
  minVisibleFraction: 0.3,
} as const;

const T = CHECK_TOLERANCES;

type Box = { c: Vec3; ax: [Vec3, Vec3, Vec3]; h: Vec3 };

type Ctx = {
  input: SceneInput;
  ev: CheckEvidence;
  baked: Baked;
  issues: SceneIssue[];
  name: (id: Id) => string;
};

const fmt = (s: number) => `${(Math.round(s * 10) / 10).toFixed(1)} s`;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const mm = (m: number) => (m < 0.01 ? `${(m * 1000).toFixed(1)} mm` : `${(m * 100).toFixed(1)} cm`);

function shotLabel(c: Ctx, shotIndex: number): string {
  const b = timelineOf(c.input).beats[shotIndex]!;
  return `shot ${b.index + 1} (“${b.title}”)`;
}

function push(c: Ctx, i: Omit<SceneIssue, "revision">) {
  c.issues.push({ ...i, revision: c.input.revision });
}

/** Frames of the bake inside [a, b] seconds. */
function framesIn(c: Ctx, a: number, b: number): number[] {
  const out: number[] = [];
  c.baked.times.forEach((t, k) => { if (t >= a - 1e-9 && t <= b + 1e-9) out.push(k); });
  return out;
}

function memberBox(c: Ctx, id: Id, k: number): Box | null {
  const m = c.input.scene.members[id]!, b = c.baked.members[id]!, w: Pose = b.world[k]!;
  const ax: [Vec3, Vec3, Vec3] = [qrot(w.rotation, [1, 0, 0]), qrot(w.rotation, [0, 1, 0]), qrot(w.rotation, [0, 0, 1])];
  const fromLocal = (min: Vec3, max: Vec3): Box => {
    const lc: Vec3 = scale(add(min, max), 0.5), h: Vec3 = scale(sub(max, min), 0.5);
    return { c: add(w.positionM, qrot(w.rotation, lc)), ax, h };
  };
  if (m.source.kind === "text") {
    const hgt = m.heightM, wid = 0.62 * hgt * Math.max(1, m.source.text.length);
    return fromLocal([-wid / 2, 0, -0.04 * hgt], [wid / 2, hgt, 0.04 * hgt]);
  }
  if (m.source.kind !== "model") return null;
  const prof = profileOf(c.input, id);
  if (!prof) return null;
  const rig = rigOf(c.input, id), jl = b.jointLocal?.[k];
  if (rig && jl) {
    // Posed figure: box around the posed joints in member space, padded for flesh.
    const inv = { positionM: w.positionM, rotation: w.rotation };
    const pts = jointWorldPositions(c.input, id, { world: inv, shown: true, scale: b.scale, jointLocal: jl }).map((p) => {
      const d = sub(p, w.positionM);
      return [dot(d, ax[0]), dot(d, ax[1]), dot(d, ax[2])] as Vec3;
    });
    const pad = 0.06 * m.heightM;
    const min = [0, 1, 2].map((i) => Math.min(...pts.map((p) => p[i]!)) - pad) as unknown as Vec3;
    const max = [0, 1, 2].map((i) => Math.max(...pts.map((p) => p[i]!)) + pad) as unknown as Vec3;
    return fromLocal([min[0], Math.max(0, min[1]), min[2]], max);
  }
  return fromLocal(scale(prof.bounds.min, b.scale), scale(prof.bounds.max, b.scale));
}

const corners = (b: Box): Vec3[] => {
  const out: Vec3[] = [];
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1])
    out.push(add(b.c, add(scale(b.ax[0], sx * b.h[0]), add(scale(b.ax[1], sy * b.h[1]), scale(b.ax[2], sz * b.h[2])))));
  return out;
};

/** Separating-axis test for two oriented boxes. */
function boxesOverlap(a: Box, b: Box): boolean {
  const axes: Vec3[] = [...a.ax, ...b.ax];
  for (const x of a.ax) for (const y of b.ax) { const cr = cross(x, y); if (len(cr) > 1e-9) axes.push(norm(cr)); }
  const d = sub(b.c, a.c);
  for (const L of axes) {
    const ra = a.h[0] * Math.abs(dot(a.ax[0], L)) + a.h[1] * Math.abs(dot(a.ax[1], L)) + a.h[2] * Math.abs(dot(a.ax[2], L));
    const rb = b.h[0] * Math.abs(dot(b.ax[0], L)) + b.h[1] * Math.abs(dot(b.ax[1], L)) + b.h[2] * Math.abs(dot(b.ax[2], L));
    if (Math.abs(dot(d, L)) > ra + rb) return false;
  }
  return true;
}
const shrink = (b: Box, f: number): Box => ({ ...b, h: scale(b.h, f) });

// ---- colour --------------------------------------------------------------------------------------------------------
function lab(rgb: Rgb): Vec3 {
  const lin = rgb.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const X = (0.4124 * lin[0]! + 0.3576 * lin[1]! + 0.1805 * lin[2]!) / 0.95047;
  const Y = 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
  const Z = (0.0193 * lin[0]! + 0.1192 * lin[1]! + 0.9505 * lin[2]!) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
}
export const deltaE = (a: Rgb, b: Rgb): number => len(sub(lab(a), lab(b)));
const hexRgb = (hex: string): Rgb => { const n = Number.parseInt(hex.slice(1), 16); return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };

// ---- viewer --------------------------------------------------------------------------------------------------------
type View = { label: string; eye: Vec3; f: Vec3; r: Vec3; u: Vec3; tanY: number; aspect: number };
function viewpoints(c: Ctx): View[] {
  const v = c.input.scene.viewer, rad = Math.PI / 180;
  const offs = v.sweepDeg > 0 ? [-0.5, -0.25, 0, 0.25, 0.5] : [0];
  return offs.map((o) => {
    const az = (v.azimuthDeg + o * v.sweepDeg) * rad, el = v.elevationDeg * rad;
    const eye: Vec3 = [v.distanceM * Math.cos(el) * Math.sin(az), v.distanceM * Math.sin(el), v.distanceM * Math.cos(el) * Math.cos(az)];
    const f = norm(scale(eye, -1));
    const r = norm(cross(f, [0, 1, 0]), [1, 0, 0]);
    const label = o === 0 ? "the front" : o < 0 ? "the left of the viewing range" : "the right of the viewing range";
    return { label, eye, f, r, u: cross(r, f), tanY: Math.tan((v.verticalFovDeg * rad) / 2), aspect: v.aspect };
  });
}
function inView(v: View, p: Vec3): boolean {
  const d = sub(p, v.eye), z = dot(d, v.f);
  if (z <= 1e-6) return false;
  return Math.abs(dot(d, v.u) / (z * v.tanY)) <= 1 && Math.abs(dot(d, v.r) / (z * v.tanY * v.aspect)) <= 1;
}

// ---- rules ---------------------------------------------------------------------------------------------------------

/** Members each need is about, for the "needed member" rules. */
function needMembers(n: Need): Id[] {
  switch (n.kind) {
    case "visible": case "lettering": case "upright": return [n.memberId];
    case "handover": return [n.objectId, n.giverId, n.receiverId];
    case "supported": return n.support.kind === "member" ? [n.memberId, n.support.id] : [n.memberId];
    case "distinguishable": return [n.a, n.b];
  }
}

function checkBeatsAndNeeds(c: Ctx) {
  const tl = timelineOf(c.input), members = c.input.scene.members;
  const occlusionUnverified = new Set<Id>();
  for (const b of tl.beats) {
    const label = shotLabel(c, b.index);
    if (!b.beat) {
      push(c, { id: `blank-shot:${b.shotId}`, rule: "blank-shot", severity: "warning", confidence: "confirmed", memberIds: [], shotId: b.shotId, startS: b.startS, endS: b.endS,
        message: `${cap(label)} has no action yet; everyone keeps the pose from the shot before.` });
      continue;
    }
    if (!b.beat.needs.length) push(c, { id: `no-needs:${b.shotId}`, rule: "no-needs", severity: "warning", confidence: "confirmed", memberIds: [], shotId: b.shotId, startS: b.startS, endS: b.endS,
      message: `${cap(label)} doesn't say what must be seen, so nothing in it can be checked.` });
    b.beat.needs.forEach((n, ni) => {
      const a = b.startS + n.from * b.durationS, e = b.startS + n.to * b.durationS;
      const base = { shotId: b.shotId, startS: a, endS: e };
      const missing = needMembers(n).filter((id) => !Object.prototype.hasOwnProperty.call(members, id));
      if (missing.length) {
        for (const id of missing) push(c, { ...base, id: `missing:${b.shotId}:${ni}:${id}`, rule: "missing-member", severity: "error", confidence: "confirmed", memberIds: [id],
          message: `“${id}” is needed in ${label} but isn't on the stage.` });
        return;
      }
      const frames = framesIn(c, a, e);
      // Needed members must be shown for the whole span.
      for (const id of needMembers(n)) {
        if (n.kind === "distinguishable" || (n.kind === "supported" && id !== n.memberId)) continue;
        const hidden = frames.filter((k) => !c.baked.members[id]!.shown[k]);
        if (hidden.length) {
          const t0 = c.baked.times[hidden[0]!]!, t1 = c.baked.times[hidden.at(-1)!]!;
          const hasKeys = !!b.beat!.tracks[id]?.visibility?.length;
          push(c, { ...base, id: `hidden:${b.shotId}:${ni}:${id}`, rule: "needed-hidden", severity: "error", confidence: "confirmed", memberIds: [id],
            message: `${cap(c.name(id))} is hidden in ${label} from ${fmt(t0)} to ${fmt(t1)} but is needed there.`,
            ...(hasKeys ? {} : { fix: [{ op: "setVisibility", shotId: b.shotId, memberId: id, key: { at: n.from, shown: true } } satisfies EditOp] }) });
        }
        if (n.kind === "visible" || n.kind === "lettering" || n.kind === "handover") checkFraming(c, id, frames, label, `${b.shotId}:${ni}`, base);
        if (n.kind === "visible" || n.kind === "lettering") {
          const vf = c.ev.visibleFraction?.[id];
          if (vf === undefined) occlusionUnverified.add(id);
          else if (vf < T.minVisibleFraction) push(c, { ...base, id: `occluded:${b.shotId}:${ni}:${id}`, rule: "occluded", severity: "warning", confidence: "confirmed", memberIds: [id],
            message: `Only ${pct(vf)} of ${c.name(id)} can be seen in ${label}; something is in front of it.` });
        }
      }
      if (n.kind === "visible") checkCast(c, n, label, `${b.shotId}:${ni}`, base);
      if (n.kind === "lettering") checkLettering(c, n, label, `${b.shotId}:${ni}`, base);
      if (n.kind === "handover") checkHandover(c, b.index, n, label, `${b.shotId}:${ni}`, base);
      if (n.kind === "upright") checkUpright(c, n.memberId, frames, label, `${b.shotId}:${ni}`, base, true);
      if (n.kind === "supported" && n.support.kind === "member") checkSupportedOn(c, n.memberId, n.support.id, frames, label, `${b.shotId}:${ni}`, base);
      if (n.kind === "distinguishable") checkColours(c, n.a, n.b, label, `${b.shotId}:${ni}`, base);
    });
  }
  if (occlusionUnverified.size) {
    const ids = [...occlusionUnverified].sort();
    push(c, { id: "unverified:occlusion", rule: "occluded", severity: "info", confidence: "unverified", memberIds: ids, shotId: null, startS: 0, endS: tl.totalS,
      message: `Not checked with a render yet: whether ${list(ids.map(c.name))} can be seen past everything in front of them.` });
  }
}

function checkFraming(c: Ctx, id: Id, frames: number[], label: string, key: string, base: { shotId: Id; startS: number; endS: number }) {
  let worst: { inside: number; view: View; t: number } | null = null;
  for (const v of viewpoints(c)) for (const k of frames) {
    if (!c.baked.members[id]!.shown[k]) continue;
    const box = memberBox(c, id, k);
    if (!box) continue;
    const inside = corners(box).filter((p) => inView(v, p)).length + (inView(v, box.c) ? 1 : 0);
    if (!worst || inside < worst.inside) worst = { inside, view: v, t: c.baked.times[k]! };
  }
  if (!worst || worst.inside === 9) return;
  if (worst.inside <= 1) push(c, { ...base, id: `framing:${key}:${id}`, rule: "framing", severity: "error", confidence: "confirmed", memberIds: [id],
    message: `${cap(c.name(id))} is out of the picture seen from ${worst.view.label} at ${fmt(worst.t)} in ${label}.` });
  else push(c, { ...base, id: `framing:${key}:${id}`, rule: "framing", severity: "warning", confidence: "possible", memberIds: [id],
    message: `${cap(c.name(id))} may be cut off at the edge seen from ${worst.view.label} at ${fmt(worst.t)} in ${label}.` });
}

function checkCast(c: Ctx, n: Extract<Need, { kind: "visible" }>, label: string, key: string, base: { shotId: Id; startS: number; endS: number }) {
  const m = c.input.scene.members[n.memberId]!;
  if (!n.expectedDigest) return;
  const digest = m.source.kind === "model" || m.source.kind === "picture" ? m.source.asset.digest : null;
  if (digest !== n.expectedDigest) push(c, { ...base, id: `wrong-cast:${key}`, rule: "wrong-cast", severity: "error", confidence: "confirmed", memberIds: [n.memberId],
    message: `${cap(m.name)} in ${label} is not the approved model; it was swapped for something else.` });
}

const normText = (s: string) => s.replace(/\s+/g, " ").trim();
function checkLettering(c: Ctx, n: Extract<Need, { kind: "lettering" }>, label: string, key: string, base: { shotId: Id; startS: number; endS: number }) {
  const m = c.input.scene.members[n.memberId]!;
  const id = n.memberId;
  if (m.source.kind !== "text") {
    const seen = c.ev.renderedText?.[id];
    if (seen === undefined) push(c, { ...base, id: `lettering-unverified:${key}`, rule: "lettering", severity: "info", confidence: "unverified", memberIds: [id],
      message: `${cap(m.name)} should read “${n.text}” in ${label}; text inside a picture or model can only be checked by looking at it.` });
    else if (normText(seen) !== normText(n.text)) push(c, { ...base, id: `lettering:${key}`, rule: "lettering", severity: "error", confidence: "confirmed", memberIds: [id],
      message: `${cap(m.name)} reads “${seen}” on screen in ${label}, not “${n.text}”.` });
    return;
  }
  if (normText(m.source.text) !== normText(n.text)) {
    push(c, { ...base, id: `lettering:${key}`, rule: "lettering", severity: "error", confidence: "confirmed", memberIds: [id],
      message: `${cap(m.name)} says “${m.source.text}” but ${label} needs “${n.text}”.`,
      fix: [{ op: "patchMember", id, patch: { source: { kind: "text", text: n.text, color: m.source.color } } }] });
    return;
  }
  const v = c.input.scene.viewer;
  const frac = m.heightM / (2 * v.distanceM * Math.tan((v.verticalFovDeg * Math.PI) / 360));
  if (frac < T.letteringViewFraction) push(c, { ...base, id: `lettering-small:${key}`, rule: "lettering-small", severity: "warning", confidence: "confirmed", memberIds: [id],
    message: `${cap(m.name)} is only ${pct(frac)} of the view tall in ${label}; make it at least ${Math.ceil((T.letteringViewFraction / frac) * m.heightM * 1000)} mm tall to be readable.`,
    fix: [{ op: "patchMember", id, patch: { heightM: Math.ceil((T.letteringViewFraction / frac) * m.heightM * 1000) / 1000 } }] });
  const seen = c.ev.renderedText?.[id];
  if (seen === undefined) push(c, { ...base, id: `lettering-unverified:${key}`, rule: "lettering", severity: "info", confidence: "unverified", memberIds: [id],
    message: `${cap(m.name)} has the right words, but no render has confirmed “${n.text}” is readable on screen yet.` });
  else if (normText(seen) !== normText(n.text)) push(c, { ...base, id: `lettering-render:${key}`, rule: "lettering", severity: "error", confidence: "confirmed", memberIds: [id],
    message: `${cap(m.name)} reads “${seen}” on screen in ${label}, not “${n.text}”.` });
}

function checkHandover(c: Ctx, shotIndex: number, n: Extract<Need, { kind: "handover" }>, label: string, key: string, base: { shotId: Id; startS: number; endS: number }) {
  const ids = [n.objectId, n.giverId, n.receiverId];
  const fail = (msg: string) => push(c, { ...base, id: `handover:${key}`, rule: "handover", severity: "error", confidence: "confirmed", memberIds: ids, message: msg });
  const frames = framesIn(c, base.startS, base.endS);
  const by = c.baked.members[n.objectId]!.heldBy;
  let switchK = -1;
  for (const k of frames) if (k > 0 && by[k - 1] === n.giverId && by[k] === n.receiverId) { switchK = k; break; }
  if (switchK < 0) {
    const giverHas = frames.some((k) => by[k] === n.giverId), receiverHas = frames.some((k) => by[k] === n.receiverId);
    return fail(!giverHas
      ? `${cap(c.name(n.giverId))} never holds ${c.name(n.objectId)} in ${label}, so it can't be passed to ${c.name(n.receiverId)}.`
      : !receiverHas
        ? `${cap(c.name(n.objectId))} is never passed from ${c.name(n.giverId)} to ${c.name(n.receiverId)} in ${label}.`
        : `${cap(c.name(n.objectId))} goes to ${c.name(n.receiverId)} in ${label}, but not straight from ${c.name(n.giverId)}'s hand.`);
  }
  const w = c.baked.members[n.objectId]!.world;
  const jump = len(sub(w[switchK]!.positionM, w[switchK - 1]!.positionM));
  const h = c.input.scene.members[n.objectId]!.heightM;
  if (jump > T.handoverJumpFraction * h) fail(`${cap(c.name(n.objectId))} jumps ${mm(jump)} when ${c.name(n.giverId)} passes it to ${c.name(n.receiverId)} at ${fmt(c.baked.times[switchK]!)} in ${label}; their hands don't meet.`);
  void shotIndex;
}

function worldUp(c: Ctx, id: Id, k: number): Vec3 | null {
  const prof = profileOf(c.input, id);
  if (!prof?.up) return null;
  return qrot(c.baked.members[id]!.world[k]!.rotation, prof.up);
}

function checkUpright(c: Ctx, id: Id, frames: number[], label: string, key: string, base: { shotId: Id; startS: number; endS: number }, needed: boolean) {
  const m = c.input.scene.members[id]!;
  if (!profileOf(c.input, id)?.up) {
    if (needed) push(c, { ...base, id: `upright-unverified:${key}`, rule: "upright", severity: "info", confidence: "unverified", memberIds: [id],
      message: `We don't know which way is up for ${m.name}, so we can't tell if it's upside down in ${label}.` });
    return;
  }
  let worst = { deg: 0, t: 0 };
  for (const k of frames) {
    if (!c.baked.members[id]!.shown[k]) continue;
    const up = worldUp(c, id, k)!;
    const deg = (Math.acos(Math.max(-1, Math.min(1, up[1] / len(up)))) * 180) / Math.PI;
    if (deg > worst.deg) worst = { deg, t: c.baked.times[k]! };
  }
  if (worst.deg > T.tippedDeg) push(c, { ...base, id: `upright:${key}`, rule: "upright", severity: "error", confidence: "confirmed", memberIds: [id],
    message: `${cap(m.name)} is ${worst.deg > 120 ? "upside down" : "tipped over"} at ${fmt(worst.t)} in ${label}.` });
}

/** Lowest point of a member in world space at frame k: support points for models, the box bottom otherwise. */
function lowest(c: Ctx, id: Id, k: number): number | null {
  const m = c.input.scene.members[id]!, b = c.baked.members[id]!, w = b.world[k]!;
  if (m.source.kind === "model") {
    const prof = profileOf(c.input, id);
    if (!prof) return null;
    const rig = rigOf(c.input, id), jl = b.jointLocal?.[k];
    if (rig && jl) {
      // Ankles sit above the sole by their rest height; the sole is what touches the card.
      const js = jointWorldPositions(c.input, id, { world: w, shown: true, scale: b.scale, jointLocal: jl });
      const rest = globals(rig.joints);
      const feet = [rig.legs.left.end, rig.legs.right.end];
      return Math.min(...feet.map((j) => js[j]![1] - b.scale * (rest[j]!.pos[1] + prof.modelToMember.positionM[1])));
    }
    if (!prof.supportPoints.length) return null;
    return Math.min(...prof.supportPoints.map((p) => add(w.positionM, qrot(w.rotation, scale(p, b.scale)))[1]));
  }
  if (m.source.kind === "text") return w.positionM[1];
  return null;
}

function checkGround(c: Ctx) {
  const tl = timelineOf(c.input), members = c.input.scene.members;
  const supportedOnMember = new Map<Id, [number, number][]>();
  for (const b of tl.beats) for (const n of b.beat?.needs ?? []) if (n.kind === "supported" && n.support.kind === "member") {
    const a = b.startS + n.from * b.durationS, e = b.startS + n.to * b.durationS;
    supportedOnMember.set(n.memberId, [...(supportedOnMember.get(n.memberId) ?? []), [a, e]]);
  }
  for (const id of Object.keys(members).sort()) {
    const m = members[id]!;
    if (m.role === "lettering" || m.source.kind !== "model") continue;
    const bm = c.baked.members[id]!;
    const tol = Math.max(T.groundMinM, T.groundFraction * m.heightM);
    // Group runs of the same problem per shot.
    for (const kind of ["sinking", "floating"] as const) {
      let run: { k0: number; k1: number; worst: number } | null = null;
      const flush = () => {
        if (!run) return;
        const t0 = c.baked.times[run.k0]!, t1 = c.baked.times[run.k1]!;
        const bi = tl.beats.find((x) => t0 >= x.startS - 1e-9 && t0 <= x.endS + 1e-9) ?? tl.beats[0]!;
        const label = shotLabel(c, bi.index);
        const staticMember = Object.values(c.input.scene.beats).every((bt) => !bt.tracks[id]?.poses?.length && !bt.tracks[id]?.moves?.length) && !bm.heldBy.some(Boolean);
        const dy = kind === "sinking" ? run.worst : -run.worst;
        push(c, { id: `${kind}:${bi.shotId}:${id}`, rule: kind, severity: kind === "sinking" ? "error" : "warning", confidence: kind === "sinking" ? "confirmed" : "possible", memberIds: [id], shotId: bi.shotId, startS: t0, endS: t1,
          message: kind === "sinking"
            ? `${cap(m.name)} sinks ${mm(run.worst)} into the card in ${label} (${fmt(t0)} to ${fmt(t1)}).`
            : `${cap(m.name)} floats ${mm(run.worst)} above the card in ${label} (${fmt(t0)} to ${fmt(t1)}) with nothing holding it up.`,
          ...(staticMember ? { fix: [{ op: "patchMember", id, patch: { initial: { ...m.initial, positionM: [m.initial.positionM[0], m.initial.positionM[1] + dy, m.initial.positionM[2]] } } } satisfies EditOp] } : {}) });
        run = null;
      };
      let lastBeat = -1;
      bm.world.forEach((_, k) => {
        const t = c.baked.times[k]!;
        const bi = tl.beats.findIndex((x) => t >= x.startS - 1e-9 && (t < x.endS - 1e-9 || x === tl.beats.at(-1)));
        if (bi !== lastBeat) { flush(); lastBeat = bi; }
        if (!bm.shown[k] || bm.heldBy[k]) return flush();
        if ((supportedOnMember.get(id) ?? []).some(([a, e]) => t >= a && t <= e)) return flush();
        const lo = lowest(c, id, k);
        if (lo === null) return flush();
        const bad = kind === "sinking" ? -lo : lo;
        if (bad > tol) { if (!run) run = { k0: k, k1: k, worst: bad }; else { run.k1 = k; run.worst = Math.max(run.worst, bad); } }
        else flush();
      });
      flush();
    }
  }
}

function checkSupportedOn(c: Ctx, id: Id, onId: Id, frames: number[], label: string, key: string, base: { shotId: Id; startS: number; endS: number }) {
  const m = c.input.scene.members[id]!;
  const tol = Math.max(T.groundMinM, T.groundFraction * m.heightM);
  for (const k of frames) {
    const lo = lowest(c, id, k), box = memberBox(c, onId, k);
    if (lo === null || !box) continue;
    const top = Math.max(...corners(box).map((p) => p[1]));
    const p = c.baked.members[id]!.world[k]!.positionM;
    const local = sub(p, box.c);
    const over = Math.abs(dot(local, box.ax[0])) <= box.h[0] && Math.abs(dot(local, box.ax[2])) <= box.h[2];
    if (!over || Math.abs(lo - top) > tol) {
      push(c, { ...base, id: `supported:${key}`, rule: "supported", severity: "error", confidence: over ? "confirmed" : "possible", memberIds: [id, onId],
        message: !over ? `${cap(m.name)} isn't standing on ${c.name(onId)} at ${fmt(c.baked.times[k]!)} in ${label}.`
          : lo < top ? `${cap(m.name)} sinks ${mm(top - lo)} into ${c.name(onId)} at ${fmt(c.baked.times[k]!)} in ${label}.`
          : `${cap(m.name)} floats ${mm(lo - top)} above ${c.name(onId)} at ${fmt(c.baked.times[k]!)} in ${label}.` });
      return;
    }
  }
}

function checkColours(c: Ctx, a: Id, b: Id, label: string, key: string, base: { shotId: Id; startS: number; endS: number }) {
  const ma = c.input.scene.members[a]!, mb = c.input.scene.members[b]!;
  const colourOf = (id: Id): { rgb: Rgb; rendered: boolean } | null => {
    const r = c.ev.colors?.[id];
    if (r) return { rgb: r, rendered: true };
    const m = c.input.scene.members[id]!;
    return m.source.kind === "text" ? { rgb: hexRgb(m.source.color), rendered: false } : null;
  };
  const ca = colourOf(a), cb = colourOf(b);
  if (!ca || !cb) {
    push(c, { ...base, id: `colours-unverified:${key}`, rule: "distinguishable", severity: "info", confidence: "unverified", memberIds: [a, b],
      message: `Not checked with a render yet: whether ${ma.name} and ${mb.name} look different enough in ${label}.` });
    return;
  }
  const d = deltaE(ca.rgb, cb.rgb);
  if (d < T.minDeltaE) push(c, { ...base, id: `colours:${key}`, rule: "distinguishable", severity: "warning", confidence: ca.rendered && cb.rendered ? "confirmed" : "possible", memberIds: [a, b],
    message: `${cap(ma.name)} and ${mb.name} are too close in colour to tell apart in ${label}.` });
}

function checkTeleport(c: Ctx) {
  const tl = timelineOf(c.input);
  for (const id of Object.keys(c.input.scene.members).sort()) {
    const m = c.input.scene.members[id]!, bm = c.baked.members[id]!;
    const reported = new Set<number>();
    for (let k = 1; k < c.baked.times.length; k++) {
      if (!bm.shown[k] || !bm.shown[k - 1]) continue;
      const dt = c.baked.times[k]! - c.baked.times[k - 1]!;
      if (dt <= 1e-9) continue;
      const d = len(sub(bm.world[k]!.positionM, bm.world[k - 1]!.positionM));
      if (d / m.heightM / dt <= T.teleportHeightsPerS) continue;
      const t = c.baked.times[k]!;
      const bi = tl.beats.findIndex((x) => t >= x.startS - 1e-9 && (t < x.endS - 1e-9 || x === tl.beats.at(-1)));
      if (reported.has(bi)) continue;
      reported.add(bi);
      const b = tl.beats[bi]!;
      const atStart = Math.abs(t - b.startS) < 1.5 / 24;
      push(c, { id: `teleport:${b.shotId}:${id}`, rule: "teleport", severity: "error", confidence: "confirmed", memberIds: [id], shotId: b.shotId, startS: c.baked.times[k - 1]!, endS: t,
        message: `${cap(m.name)} jumps ${mm(d)} at ${fmt(t)} in ${shotLabel(c, bi)}${atStart ? "; its first pose there doesn't follow on from the shot before" : ""}.` });
    }
  }
}

function checkPassingThrough(c: Ctx) {
  const tl = timelineOf(c.input), members = c.input.scene.members;
  const ids = Object.keys(members).sort().filter((id) => members[id]!.role !== "lettering");
  const reported = new Set<string>();
  // Pairs that may touch: holder and held, a reach toward someone (and what they hold), authored contacts.
  const allowed = (a: Id, b: Id, k: number, bi: number): boolean => {
    const bm = c.baked.members;
    if (bm[a]!.heldBy[k] === b || bm[b]!.heldBy[k] === a) return true;
    if (bm[a]!.heldBy[k] && bm[a]!.heldBy[k] === bm[b]!.heldBy[k]) return true;
    const beat = tl.beats[bi]!, u = (c.baked.times[k]! - beat.startS) / beat.durationS;
    for (const ct of beat.beat?.allowedContacts ?? []) if (((ct.a === a && ct.b === b) || (ct.a === b && ct.b === a)) && u >= ct.from && u <= ct.to) return true;
    for (const [x, y] of [[a, b], [b, a]] as const) for (const mv of beat.beat?.tracks[x]?.moves ?? []) {
      if (mv.kind !== "reach" || u < mv.from || u > mv.to) continue;
      if (mv.targetId === y || bm[y]!.heldBy[k] === mv.targetId || bm[mv.targetId]?.heldBy[k] === y) return true;
      if (bm[y]!.heldBy[k] === x) return true;
    }
    for (const h of beat.beat?.holds ?? []) if (u >= h.from - 0.05 && u <= h.to + 0.05 && ((h.holderId === a && h.objectId === b) || (h.holderId === b && h.objectId === a))) return true;
    return false;
  };
  for (let k = 0; k < c.baked.times.length; k += 2) {
    const t = c.baked.times[k]!;
    const bi = tl.beats.findIndex((x) => t >= x.startS - 1e-9 && (t < x.endS - 1e-9 || x === tl.beats.at(-1)));
    const boxes = new Map<Id, Box>();
    for (const id of ids) if (c.baked.members[id]!.shown[k]) { const b = memberBox(c, id, k); if (b) boxes.set(id, b); }
    const present = [...boxes.keys()];
    for (let i = 0; i < present.length; i++) for (let j = i + 1; j < present.length; j++) {
      const a = present[i]!, b = present[j]!, key = `${tl.beats[bi]!.shotId}:${a}+${b}`;
      if (reported.has(key) || allowed(a, b, k, bi)) continue;
      const A = boxes.get(a)!, B = boxes.get(b)!;
      if (!boxesOverlap(A, B)) continue;
      // Confirmed when the middle of either one is inside the other; touching edges stay "possible".
      const confirmed = boxesOverlap(shrink(A, 0.5), B) || boxesOverlap(A, shrink(B, 0.5));
      reported.add(key);
      push(c, { id: `passing-through:${key}`, rule: "passing-through", severity: confirmed ? "error" : "warning", confidence: confirmed ? "confirmed" : "possible", memberIds: [a, b], shotId: tl.beats[bi]!.shotId, startS: t, endS: t,
        message: confirmed ? `${cap(c.name(a))} and ${c.name(b)} pass through each other at ${fmt(t)} in ${shotLabel(c, bi)}.`
          : `${cap(c.name(a))} and ${c.name(b)} may touch or overlap at ${fmt(t)} in ${shotLabel(c, bi)}.` });
    }
  }
}

function checkMembersAndRigs(c: Ctx, opts: CheckOptions) {
  const tl = timelineOf(c.input), members = c.input.scene.members;
  const diag = diagnosticsOf(c.input);
  for (const id of Object.keys(members).sort()) {
    const m = members[id]!;
    const span = { shotId: null, startS: 0, endS: tl.totalS };
    if (m.source.kind === "empty") push(c, { ...span, id: `empty:${id}`, rule: "empty-member", severity: "warning", confidence: "confirmed", memberIds: [id],
      message: `${cap(m.name)} has nothing in it yet, so it won't be in the AR file.` });
    if (m.source.kind === "picture") push(c, { ...span, id: `picture-only:${id}`, rule: "picture-only", severity: "warning", confidence: "confirmed", memberIds: [id],
      message: `${cap(m.name)} is still a flat picture, so it won't be in the AR file.` });
    const prof = profileOf(c.input, id);
    if (m.source.kind === "model" && !prof) push(c, { ...span, id: `no-profile:${id}`, rule: "missing-model", severity: "error", confidence: "confirmed", memberIds: [id],
      message: `The model for ${m.name} isn't available, so it can't be placed or checked.` });
    if (prof && prof.triangles > (opts.trianglesPerMember ?? 10_000)) push(c, { ...span, id: `budget:${id}`, rule: "over-budget", severity: "warning", confidence: "confirmed", memberIds: [id],
      message: `${cap(m.name)} has ${prof.triangles.toLocaleString("en-US")} triangles, more than the ${(opts.trianglesPerMember ?? 10_000).toLocaleString("en-US")} budget; the AR file may load slowly.` });
    // Moves a model cannot perform.
    for (const b of tl.beats) {
      const track = b.beat?.tracks[id];
      const needsRig = (track?.moves ?? []).filter((mv) => mv.kind !== "idle" && mv.kind !== "clip");
      const label = shotLabel(c, b.index);
      if (needsRig.length && !rigOf(c.input, id)) {
        const why = prof?.rig.status === "detected" ? ` It has a skeleton, but ${prof.rig.reasons[0]?.replace(/\.$/, "") ?? "it isn't a figure we can pose"}.` : prof?.rig.status === "none" ? " It has no skeleton." : "";
        push(c, { id: `cannot-animate:${b.shotId}:${id}`, rule: "cannot-animate", severity: "warning", confidence: "confirmed", memberIds: [id], shotId: b.shotId, startS: b.startS, endS: b.endS,
          message: `${cap(m.name)} can't ${needsRig[0]!.kind} in ${label}; it will glide stiffly instead.${why}` });
      }
      for (const mv of track?.moves ?? []) if (mv.kind === "clip" && !clipSamplesOf(c.input, id, mv.clipId)) push(c, { id: `clip:${b.shotId}:${id}:${mv.clipId}`, rule: "clip-unsupported", severity: "warning", confidence: "confirmed", memberIds: [id], shotId: b.shotId, startS: b.startS + mv.from * b.durationS, endS: b.startS + mv.to * b.durationS,
        message: `${cap(m.name)} has no usable animation called “${mv.clipId}” for ${label}; it will stand still instead.` });
      for (const h of b.beat?.holds ?? []) if (h.holderId === id && !rigOf(c.input, id)) push(c, { id: `cannot-hold:${b.shotId}:${id}:${h.objectId}`, rule: "cannot-hold", severity: "error", confidence: "confirmed", memberIds: [id, h.objectId], shotId: b.shotId, startS: b.startS + h.from * b.durationS, endS: b.startS + h.to * b.durationS,
        message: `${cap(m.name)} can't hold ${c.name(h.objectId)} in ${label}; it has no hands we can use.` });
    }
  }
  for (const d of diag.fastWalk.values()) {
    const b = tl.beats[d.shotIndex]!;
    push(c, { id: `walk-fast:${b.shotId}:${d.memberId}`, rule: "walk-too-fast", severity: "warning", confidence: "confirmed", memberIds: [d.memberId], shotId: b.shotId, startS: b.startS, endS: b.endS,
      message: `${cap(c.name(d.memberId))} would have to step ${d.cadenceHz.toFixed(1)} times a second to cover that ground in ${shotLabel(c, d.shotIndex)}; give the walk more time or less distance.` });
  }
  for (const d of diag.reachShortM.values()) {
    const b = tl.beats[d.shotIndex]!;
    push(c, { id: `reach:${b.shotId}:${d.memberId}:${d.hand}`, rule: "reach-out-of-range", severity: "warning", confidence: "confirmed", memberIds: [d.memberId], shotId: b.shotId, startS: b.startS + d.u * b.durationS, endS: b.startS + d.u * b.durationS,
      message: `${cap(c.name(d.memberId))} can't reach that far in ${shotLabel(c, d.shotIndex)}; it is ${mm(d.shortM)} too far away.` });
  }
}

function checkGenericUpright(c: Ctx) {
  for (const id of Object.keys(c.input.scene.members).sort()) {
    if (!profileOf(c.input, id)?.up) continue;
    const tl = timelineOf(c.input);
    for (const b of tl.beats) {
      if ((b.beat?.needs ?? []).some((n) => n.kind === "upright" && n.memberId === id)) continue;
      const frames = framesIn(c, b.startS, b.endS);
      const worst = Math.max(...frames.filter((k) => c.baked.members[id]!.shown[k]).map((k) => { const u = worldUp(c, id, k)!; return -u[1] / len(u); }), -1);
      if (worst > 0.5) checkUpright(c, id, frames, shotLabel(c, b.index), `${b.shotId}:auto`, { shotId: b.shotId, startS: b.startS, endS: b.endS }, false);
    }
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 } as const;

/**
 * Check a scene. Pure and deterministic. Issue ids are stable for the same problem across edits that don't touch it.
 * Evidence is optional: without it, render-only facts are reported as unverified (severity info), never as passing.
 */
export function check(input: SceneInput, evidence: CheckEvidence = {}, opts: CheckOptions = {}): SceneIssue[] {
  const c: Ctx = { input, ev: evidence, baked: bake(input), issues: [], name: (id) => input.scene.members[id]?.name ?? `“${id}”` };
  checkBeatsAndNeeds(c);
  checkGround(c);
  checkTeleport(c);
  checkPassingThrough(c);
  checkMembersAndRigs(c, opts);
  checkGenericUpright(c);
  const seen = new Set<string>();
  return c.issues
    .filter((i) => (seen.has(i.id) ? false : (seen.add(i.id), true)))
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.startS - b.startS || a.id.localeCompare(b.id));
}

export type { Confidence };
