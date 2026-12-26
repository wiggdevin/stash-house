import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MotionStudioSpec } from "@stash/schema";
import { exportMp4 } from "../../src/motion-studio/frames";
import { measureVideo, type Measurement } from "../../src/motion-studio/measure";
import { scoreSpec, specPage } from "../../src/motion-studio/score";
import { readInk } from "../../src/motion-studio/score/ink";
import { canRender, ramp, workDir } from "./fixture";

/**
 * Lines of big letters that fill the frame, touch and squash each other, rebuilt in another typeface. The letters differ all
 * the time, which stays a fault. What moves is right though, so nothing may be called late, missing or too much, and what
 * really is wrong still has to be found and named.
 */
type Track = MotionStudioSpec["tracks"][number];
type Move = "squash" | "side" | "push";
interface Odd { font?: string; ink?: string; ground?: string; /** These moves are 3 frames late. */ late?: Move[]; /** px a line lies too low. */ low?: Record<string, number>; copy?: Record<string, string>; without?: string; /** The squash takes this many times as long. */ takes?: number; /** These moves are left out: the lines jump to where the next one starts. */ still?: Move; /** px the sideways move stops short. */ short?: number; badge?: boolean }
const W = 640, H = 360, FRAME = 1000 / 30, COPY: Record<string, string> = { top: "HARBOUR", low: "MARKET", next: "SUNDAY", foot: "BREAD" };
/** The upper line grows while the lower is squashed, the lower collapses to the left while another opens from the right, and a fourth pushes up from below. */
function lines(o: Odd = {}): MotionStudioSpec {
  const styles: MotionStudioSpec["styles"] = {}, tracks: Track[] = [], source = { status: "estimated" as const }, ids = Object.keys(COPY).filter((id) => id !== o.without), short = o.short ?? 0;
  const put = (id: string, x: number, y: number, width: number, height: number) => { if (id !== o.without) styles[id] = { x, y: y + (o.low?.[id] ?? 0), width, height, fontFamily: o.font ?? "sans-serif", fontWeight: 900, color: o.ink ?? "#f4f4f4" }; };
  put("top", 8, 8, 624, 110); put("low", 8, 124, 624, 228); put("next", 632, 244, 2, 108); put("foot", 8, 352, 624, 2);
  const on: Record<Move, [number, number]> = { squash: [500, 800], side: [1300, 1600], push: [2100, 2400] }, by = new Map<string, Track["keys"]>();
  const move = (kind: Move, id: string, prop: "x" | "y" | "width" | "height", from: number, to: number) => {
    const wait = o.late?.includes(kind) ? 3 * FRAME : 0, [a, b] = on[kind], end = kind === "squash" ? a + (b - a) * (o.takes ?? 1) : b, plus = prop === "y" ? (o.low?.[id] ?? 0) : 0, key = `${id}/${prop}`;
    by.set(key, [...(by.get(key) ?? []), ...(o.still === kind ? [{ t: a, v: from + plus }, { t: b + 200, v: to + plus, ease: "hold" as const }] : [{ t: a + wait, v: from + plus }, { t: end + wait, v: to + plus, ease: [0.3, 0, 0.2, 1] as [number, number, number, number] }])]);
  };
  move("squash", "top", "height", 110, 230); move("squash", "low", "y", 124, 244); move("squash", "low", "height", 228, 108);
  move("side", "low", "width", 624, 2); move("side", "next", "x", 632, 8 + short); move("side", "next", "width", 2, 624 - short);
  move("push", "top", "height", 230, 60); move("push", "next", "y", 244, 74); move("push", "next", "height", 108, 60); move("push", "foot", "y", 352, 140); move("push", "foot", "height", 2, 212);
  for (const [key, keys] of by) { const [part, prop] = key.split("/") as [string, "x"]; if (part !== o.without) tracks.push({ id: `${part}-${prop}`, target: { part }, prop, keys, source }); }
  const seen = (part: string, keys: Track["keys"]) => { if (part !== o.without) tracks.push({ id: `${part}-seen`, target: { part }, prop: "opacity", keys, source }); }, wait = (kind: Move) => (o.late?.includes(kind) ? 3 * FRAME : 0);
  seen("low", [{ t: 0, v: 1 }, { t: 1590 + wait("side"), v: 0, ease: "hold" }]); seen("next", [{ t: 0, v: 0 }, { t: 1310 + wait("side"), v: 1, ease: "hold" }]); seen("foot", [{ t: 0, v: 0 }, { t: 2110 + wait("push"), v: 1, ease: "hold" }]);
  if (o.badge) { styles.badge = { x: 250, y: 40, width: 90, height: 60, background: "#e0457b" }; tracks.push({ id: "badge-y", target: { part: "badge" }, prop: "y", keys: [{ t: 900, v: 40 }, { t: 1200, v: 150, ease: [0.3, 0, 0.2, 1] }], source }); }
  return { version: 2, title: "Lines", width: W, height: H, durationMs: 3000, background: o.ground ?? "#101113", styles, tracks, html: ids.map((id) => `<p data-part="${id}" data-slot="${id}"></p>`).join("") + (o.badge ? '<div data-part="badge"></div>' : ""), fit: Object.fromEntries(ids.map((id) => [id, { mode: "stretch" as const }])), splits: {}, offsets: {}, brand: { name: "Harbour", colors: {}, fonts: {} }, slots: ids.map((id) => ({ id, kind: "text" as const, value: o.copy?.[id] ?? COPY[id]! })), markers: [], interactions: [], report: { recreated: ["All of it"], reused: [], notRecreated: [], confidence: "high" } } as MotionStudioSpec;
}
const looks = { plain: {}, dark: { ink: "#2b2e34", ground: "#0d0e10" }, colour: { ink: "#1746d1", ground: "#e0457b" }, badge: { badge: true } } satisfies Record<string, Odd>;
/** What the maker is told when something is not where or when it should be, or is not there. */
const MOVED = /late|early|issing|too (far|low|high|short|tall|long)|does nothing|nothing changes|not (on screen|where)|should be on screen|Take (it|them) away|Add (it|this)/;

describe.skipIf(!canRender)("motion studio score: big lettering in another typeface", { timeout: 180_000 }, () => {
  const work = workDir(), refs = {} as Record<keyof typeof looks, { file: string; measured: Measurement }>; afterAll(work.clean);
  beforeAll(async () => { for (const [name, o] of Object.entries(looks) as [keyof typeof looks, Odd][]) { const file = work.path(`${name}.mp4`); await exportMp4(specPage(lines(o)), { width: W, height: H, fps: 30, out: file }); refs[name] = { file, measured: await measureVideo(file) }; } }, 180_000);
  const score = async (look: keyof typeof looks, o: Odd) => { const r = await scoreSpec({ reference: refs[look].file, measurement: refs[look].measured, spec: lines({ ...looks[look], font: "serif", ...o }) }); return { r, notes: r.summary.corrections, said: `${r.summary.verdict}\n${r.summary.corrections.join("\n")}\n${r.score.rows.map((x) => `${x.part} ${x.what || "path"}: ${x.status} ${x.why}`).join("\n")}` }; };

  it.concurrent.each(["plain", "dark", "colour"] as const)("calls nothing late, missing or too much where only the letters differ: %s", async (look) => {
    const { r, notes, said } = await score(look, {});
    expect(notes.filter((n) => MOVED.test(n)), said).toEqual([]);
    expect(r.score.rows.filter((x) => x.method === "box" && x.status === "miss"), said).toEqual([]);
    // Rows that were cleared clear nothing else: the pictures still differ, and that is a fault.
    expect(r.score.areas.length, said).toBeGreaterThan(0); expect(r.summary.picture, said).toMatchObject({ ok: false }); expect(r.summary.verdict, said).toBe("miss");
  });
  it.concurrent("still matches in the same typeface", async () => { const { r, said } = await score("plain", { font: undefined }); expect(r.summary.verdict, said).toBe("pass"); });

  const faults: [string, keyof typeof looks, Odd, RegExp][] = [
    ["a push 3 frames late", "plain", { late: ["push"] }, /^top\b.*"gets shorter by \d+%" is (9|10)\d ms late/],
    ["a push 3 frames late, dark on dark", "dark", { late: ["push"] }, /^next\b.*"moves up \d+%" is (9|10)\d ms late/],
    ["a line 5% too low", "dark", { low: { top: 18 } }, /^top: is 5\.0% of the frame too low/],
    ["two lines swapped", "plain", { copy: { low: "BREAD", foot: "MARKET" } }, /^foot: looks different from the reference from 2[12]\d\d to 29\d\d ms/],
    ["a line left out", "dark", { without: "foot" }, /^Missing: no part of the spec shows what the reference has from 21\d\d to 29\d\d ms, .*at the bottom.*Add it/],
    ["a squash at half speed", "plain", { takes: 2 }, /^top: "gets taller by \d+%" .*settles (19|20)\d ms late/],
    ["a squash left out", "dark", { still: "squash" }, /^top: is 33\.\d% of the frame too short/],
    ["a sideways collapse 3 frames late", "plain", { late: ["side"] }, /^next: .* is (9|10)\d ms late/],
    ["a sideways collapse left out", "plain", { still: "side" }, /^low: looks different from the reference from 0 to 15\d\d ms/],
    ["a sideways collapse that stops 5% short", "plain", { short: 32 }, /^next: is there, but the reference shows more from 1[56]\d\d/],
  ];
  it.concurrent.each(faults)("refuses %s and names it", async (_, look, o, says) => { const { r, notes, said } = await score(look, o); expect(r.summary.verdict, said).toBe("miss"); expect(notes.some((n) => says.test(n)), said).toBe(true); });
  it.concurrent("still says that a thing on top of the letters is missing", async () => {
    for (const font of ["serif", undefined]) { const { r, notes, said } = await score("badge", { font, badge: false }); expect(r.summary.verdict, said).toBe("miss"); expect(notes.some((n) => /^Missing or in another place: .*\(x 39 to 58%.* add what is not there/.test(n)), said).toBe(true); }
  });
});

describe("motion studio score: where the ink is", () => {
  const w = 160, h = 90, times = Array.from({ length: 31 }, (_, i) => i * FRAME);
  /** Two lines of strokes on a ground. The boundary between them goes from 30% to 60% of the height. `cut` is the shape of the letters. */
  const film = (cut: number, at: (t: number) => number = (t) => 0.3 + 0.3 * ramp(t, 400, 700), [ground, ink]: readonly [number, number] = [20, 240], skip = false) => times.map((t) => {
    const px = new Uint8Array(w * h).fill(ground), edge = Math.round(at(t) * h);
    for (let y = 4; y < h - 4; y++) { if (Math.abs(y - edge) < 2 || (skip && y > edge)) continue; for (let x = 10; x < w - 10; x++) if ((x + (cut ? (y >> 2) : 0)) % (cut ? 9 : 12) < (cut ? 4 : 5)) px[y * w + x] = ink; }
    return { t, px };
  });
  const read = (got: ReturnType<typeof film>, level?: readonly [number, number]) => readInk([0.05, 0, 0.95, 1], ["y"], film(0, undefined, level).filter((f) => f.t >= 300 && f.t <= 800), got, w, h), goes = (a: number, b: number, to = 0.6) => (t: number) => 0.3 + (to - 0.3) * ramp(t, a, b);
  it("is right for letters of another shape that move as the reference does, at any contrast", () => { expect(read(film(1))).toBe("right"); for (const level of [[13, 26], [120, 105]] as const) expect(read(film(1, undefined, level), level)).toBe("right"); });
  it("is never right for another time, place, speed or length, nor where nothing moves", () => {
    for (const [name, at] of Object.entries({ late: goes(500, 800), early: goes(300, 600), slow: goes(400, 1000), short: goes(400, 700, 0.55), low: (t: number) => 0.05 + goes(400, 700)(t), still: () => 0.3 })) expect(read(film(1, at)), name).not.toBe("right");
    expect(read(film(1, undefined, undefined, true)), "one line is not there").not.toBe("right"); expect(read(film(1, (t) => 0.05 + goes(400, 700)(t))), "5% too low").toBe("off"); expect(read(film(1).map((f) => ({ ...f, px: f.px.fill(20) }))), "nothing is there").toBe("off");
  });
  it("says nothing where it cannot tell: no axis, one frame, or no ink at all", () => {
    const flat = times.map((t) => ({ t, px: new Uint8Array(w * h).fill(40) })); expect(readInk([0, 0, 1, 1], ["x", "y"], flat, flat, w, h)).toBe("unknown"); expect(readInk([0, 0, 1, 1], [], film(0), film(0), w, h)).toBe("unknown"); expect(readInk([0, 0, 1, 1], ["y"], film(0).slice(0, 1), film(0), w, h)).toBe("unknown");
    const rest = film(0, () => 0.3); expect(readInk([0, 0, 1, 1], ["y"], rest, rest, w, h), "at rest nothing tells the time").toBe("unknown");
  });
});
