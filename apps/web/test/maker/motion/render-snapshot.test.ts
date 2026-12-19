// @vitest-environment node
import { rmSync } from "node:fs";
import { addText, createCanvasDoc, createFrame, LOCAL, setAnim, setText, setTiming } from "@stash/doc";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { ctx, fakeBrowser, hasFfmpeg, makeTestPng, req } from "../clip/helpers";

const dir = tempStore("motion-snapshot");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => ({
  ...(await orig<typeof import("@/agent-server/canvas-peer")>()),
  withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => fn(docs.get(name.replace(/^workspace:personal:project:/, ""))!),
}));

const { getIdentityStore, getStore, MakeStore } = await import("@stash/data");
const route = await import("@/app/api/makes/[makeId]/motion/render/route");
const pageRoute = await import("@/app/export/frame/[canvasId]/[nodeId]/route");
const { settleRenders } = await import("@/maker/clip/server/jobs");
const { motionTestHooks } = await import("@/maker/motion/server/jobs");

const doc = createCanvasDoc(); docs.set("c_snap", doc);
const frameId = createFrame(doc, { makeType: "motion", width: 64, height: 36, x: 0, y: 0, name: "Promo" }, LOCAL);
const textId = addText(doc, { frameId, text: "Hello", width: 60, height: 20 }, LOCAL);
setTiming(doc, frameId, { durationS: 0.5, fps: 30 }, LOCAL);
setAnim(doc, addText(doc, { frameId, text: "Fade", width: 60, height: 10 }, LOCAL), [{ prop: "opacity", t: 0, dur: 0.5, from: 0, to: 1, ease: "linear" }], LOCAL);

let png: Buffer = Buffer.alloc(0); let makeId = "";
const [pages, poses] = [[] as string[], [] as unknown[]];

beforeAll(() => {
  fixtureScope("c_snap");
  if (!hasFfmpeg) return;
  png = makeTestPng(dir);
  makeId = new MakeStore(getStore(fixtureScope())).ensure({ canvasId: "c_snap", frameId, makeType: "motion", title: "Promo" }).id;
  motionTestHooks().deps = {
    executablePath: "/fake/chromium",
    launch: fakeBrowser(() => png, {
      goto: async (url) => {
        const u = new URL(url);
        const res = await pageRoute.GET(new Request(url), { params: Promise.resolve({ canvasId: u.pathname.split("/")[3]!, nodeId: u.pathname.split("/")[4]! }) });
        pages.push(res.status === 200 ? await res.text() : `HTTP ${res.status}`);
        return { status: () => res.status };
      },
      evaluate: async (_fn, value) => {
        poses.push(value);
        if (poses.length === 5) setText(doc, textId, "Hello, edited", LOCAL);
        if (poses.length === 10) setText(doc, textId, "Hello", LOCAL);
      },
    }),
  };
});
afterAll(() => { delete motionTestHooks().deps; });

describe.skipIf(!hasFfmpeg)("one snapshot for the whole motion render", () => {
  it("isolates capture from edit+undo, preserves poster metadata, and rolls back on finish failure", async () => {
    const status = async () => ((await (await route.GET(req("GET", "/x"), ctx(makeId))).json()) as { job: { status: string } }).job.status;
    expect((await route.POST(req("POST", `/api/makes/${makeId}/motion/render`), ctx(makeId))).status).toBe(202);
    await settleRenders();
    expect([await status(), pages.length, pages[0]?.includes("Hello"), pages[0]?.includes("Hello, edited"), poses.length]).toEqual(["done", 1, true, false, 14]);
    expect(new Set(poses.map((p) => JSON.stringify(p))).size).toBeGreaterThan(2);

    const makes = new MakeStore(getStore(fixtureScope())); const before = makes.get(makeId)!;
    const db = getIdentityStore().db;
    db.exec(`CREATE TEMP TRIGGER fail_motion_finish BEFORE UPDATE OF status ON render_jobs WHEN NEW.status = 'done' BEGIN SELECT RAISE(ABORT, 'test: cannot finish job'); END`);
    try {
      expect((await route.POST(req("POST", "/x"), ctx(makeId))).status).toBe(202);
      await settleRenders();
      expect([makes.get(makeId), await status()]).toEqual([before, "failed"]);
    } finally { db.exec("DROP TRIGGER fail_motion_finish"); }

    const poster = { path: `makes/${makeId}/poster-0.png`, fingerprint: "0badf00d" };
    const spec = (makes.get(makeId)!.spec ?? {}) as Record<string, unknown>;
    makes.update(makeId, { spec: { ...spec, motion: { ...((spec.motion as object) ?? {}), poster } } });
    expect((await route.POST(req("POST", "/x"), ctx(makeId))).status).toBe(202);
    await settleRenders();
    const motion = (makes.get(makeId)!.spec as { motion: Record<string, unknown> }).motion;
    expect([motion.poster, typeof motion.fingerprint, typeof motion.path]).toEqual([poster, "string", "string"]);
  });

  it("serves live frame without snap token and 404s unknown snap tokens", async () => {
    const fetchPage = (q = "") => pageRoute.GET(new Request(`http://127.0.0.1:5342/export/frame/c_snap/${frameId}${q}`), { params: Promise.resolve({ canvasId: "c_snap", nodeId: frameId }) });
    setText(doc, textId, "Live text", LOCAL);
    expect(await (await fetchPage()).text()).toContain("Live text");
    setText(doc, textId, "Hello", LOCAL);
    expect((await fetchPage(`?t=0&snap=${"0".repeat(32)}`)).status).toBe(404);
  });
});
