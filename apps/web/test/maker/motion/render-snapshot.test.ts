// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * 3z B2: a motion render captures every frame from the one snapshot taken when the job starts. The canvas is a real
 * in-memory Y.Doc read through the real frame route; the fake browser loads each frame page from that route, and the
 * frame's text is edited at frame 5 and put back at frame 10 (an edit then an undo during the capture). Before the fix
 * the route read the live canvas for every frame, so frames 5 to 9 showed the edit and the end check (same hash) passed.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { addText, createCanvasDoc, createFrame, LOCAL, setAnim, setText, setTiming } from "@stash/doc";
import type { BrowserLike, Launch } from "@stash/maker/export";
import { tempStore } from "../../agent/server/helpers";
import { ctx, FFMPEG, hasFfmpeg, req } from "../clip/helpers";

const dir = tempStore("motion-snapshot");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>();
  return { ...real, withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => fn(docs.get(name.replace(/^workspace:personal:project:/,""))!) };
});

const { getIdentityStore, getStore, MakeStore } = await import("@stash/data");
const route = await import("@/app/api/makes/[makeId]/motion/render/route");
const pageRoute = await import("@/app/export/frame/[canvasId]/[nodeId]/route");
const { settleRenders } = await import("@/maker/clip/server/jobs");
const { motionTestHooks } = await import("@/maker/motion/server/jobs");

const doc = createCanvasDoc();
docs.set("c_snap", doc);
const frameId = createFrame(doc, { makeType: "motion", width: 64, height: 36, x: 0, y: 0, name: "Promo" }, LOCAL);
const textId = addText(doc, { frameId, text: "Hello", width: 60, height: 20 }, LOCAL);
setTiming(doc, frameId, { durationS: 0.5, fps: 30 }, LOCAL);
// An animated layer, so every frame page poses the frozen copy at its own time (the `?t=` path).
const fadeId = addText(doc, { frameId, text: "Fade", width: 60, height: 10 }, LOCAL);
setAnim(doc, fadeId, [{ prop: "opacity", t: 0, dur: 0.5, from: 0, to: 1, ease: "linear" }], LOCAL);

let png = Buffer.alloc(0);
const pages: string[] = [];
const poses: unknown[] = [];
const launch: Launch = async () => {
  const browser: BrowserLike = {
    async newPage() {
      return {
        async route() {},
        async goto(url: string) {
          const n = pages.length;
          if (n === 5) setText(doc, textId, "Hello, edited", LOCAL);
          if (n === 10) setText(doc, textId, "Hello", LOCAL);
          const u = new URL(url);
          const res = await pageRoute.GET(new Request(url), { params: Promise.resolve({ canvasId: u.pathname.split("/")[3]!, nodeId: u.pathname.split("/")[4]! }) });
          pages.push(res.status === 200 ? await res.text() : `HTTP ${res.status}`);
          return { status: () => res.status };
        },
        async screenshot() {
          return png;
        },
        async evaluate(_fn: unknown, value: unknown) {
          poses.push(value);
          const n = poses.length;
          if (n === 5) setText(doc, textId, "Hello, edited", LOCAL);
          if (n === 10) setText(doc, textId, "Hello", LOCAL);
        },
        async pdf() {
          return Buffer.alloc(0);
        },
      };
    },
    async close() {},
  };
  return browser;
};

let makeId = "";
beforeAll(() => {
  fixtureScope("c_snap");
  if (!hasFfmpeg) return;
  const p = join(dir, "frame.png");
  execFileSync(FFMPEG, ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=0x3e46ff:s=64x36", "-frames:v", "1", p]);
  png = readFileSync(p);
  makeId = new MakeStore(getStore(fixtureScope())).ensure({ canvasId: "c_snap", frameId, makeType: "motion", title: "Promo" }).id;
  motionTestHooks().deps = { launch, executablePath: "/fake/chromium" };
});
afterAll(() => {
  delete motionTestHooks().deps;
});

describe.skipIf(!hasFfmpeg)("3z B2: one snapshot for the whole motion render", () => {
  it("an edit then an undo during the capture never reaches a captured frame (3z B2)", async () => {
    expect((await route.POST(req("POST", `/api/makes/${makeId}/motion/render`), ctx(makeId))).status).toBe(202);
    await settleRenders();
    const state = (await (await route.GET(req("GET", "/x"), ctx(makeId))).json()) as { job: { status: string } };
    expect(state.job.status).toBe("done");
    expect(pages).toHaveLength(1);
    const edited = pages.map((h, i) => (h.includes("Hello, edited") ? i : -1)).filter((i) => i >= 0);
    expect(edited).toEqual([]);
    expect(pages.every((h) => h.includes("Hello"))).toBe(true);
    // The animated layer is posed per frame from the copy: its opacity changes across the render.
    expect(poses).toHaveLength(14);
    expect(new Set(poses.map((pose) => JSON.stringify(pose))).size).toBeGreaterThan(2);
  });

  it("rolls back the motion fingerprint and output if marking the job done fails", async () => {
    const store = getStore(fixtureScope());
    const makes = new MakeStore(store);
    const before = makes.get(makeId);
    const db = getIdentityStore().db;
    db.exec(`CREATE TEMP TRIGGER fail_motion_finish BEFORE UPDATE OF status ON render_jobs
      WHEN NEW.status = 'done' BEGIN SELECT RAISE(ABORT, 'test: cannot finish job'); END`);
    try {
      expect((await route.POST(req("POST", "/x"), ctx(makeId))).status).toBe(202);
      await settleRenders();
      expect(makes.get(makeId)).toEqual(before);
      const state = (await (await route.GET(req("GET", "/x"), ctx(makeId))).json()) as { job: { status: string } };
      expect(state.job.status).toBe("failed");
    } finally {
      db.exec("DROP TRIGGER fail_motion_finish");
    }
  });

  it("a finished render keeps the poster an earlier export recorded (audit wave 3, neon-maker-media-r1-7)", async () => {
    const makes = new MakeStore(getStore(fixtureScope()));
    const cur = makes.get(makeId)!;
    const spec = (cur.spec ?? {}) as Record<string, unknown>;
    const poster = { path: `makes/${makeId}/poster-0.png`, fingerprint: "0badf00d" };
    makes.update(makeId, { spec: { ...spec, motion: { ...((spec.motion as object) ?? {}), poster } } });
    expect((await route.POST(req("POST", "/x"), ctx(makeId))).status).toBe(202);
    await settleRenders();
    const state = (await (await route.GET(req("GET", "/x"), ctx(makeId))).json()) as { job: { status: string } };
    expect(state.job.status).toBe("done");
    const motion = (makes.get(makeId)!.spec as { motion: Record<string, unknown> }).motion;
    expect(motion.poster).toEqual(poster);
    expect([typeof motion.fingerprint, typeof motion.path]).toEqual(["string", "string"]);
  });

  it("the frame page still answers the live frame when no snapshot is named", async () => {
    setText(doc, textId, "Live text", LOCAL);
    const res = await pageRoute.GET(new Request(`http://127.0.0.1:5342/export/frame/c_snap/${frameId}`), { params: Promise.resolve({ canvasId: "c_snap", nodeId: frameId }) });
    expect(await res.text()).toContain("Live text");
    setText(doc, textId, "Hello", LOCAL);
  });

  it("an unknown snapshot token is a 404, never a fall back to the live frame", async () => {
    const res = await pageRoute.GET(new Request(`http://127.0.0.1:5342/export/frame/c_snap/${frameId}?t=0&snap=${"0".repeat(32)}`), { params: Promise.resolve({ canvasId: "c_snap", nodeId: frameId }) });
    expect(res.status).toBe(404);
  });
});
