// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * Verify R4: on the clip render, storyboard sheet and app flow-sheet routes only an absent body means the defaults.
 * JSON null, a number, a string, an array and `true` are each a 400. Before the fix `body ?? {}` turned a JSON null
 * into the defaults and started the export or render. Temp store, in-memory empty canvas: a request that gets past
 * the body check ends at 404/409/422/503, never at a render.
 */
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { createCanvasDoc } from "@stash/doc";
import { tempStore } from "../agent/server/helpers";

const dir = tempStore("body-null-r4");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>();
  const doc: Y.Doc = createCanvasDoc();
  return { ...real, withCanvasPeer: async <T,>(_c: string, fn: (d: Y.Doc) => T) => fn(doc) };
});

const { getStore, MakeStore } = await import("@stash/data");
const sheet = await import("@/app/api/makes/[makeId]/storyboard/sheet/route");
const flow = await import("@/app/api/makes/[makeId]/app/flow-sheet/route");
const clip = await import("@/app/api/makes/[makeId]/clip/render/route");

const makes = new MakeStore(getStore(fixtureScope("c_r4")));
type Handler = (req: Request, ctx: { params: Promise<{ makeId: string }> }) => Promise<Response>;
const routes: [string, Handler, string][] = [
  ["storyboard sheet", sheet.POST as Handler, makes.ensure({ canvasId: "c_r4", frameId: "f_sb", makeType: "storyboard", title: "Board" }).id],
  ["app flow sheet", flow.POST as Handler, makes.ensure({ canvasId: "c_r4", frameId: "f_app", makeType: "app-screen", title: "App" }).id],
  ["clip render", clip.POST as Handler, makes.ensure({ canvasId: "c_r4", frameId: "f_clip", makeType: "clip", title: "Clip" }).id],
];
const post = (body?: string) => new Request("http://127.0.0.1:5560/x", { method: "POST", headers: body === undefined ? {} : { "content-type": "application/json" }, body });
const call = (h: Handler, makeId: string, r: Request) => h(r, { params: Promise.resolve({ makeId }) });

describe("verify R4: only an absent body is the defaults", () => {
  for (const [name, h, makeId] of routes) {
    for (const body of ["null", "0", "7", '"png"', "[]", "true"]) {
      it(`${name}: a JSON ${body} body is a 400`, async () => {
        const res = await call(h, makeId, post(body));
        expect(res.status).toBe(400);
      });
    }
    it(`${name}: no body is still the defaults (not a 400)`, async () => {
      expect((await call(h, makeId, post())).status).not.toBe(400);
    });
  }
});
