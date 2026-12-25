import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveChromium } from "../../src/export";
import { resolveFfmpeg } from "../../src/clip/run";
import { exportMp4, frameTimes, type PageSource } from "../../src/motion-studio/frames";
import type { BoxSample, ScorePart } from "../../src/motion-studio/score";

export const bins = resolveFfmpeg(), canRender = !!bins && !!resolveChromium();

type Curve = [number, number, number, number];
/** Box in px, or the parts of it that change. `t` is when it is reached; the way there follows `ease`. */
export interface Key { t: number; x?: number; y?: number; w?: number; h?: number; opacity?: number; ease?: Curve }
export interface FixturePart { id: string; x: number; y: number; w: number; h: number; opacity?: number; fill?: string; radius?: number; text?: string; ink?: string; size?: number; z?: number; from?: number; to?: number; keys?: Key[]; fit?: boolean }
export interface Fixture { width: number; height: number; durationMs: number; ground: string | { t: number; color: string }[]; parts: FixturePart[]; shiftMs?: number }

/** A plain page that follows the window.__motion contract: coloured boxes and live text, placed by time. */
export function fixturePage(f: Fixture): PageSource {
  const run = (spec: Fixture) => {
    /* eslint-disable -- runs in the page */
    const d = (globalThis as any).document, stage = d.getElementById("stage"), nodes = new Map<string, any>();
    const bez = (c: number[], p: number) => { if (p <= 0) return 0; if (p >= 1) return 1; let lo = 0, hi = 1; const at = (a: number, b: number, u: number) => 3 * (1 - u) ** 2 * u * a + 3 * (1 - u) * u * u * b + u ** 3; for (let i = 0; i < 40; i++) { const u = (lo + hi) / 2; if (at(c[0]!, c[2]!, u) < p) lo = u; else hi = u; } return at(c[1]!, c[3]!, (lo + hi) / 2); };
    for (const p of spec.parts) { const n = d.createElement("div"); n.style.cssText = `position:absolute;box-sizing:border-box;white-space:nowrap;overflow:${p.text ? "visible" : "hidden"};background:${p.fill ?? "transparent"};border-radius:${p.radius ?? 0}px;color:${p.ink ?? "#fff"};font:700 ${p.size ?? 40}px/1 Arial,Helvetica,sans-serif;z-index:${p.z ?? 0}`; if (p.text) { const s = d.createElement("span"); s.textContent = p.text; s.style.cssText = "display:inline-block;transform-origin:0 0"; n.append(s); } stage.append(n); nodes.set(p.id, n); }
    const value = (p: any, k: string, t: number) => { let v = p[k] ?? (k === "opacity" ? 1 : 0), at = 0; for (const key of p.keys ?? []) { const next = key[k]; if (next === undefined) { at = key.t; continue; } if (t >= key.t) { v = next; at = key.t; continue; } if (t > at) v += (next - v) * bez(key.ease ?? [0, 0, 1, 1], (t - at) / (key.t - at)); break; } return v; };
    let shown: string[] | null = null, now = 0;
    const draw = () => { const g = spec.ground; stage.style.background = typeof g === "string" ? g : [...g].reverse().find((s) => s.t <= now)!.color; for (const p of spec.parts) { const n = nodes.get(p.id), on = now >= (p.from ?? -1) && now < (p.to ?? 1e9) && (!shown || shown.includes(p.id)); n.style.visibility = on ? "visible" : "hidden"; n.style.left = `${value(p, "x", now)}px`; n.style.top = `${value(p, "y", now)}px`; n.style.width = `${value(p, "w", now)}px`; n.style.height = `${value(p, "h", now)}px`; n.style.opacity = value(p, "opacity", now); if (p.fit) { const s = n.firstChild; s.style.transform = "none"; s.style.transform = `scale(${value(p, "w", now) / s.offsetWidth},${value(p, "h", now) / s.offsetHeight})`; } } };
    (globalThis as any).__motion = { ready: async () => { draw(); }, durationMs: spec.durationMs, seek: (t: number) => { now = Math.max(0, t - (spec.shiftMs ?? 0)); draw(); }, only: (ids: string[] | null) => { shown = ids; draw(); } };
  };
  return { html: `<!doctype html><meta charset="utf-8"><style>html,body{margin:0}#stage{position:relative;overflow:hidden;width:${f.width}px;height:${f.height}px}</style><div id="stage"></div><script>const __name=(f)=>f;(${run.toString()})(${JSON.stringify(f).replace(/</g, "\\u003c")})</script>` };
}

export const workDir = () => { const dir = mkdtempSync(join(tmpdir(), "stash-motion-")); return { dir, path: (n: string) => join(dir, n), clean: () => rmSync(dir, { recursive: true, force: true }) }; };
export async function video(f: Fixture, out: string, fps = 24): Promise<string> { await exportMp4(fixturePage(f), { width: f.width, height: f.height, fps, out }); return out; }
/** A call that blocks Node cannot be stopped by the limit of a test, so it has one of its own. */
export const ffmpeg = (...args: string[]) => execFileSync(bins!.ffmpeg, ["-nostdin", "-v", "error", "-y", ...args], { timeout: 60_000, killSignal: "SIGKILL" });
export { frameTimes, type BoxSample, type ScorePart };

export type Paint = (x: number, y: number, w: number, h: number, level: number) => void;
export interface RawClip { secs: number; fps?: number; width?: number; height?: number; crf?: number; filter?: string }
/** A clip of plain grey rectangles drawn by time. Needs no browser. ffmpeg reads the frames from a file beside it: over a pipe the two can wait for each other for ever. */
export function rawClip(out: string, o: RawClip, draw: (paint: Paint, ms: number) => void): string {
  const { fps = 24, width: W = 480, height: H = 272, crf = 12 } = o, n = Math.round(o.secs * fps), buf = Buffer.alloc(W * H * n, 20);
  for (let f = 0; f < n; f++) draw((x, y, w, h, level) => { const a = Math.max(0, Math.round(x)), b = Math.min(W, Math.round(x + w)); for (let j = Math.max(0, Math.round(y)); j < Math.min(H, Math.round(y + h)); j++) if (b > a) buf.fill(level, (f * H + j) * W + a, (f * H + j) * W + b); }, (f / fps) * 1000);
  const raw = `${out}.raw`; writeFileSync(raw, buf);
  try { ffmpeg("-f", "rawvideo", "-pix_fmt", "gray", "-s", `${W}x${H}`, "-r", String(fps), "-i", raw, ...(o.filter ? ["-vf", o.filter] : []), "-c:v", "libx264", "-crf", String(crf), "-pix_fmt", "yuv420p", out); } finally { rmSync(raw, { force: true }); }
  return out;
}
export const ramp = (t: number, a: number, b: number) => Math.min(1, Math.max(0, (t - a) / (b - a)));
