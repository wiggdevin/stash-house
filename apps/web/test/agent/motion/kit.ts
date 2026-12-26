import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, vi } from "vitest";
import { getIdentityStore, getStore, ensurePersonalOwner, MOTION_RUN_LIMITS, MotionStore, saveUpload, type MotionProject, type MotionSource } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import { briefPagesNeeded } from "@/agent-server/motion/brief";
import type { MotionRunEvent } from "@/agent-server/motion/follow";
import { motionGlobals } from "@/agent-server/motion/state";
import { DELETE as stop, GET as follow, POST as start } from "@/app/api/motion/projects/[id]/run/route";
import { MOTION_CREDENTIAL_HEADER, MOTION_RUN_HEADER, MOTION_STUDIO_LIMITS, motionStudioBytes, type MotionRunRequest, type MotionStudioSpec } from "@stash/schema";
import { POST as call } from "@/app/api/motion/call/route";
import { requestStoreScope } from "@/lib/auth/context";
import { BASE, post, tempStore } from "../server/helpers";

export const scope = () => (void ensurePersonalOwner(getIdentityStore()), requestStoreScope(new Request(`${BASE}/api/motion/runs`)));
export const motion = () => new MotionStore(getStore(scope()));
/** A store of its own for every test of the file, removed with everything in it. */
export function tempStores(name: string): void {
  const made: string[] = [];
  beforeEach(() => { made.push(tempStore(name)); });
  afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });
}
export const temps: string[] = [];
export const temp = () => { const d = mkdtempSync(join(tmpdir(), "stash-motion-t-")); temps.push(d); return d; };
export const removeTemps = () => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); };
/** The smallest file the upload check takes as mp4. It holds no frames. */
const MP4 = Buffer.from([0, 0, 0, 24, ...Buffer.from("ftypisom"), 0, 0, 2, 0, ...Buffer.from("isommp42"), 0, 0, 0, 8, ...Buffer.from("moov")]);
export const SIZE = { width: 64, height: 36, durationMs: 1000, fps: 10 };
/** A real clip as an upload: black, then white from frame 5 on. */
export function clip(seconds = 1): MotionSource {
  const f = join(temp(), "clip.mp4");
  execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=black:s=64x36:r=10:d=${seconds}`, "-vf", "drawbox=x=0:y=0:w=iw:h=ih:c=white:t=fill:enable='gte(n,5)'", "-pix_fmt", "yuv420p", f]);
  return { ...SIZE, file: saveUpload(readFileSync(f), getStore(scope())).path };
}
export const project = (brief = ["first measurements", "second measurements"], source: MotionSource = { ...SIZE, file: saveUpload(MP4, getStore(scope())).path }) => motion().createProject({ title: "Clip", request: "Rebuild it", source, brief });
export const run = (projectId: string, over: Partial<MotionRunRequest> = {}, deadlineMs = 60_000) =>
  motion().startRun({ projectId, model: "claude-opus-5-6", role: "maker", baseRevision: 0, selection: null, instruction: "", ...over }, { ...MOTION_RUN_LIMITS, deadlineMs }, briefPagesNeeded);
/** A run that was given all it must read, for tests about what comes after that. */
export const informed = (...a: Parameters<typeof run>) => { const r = run(...a), m = motion(); for (const p of r.run.pagesNeeded) m.gavePage(r.run.id, p); m.gaveFrames(r.run.id, [0]); return r; };
export const headers = (r: { run: { id: string }; token: string }) => ({ [MOTION_RUN_HEADER]: r.run.id, [MOTION_CREDENTIAL_HEADER]: r.token });
export async function send(r: { run: { id: string }; token: string } | null, tool: string, input: unknown, extra: Record<string, string> = {}) {
  const res = await call(post("/api/motion/call", { tool, input }, { ...(r ? headers(r) : {}), ...extra })), body = (await res.json()) as { text?: string; error?: string; code?: string; images?: { data: string }[] };
  return { status: res.status, ...body };
}
const estimated = { status: "estimated" } as const;
/** A small valid spec: a card with a title split into its letters, and a line beside the card. */
export const spec = (over: Record<string, unknown> = {}): MotionStudioSpec => ({
  version: 2, width: 640, height: 360, durationMs: 1000, background: "#ffffff",
  html: '<div data-part="card"><p data-part="title" data-slot="words"></p></div><p data-part="other">Side line</p>',
  styles: {
    card: { position: "absolute", left: 20, top: 20, width: 300, height: 120, background: "#eeeeee" }, title: { width: 280, height: 40, fontSize: 24, color: "#111111" },
    other: { position: "absolute", left: 20, top: 200, width: 200, height: 30, fontSize: 16, color: "#111111" },
  },
  fit: { title: { mode: "shrink" }, other: { mode: "shrink" } }, splits: { title: { by: "characters" } },
  tracks: [
    { id: "card-x", target: { part: "card" }, prop: "x", keys: [{ t: 0, v: 0 }, { t: 500, v: 10, ease: "ease-out" }], source: { status: "measured", method: "edge fit", error: { value: 0.5, unit: "px" } } },
    { id: "letters", target: { group: "title" }, prop: "opacity", keys: [{ t: 0, v: 0 }, { t: 200, v: 1, ease: "linear" }], stagger: { eachMs: 40 }, source: estimated },
  ],
  offsets: {}, slots: [{ id: "words", kind: "text", value: "Hi there" }], markers: [{ id: "start", t: 0, label: "Start" }], interactions: [],
  report: { recreated: ["The card"], reused: [], notRecreated: [], confidence: "medium" }, ...over,
}) as MotionStudioSpec;
/** The small spec with a picture beside the card. */
export const picture = (media: unknown) => { const s = spec(); return { ...s, html: `${s.html}<img data-part="photo" data-slot="photo">`, styles: { ...s.styles, photo: { position: "absolute", left: 400, top: 20, width: 100, height: 100 } }, slots: [...s.slots, { id: "photo", kind: "image", media, alt: "A mug", provenance: { from: "user" } }] } as unknown as MotionStudioSpec; };
/** A first version that already holds what only a person can put in, such as a picture of their own. */
export function withMedia(s: unknown): string {
  const p = project(), r = informed(p.id);
  motion().commitVersion(r.run.id, r.token, "motion_submit_spec", 0, { specJson: JSON.stringify(s), originalFootage: 0 });
  return p.id;
}
/** A valid spec of exactly `bytes`, filled up with text slots of characters that take three bytes each. */
export function specOf(bytes: number = MOTION_STUDIO_LIMITS.maxBytes): MotionStudioSpec {
  const s = spec(), slots = s.slots as { id: string; kind: "text"; value: string }[], MAX = MOTION_STUDIO_LIMITS.maxTextChars;
  for (;;) {
    const left = bytes - motionStudioBytes(s);
    if (left === 0) return s;
    if (left < 0) throw new Error("the last slot did not fit");
    const last = slots.at(-1)!;
    if (slots.length > 1 && last.value.length < MAX) { const room = MAX - last.value.length, wide = Math.min(Math.floor(left / 3), room); last.value += wide ? "\u6e2c".repeat(wide) : "x".repeat(Math.min(left, room)); continue; }
    slots.push({ id: `fill${slots.length}`, kind: "text", value: "" });
  }
}
/** The change most tests make: the card fades. */
export const fade = (opacity = 0.5, base = spec()) => ({ styles: { card: { ...base.styles.card, opacity } } });
/** How many pages the brief of a new run on this project has. */
export const pageCount = (p: MotionProject) => { const r = run(p.id, { baseRevision: p.revision }).run; motion().endRun(r.id, "stopped"); return r.pagesNeeded.length; };
export const plan = (provider: string, value: unknown) => { const dir = join(dirname(process.env.STASH_DB!), "motion-work", provider); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "plan.json"), JSON.stringify(value)); return dir; };

/** The project's run routes, with stand-ins for the CLIs of Claude and DeepSeek, and a server that takes their tool calls. */
export function runRoutes() {
  let origin = "", close = () => {};
  beforeEach(async () => {
    const CLI = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));
    vi.stubEnv("STASH_CLAUDE_BIN", CLI); vi.stubEnv("STASH_DEEPSEEK_BIN", CLI); vi.stubEnv("USER", "tester");
    const server = createServer(async (q, s) => {
      const chunks: Buffer[] = []; for await (const c of q) chunks.push(c as Buffer);
      // The CLI prints a call before it makes it. On a busy box both wait here together, and Linux can hand over this one
      // first. That can happen in the app too: then "Checking the component" is shown after the version it stored.
      await new Promise<void>((ok) => setImmediate(ok));
      const res = await call(new Request(`${origin}${q.url}`, { method: "POST", headers: q.headers as Record<string, string>, body: Buffer.concat(chunks) }));
      s.writeHead(res.status, { "content-type": "application/json" }); s.end(await res.text());
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as AddressInfo; origin = `http://127.0.0.1:${port}`; vi.stubEnv("PORT", String(port)); close = () => void server.close();
  });
  afterEach(async () => {
    const g = motionGlobals();
    for (const l of g.loops.values()) { l.stop("stopped"); await l.settled; }
    for (const r of g.runs.values()) { r.stop("stopped"); await r.settled; }
    g.loops.clear(); g.runs.clear(); close(); vi.unstubAllEnvs(); removeTemps();
  });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) }), url = (id: string) => `${origin}/api/motion/projects/${id}/run`;
  return {
    begin: (id: string, over: Record<string, unknown> = {}, signal?: AbortSignal) => start(new Request(url(id), { method: "POST", headers: { "content-type": "application/json" }, signal, body: JSON.stringify({ baseRevision: 0, lineup: [{ model: "claude-opus-5-6", role: "maker" }], instruction: "", selection: null, ...over }) }), ctx(id)),
    watch: (id: string, run = motion().lastRun(id)?.loopId) => follow(new Request(`${url(id)}${run ? `?run=${run}` : ""}`), ctx(id)), end: (id: string, run?: string) => stop(new Request(`${url(id)}${run ? `?run=${run}` : ""}`, { method: "DELETE" }), ctx(id)),
  };
}
export const lines = async (res: Response) => (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as MotionRunEvent);
export const bare = (events: MotionRunEvent[]) => events.map(({ atMs: _, ...e }) => e);
