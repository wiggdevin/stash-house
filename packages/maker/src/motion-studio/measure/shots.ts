import { sizeFor, streamFrames, type DecodeOptions, type VideoSource } from "./decode";

export type TransitionKind = "cut" | "dissolve" | "fade" | "wipe" | "push" | "unclear";
export interface Transition {
  kind: TransitionKind;
  /** First and last frame of the change. For a cut both are the first frame of the new picture. */
  from: number; to: number;
  /** 0 to 1: how well the frames fit the named kind. */
  confidence: number;
  direction?: "left" | "right" | "up" | "down";
}
export interface ShotSpan { first: number; last: number; /** Frames with no transition in them. */ cleanFirst: number; cleanLast: number }
export interface ShotScan {
  transitions: Transition[]; shots: ShotSpan[];
  /** Large changes that are not a transition by any test: camera moves, morphs. They do not end a shot. */
  sweeps: { from: number; to: number }[];
  /** Per frame, against the one before: share of pixels that changed clearly, 0 to 1. */
  share: Float64Array;
  /** Per frame: colour most common along the frame's border, and how much of the border has it. */
  ground: { color: [number, number, number]; share: number }[];
}

const WIDTH = 64, CLEAR = 60, CELLS = 512;
type Rgb = [number, number, number];
interface Thumb { px: Uint8Array; hist: Float32Array }

const histOf = (px: Uint8Array) => { const h = new Float32Array(CELLS), n = px.length / 3; for (let o = 0; o < px.length; o += 3) h[(px[o]! >> 5) * 64 + (px[o + 1]! >> 5) * 8 + (px[o + 2]! >> 5)]! += 1 / n; return h; };
const histGap = (a: Float32Array, b: Float32Array) => { let s = 0; for (let k = 0; k < CELLS; k++) s += Math.abs(a[k]! - b[k]!); return s / 2; };
const pxGap = (a: Uint8Array, b: Uint8Array, o: number, p = o) => Math.abs(a[o]! - b[p]!) + Math.abs(a[o + 1]! - b[p + 1]!) + Math.abs(a[o + 2]! - b[p + 2]!);
const shareOf = (a: Uint8Array, b: Uint8Array) => { let c = 0; for (let o = 0; o < a.length; o += 3) if (pxGap(a, b, o) > CLEAR) c++; return (c * 3) / a.length; };

/** Most common border colour, in steps of 8, then the mean of the pixels near it. */
export function borderColor(px: Uint8Array, w: number, h: number): { color: Rgb; share: number } {
  const at: number[] = []; for (let x = 0; x < w; x++) at.push(x, (h - 1) * w + x); for (let y = 1; y < h - 1; y++) at.push(y * w, y * w + w - 1);
  const bins = new Map<number, number>(); let top = 0, key = 0;
  for (const p of at) { const o = p * 3, k = ((px[o]! + 4) >> 3) * 4096 + ((px[o + 1]! + 4) >> 3) * 64 + ((px[o + 2]! + 4) >> 3), n = (bins.get(k) ?? 0) + 1; bins.set(k, n); if (n > top) { top = n; key = k; } }
  const mid = [(key >> 12) * 8, ((key >> 6) & 63) * 8, (key & 63) * 8], sum = [0, 0, 0]; let n = 0;
  for (const p of at) { const o = p * 3; if (Math.max(Math.abs(px[o]! - mid[0]!), Math.abs(px[o + 1]! - mid[1]!), Math.abs(px[o + 2]! - mid[2]!)) <= 14) { n++; for (let c = 0; c < 3; c++) sum[c]! += px[o + c]!; } }
  return { color: sum.map((s, c) => (n ? Math.round(s / n) : mid[c]!)) as Rgb, share: n / at.length };
}

/** Names a gradual change by testing its middle frames against what each kind would look like. */
function nameChange(thumbs: readonly Thumb[], a: number, b: number, W: number, h: number): Pick<Transition, "kind" | "confidence" | "direction"> {
  const A = thumbs[a]!.px, B = thumbs[b]!.px, mids: number[] = []; for (let f = a + 1; f < b; f++) mids.push(f);
  if (!mids.length) return { kind: "unclear", confidence: 0 };
  let span = 0; for (let o = 0; o < A.length; o++) span += Math.abs(A[o]! - B[o]!); span = Math.max(1, span / A.length);
  const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length;
  // dissolve: every middle frame is one blend of the two ends, and the blend moves one way
  const mix = mids.map((f) => { const M = thumbs[f]!.px; let ab = 0, bb = 0, miss = 0; for (let o = 0; o < A.length; o++) { const d = B[o]! - A[o]!; ab += (M[o]! - A[o]!) * d; bb += d * d; } const k = bb ? ab / bb : 0; for (let o = 0; o < A.length; o++) miss += Math.abs(M[o]! - A[o]! - k * (B[o]! - A[o]!)); return { f, k, miss: miss / A.length / span }; });
  // Only frames part way through say anything: near the ends every kind looks alike.
  const rising = mix.every((m, i) => !i || m.k >= mix[i - 1]!.k - 0.06), between = mix.filter((m) => m.k > 0.1 && m.k < 0.9), blend = between.length ? mean(between.map((m) => m.miss)) : 1;
  if (rising && blend < 0.16 && between.length >= Math.min(2, mids.length)) return { kind: "dissolve", confidence: +(1 - blend / 0.32).toFixed(2) };
  // fade: the first picture blends into one flat colour, and that colour blends into the second
  const flats = mids.map((f) => { const { px } = thumbs[f]!, m = [0, 1, 2].map((c) => { let s = 0; for (let o = c; o < px.length; o += 3) s += px[o]!; return (s * 3) / px.length; }); let d = 0; for (let o = 0; o < px.length; o++) d += Math.abs(px[o]! - m[o % 3]!); return d / px.length; }), low = flats.indexOf(Math.min(...flats));
  const own = (px: Uint8Array) => { let s = 0; const m = mean(Array.from(px)); for (const v of px) s += Math.abs(v - m); return s / px.length; }, plain = flats[low]! / Math.max(1, Math.min(own(A), own(B)));
  if (plain < 0.25 && own(A) > 12 && own(B) > 12) {
    const C = thumbs[mids[low]!]!.px, off = mids.flatMap((f, i) => { if (i === low) return []; const M = thumbs[f]!.px, E = i < low ? A : B; let ec = 0, cc = 0, miss = 0, full = 0; for (let o = 0; o < M.length; o++) { const d = E[o]! - C[o]!; ec += (M[o]! - C[o]!) * d; cc += d * d; full += Math.abs(d); } const k = cc ? ec / cc : 0; if (k < 0.1 || k > 0.9) return []; for (let o = 0; o < M.length; o++) miss += Math.abs(M[o]! - C[o]! - k * (E[o]! - C[o]!)); return [miss / Math.max(1, full)]; });
    if (off.length && mean(off) < 0.16) return { kind: "fade", confidence: +(1 - mean(off) / 0.32).toFixed(2) };
  }
  // push: the old picture slides out while the new one slides in behind it
  let push = { miss: Infinity, dir: "left" as NonNullable<Transition["direction"]> };
  for (const dir of ["left", "right", "up", "down"] as const) {
    const wide = dir === "left" || dir === "right", len = wide ? W : h, shifts: number[] = [], misses = mids.map((f) => { const M = thumbs[f]!.px; let best = Infinity, by = 0;
      for (let s = 1; s < len; s++) { let d = 0, n = 0; for (let y = 0; y < h; y += 2) for (let x = 0; x < W; x += 2) { const at = wide ? x : y, src = dir === "left" || dir === "up" ? at + s : at - s, fromA = src >= 0 && src < len, q = fromA ? src : src < 0 ? src + len : src - len, p = wide ? y * W + q : q * W + x; d += pxGap(M, fromA ? A : B, (y * W + x) * 3, p * 3); n += 3; } if (d / n / span < best) { best = d / n / span; by = s / len; } } shifts.push(by); return best; });
    const part = misses.filter((_, i) => shifts[i]! > 0.08 && shifts[i]! < 0.92), m = part.length && shifts.every((x, i) => !i || x >= shifts[i - 1]! - 0.03) ? mean(part) : Infinity; if (m < push.miss) push = { miss: m, dir };
  }
  // wipe: every pixel already shows one end or the other, a straight edge parts them, and the new side grows
  let moved = -1, grows = true, both = 0; const seen: number[] = []; const sides = { left: 0, right: 0, up: 0, down: 0 };
  for (const f of mids) {
    const M = thumbs[f]!.px, col = [new Int32Array(W), new Int32Array(W)], row = [new Int32Array(h), new Int32Array(h)]; let isA = 0, isB = 0, n = 0;
    for (let p = 0; p < W * h; p++) { const o = p * 3; if (pxGap(A, B, o) <= CLEAR) continue; n++; const da = pxGap(M, A, o), db = pxGap(M, B, o); if (Math.min(da, db) > CLEAR) continue; const k = db < da ? 1 : 0; if (k) isB++; else isA++; col[k]![p % W]!++; row[k]![Math.floor(p / W)]!++; }
    if (!n) continue;
    const k = isB / n; if (k < moved - 0.03) grows = false; moved = k; if (k < 0.1 || k > 0.9) continue;
    seen.push(k); both += (isA + isB) / n;
    const split = (v: Int32Array[], fromEnd: boolean) => { let right = isA, best = 0; const L = v[0]!.length; for (let i = 0; i <= L; i++) { best = Math.max(best, right); if (i < L) { const q = fromEnd ? L - 1 - i : i; right += v[1]![q]! - v[0]![q]!; } } return best / Math.max(1, isA + isB); };
    sides.right += split(col, false); sides.left += split(col, true); sides.down += split(row, false); sides.up += split(row, true);
  }
  if (push.miss < 0.15) return { kind: "push", confidence: +(1 - push.miss / 0.3).toFixed(2), direction: push.dir };
  const [dir, clean] = (Object.entries(sides) as [NonNullable<Transition["direction"]>, number][]).sort((x, y) => y[1] - x[1])[0]!;
  const n = seen.length;
  if (n >= 2 && both / n > 0.85 && grows && clean / n > 0.93) return { kind: "wipe", confidence: +((both / n) * (clean / n)).toFixed(2), direction: dir };
  return { kind: "unclear", confidence: 0 };
}

/** First look at a clip: where one picture gives way to another. Keeps one 64 px wide thumbnail per frame, nothing larger. */
export async function scanShots(v: VideoSource, opts: DecodeOptions = {}): Promise<ShotScan> {
  const { w: W, h } = sizeFor(v, WIDTH), N = v.times.length, thumbs: Thumb[] = [], share = new Float64Array(N), hist = new Float64Array(N), ground: ShotScan["ground"] = [];
  for await (const f of streamFrames(v, { width: W, height: h, pix: "rgb24" }, opts)) {
    const t = { px: f.data, hist: histOf(f.data) }, prev = thumbs.at(-1); if (prev) { share[f.index] = shareOf(t.px, prev.px); hist[f.index] = histGap(t.hist, prev.hist); }
    thumbs.push(t); ground.push(borderColor(f.data, W, h));
  }
  const turned = (a: number, b: number) => Math.max(...ground[a]!.color.map((c, i) => Math.abs(c - ground[b]!.color[i]!)));
  const transitions: Transition[] = [], sweeps: ShotScan["sweeps"] = [];
  // Cuts: most of the picture changes in one frame, to other colours or another ground, and the frames beside it do not take part.
  const isCut = new Uint8Array(N);
  for (let f = 1; f < N; f++) {
    if (share[f]! < 0.55 || !(hist[f]! >= 0.45 || turned(f - 1, f) >= 60)) continue;
    const beside = Math.max(hist[f - 1] ?? 0, hist[f + 1] ?? 0);
    if (beside > 0.2 && beside > hist[f]! * 0.28) continue;
    isCut[f] = 1; transitions.push({ kind: "cut", from: f, to: f, confidence: +Math.min(1, Math.max(share[f]!, hist[f]!)).toFixed(2) });
  }
  // Gradual changes: a run of frames that ends on a clearly different picture. Dissolves change little per frame, so the
  // picture is compared across spans, not only frame to frame.
  const limit = Math.max(2, Math.round(2000 / Math.max(1, v.frameMs))), nextCut = (f: number) => { for (let k = f; k < N; k++) if (isCut[k]) return k; return N; };
  const stirs = (f: number) => shareOf(thumbs[f]!.px, thumbs[f - 1]!.px) > 0.02 || histGap(thumbs[f]!.hist, thumbs[f - 1]!.hist) > 0.03;
  for (let f = 1; f < N;) {
    if (isCut[f] || !stirs(f)) { f++; continue; }
    const wall = nextCut(f); let end = f; while (end + 1 < wall && stirs(end + 1)) end++;
    // The whole stretch first: the middle of a dissolve or fade is itself unlike both ends, so shorter spans would split it.
    const unlike = (x: number, y: number) => histGap(thumbs[x]!.hist, thumbs[y]!.hist) >= 0.6 && shareOf(thumbs[x]!.px, thumbs[y]!.px) >= 0.6;
    if (end - f + 1 <= limit && unlike(f - 1, end)) { const named = nameChange(thumbs, f - 1, end, W, h); if (named.kind !== "unclear") { transitions.push({ from: f, to: end, ...named }); f = end + 1; continue; } }
    // Otherwise the shortest span inside it whose two ends are different pictures.
    let best: { a: number; b: number } | null = null;
    for (let len = 1; len <= Math.min(limit, end - f + 1) && !best; len++) for (let a = f - 1; a + len <= end; a++) {
      if (!unlike(a, a + len)) continue;
      best = { a, b: a + len }; break;
    }
    if (best) {
      let { a, b } = best; const settled = (x: number, y: number) => histGap(thumbs[x]!.hist, thumbs[y]!.hist);
      while (b < end && b - a < limit && settled(a, b + 1) > settled(a, b) + 0.01) b++; while (a > f - 1 && b - a < limit && settled(a - 1, b) > settled(a, b) + 0.01) a--;
      const named = nameChange(thumbs, a, b, W, h), newGround = turned(a, b) >= 60 && Math.min(ground[a]!.share, ground[b]!.share) >= 0.8;
      if (named.kind !== "unclear" || newGround) transitions.push({ from: a + 1, to: b, ...named }); else sweeps.push({ from: a + 1, to: b });
      f = b + 1;
    } else f = end + 1;
  }
  transitions.sort((a, b) => a.from - b.from);
  const shots: ShotSpan[] = []; let first = 0, cleanFirst = 0;
  for (const t of transitions) { const next = t.kind === "cut" ? t.from : Math.max(first + 1, Math.round((t.from + t.to) / 2)); shots.push({ first, last: next - 1, cleanFirst, cleanLast: Math.max(cleanFirst, t.from - 1) }); first = next; cleanFirst = Math.min(N - 1, t.to); }
  shots.push({ first, last: N - 1, cleanFirst, cleanLast: N - 1 });
  return { transitions, shots, sweeps, share, ground };
}
