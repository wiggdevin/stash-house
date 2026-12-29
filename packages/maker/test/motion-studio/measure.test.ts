import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { linesRead, MeasurementSchema, measurementPage, measureVideo, type MeasuredPart, type Measurement } from "../../src/motion-studio/measure";
import { canRender, ffmpeg, video, workDir, type FixturePart, type Key } from "./fixture";
import { groupUnits, type Blob } from "../../src/motion-studio/measure/extract";
import { track, type Item } from "../../src/motion-studio/measure/track";

const W = 480, H = 270, FRAME = 1000 / 24, near = (p: MeasuredPart, t: number) => p.boxes.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
const covers = (p: MeasuredPart, x: number, y: number, t: number) => { const b = near(p, t); return Math.abs(b.t - t) < FRAME && b.x * W <= x && (b.x + b.w) * W >= x && b.y * H <= y && (b.y + b.h) * H >= y; };

describe.skipIf(!canRender)("measuring a video", { timeout: 60_000 }, () => {
  const dir = workDir(); afterAll(() => dir.clean());

  describe("several shots", () => {
    let m: Measurement;
    beforeAll(async () => {
      const letters = [..."MOTOR"].map((text, i): FixturePart => ({ id: `l${i}`, x: 60 + i * 34, y: 60, w: 30, h: 40, text, size: 40, opacity: 0, keys: [{ t: 200 + i * 90, y: 60, opacity: 0 }, { t: 290 + i * 90, y: 40, opacity: 1 }] }));
      await video({ width: W, height: H, durationMs: 2000, ground: "#101418", parts: [...letters, { id: "bar", x: 40, y: 170, w: 80, h: 40, fill: "#e8b020", keys: [{ t: 600, x: 40 }, { t: 1300, x: 340, ease: [0.3, 0, 0.2, 1] }] }] }, dir.path("a.mp4"));
      await video({ width: W, height: H, durationMs: 1500, ground: "#7a1020", parts: [{ id: "bar", x: 340, y: 170, w: 80, h: 40, fill: "#e8b020" }, { id: "word", x: 120, y: 60, w: 200, h: 40, text: "NOW", size: 44, from: 500, to: 500 + FRAME * 3 }] }, dir.path("b.mp4"));
      await video({ width: W, height: H, durationMs: 2000, ground: "#000000", parts: [{ id: "title", x: 150, y: 110, w: 200, h: 50, text: "Harbour", size: 48 }] }, dir.path("t.mp4"));
      ffmpeg("-f", "lavfi", "-i", `mandelbrot=s=${W}x${H}:r=24:start_scale=0.4:end_scale=0.05:end_pts=60`, "-i", dir.path("t.mp4"), "-filter_complex", "[1]format=rgba,colorkey=black:0.3:0.1[k];[0][k]overlay,format=yuv420p", "-t", "2", "-c:v", "libx264", "-crf", "16", dir.path("c.mp4"));
      ffmpeg("-i", dir.path("a.mp4"), "-i", dir.path("b.mp4"), "-i", dir.path("c.mp4"), "-filter_complex", "[0]setsar=1,format=yuv420p[a];[1]setsar=1,format=yuv420p[b];[2]setsar=1[c];[a][b][c]concat=n=3", "-c:v", "libx264", "-crf", "16", dir.path("all.mp4"));
      m = await measureVideo(dir.path("all.mp4"));
    }, 120_000);

    it("cuts it into shots and says what each one is", () => {
      expect(MeasurementSchema.safeParse(m).success).toBe(true);
      expect(m.transitions.map((t) => t.kind)).toEqual(["cut", "cut"]); expect(Math.abs(m.transitions[0]!.endMs - 2000)).toBeLessThan(FRAME); expect(Math.abs(m.transitions[1]!.endMs - 3500)).toBeLessThan(FRAME);
      expect(m.shots.map((s) => s.kind)).toEqual(["graphics", "graphics", "type_over_footage"]);
    });
    it("gives footage as a slot to refill, with the title that stays over it", () => {
      const s = m.shots[2]!; expect(s.slots).toHaveLength(1); expect(s.slots[0]!.startMs).toBeCloseTo(s.startMs, 0); expect(s.unmeasured.some((u) => u.what.includes("footage"))).toBe(true);
      const title = s.parts.filter((p) => p.kind === "title"); expect(title.length).toBeGreaterThan(0); expect(title.some((p) => covers(p, 200, 135, s.startMs + 1000))).toBe(true);
    });
    it("links a part that carries across a cut, with a confidence", () => {
      const a = m.shots[0]!.parts.find((p) => covers(p, 380, 190, 1900))!, b = m.shots[1]!.parts.find((p) => covers(p, 380, 190, 2100))!;
      expect(m.links).toContainEqual({ from: a.id, to: b.id, confidence: expect.any(Number) }); expect(m.links[0]!.confidence).toBeGreaterThan(0.7);
    });
    it("fits the curve of a move", () => {
      const p = m.shots[0]!.parts.find((q) => covers(q, 380, 190, 1900))!, move = p.moves[0]!; expect(p.moves).toHaveLength(1);
      expect(move.from.x * W).toBeCloseTo(40, -0.5); expect(move.to.x * W).toBeCloseTo(340, -0.5); expect(move.curve).not.toBeNull(); expect(move.curve!.error).toBeLessThan(0.02);
      expect(Math.abs(move.startMs - 600)).toBeLessThan(FRAME * 2); expect(Math.abs(move.settleMs - 1300)).toBeLessThan(FRAME * 2);
    });
    it("sees letters arrive one after another", () => {
      const word = m.shots[0]!.parts.find((p) => p.letters); expect(word).toBeDefined(); const first = word!.letters!.map((l) => l.firstMs); expect(first.length).toBe(5);
      expect([...first].sort((a, b) => a - b)).toEqual(first); expect(first.at(-1)! - first[0]!).toBeGreaterThan(280);
    });
    it("finds a word that is up for three frames, and says it is brief", () => {
      const p = m.shots[1]!.parts.find((q) => covers(q, 150, 80, 2000 + 500 + FRAME)); expect(p).toBeDefined(); expect(p!.boxes.length).toBeLessThanOrEqual(4); expect(p!.boxes.length).toBeGreaterThanOrEqual(3); expect(p!.notes?.join(" ")).toMatch(/seen in \d frames only/);
    });
    it("gives keys and a reason when frames are too few for a curve", () => {
      const without = m.shots.flatMap((s) => s.parts).flatMap((p) => p.moves).filter((x) => !x.curve); expect(without.length).toBeGreaterThan(0); for (const x of without) { expect(x.keysReason).toBeTruthy(); expect(x.keys!.length).toBeGreaterThanOrEqual(2); }
    });
    it("can be read in pages of a set size", () => {
      for (const view of ["overview", "parts", "boxes"] as const) { let from: number | null = 0, seen = 0, total = 0; while (from !== null) { const page = measurementPage(m, { view, from, maxChars: 4000 }); expect(page.items.length).toBeGreaterThan(0); if (page.items.length > 1) expect(JSON.stringify(page.items).length).toBeLessThan(4200); seen += page.items.length; total = page.total; from = page.next; } expect(seen).toBe(total); }
      // Only a thing that is too long by itself goes over, and then it is alone on its page.
      const sizes = (maxChars: number) => { const out: { n: number; size: number }[] = []; for (let from: number | null = 0; from !== null;) { const p = measurementPage(m, { view: "parts", from, maxChars }); out.push({ n: p.items.length, size: p.items.reduce<number>((s, i) => s + JSON.stringify(i).length, 0) }); from = p.next; } return out; };
      for (const max of [50, 1500, 4000]) for (const p of sizes(max)) expect(p.size <= max || p.n === 1).toBe(true);
      expect(sizes(50).every((p) => p.size > 50 && p.n === 1)).toBe(true); expect(sizes(4000).every((p) => p.size <= 4000)).toBe(true);
      expect(() => measurementPage(m, { view: "parts", shot: "s9" })).toThrow(/s9/);
    });
  });

  it("keeps a surface's outline apart from what is on it, and follows a soft landing to its end", async () => {
    const ease: [number, number, number, number] = [0.1, 0.9, 0.2, 1];
    const m = await measureVideo(await video({ width: W, height: H, durationMs: 2400, ground: "#20242c", parts: [{ id: "panel", x: 60, y: 80, w: 150, h: 90, radius: 20, fill: "#d8dde6", keys: [{ t: 500, w: 150 }, { t: 1500, w: 360, ease }] }, { id: "label", x: 90, y: 105, w: 90, h: 40, text: "Open", ink: "#14161a", size: 34, z: 1 }] }, dir.path("panel.mp4"))), parts = m.shots[0]!.parts;
    const panel = parts.find((p) => p.kind === "surface")!, label = parts.find((p) => p.parent === panel.id)!; expect(label).toBeDefined(); expect(label.moves).toHaveLength(0);
    for (const b of panel.boxes) { expect(Math.abs(b.x * W - 60)).toBeLessThan(2); expect(Math.abs(b.h * H - 90)).toBeLessThan(2.5); } expect(near(panel, 2300).w * W).toBeCloseTo(360, -0.5);
    // The last pixel of travel is done near 1250 ms and the last visible change comes after it. Stopping at 95% would say about 800.
    const move = panel.moves[0]!; expect(panel.moves).toHaveLength(1); expect(move.settleMs).toBeGreaterThan(1200); expect(move.settleMs).toBeLessThan(1500 + FRAME * 2); expect(Math.abs(move.startMs - 500)).toBeLessThan(FRAME * 2); expect(move.curve).not.toBeNull();
  }, 60_000);

  it("keeps two words apart while one squeezes the other out", async () => {
    // One word gives way downwards, then the next gives way to the side.
    const row = (id: string, text: string, y: number, h: number, keys: Key[], x = 20, w = 440): FixturePart[] => { const n = text.length, cell = (X: number, WW: number, i: number) => ({ x: X + (i * WW) / n, w: (WW / n) * 1.12 }); return [...text].map((c, i) => ({ id: `${id}${i}`, y, h, ...cell(x, w, i), text: c, size: 90, fit: true, keys: keys.map((k) => ({ ...k, ...(k.x === undefined || k.w === undefined ? {} : cell(k.x, k.w, i)) })) })); };
    const m = await measureVideo(await video({ width: W, height: H, durationMs: 2000, ground: "#101418", parts: [
      ...row("a", "NHENH", 20, 200, [{ t: 300, y: 20, h: 200 }, { t: 1100, y: 20, h: 24 }]), ...row("b", "HEHNE", 230, 24, [{ t: 300, y: 230, h: 24 }, { t: 1100, y: 54, h: 200 }]),
    ] }, dir.path("push.mp4"))), words = m.shots[0]!.parts.filter((p) => p.kind === "text" || p.kind === "letter"), box = (t: number) => words.map((p) => near(p, t)).sort((a, b) => a.y - b.y);
    expect(words).toHaveLength(2); for (const t of [100, 700, 1500]) { const b = box(t), top = b[0]!, low = b.at(-1)!; expect(top.y + top.h).toBeLessThanOrEqual(low.y + 0.01); }
    const a = near(words[0]!, 100), z = near(words[0]!, 1500); for (const t of [100, 700, 1100, 1500]) expect(near(words[0]!, t).y).toBeLessThan(near(words[1]!, t).y); expect(a.h / z.h).toBeGreaterThan(5);
    const side = await measureVideo(await video({ width: W, height: H, durationMs: 1500, ground: "#101418", parts: [
      ...row("a", "NHENH", 40, 180, [{ t: 300, x: 20, w: 340 }, { t: 1100, x: 20, w: 80 }], 20, 340), ...row("b", "HEHNE", 40, 180, [{ t: 300, x: 370, w: 80 }, { t: 1100, x: 110, w: 340 }], 370, 80),
    ] }, dir.path("side.mp4"))), letters = side.shots[0]!.parts;
    // Side by side on a flat ground, every letter is followed on its own, in the same order throughout.
    expect(letters).toHaveLength(10); for (const t of [100, 700, 1400]) { const x = letters.map((p) => near(p, t).x); expect(x).toEqual([...x].sort((a, b) => a - b)); }
  }, 60_000);

  it("splits letters that touch while they stretch", async () => {
    // Widths swap between the marks while the line keeps its length; from 900 ms the gaps are closed.
    const at = (g: number, w: number[]): number[][] => { let x = 30; return w.map((n) => { const r = [x, n]; x += n + g; return r; }); }, open = at(12, [70, 60, 90, 80]), shut = at(-16, [160, 74, 74, 90]), back = at(12, [60, 60, 60, 160]), text = [..."HNEM"];
    const parts = text.map((t, i): FixturePart => ({ id: `m${i}`, x: open[i]![0]!, y: 90, w: open[i]![1]!, h: 90, text: t, size: 90, fit: true, keys: [{ t: 500 }, { t: 900, x: shut[i]![0]!, w: shut[i]![1]! }, { t: 1500 }, { t: 1900, x: back[i]![0]!, w: back[i]![1]! }] as Key[] }));
    const m = await measureVideo(await video({ width: W, height: H, durationMs: 2500, ground: "#0c0c10", parts }, dir.path("letters.mp4"))), s = m.shots[0]!, got = s.parts.filter((p) => p.kind === "letter");
    expect(s.strategies.map((x) => x.name)).toContain("letters"); expect(got).toHaveLength(4); expect(got.some((p) => near(p, 1200).how === "cut")).toBe(true);
    // Side bearings make ink narrower than its box, so compare each inner border with the middle of where the boxes overlap.
    for (let i = 0; i < 3; i++) { const a = near(got[i]!, 1200), b = near(got[i + 1]!, 1200), meet = shut[i + 1]![0]! + 8; expect(Math.abs((a.x + a.w) * W - meet)).toBeLessThan(12); expect(Math.abs(b.x * W - meet)).toBeLessThan(12); }
  }, 60_000);

  it("reads a row of overlapping cards as one moving offset", async () => {
    const spacing = 120, depth = 0.35, ch = 150, cw = 110, offset = (t: number) => { const p = Math.min(1, Math.max(0, (t - 400) / 700)), q = Math.min(1, Math.max(0, (t - 1500) / 700)), e = (x: number) => x * x * (3 - 2 * x); return 2 + e(p) + e(q); }, times = Array.from({ length: 65 }, (_, i) => i * FRAME);
    const box = (k: number, t: number) => { const u = k - offset(t), s = 1 / (1 + depth * Math.abs(u)); return { x: 240 + spacing * u * s - (cw * s) / 2, y: 135 - (ch * s) / 2, w: cw * s, h: ch * s, u }; }, fills = ["#c0503a", "#3a7ac0", "#c0a83a", "#5aa04a", "#9a50b0", "#3aa8a0", "#c06a90"];
    // Nearer cards lie on top; the order only changes while two cards are the same distance away.
    const parts = fills.flatMap((fill, k) => times.map((t): FixturePart => { const b = box(k, t); return { id: `c${k}-${Math.round(t)}`, ...b, fill, z: 100 - Math.round(Math.abs(b.u) * 10), from: t - 1, to: t + FRAME - 1 }; }));
    const m = await measureVideo(await video({ width: W, height: H, durationMs: 65 * FRAME, ground: "#f2f0ea", parts }, dir.path("cards.mp4"))), s = m.shots[0]!; expect(s.cardRow, JSON.stringify(s.strategies)).toBeDefined(); expect(s.cardRow!.error).toBeLessThan(0.01);
    const row = s.cardRow!, shift = row.offset[0]![1] - offset(0); for (const [t, u] of row.offset) expect(Math.abs(u - shift - offset(t))).toBeLessThan(0.06); expect(row.moves).toHaveLength(2);
  }, 90_000);

  it("gives numbers for a strip too flat to have an inside", async () => {
    const out = dir.path("strip.mp4"); ffmpeg("-f", "lavfi", "-i", "color=c=0x336699:s=4096x16:r=24:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", out); const m = await measureVideo(out); expect(() => MeasurementSchema.parse(m)).not.toThrow();
  });
  it("keeps the letters of fewer lines in a very long shot", () => { expect([linesRead(300, 960), linesRead(7200, 960)]).toEqual([12, 4]); });

  it("handles a clip of over a minute in bounded memory, and stops when told", async () => {
    const out = dir.path("long.mp4"); ffmpeg("-f", "lavfi", "-i", "color=c=0x202830:s=640x360:r=24", "-f", "lavfi", "-i", "color=c=0xe0b040:s=90x60:r=24", "-filter_complex", "[0][1]overlay=x='200+150*sin(t)':y=150:eval=frame,format=yuv420p", "-t", "65", "-c:v", "libx264", "-preset", "ultrafast", out);
    const before = process.memoryUsage().rss; let peak = 0, told = 0; const watch = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10), m = await measureVideo(out, { onProgress: () => { told++; } }).finally(() => clearInterval(watch)); expect(told).toBeGreaterThan(0); expect(peak).toBeGreaterThan(0); expect(m.source.frames).toBe(65 * 24); expect(m.shots).toHaveLength(1); expect((peak - before) / 1e6).toBeLessThan(500);
    const stop = new AbortController(); let seen = 0, asked = 0; await expect(measureVideo(out, { signal: stop.signal, onProgress: (n) => { seen = n; if (n >= 100) { asked ||= Date.now(); stop.abort(); } } })).rejects.toMatchObject({ reason: "cancelled" }); expect(seen).toBeLessThan(400); expect(Date.now() - asked).toBeLessThan(15_000);
  }, 120_000);
});

describe("two words in one row", () => {
  const blob = (x0: number, x1: number, stroke: number): Blob => ({ x0, x1, y0: 10, y1: 210, area: 4000, color: [255, 255, 255], strength: 255, parent: -1, surface: false, shape: new Uint8Array(16), flat: 1, stroke });
  it("are told apart by how thick their strokes are", () => {
    const wide = [0, 1, 2, 3].map((i) => blob(10 + i * 100, 100 + i * 100, 36)), thin = [0, 1, 2, 3].map((i) => blob(405 + i * 12, 415 + i * 12, 4));
    expect(groupUnits([...wide, ...thin], 480).units.map((u) => u.blobs.length)).toEqual([4, 4]);
    expect(groupUnits([...wide, blob(405, 430, 30)], 480).units).toHaveLength(1);
  });
  it("keep their ids when they trade sizes within a frame", () => {
    const word = (x0: number, x1: number): Item => ({ x0, x1, y0: 10, y1: 210, color: [255, 255, 255], strength: 255, area: 9000, kind: "text", marks: 5, parent: -1 });
    const tracks = track([[word(10, 380), word(384, 440)], [word(10, 370), word(374, 440)], [word(10, 60), word(64, 440)], [word(10, 40), word(44, 440)]], 0);
    expect(tracks).toHaveLength(2); expect(tracks.map((t) => t.items.map((i) => i.x0))).toEqual([[10, 10, 10, 10], [384, 374, 64, 44]]);
  });
});
