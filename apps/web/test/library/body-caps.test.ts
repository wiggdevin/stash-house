// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * 3z W2: the routes that take a few options or no body read it with a strict, capped reader. A bad body (over the cap,
 * not JSON, not declared application/json, wrong fields) is a 400; it never turns into the default options and starts
 * a render. An absent body and `{}` stay valid (the panels, the agent `call` helper and the QA scripts send those).
 * Temp store, in-memory empty canvas: a request that gets past the body check ends at 404/422/503, never at a render.
 */
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { createCanvasDoc } from "@stash/doc";
import { tempStore } from "../agent/server/helpers";

const dir = tempStore("body-caps");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>();
  const doc: Y.Doc = createCanvasDoc();
  return { ...real, withCanvasPeer: async <T,>(_c: string, fn: (d: Y.Doc) => T) => fn(doc) };
});

const { getStore, MakeStore } = await import("@stash/data");
const sheet = await import("@/app/api/makes/[makeId]/storyboard/sheet/route");
const flow = await import("@/app/api/makes/[makeId]/app/flow-sheet/route");
const animatic = await import("@/app/api/makes/[makeId]/storyboard/animatic/route");
const motion = await import("@/app/api/makes/[makeId]/motion/render/route");
const clip = await import("@/app/api/makes/[makeId]/clip/render/route");

const makes = new MakeStore(getStore(fixtureScope("c_w2")));
const ids = {
  storyboard: makes.ensure({ canvasId: "c_w2", frameId: "f_sb", makeType: "storyboard", title: "Board" }).id,
  app: makes.ensure({ canvasId: "c_w2", frameId: "f_app", makeType: "app-screen", title: "App" }).id,
  motion: makes.ensure({ canvasId: "c_w2", frameId: "f_mo", makeType: "motion", title: "Promo" }).id,
  clip: makes.ensure({ canvasId: "c_w2", frameId: "f_clip", makeType: "clip", title: "Clip" }).id,
};
type Handler = (req: Request, ctx: { params: Promise<{ makeId: string }> }) => Promise<Response>;
const routes: [string, Handler, string][] = [
  ["storyboard sheet", sheet.POST as Handler, ids.storyboard],
  ["app flow sheet", flow.POST as Handler, ids.app],
  ["storyboard animatic", animatic.POST as Handler, ids.storyboard],
  ["motion render", motion.POST as Handler, ids.motion],
  ["clip render", clip.POST as Handler, ids.clip],
];
const post = (body: BodyInit | undefined, type: string | null = "application/json") =>
  new Request("http://127.0.0.1:5560/x", { method: "POST", headers: type ? { "content-type": type } : {}, body });
const call = (h: Handler, makeId: string, r: Request) => h(r, { params: Promise.resolve({ makeId }) });

describe("3z W2: strict, capped bodies on the option and no-body routes", () => {
  for (const [name, h, makeId] of routes) {
    it(`${name}: a body over the cap, broken JSON or a non-JSON body is a 400 (3z W2)`, async () => {
      expect((await call(h, makeId, post(JSON.stringify({ pad: "x".repeat(64 * 1024) })))).status).toBe(400);
      expect((await call(h, makeId, post("{not json"))).status).toBe(400);
      expect((await call(h, makeId, post("format=pdf", "text/plain"))).status).toBe(400);
      expect((await call(h, makeId, post("[]"))).status).toBe(400);
    });

    it(`${name}: no body and {} are still accepted (3z W2)`, async () => {
      expect((await call(h, makeId, post(undefined, null))).status).not.toBe(400);
      expect((await call(h, makeId, post("{}"))).status).not.toBe(400);
    });
  }

  it("the sheet routes refuse an unknown or wrong field instead of rendering the defaults (3z W2)", async () => {
    expect((await call(sheet.POST as Handler, ids.storyboard, post(JSON.stringify({ format: "gif" })))).status).toBe(400);
    expect((await call(flow.POST as Handler, ids.app, post(JSON.stringify({ scale: 3 })))).status).toBe(400);
  });

  it("the no-body routes refuse a body with fields (3z W2)", async () => {
    expect((await call(animatic.POST as Handler, ids.storyboard, post(JSON.stringify({ fps: 60 })))).status).toBe(400);
    expect((await call(motion.POST as Handler, ids.motion, post(JSON.stringify({ fps: 60 })))).status).toBe(400);
  });

  it("clip render refuses a bad expectRev instead of ignoring it, and keeps a good one (3z W2)", async () => {
    expect((await call(clip.POST as Handler, ids.clip, post(JSON.stringify({ expectRev: "1" })))).status).toBe(400);
    expect((await call(clip.POST as Handler, ids.clip, post(JSON.stringify({ expectRev: 1, extra: true })))).status).toBe(400);
    expect((await call(clip.POST as Handler, ids.clip, post(JSON.stringify({ expectRev: 7 })))).status).toBe(409);
  });
});
