// Continuity checks. Pure. Each result is confirmed, possible or unverified; missing evidence is never a pass.
// Transforms come from the evaluator, in a context of the check's own, sampled at every frame and at every authored
// event time, and each sample belongs to the shot the evaluator says owns it. Anything only a render can show (colour
// on screen, readable text, occlusion) comes from evidence gathered for this revision; without it the result is
// "unverified", never silence.
import { bakeIn, clipSamplesOf, jointWorldPositions, memberIn, newContext, profileOf, rigOf, skeletonOf, type Baked, type Ctx as EvalCtx, type Edge } from "./evaluate.ts";
import { add, cross, dot, len, norm, qangle, qrot, scale, sub } from "./math.ts";
import { applyOps, type EditOp } from "./ops.ts";
import { globals } from "./rig.ts";
import { assertSnapshot } from "./snapshot.ts";
import { TIME_GRID } from "./hash.ts";
import { FPS, locate, sampleTimes, spanOwns, tickIn, TICK_RATE, type Timeline } from "./timeline.ts";
import type { CheckReport, Confidence, EvaluatedMember, Id, Need, Pose, SceneIssue, Snapshot, Vec3 } from "./types.ts";

export type Rgb = readonly [number, number, number];

/** One thing seen in a render of one revision: which member, in which shot, at what show time, from which view. */
export type Observation = { memberId: Id; shotId: Id; timeS: number; view: string } & (
  /** Visible foreground colour under the intended light, sRGB 0..1. */
  | { kind: "color"; value: Rgb }
  /** Text read back from the render (by OCR or by a person). */
  | { kind: "text"; value: string }
  /** Visible fraction (0..1) after depth testing. */
  | { kind: "visibleFraction"; value: number }
);
/** Render evidence. It must name the revision it was gathered for; evidence for any other revision is refused. */
export type CheckEvidence = { revision: string; observations: readonly Observation[] };

export type CheckOptions = { trianglesPerMember?: number };

/** Thresholds, stated once. Lengths are relative to the member's height unless they say otherwise. */
export const CHECK_TOLERANCES = {
  /** Faster than this many body heights per second between two frames is a jump. */
  teleportHeightsPerS: 6,
  /** A change between the two sides of one instant larger than this fraction of height (and 0.5 mm) is a jump. */
  jumpFraction: 0.02,
  jumpMinM: 0.0005,
  /** A turn between the two sides of one instant larger than this is a jump. */
  jumpDeg: 10,
  /**
   * Turning faster than this between two whole frames is a jump (a quick spin on the spot is about 360 degrees a
   * second). Held objects turn with the hand and are judged by the same limit.
   */
  turnDegPerS: 720,
  /** Above or below the surface by more than this fraction of height (and 0.5 mm) is floating or sinking. */
  groundFraction: 0.03,
  groundMinM: 0.0005,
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
type Base = { shotId: Id; startS: number; endS: number };

type Ctx = {
  input: Snapshot;
  ev: CheckEvidence | null;
  ec: EvalCtx;
  tl: Timeline;
  baked: Baked;
  /** Beat index owning each sample, as the evaluator decided it. */
  owner: number[];
  /** Each sample's local time in its shot, on the evaluator's 1e-6 grid. */
  local: number[];
  /** Each sample's tick on the show's clock (see tickOf). */
  tick: number[];
  /** Whether each sample is a whole frame of the 24 fps bake (the rest are authored event times). */
  isFrame: boolean[];
  issues: SceneIssue[];
  name: (id: Id) => string;
};

const fmt = (s: number) => `${(Math.round(s * 10) / 10).toFixed(1)} s`;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const mm = (m: number) => (m < 0.01 ? `${(m * 1000).toFixed(1)} mm` : `${(m * 100).toFixed(1)} cm`);
const deg = (r: number) => `${Math.round((r * 180) / Math.PI)}°`;
/** Issue ids: the rule, then each part escaped, so no two different problems can share an id. */
const issueId = (rule: string, ...parts: (string | number)[]) => [rule, ...parts.map((p) => encodeURIComponent(String(p)))].join(":");

function shotLabel(c: Ctx, shotIndex: number): string {
  const b = c.tl.beats[shotIndex]!;
  return `shot ${b.index + 1} (“${b.title}”)`;
}

function push(c: Ctx, i: Omit<SceneIssue, "revision">) {
  c.issues.push({ ...i, revision: c.input.revision });
}

/** A span of one shot's local time. */
type LocalSpan = { from: number; to: number };

/**
 * Samples a shot owns inside a span of its local time. Requirements, their samples and evidence, a handover's transfer
 * and a support's excuse from the ground check all use `spanOwns` on the local time the evaluator uses, never seconds:
 * two clocks that round differently disagree about who owns the instant where a span ends.
 */
function framesIn(c: Ctx, shotIndex: number, span: LocalSpan): number[] {
  const out: number[] = [];
  c.owner.forEach((o, k) => { if (o === shotIndex && spanOwns(c.tl.beats[shotIndex]!, span, c.tick[k]!)) out.push(k); });
  return out;
}

/**
 * Every authored instant: shot starts and the end, every span edge and every key. Checking these as well as whole
 * frames means nothing shorter than a frame slips between two samples.
 */
function eventTimes(input: Snapshot, tl: Timeline): number[] {
  // Each at its tick (see tickOf), so an instant is the one time the evaluator and the export have it at.
  const out: number[] = [tl.totalTick / TICK_RATE];
  for (const b of tl.beats) {
    out.push(b.startTick / TICK_RATE);
    const at = (u: number) => out.push(tickIn(b, u) / TICK_RATE);
    for (const n of b.beat?.needs ?? []) { at(n.from); at(n.to); }
    for (const h of b.beat?.holds ?? []) { at(h.from); at(h.to); }
    for (const x of b.beat?.allowedContacts ?? []) { at(x.from); at(x.to); }
    for (const tr of Object.values(b.beat?.tracks ?? {})) {
      for (const mv of tr.moves ?? []) { at(mv.from); at(mv.to); }
      for (const k of tr.poses ?? []) at(k.at);
      for (const k of tr.visibility ?? []) at(k.at);
    }
  }
  void input;
  return out;
}

/** One instant from one side. The out side of a shot's first instant is the previous shot's last instant. */
const memberAt = (c: Ctx, id: Id, t: number, side: Edge): EvaluatedMember => memberIn(c.ec, id, t, side);

function memberBox(c: Ctx, id: Id, k: number): { box: Box; exact: boolean } | null {
  const m = c.input.scene.members[id]!, b = c.baked.members[id]!, w: Pose = b.world[k]!;
  const ax: [Vec3, Vec3, Vec3] = [qrot(w.rotation, [1, 0, 0]), qrot(w.rotation, [0, 1, 0]), qrot(w.rotation, [0, 0, 1])];
  const fromLocal = (min: Vec3, max: Vec3): Box => {
    const lc: Vec3 = scale(add(min, max), 0.5), h: Vec3 = scale(sub(max, min), 0.5);
    return { c: add(w.positionM, qrot(w.rotation, lc)), ax, h };
  };
  if (m.source.kind === "text") {
    const hgt = m.heightM, wid = 0.62 * hgt * Math.max(1, m.source.text.length);
    return { box: fromLocal([-wid / 2, 0, -0.04 * hgt], [wid / 2, hgt, 0.04 * hgt]), exact: false };
  }
  if (m.source.kind !== "model") return null;
  const prof = profileOf(c.input, id);
  if (!prof) return null;
  const rig = skeletonOf(c.input, id), jl = b.jointLocal?.[k];
  if (rig && jl) {
    // Posed figure or skeleton: box around the posed joints in member space, padded for flesh. An estimate, never exact.
    const pts = jointWorldPositions(c.input, id, { world: w, shown: true, scale: b.scale, jointLocal: jl }).map((p) => {
      const d = sub(p, w.positionM);
      return [dot(d, ax[0]), dot(d, ax[1]), dot(d, ax[2])] as Vec3;
    });
    const pad = 0.06 * m.heightM;
    const min = [0, 1, 2].map((i) => Math.min(...pts.map((p) => p[i]!)) - pad) as unknown as Vec3;
    const max = [0, 1, 2].map((i) => Math.max(...pts.map((p) => p[i]!)) + pad) as unknown as Vec3;
    return { box: fromLocal([min[0], Math.max(0, min[1]), min[2]], max), exact: false };
  }
  // An unrigged model's bounds are its real geometry: a box that is wholly somewhere means the model is too.
  return { box: fromLocal(scale(prof.bounds.min, b.scale), scale(prof.bounds.max, b.scale)), exact: !rig };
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

/** Merge sample indices into runs of consecutive samples, for one issue per run instead of one per sample. */
function runs(ks: readonly number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const k of ks) { const last = out.at(-1); if (last && k === last[1] + 1) last[1] = k; else out.push([k, k]); }
  return out;
}
const when = (c: Ctx, rs: [number, number][]): string => {
  const t = c.baked.times;
  const one = ([a, b]: [number, number]) => (Math.abs(t[a]! - t[b]!) < 0.05 ? `at ${fmt(t[a]!)}` : `from ${fmt(t[a]!)} to ${fmt(t[b]!)}`);
  return rs.length === 1 ? one(rs[0]!) : `${rs.length} times (${rs.slice(0, 3).map(one).join(", ")}${rs.length > 3 ? ", …" : ""})`;
};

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
/** Signed distances to the five sides of the view (positive is outside): behind, left, right, below, above. */
function outside(v: View, p: Vec3): number[] {
  const d = sub(p, v.eye), z = dot(d, v.f), x = dot(d, v.r), y = dot(d, v.u), tx = v.tanY * v.aspect, ty = v.tanY;
  return [1e-6 - z, -x - z * tx, x - z * tx, -y - z * ty, y - z * ty];
}
const inView = (v: View, p: Vec3) => outside(v, p).every((s) => s <= 0);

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

/** Observations of one kind for a member at instants a span of the shot owns. Times outside the show are no evidence. */
function observed<K extends Observation["kind"]>(c: Ctx, kind: K, id: Id, shotId: Id, span: LocalSpan): Extract<Observation, { kind: K }>[] {
  return (c.ev?.observations ?? []).filter((o): o is Extract<Observation, { kind: K }> => {
    if (o.kind !== kind || o.memberId !== id || o.shotId !== shotId || !(o.timeS >= 0 && o.timeS <= c.tl.totalS)) return false;
    const { index, tick } = locate(c.tl, o.timeS);
    return c.tl.beats[index]!.shotId === shotId && spanOwns(c.tl.beats[index]!, span, tick);
  });
}

function checkBeatsAndNeeds(c: Ctx) {
  const members = c.input.scene.members;
  const occlusionUnverified = new Set<Id>();
  for (const b of c.tl.beats) {
    const label = shotLabel(c, b.index);
    if (!b.beat) {
      push(c, { id: issueId("blank-shot", b.shotId), rule: "blank-shot", severity: "warning", confidence: "confirmed", memberIds: [], shotId: b.shotId, startS: b.startS, endS: b.endS,
        message: `${cap(label)} has no action yet; everyone keeps the pose from the shot before.` });
      continue;
    }
    if (!b.beat.needs.length) push(c, { id: issueId("no-needs", b.shotId), rule: "no-needs", severity: "warning", confidence: "confirmed", memberIds: [], shotId: b.shotId, startS: b.startS, endS: b.endS,
      message: `This shot has no written requirements, so nothing in ${label} can be checked.` });
    b.beat.needs.forEach((n, ni) => {
      const a = b.startS + n.from * b.durationS, e = b.startS + n.to * b.durationS;
      const base: Base = { shotId: b.shotId, startS: a, endS: e };
      const key = [b.shotId, ni] as const;
      const missing = needMembers(n).filter((id) => !Object.prototype.hasOwnProperty.call(members, id));
      if (missing.length) {
        for (const id of missing) push(c, { ...base, id: issueId("missing", ...key, id), rule: "missing-member", severity: "error", confidence: "confirmed", memberIds: [id],
          message: `“${id}” is needed in ${label} but isn't on the stage.` });
        return;
      }
      const frames = framesIn(c, b.index, n);
      // Needed members must be shown for the whole span.
      for (const id of needMembers(n)) {
        if (n.kind === "distinguishable" || (n.kind === "supported" && id !== n.memberId)) continue;
        const hidden = frames.filter((k) => !c.baked.members[id]!.shown[k]);
        if (hidden.length) {
          const hasKeys = !!b.beat!.tracks[id]?.visibility?.length;
          push(c, { ...base, id: issueId("hidden", ...key, id), rule: "needed-hidden", severity: "error", confidence: "confirmed", memberIds: [id],
            message: `${cap(c.name(id))} is hidden in ${label} ${when(c, runs(hidden))} but is needed there.`,
            ...(hasKeys ? {} : { fix: [{ op: "setVisibility", shotId: b.shotId, memberId: id, key: { at: n.from, shown: true } } satisfies EditOp] }) });
        }
        if (n.kind === "visible" || n.kind === "lettering" || n.kind === "handover") checkFraming(c, id, frames, label, key, base);
        if (n.kind === "visible" || n.kind === "lettering") {
          const seen = observed(c, "visibleFraction", id, b.shotId, n);
          if (!seen.length) occlusionUnverified.add(id);
          else {
            const worst = seen.reduce((x, y) => (y.value < x.value ? y : x));
            if (worst.value < T.minVisibleFraction) push(c, { ...base, id: issueId("occluded", ...key, id), rule: "occluded", severity: "warning", confidence: "confirmed", memberIds: [id],
              message: `Only ${pct(worst.value)} of ${c.name(id)} can be seen from ${worst.view} at ${fmt(worst.timeS)} in ${label}; something is in front of it.` });
          }
        }
      }
      if (n.kind === "visible") checkCast(c, n, label, key, base);
      if (n.kind === "lettering") checkLettering(c, n, label, key, base);
      if (n.kind === "handover") checkHandover(c, b.index, n, label, key, base);
      if (n.kind === "upright") checkUpright(c, n.memberId, frames, label, issueId("upright", ...key), base, true);
      if (n.kind === "supported" && n.support.kind === "member") checkSupportedOn(c, n.memberId, n.support.id, frames, label, key, base);
      if (n.kind === "distinguishable") checkColours(c, n, label, key, base);
    });
  }
  if (occlusionUnverified.size) {
    const ids = [...occlusionUnverified].sort(byCode);
    push(c, { id: "unverified:occlusion", rule: "occluded", severity: "info", confidence: "unverified", memberIds: ids, shotId: null, startS: 0, endS: c.tl.totalS,
      message: `Not checked with a render yet: whether ${list(ids.map(c.name))} can be seen past everything in front of them.` });
  }
}

/**
 * Out of the picture is confirmed only when the member's real geometry (an unrigged model's bounds) lies wholly
 * outside one side of the view. Boxes around posed figures and lettering are estimates: "possible".
 */
function checkFraming(c: Ctx, id: Id, frames: number[], label: string, key: readonly (string | number)[], base: Base) {
  let worst: { inside: number; out: boolean; exact: boolean; view: View; t: number } | null = null;
  for (const v of viewpoints(c)) for (const k of frames) {
    if (!c.baked.members[id]!.shown[k]) continue;
    const mb = memberBox(c, id, k);
    if (!mb) continue;
    const cs = corners(mb.box);
    const inside = cs.filter((p) => inView(v, p)).length;
    const out = [0, 1, 2, 3, 4].some((side) => cs.every((p) => outside(v, p)[side]! > 0));
    if (!worst || (out && !worst.out) || (out === worst.out && inside < worst.inside)) worst = { inside, out, exact: mb.exact, view: v, t: c.baked.times[k]! };
  }
  if (!worst || worst.inside === 8) return;
  const confirmed = worst.out && worst.exact;
  push(c, { ...base, id: issueId("framing", ...key, id), rule: "framing", severity: confirmed ? "error" : "warning", confidence: confirmed ? "confirmed" : "possible", memberIds: [id],
    message: worst.out
      ? `${cap(c.name(id))} is ${confirmed ? "" : "probably "}out of the picture seen from ${worst.view.label} at ${fmt(worst.t)} in ${label}.`
      : `${cap(c.name(id))} may be cut off at the edge seen from ${worst.view.label} at ${fmt(worst.t)} in ${label}.` });
}

function checkCast(c: Ctx, n: Extract<Need, { kind: "visible" }>, label: string, key: readonly (string | number)[], base: Base) {
  const m = c.input.scene.members[n.memberId]!;
  if (!n.expectedDigest) return;
  const digest = m.source.kind === "model" || m.source.kind === "picture" ? m.source.asset.digest : null;
  if (digest !== n.expectedDigest) push(c, { ...base, id: issueId("wrong-cast", ...key), rule: "wrong-cast", severity: "error", confidence: "confirmed", memberIds: [n.memberId],
    message: `${cap(m.name)} in ${label} is not the approved model; it was swapped for something else.` });
}

const normText = (s: string) => s.replace(/\s+/g, " ").trim();
function checkLettering(c: Ctx, n: Extract<Need, { kind: "lettering" }>, label: string, key: readonly (string | number)[], base: Base) {
  const m = c.input.scene.members[n.memberId]!;
  const id = n.memberId;
  const reads = observed(c, "text", id, base.shotId, n);
  const wrong = reads.find((o) => normText(o.value) !== normText(n.text));
  if (m.source.kind !== "text") {
    if (!reads.length) push(c, { ...base, id: issueId("lettering-unverified", ...key), rule: "lettering", severity: "info", confidence: "unverified", memberIds: [id],
      message: `${cap(m.name)} should read “${n.text}” in ${label}; text inside a picture or model can only be checked by looking at it.` });
    else if (wrong) push(c, { ...base, id: issueId("lettering", ...key), rule: "lettering", severity: "error", confidence: "confirmed", memberIds: [id],
      message: `${cap(m.name)} reads “${wrong.value}” from ${wrong.view} at ${fmt(wrong.timeS)} in ${label}, not “${n.text}”.` });
    return;
  }
  if (normText(m.source.text) !== normText(n.text)) {
    push(c, { ...base, id: issueId("lettering", ...key), rule: "lettering", severity: "error", confidence: "confirmed", memberIds: [id],
      message: `${cap(m.name)} says “${m.source.text}” but ${label} needs “${n.text}”.`,
      fix: [{ op: "patchMember", id, patch: { source: { kind: "text", text: n.text, color: m.source.color } } }] });
    return;
  }
  const v = c.input.scene.viewer;
  const frac = m.heightM / (2 * v.distanceM * Math.tan((v.verticalFovDeg * Math.PI) / 360));
  if (frac < T.letteringViewFraction) push(c, { ...base, id: issueId("lettering-small", ...key), rule: "lettering-small", severity: "warning", confidence: "confirmed", memberIds: [id],
    message: `${cap(m.name)} is only ${pct(frac)} of the view tall in ${label}; make it at least ${Math.ceil((T.letteringViewFraction / frac) * m.heightM * 1000)} mm tall to be readable.`,
    fix: [{ op: "patchMember", id, patch: { heightM: Math.ceil((T.letteringViewFraction / frac) * m.heightM * 1000) / 1000 } }] });
  if (!reads.length) push(c, { ...base, id: issueId("lettering-unverified", ...key), rule: "lettering", severity: "info", confidence: "unverified", memberIds: [id],
    message: `${cap(m.name)} has the right words, but no render has confirmed “${n.text}” is readable on screen yet.` });
  else if (wrong) push(c, { ...base, id: issueId("lettering-render", ...key), rule: "lettering", severity: "error", confidence: "confirmed", memberIds: [id],
    message: `${cap(m.name)} reads “${wrong.value}” from ${wrong.view} at ${fmt(wrong.timeS)} in ${label}, not “${n.text}”.` });
}

/** Compares the object's full transform on both sides of the exact instant of transfer: it must neither move nor turn. */
function checkHandover(c: Ctx, shotIndex: number, n: Extract<Need, { kind: "handover" }>, label: string, key: readonly (string | number)[], base: Base) {
  const ids = [n.objectId, n.giverId, n.receiverId];
  const fail = (msg: string) => push(c, { ...base, id: issueId("handover", ...key), rule: "handover", severity: "error", confidence: "confirmed", memberIds: ids, message: msg });
  const b = c.tl.beats[shotIndex]!;
  const holds = (b.beat?.holds ?? []).filter((h) => h.objectId === n.objectId);
  const give = holds.find((g) => g.holderId === n.giverId && holds.some((r) => r.holderId === n.receiverId && r.from === g.to && spanOwns(b, n, tickIn(b, g.to))));
  if (!give || !rigOf(c.input, n.giverId) || !rigOf(c.input, n.receiverId)) {
    const giverHas = holds.some((h) => h.holderId === n.giverId), receiverHas = holds.some((h) => h.holderId === n.receiverId);
    return fail(!giverHas
      ? `${cap(c.name(n.giverId))} never holds ${c.name(n.objectId)} in ${label}, so it can't be passed to ${c.name(n.receiverId)}.`
      : !receiverHas
        ? `${cap(c.name(n.objectId))} is never passed from ${c.name(n.giverId)} to ${c.name(n.receiverId)} in ${label}.`
        : !rigOf(c.input, n.giverId) || !rigOf(c.input, n.receiverId)
          ? `${cap(c.name(n.objectId))} can't be passed in ${label}: ${rigOf(c.input, n.giverId) ? c.name(n.receiverId) : c.name(n.giverId)} has no hands we can use.`
          : `${cap(c.name(n.objectId))} goes to ${c.name(n.receiverId)} in ${label}, but not straight from ${c.name(n.giverId)}'s hand.`);
  }
  const t = b.startS + give.to * b.durationS;
  const before = memberAt(c, n.objectId, t, "out").world, after = memberAt(c, n.objectId, t, "in").world;
  const moved = len(sub(after.positionM, before.positionM)), turned = qangle(before.rotation, after.rotation);
  const h = c.input.scene.members[n.objectId]!.heightM;
  if (moved > Math.max(T.jumpMinM, T.jumpFraction * h) || turned > (T.jumpDeg * Math.PI) / 180)
    fail(`${cap(c.name(n.objectId))} ${moved > Math.max(T.jumpMinM, T.jumpFraction * h) ? `jumps ${mm(moved)}${turned > (T.jumpDeg * Math.PI) / 180 ? ` and turns ${deg(turned)}` : ""}` : `turns ${deg(turned)}`} when ${c.name(n.giverId)} passes it to ${c.name(n.receiverId)} at ${fmt(t)} in ${label}; the receiving grip doesn't match how it was held.`);
}

function worldUp(c: Ctx, id: Id, k: number): Vec3 | null {
  const prof = profileOf(c.input, id);
  if (!prof?.up) return null;
  return qrot(c.baked.members[id]!.world[k]!.rotation, prof.up);
}

function checkUpright(c: Ctx, id: Id, frames: number[], label: string, key: string, base: Base, needed: boolean) {
  const m = c.input.scene.members[id]!;
  if (!profileOf(c.input, id)?.up) {
    if (needed) push(c, { ...base, id: `${key}:unverified`, rule: "upright", severity: "info", confidence: "unverified", memberIds: [id],
      message: `We don't know which way is up for ${m.name}, so we can't tell if it's upside down in ${label}.` });
    return;
  }
  let worst = { deg: 0, t: 0 };
  for (const k of frames) {
    if (!c.baked.members[id]!.shown[k]) continue;
    const up = worldUp(c, id, k)!;
    const d = (Math.acos(Math.max(-1, Math.min(1, up[1] / len(up)))) * 180) / Math.PI;
    if (d > worst.deg) worst = { deg: d, t: c.baked.times[k]! };
  }
  if (worst.deg > T.tippedDeg) push(c, { ...base, id: key, rule: "upright", severity: "error", confidence: "confirmed", memberIds: [id],
    message: `${cap(m.name)} is ${worst.deg > 120 ? "upside down" : "tipped over"} at ${fmt(worst.t)} in ${label}.` });
}

/** Lowest point of a member in world space at sample k: support points for models, the box bottom otherwise. */
function lowest(c: Ctx, id: Id, k: number): number | null {
  const m = c.input.scene.members[id]!, b = c.baked.members[id]!, w = b.world[k]!;
  if (m.source.kind === "model") {
    const prof = profileOf(c.input, id);
    if (!prof) return null;
    // Only a calibrated figure has feet. A skeleton playing its own clip is judged by its rest support points, carried
    // with the member: its clip's own steps and hops are not measured against the card.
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
  const members = c.input.scene.members;
  const supportedOnMember = new Map<Id, (LocalSpan & { index: number })[]>();
  for (const b of c.tl.beats) for (const n of b.beat?.needs ?? []) if (n.kind === "supported" && n.support.kind === "member") {
    supportedOnMember.set(n.memberId, [...(supportedOnMember.get(n.memberId) ?? []), { index: b.index, from: n.from, to: n.to }]);
  }
  for (const id of Object.keys(members).sort(byCode)) {
    const m = members[id]!;
    if (m.role === "lettering" || m.source.kind !== "model") continue;
    const bm = c.baked.members[id]!;
    const tol = Math.max(T.groundMinM, T.groundFraction * m.heightM);
    const staticMember = Object.values(c.input.scene.beats).every((bt) => !bt.tracks[id]?.poses?.length && !bt.tracks[id]?.moves?.length) && !bm.heldBy.some(Boolean);
    // One issue per shot and kind, covering every run of it in that shot.
    const found = new Map<string, { ks: number[]; worst: number }>();
    bm.world.forEach((_, k) => {
      if (!bm.shown[k] || bm.heldBy[k]) return;
      if ((supportedOnMember.get(id) ?? []).some((s) => s.index === c.owner[k] && spanOwns(c.tl.beats[s.index]!, s, c.tick[k]!))) return;
      const lo = lowest(c, id, k);
      if (lo === null) return;
      for (const kind of ["sinking", "floating"] as const) {
        const bad = kind === "sinking" ? -lo : lo;
        if (bad <= tol) continue;
        const f = found.get(`${kind}|${c.owner[k]}`) ?? { ks: [], worst: 0 };
        f.ks.push(k); f.worst = Math.max(f.worst, bad);
        found.set(`${kind}|${c.owner[k]}`, f);
      }
    });
    for (const [fk, f] of found) {
      const [kind, bi] = fk.split("|") as ["sinking" | "floating", string];
      const b = c.tl.beats[Number(bi)]!, label = shotLabel(c, b.index);
      const dy = kind === "sinking" ? f.worst : -f.worst;
      const rs = runs(f.ks);
      push(c, { id: issueId(kind, b.shotId, id), rule: kind, severity: kind === "sinking" ? "error" : "warning", confidence: kind === "sinking" ? "confirmed" : "possible", memberIds: [id], shotId: b.shotId, startS: c.baked.times[f.ks[0]!]!, endS: c.baked.times[f.ks.at(-1)!]!,
        message: kind === "sinking"
          ? `${cap(m.name)} sinks ${mm(f.worst)} into the card in ${label} ${when(c, rs)}.`
          : `${cap(m.name)} floats ${mm(f.worst)} above the card in ${label} ${when(c, rs)} with nothing holding it up.`,
        ...(staticMember ? { fix: [{ op: "patchMember", id, patch: { initial: { ...m.initial, positionM: [m.initial.positionM[0], m.initial.positionM[1] + dy, m.initial.positionM[2]] } } } satisfies EditOp] } : {}) });
    }
  }
}

/** Standing on another member is judged against that member's box, an estimate: problems are "possible". */
function checkSupportedOn(c: Ctx, id: Id, onId: Id, frames: number[], label: string, key: readonly (string | number)[], base: Base) {
  const m = c.input.scene.members[id]!;
  const tol = Math.max(T.groundMinM, T.groundFraction * m.heightM);
  for (const k of frames) {
    const lo = lowest(c, id, k), mb = memberBox(c, onId, k);
    if (lo === null || !mb) continue;
    const box = mb.box;
    const top = Math.max(...corners(box).map((p) => p[1]));
    const p = c.baked.members[id]!.world[k]!.positionM;
    const local = sub(p, box.c);
    const over = Math.abs(dot(local, box.ax[0])) <= box.h[0] && Math.abs(dot(local, box.ax[2])) <= box.h[2];
    if (!over || Math.abs(lo - top) > tol) {
      push(c, { ...base, id: issueId("supported", ...key), rule: "supported", severity: "warning", confidence: "possible", memberIds: [id, onId],
        message: !over ? `${cap(m.name)} may not be standing on ${c.name(onId)} at ${fmt(c.baked.times[k]!)} in ${label}.`
          : lo < top ? `${cap(m.name)} may sink ${mm(top - lo)} into ${c.name(onId)} at ${fmt(c.baked.times[k]!)} in ${label}.`
          : `${cap(m.name)} may float ${mm(lo - top)} above ${c.name(onId)} at ${fmt(c.baked.times[k]!)} in ${label}.` });
      return;
    }
  }
}

function checkColours(c: Ctx, n: Extract<Need, { kind: "distinguishable" }>, label: string, key: readonly (string | number)[], base: Base) {
  const { a, b } = n;
  const ma = c.input.scene.members[a]!, mb = c.input.scene.members[b]!;
  const colourOf = (id: Id): { rgb: Rgb; rendered: boolean } | null => {
    const r = observed(c, "color", id, base.shotId, n)[0];
    if (r) return { rgb: r.value, rendered: true };
    const m = c.input.scene.members[id]!;
    return m.source.kind === "text" ? { rgb: hexRgb(m.source.color), rendered: false } : null;
  };
  const ca = colourOf(a), cb = colourOf(b);
  if (!ca || !cb) {
    push(c, { ...base, id: issueId("colours-unverified", ...key), rule: "distinguishable", severity: "info", confidence: "unverified", memberIds: [a, b],
      message: `Not checked with a render yet: whether ${ma.name} and ${mb.name} look different enough in ${label}.` });
    return;
  }
  const d = deltaE(ca.rgb, cb.rgb);
  if (d < T.minDeltaE) push(c, { ...base, id: issueId("colours", ...key), rule: "distinguishable", severity: "warning", confidence: ca.rendered && cb.rendered ? "confirmed" : "possible", memberIds: [a, b],
    message: `${cap(ma.name)} and ${mb.name} are too close in colour to tell apart in ${label}.` });
}

/**
 * Jumps: a change between the two sides of any authored instant or shot start (position or rotation), or a speed
 * between whole frames no body moves at. One issue per member and shot, covering every time it happens there.
 */
function checkJumps(c: Ctx) {
  const ids = Object.keys(c.input.scene.members).sort(byCode);
  const instants = [...new Set(eventTimes(c.input, c.tl).filter((t) => t > 0))].sort((a, b) => a - b);
  const frameKs = c.baked.times.map((_, k) => k).filter((k) => c.isFrame[k]);
  for (const id of ids) {
    const m = c.input.scene.members[id]!, bm = c.baked.members[id]!;
    const tolM = Math.max(T.jumpMinM, T.jumpFraction * m.heightM), tolR = (T.jumpDeg * Math.PI) / 180;
    const found = new Map<number, { ts: number[]; worstM: number; worstR: number; atStart: boolean }>();
    const note = (bi: number, t: number, dm: number, dr: number, atStart: boolean) => {
      const f = found.get(bi) ?? { ts: [], worstM: 0, worstR: 0, atStart: false };
      f.ts.push(t); f.worstM = Math.max(f.worstM, dm); f.worstR = Math.max(f.worstR, dr); f.atStart ||= atStart;
      found.set(bi, f);
    };
    for (const t of instants) {
      const before = memberAt(c, id, t, "out"), after = memberAt(c, id, t, "in");
      if (!before.shown || !after.shown) continue;
      const dm = len(sub(after.world.positionM, before.world.positionM)), dr = qangle(before.world.rotation, after.world.rotation);
      if (dm <= tolM && dr <= tolR) continue;
      const { index, u } = locate(c.tl, t);
      note(index, t, dm > tolM ? dm : 0, dr > tolR ? dr : 0, u === 0);
    }
    for (let j = 1; j < frameKs.length; j++) {
      const k0 = frameKs[j - 1]!, k = frameKs[j]!;
      if (!bm.shown[k] || !bm.shown[k0]) continue;
      const dt = c.baked.times[k]! - c.baked.times[k0]!;
      if (dt <= 1e-9) continue;
      const d = len(sub(bm.world[k]!.positionM, bm.world[k0]!.positionM));
      const r = qangle(bm.world[k0]!.rotation, bm.world[k]!.rotation);
      // A held object moves with its holder's hand, so it is judged at the holder's size, not its own.
      const holder = bm.heldBy[k] && bm.heldBy[k] === bm.heldBy[k0] ? c.input.scene.members[bm.heldBy[k]!] : undefined;
      const size = Math.max(m.heightM, holder?.heightM ?? 0);
      // Poses are evaluated on the time grid, so the two samples may be up to one grid step further apart than dt.
      const span = dt + Math.max(c.tl.beats[c.owner[k0]!]!.durationS, c.tl.beats[c.owner[k]!]!.durationS) / TIME_GRID;
      const moved = d / size / span > T.teleportHeightsPerS, turned = (r * 180) / Math.PI / span > T.turnDegPerS;
      if (moved || turned) note(c.owner[k]!, c.baked.times[k]!, moved ? d : 0, turned ? r : 0, false);
    }
    for (const [bi, f] of found) {
      const b = c.tl.beats[bi]!;
      const what = f.worstM > 0 ? `jumps ${mm(f.worstM)}${f.worstR > 0 ? ` and turns ${deg(f.worstR)}` : ""}` : `turns ${deg(f.worstR)} at once`;
      const ts = [...new Set(f.ts)].sort((x, y) => x - y);
      const at = ts.length === 1 ? `at ${fmt(ts[0]!)}` : `${ts.length} times from ${fmt(ts[0]!)} to ${fmt(ts.at(-1)!)}`;
      push(c, { id: issueId("teleport", b.shotId, id), rule: "teleport", severity: "error", confidence: "confirmed", memberIds: [id], shotId: b.shotId, startS: ts[0]!, endS: ts.at(-1)!,
        message: `${cap(m.name)} ${what} ${at} in ${shotLabel(c, bi)}${f.atStart ? "; its first pose there doesn't follow on from the shot before" : ""}.` });
    }
  }
}

/** Boxes are estimates of the real shapes: an overlap is always "possible", never confirmed. */
function checkPassingThrough(c: Ctx) {
  const members = c.input.scene.members;
  const ids = Object.keys(members).sort(byCode).filter((id) => members[id]!.role !== "lettering");
  // Pairs that may touch: holder and held, a reach toward someone (and what they hold), authored contacts.
  const allowed = (a: Id, b: Id, k: number, bi: number): boolean => {
    const bm = c.baked.members;
    if (bm[a]!.heldBy[k] === b || bm[b]!.heldBy[k] === a) return true;
    if (bm[a]!.heldBy[k] && bm[a]!.heldBy[k] === bm[b]!.heldBy[k]) return true;
    // Contacts and reaches keep their last instant too: touching as a reach ends is not a surprise.
    const beat = c.tl.beats[bi]!, u = c.local[k]!;
    for (const ct of beat.beat?.allowedContacts ?? []) if (((ct.a === a && ct.b === b) || (ct.a === b && ct.b === a)) && u >= ct.from && u <= ct.to) return true;
    for (const [x, y] of [[a, b], [b, a]] as const) for (const mv of beat.beat?.tracks[x]?.moves ?? []) {
      if (mv.kind !== "reach" || u < mv.from || u > mv.to) continue;
      if (mv.targetId === y || bm[y]!.heldBy[k] === mv.targetId || bm[mv.targetId]?.heldBy[k] === y) return true;
      if (bm[y]!.heldBy[k] === x) return true;
    }
    for (const h of beat.beat?.holds ?? []) if (u >= h.from - 0.05 && u <= h.to + 0.05 && ((h.holderId === a && h.objectId === b) || (h.holderId === b && h.objectId === a))) return true;
    return false;
  };
  const found = new Map<string, { a: Id; b: Id; bi: number; ks: number[] }>();
  c.baked.times.forEach((_, k) => {
    if (!c.isFrame[k]) return;
    const bi = c.owner[k]!;
    const boxes = new Map<Id, Box>();
    for (const id of ids) if (c.baked.members[id]!.shown[k]) { const mb = memberBox(c, id, k); if (mb) boxes.set(id, mb.box); }
    const present = [...boxes.keys()];
    for (let i = 0; i < present.length; i++) for (let j = i + 1; j < present.length; j++) {
      const a = present[i]!, b = present[j]!;
      if (allowed(a, b, k, bi) || !boxesOverlap(boxes.get(a)!, boxes.get(b)!)) continue;
      const key = `${bi}|${a}|${b}`;
      const f = found.get(key) ?? { a, b, bi, ks: [] };
      f.ks.push(k);
      found.set(key, f);
    }
  });
  const frameIndex = new Map<number, number>();
  c.baked.times.forEach((_, k) => { if (c.isFrame[k]) frameIndex.set(k, frameIndex.size); });
  for (const f of found.values()) {
    const b = c.tl.beats[f.bi]!;
    // Runs of consecutive whole frames.
    const rs = runs(f.ks.map((k) => frameIndex.get(k)!)).map(([x, y]) => [f.ks.find((k) => frameIndex.get(k) === x)!, f.ks.find((k) => frameIndex.get(k) === y)!] as [number, number]);
    push(c, { id: issueId("passing-through", b.shotId, f.a, f.b), rule: "passing-through", severity: "warning", confidence: "possible", memberIds: [f.a, f.b], shotId: b.shotId, startS: c.baked.times[f.ks[0]!]!, endS: c.baked.times[f.ks.at(-1)!]!,
      message: `${cap(c.name(f.a))} and ${c.name(f.b)} may touch or pass through each other in ${shotLabel(c, f.bi)} ${when(c, rs)}.` });
  }
}

/** Spans shorter than one frame of the 24 fps file may never be seen. */
function checkSubFrame(c: Ctx) {
  for (const b of c.tl.beats) {
    if (!b.beat) continue;
    const label = shotLabel(c, b.index);
    const spans: { what: string; from: number; to: number; ids: Id[]; key: string }[] = [
      ...b.beat.needs.map((n, i) => ({ what: `requirement (${n.kind})`, from: n.from, to: n.to, ids: needMembers(n), key: `need-${i}` })),
      ...b.beat.holds.map((h, i) => ({ what: "hold", from: h.from, to: h.to, ids: [h.holderId, h.objectId], key: `hold-${i}` })),
      ...Object.entries(b.beat.tracks).flatMap(([id, tr]) => (tr.moves ?? []).map((mv, i) => ({ what: mv.kind, from: mv.from, to: mv.to, ids: [id], key: `move-${id}-${i}` }))),
    ];
    for (const s of spans) {
      const lenS = (s.to - s.from) * b.durationS;
      if (lenS >= 1 / FPS - 1e-9) continue;
      push(c, { id: issueId("shorter-than-frame", b.shotId, s.key), rule: "shorter-than-frame", severity: "warning", confidence: "confirmed", memberIds: [...new Set(s.ids)].sort(byCode), shotId: b.shotId, startS: b.startS + s.from * b.durationS, endS: b.startS + s.to * b.durationS,
        message: `A ${s.what} in ${label} lasts ${Math.round(lenS * 1000)} ms, less than one frame of the ${FPS} frames a second AR file; it may not show. Make it at least ${Math.ceil(1000 / FPS)} ms.` });
    }
  }
  checkSubFrameStates(c);
}

/**
 * A visibility state or a pose that lasts less than a frame before it changes again, measured on the whole timeline:
 * across shot boundaries and from the member's starting state, not only between two keys of one shot.
 */
function checkSubFrameStates(c: Ctx) {
  const frame = 1 / FPS - 1e-9;
  const warn = (id: Id, what: string, from: number, to: number, key: string) => {
    const { index } = locate(c.tl, from), b = c.tl.beats[index]!, lenS = to - from;
    push(c, { id: issueId("shorter-than-frame", b.shotId, key), rule: "shorter-than-frame", severity: "warning", confidence: "confirmed", memberIds: [id], shotId: b.shotId, startS: from, endS: to,
      message: `A ${what} in ${shotLabel(c, index)} lasts ${Math.round(lenS * 1000)} ms, less than one frame of the ${FPS} frames a second AR file; it may not show. Make it at least ${Math.ceil(1000 / FPS)} ms.` });
  };
  for (const id of Object.keys(c.input.scene.members).sort(byCode)) {
    const m = c.input.scene.members[id]!;
    // Visibility: every instant where the member's shown state changes, in show time.
    const changes: { t: number; shown: boolean }[] = [];
    const instants = new Set<number>([0]);
    for (const b of c.tl.beats) {
      instants.add(b.startS);
      for (const k of b.beat?.tracks[id]?.visibility ?? []) instants.add(b.startS + k.at * b.durationS);
    }
    let state = m.shown;
    for (const t of [...instants].sort((x, y) => x - y)) {
      const now = memberAt(c, id, t, "in").shown;
      if (now !== state) { changes.push({ t, shown: now }); state = now; }
    }
    changes.forEach((ch, i) => {
      const next = changes[i + 1];
      if (next && next.t - ch.t > 0 && next.t - ch.t < frame) warn(id, ch.shown ? "moment shown" : "moment hidden", ch.t, next.t, `visibility-${id}-${i}`);
    });
    // Poses: each key against what comes before it. A shot whose first key is later than its start moves there from
    // the pose it inherits, in the time from its start, unless a hand holds the member then.
    const tolM = Math.max(T.jumpMinM, T.jumpFraction * m.heightM), tolR = (T.jumpDeg * Math.PI) / 180;
    let from: { t: number; pose: Pose } = { t: 0, pose: m.initial }, n = 0;
    for (const b of c.tl.beats) {
      const poses = b.beat?.tracks[id]?.poses ?? [];
      if (b.index > 0 && poses.length && poses[0]!.at > 0) {
        const start = memberAt(c, id, b.startS, "in");
        if (!start.heldBy) from = { t: b.startS, pose: start.world };
      }
      for (const pose of poses) {
        const to = { t: b.startS + pose.at * b.durationS, pose }, i = n++, gap = to.t - from.t;
        if (gap > 0 && gap < frame && (len(sub(pose.positionM, from.pose.positionM)) > tolM || qangle(from.pose.rotation, pose.rotation) > tolR)) warn(id, "pose change", from.t, to.t, `pose-${id}-${i}`);
        from = to;
      }
    }
  }
}

function checkMembersAndRigs(c: Ctx, opts: CheckOptions) {
  const members = c.input.scene.members;
  const diag = c.ec.diagnostics;
  for (const id of Object.keys(members).sort(byCode)) {
    const m = members[id]!;
    const span = { shotId: null, startS: 0, endS: c.tl.totalS };
    if (m.source.kind === "empty") push(c, { ...span, id: issueId("empty", id), rule: "empty-member", severity: "warning", confidence: "confirmed", memberIds: [id],
      message: `${cap(m.name)} has nothing in it yet, so it won't be in the AR file.` });
    if (m.source.kind === "picture") push(c, { ...span, id: issueId("picture-only", id), rule: "picture-only", severity: "warning", confidence: "confirmed", memberIds: [id],
      message: `${cap(m.name)} is still a flat picture, so it won't be in the AR file.` });
    const prof = profileOf(c.input, id);
    if (m.source.kind === "model" && !prof) push(c, { ...span, id: issueId("no-profile", id), rule: "missing-model", severity: "error", confidence: "confirmed", memberIds: [id],
      message: `The model for ${m.name} isn't available, so it can't be placed or checked.` });
    if (prof && prof.triangles > (opts.trianglesPerMember ?? 10_000)) push(c, { ...span, id: issueId("budget", id), rule: "over-budget", severity: "warning", confidence: "confirmed", memberIds: [id],
      message: `${cap(m.name)} has ${prof.triangles.toLocaleString("en-US")} triangles, more than the ${(opts.trianglesPerMember ?? 10_000).toLocaleString("en-US")} budget; the AR file may load slowly.` });
    // Moves a model cannot perform.
    for (const b of c.tl.beats) {
      const track = b.beat?.tracks[id];
      const needsRig = (track?.moves ?? []).filter((mv) => mv.kind !== "idle" && mv.kind !== "clip");
      const label = shotLabel(c, b.index);
      if (needsRig.length && !rigOf(c.input, id)) {
        const why = prof?.rig.status === "detected" ? ` It has a skeleton, but ${prof.rig.reasons[0]?.replace(/\.$/, "") ?? "it isn't a figure we can pose"}.` : prof?.rig.status === "none" ? " It has no skeleton." : "";
        push(c, { id: issueId("cannot-animate", b.shotId, id), rule: "cannot-animate", severity: "warning", confidence: "confirmed", memberIds: [id], shotId: b.shotId, startS: b.startS, endS: b.endS,
          message: `${cap(m.name)} can't ${needsRig[0]!.kind} in ${label}; it will glide stiffly instead.${why}` });
      }
      (track?.moves ?? []).forEach((mv, mi) => {
        if (mv.kind !== "clip" || clipSamplesOf(c.input, id, mv.clipId)) return;
        const refused = prof?.refusedClips?.find((r) => r.id === mv.clipId);
        push(c, { id: issueId("clip", b.shotId, id, mi, mv.clipId), rule: "clip-unsupported", severity: "warning", confidence: "confirmed", memberIds: [id], shotId: b.shotId, startS: b.startS + mv.from * b.durationS, endS: b.startS + mv.to * b.durationS,
          message: `${cap(m.name)} has no usable animation called “${mv.clipId}” for ${label}; it will stand still instead.${refused ? ` The clip can't play: ${refused.reason}.` : ""}` });
      });
      (b.beat?.holds ?? []).forEach((h, hi) => {
        if (h.holderId === id && !rigOf(c.input, id)) push(c, { id: issueId("cannot-hold", b.shotId, id, hi, h.objectId), rule: "cannot-hold", severity: "error", confidence: "confirmed", memberIds: [id, h.objectId], shotId: b.shotId, startS: b.startS + h.from * b.durationS, endS: b.startS + h.to * b.durationS,
          message: `${cap(m.name)} can't hold ${c.name(h.objectId)} in ${label}; it has no hands we can use.` });
      });
    }
  }
  for (const d of [...diag.fastWalk.values()].sort((x, y) => x.shotIndex - y.shotIndex || byCode(x.memberId, y.memberId))) {
    const b = c.tl.beats[d.shotIndex]!;
    // One cycle is two steps.
    push(c, { id: issueId("walk-fast", b.shotId, d.memberId), rule: "walk-too-fast", severity: "warning", confidence: "confirmed", memberIds: [d.memberId], shotId: b.shotId, startS: b.startS, endS: b.endS,
      message: `${cap(c.name(d.memberId))} would have to take ${(2 * d.cadenceHz).toFixed(1)} steps a second to cover that ground in ${shotLabel(c, d.shotIndex)}; give the walk more time or less distance.` });
  }
  for (const d of [...diag.reachShortM.values()].sort((x, y) => x.shotIndex - y.shotIndex || x.u - y.u || byCode(x.memberId, y.memberId))) {
    const b = c.tl.beats[d.shotIndex]!, t = b.startS + d.u * b.durationS;
    push(c, { id: issueId("reach", b.shotId, d.memberId, d.hand, d.from), rule: "reach-out-of-range", severity: "warning", confidence: "confirmed", memberIds: [d.memberId], shotId: b.shotId, startS: t, endS: t,
      message: d.kind === "far"
        ? `${cap(c.name(d.memberId))} can't reach that far in ${shotLabel(c, d.shotIndex)}; the ${d.hand} hand stops ${mm(d.shortM)} short.`
        : `${cap(c.name(d.memberId))} is too close to reach it properly in ${shotLabel(c, d.shotIndex)}; the ${d.hand} hand ends ${mm(d.shortM)} away. Step back a little.` });
  }
}

function checkGenericUpright(c: Ctx) {
  for (const id of Object.keys(c.input.scene.members).sort(byCode)) {
    if (!profileOf(c.input, id)?.up) continue;
    for (const b of c.tl.beats) {
      if ((b.beat?.needs ?? []).some((n) => n.kind === "upright" && n.memberId === id)) continue;
      const frames = framesIn(c, b.index, { from: 0, to: 1 });
      const worst = Math.max(...frames.filter((k) => c.baked.members[id]!.shown[k]).map((k) => { const u = worldUp(c, id, k)!; return -u[1] / len(u); }), -1);
      if (worst > 0.5) checkUpright(c, id, frames, shotLabel(c, b.index), issueId("upright", b.shotId, "auto", id), { shotId: b.shotId, startS: b.startS, endS: b.endS }, false);
    }
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
/** Fixed code-unit order: the same everywhere, unlike a locale-aware compare. */
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 } as const;

function run(input: Snapshot, evidence: CheckEvidence | null, opts: CheckOptions): SceneIssue[] {
  const ec = newContext(input);
  const tl = ec.tl;
  const frames = sampleTimes(tl.totalS);
  const frameSet = new Set(frames);
  const times = [...new Set([...frames, ...eventTimes(input, tl)])].filter((t) => t >= 0 && t <= tl.totalS).sort((a, b) => a - b);
  const baked = bakeIn(ec, times);
  const index = new Map(tl.beats.map((b) => [b.shotId, b.index]));
  const c: Ctx = { input, ev: evidence, ec, tl, baked, owner: baked.shotIds.map((s) => index.get(s)!), local: times.map((t) => locate(tl, t).u), tick: times.map((t) => locate(tl, t).tick), isFrame: times.map((t) => frameSet.has(t)), issues: [], name: (id) => input.scene.members[id]?.name ?? `“${id}”` };
  checkBeatsAndNeeds(c);
  checkSubFrame(c);
  checkGround(c);
  checkJumps(c);
  checkPassingThrough(c);
  checkMembersAndRigs(c, opts);
  checkGenericUpright(c);
  const seen = new Set<string>();
  return c.issues
    .filter((i) => (seen.has(i.id) ? false : (seen.add(i.id), true)))
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.startS - b.startS || byCode(a.id, b.id));
}

/**
 * Check a snapshot. Pure and deterministic: every call starts from nothing, so what was evaluated before never
 * changes a report. Issue ids are stable for the same problem across edits that don't touch it. Evidence is optional;
 * without it, render-only facts are reported as unverified (severity info), never as passing. Evidence gathered for
 * another revision is refused. A fix is offered only after applying it was checked to make nothing else worse.
 */
export function check(input: Snapshot, evidence?: CheckEvidence, opts: CheckOptions = {}): CheckReport {
  assertSnapshot(input);
  if (evidence && evidence.revision !== input.revision) throw new Error("this evidence was gathered for another version of the stage; render it again");
  const issues = run(input, evidence ?? null, opts);
  const bad = (xs: readonly SceneIssue[]) => new Set(xs.filter((i) => i.severity !== "info").map((i) => i.id));
  const before = bad(issues);
  const verified = issues.map((issue) => {
    if (!issue.fix) return issue;
    const r = applyOps(input, issue.fix, input.revision);
    let keep = r.ok;
    if (r.ok) {
      const after = run(r.snapshot, null, opts);
      keep = !after.some((i) => i.severity !== "info" && !before.has(i.id)) && !after.some((i) => i.id === issue.id);
    }
    if (keep) return issue;
    const { fix: _drop, ...rest } = issue;
    return rest;
  });
  return { revision: input.revision, issues: verified };
}

export type { Confidence };
