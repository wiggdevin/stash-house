// @vitest-environment node
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { createCanvasDoc } from "@stash/doc";
import { tempStore } from "../agent/server/helpers";
import { fixtureScope } from "../fixture-store";

const dir = tempStore("body-caps");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>(), doc: Y.Doc = createCanvasDoc();
  return { ...real, withCanvasPeer: async <T,>(_c: string, fn: (d: Y.Doc) => T) => fn(doc) };
});

const { getStore, MakeStore } = await import("@stash/data");
const [sheet, flow, animatic, motion, clip] = await Promise.all([
  import("@/app/api/makes/[makeId]/storyboard/sheet/route"), import("@/app/api/makes/[makeId]/app/flow-sheet/route"),
  import("@/app/api/makes/[makeId]/storyboard/animatic/route"), import("@/app/api/makes/[makeId]/motion/render/route"),
  import("@/app/api/makes/[makeId]/clip/render/route"),
]);

const makes = new MakeStore(getStore(fixtureScope("c_w2")));
const ids = {
  storyboard: makes.ensure({ canvasId: "c_w2", frameId: "f_sb", makeType: "storyboard", title: "Board" }).id,
  app: makes.ensure({ canvasId: "c_w2", frameId: "f_app", makeType: "app-screen", title: "App" }).id,
  motion: makes.ensure({ canvasId: "c_w2", frameId: "f_mo", makeType: "motion", title: "Promo" }).id,
  clip: makes.ensure({ canvasId: "c_w2", frameId: "f_clip", makeType: "clip", title: "Clip" }).id,
};
type Handler = (req: Request, ctx: { params: Promise<{ makeId: string }> }) => Promise<Response>;
const routes: [string, Handler, string][] = [
  ["storyboard sheet", sheet.POST as Handler, ids.storyboard], ["app flow sheet", flow.POST as Handler, ids.app],
  ["storyboard animatic", animatic.POST as Handler, ids.storyboard], ["motion render", motion.POST as Handler, ids.motion],
  ["clip render", clip.POST as Handler, ids.clip],
];
const post = (body: BodyInit | undefined, type: string | null = "application/json") =>
  new Request("http://127.0.0.1:5560/x", { method: "POST", headers: type ? { "content-type": type } : {}, body });
const call = (h: Handler, makeId: string, r: Request) => h(r, { params: Promise.resolve({ makeId }) });

describe("strict, capped bodies on option & no-body make routes", () => {
  it.each(routes)("%s rejects oversized/broken/primitive JSON and accepts absent body or {}", async (_name, h, makeId) => {
    for (const bad of [JSON.stringify({ pad: "x".repeat(64 * 1024) }), "{not json", "[]", "null", "0", '"png"', "true"]) {
      expect((await call(h, makeId, post(bad))).status, bad).toBe(400);
    }
    expect((await call(h, makeId, post("format=pdf", "text/plain"))).status).toBe(400);
    expect((await call(h, makeId, post(undefined, null))).status).not.toBe(400);
    expect((await call(h, makeId, post("{}"))).status).not.toBe(400);
  });

  it("refuses unknown/bad option fields and validates clip expectRev", async () => {
    expect((await call(sheet.POST as Handler, ids.storyboard, post(JSON.stringify({ format: "gif" })))).status).toBe(400);
    expect((await call(flow.POST as Handler, ids.app, post(JSON.stringify({ scale: 3 })))).status).toBe(400);
    expect((await call(animatic.POST as Handler, ids.storyboard, post(JSON.stringify({ fps: 60 })))).status).toBe(400);
    expect((await call(motion.POST as Handler, ids.motion, post(JSON.stringify({ fps: 60 })))).status).toBe(400);
    expect((await call(clip.POST as Handler, ids.clip, post(JSON.stringify({ expectRev: "1" })))).status).toBe(400);
    expect((await call(clip.POST as Handler, ids.clip, post(JSON.stringify({ expectRev: 1, extra: true })))).status).toBe(400);
    expect((await call(clip.POST as Handler, ids.clip, post(JSON.stringify({ expectRev: 7 })))).status).toBe(409);
  });
});
