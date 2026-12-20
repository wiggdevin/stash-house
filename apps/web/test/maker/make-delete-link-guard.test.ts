// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { fixtureScope } from "../fixture-store";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { createCanvasDoc, createFrame, setFrameMake } from "@stash/doc";
import { MakeResponseSchema, type Make } from "@stash/schema";
import { cleanupTempStore, initTempStore, mctx, send } from "./library/helpers";

// DELETE /api/makes/<id> from an agent run refuses while a frame on the make's canvas links the make, read as the sync
// server holds the canvas at the moment of the request: an agent's cleanup that read the canvas a moment earlier cannot
// delete a make a person has just linked to a frame. The sync server is stood in for by one document per canvas. The
// saved and running-render checks are read again with the delete in one store transaction, and POST /api/makes answers
// 201 only for the make its own insert made.

const dir = initTempStore("stash-make-delete-");
const docs = new Map<string, Y.Doc>(), reads: string[] = [], whileRead = new Map<string, () => void>();
// a hook on the first frame lookup of a MakeStore (POST's): what another web worker does right after that lookup
let afterLookup: (() => void) | null = null;
vi.mock("@stash/data", async (orig) => {
  const real = await orig<typeof import("@stash/data")>();
  class HookedMakeStore extends real.MakeStore {
    constructor(store: ConstructorParameters<typeof real.MakeStore>[0]) {
      super(store);
      const byFrame = this.byFrame;
      this.byFrame = (canvasId, frameId) => { const found = byFrame(canvasId, frameId), hook = afterLookup; afterLookup = null; hook?.(); return found; };
    }
  }
  return { ...real, MakeStore: HookedMakeStore };
});
vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>();
  return {
    ...real,
    withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => {
      const id = name.replace(/^workspace:personal:project:/, "");
      reads.push(id);
      if (id === "del-down") throw new real.CanvasPeerError("the sync server did not answer");
      if (!docs.has(id)) docs.set(id, createCanvasDoc());
      whileRead.get(id)?.();
      return fn(docs.get(id)!);
    },
  };
});
const { createRenderJob, getStore, MakeStore } = await import("@stash/data");
const makesRoute = await import("@/app/api/makes/route");
const makeRoute = await import("@/app/api/makes/[makeId]/route");

const makes = () => new MakeStore(getStore(fixtureScope()));
const doc = (canvasId: string) => { if (!docs.has(canvasId)) docs.set(canvasId, createCanvasDoc()); return docs.get(canvasId)!; };
const frame = (canvasId: string, x: number) => createFrame(doc(canvasId), { makeType: "clip", presetId: "clip-wide", x, y: 0, name: "Clip" }, "local-user");
async function newMake(canvasId: string, frameId: string): Promise<Make> {
  const res = await makesRoute.POST(send("/api/makes", "POST", { canvasId, frameId, makeType: "clip", title: "Clip" }));
  expect(res.status).toBe(201);
  return MakeResponseSchema.parse(await res.json()).make;
}
const RUN = "r_" + "a".repeat(32);
const del = (makeId: string, headers: Record<string, string> = { "x-stash-agent-run": RUN }) =>
  makeRoute.DELETE(new Request(`http://127.0.0.1:5342/api/makes/${makeId}`, { method: "DELETE", headers }), mctx(makeId));

beforeAll(() => { fixtureScope("del-free", "del-linked", "del-two", "del-down", "del-run", "del-owner", "del-render", "post-race"); });
afterAll(() => cleanupTempStore(() => getStore(fixtureScope()).close(), dir));

it("deletes a make no frame on its canvas links, as before", async () => {
  const make = await newMake("del-free", frame("del-free", 0)); // POST records the make; nothing links the frame to it
  const res = await del(make.id);
  expect([res.status, await res.json()]).toEqual([200, { deleted: make.id }]);
  expect(makes().get(make.id)).toBeNull();
  expect(reads).toContain("del-free"); // the canvas was read at the request
});

it("refuses while a frame links the make, read at the request: a person who linked it after the caller looked keeps it", async () => {
  const f = frame("del-linked", 0), make = await newMake("del-linked", f);
  // the caller (an agent's cleanup, say) looked before this: no frame linked the make then. A person links it now.
  setFrameMake(doc("del-linked"), f, make.id, "local-user");
  const res = await del(make.id);
  expect([res.status, await res.json()]).toEqual([409, { error: `frame ${f} links this make; unlink or delete it first` }]);
  expect(makes().get(make.id)?.id).toBe(make.id);
  // once the frame links another make, this one can go
  setFrameMake(doc("del-linked"), f, "m_" + "0".repeat(32), "local-user");
  expect((await del(make.id)).status).toBe(200);
  expect(makes().get(make.id)).toBeNull();
});

it("names every frame that links the make", async () => {
  const a = frame("del-two", 0), b = frame("del-two", 4000), make = await newMake("del-two", a);
  setFrameMake(doc("del-two"), a, make.id, "local-user");
  setFrameMake(doc("del-two"), b, make.id, "local-user");
  const res = await del(make.id), body = (await res.json()) as { error: string };
  expect(res.status).toBe(409);
  // in the canvas's frame order, which two frames made in the same millisecond may hold either way round
  expect([[a, b], [b, a]].map((ids) => `frames ${ids.join(", ")} link this make; unlink or delete them first`)).toContain(body.error);
  expect(makes().get(make.id)?.id).toBe(make.id);
});

it("keeps the make when the canvas cannot be read: no frame link is assumed away", async () => {
  // the frame check at POST reads the same canvas, so the make is recorded directly, as an earlier run left it
  const make = makes().ensure({ canvasId: "del-down", frameId: "f-down", makeType: "clip", title: "Clip" });
  const res = await del(make.id);
  expect([res.status, await res.json()]).toEqual([503, { error: "could not read the make's canvas to check which frames link it" }]);
  expect(makes().get(make.id)?.id).toBe(make.id);
});

it("refuses a request with a malformed agent run header before it reads the canvas", async () => {
  const make = await newMake("del-run", frame("del-run", 0));
  const before = reads.length;
  const res = await del(make.id, { "x-stash-agent-run": "not-a-run" });
  expect([res.status, await res.json()]).toEqual([403, { error: "bad agent run id" }]);
  expect(reads.length).toBe(before);
  expect(makes().get(make.id)?.id).toBe(make.id);
});

it("deletes as before on an owner's own request, which carries no agent run: it does not read the canvas", async () => {
  const f = frame("del-owner", 0), make = await newMake("del-owner", f);
  setFrameMake(doc("del-owner"), f, make.id, "local-user");
  const before = reads.length;
  expect((await del(make.id, {})).status).toBe(200);
  expect(makes().get(make.id)).toBeNull();
  expect(reads.length).toBe(before);
});

it("keeps the make when a render is queued while the route reads the canvas: the checks go again with the delete, in one transaction", async () => {
  const make = await newMake("del-render", frame("del-render", 0));
  // no render runs when the request arrives; one is queued for the make while the route reads the canvas
  whileRead.set("del-render", () => void createRenderJob(getStore(fixtureScope()), make.id));
  const res = await del(make.id);
  expect([res.status, await res.json()]).toEqual([409, { error: "a render is running for this make; cancel it first" }]);
  expect(makes().get(make.id)?.id).toBe(make.id);
});

it("answers 201 only for the make its own insert made: a make another worker made for the frame right after the lookup is not reported as this request's", async () => {
  const seed = await newMake("post-race", frame("post-race", 0)), f = frame("post-race", 4000), OTHER = "m_" + "b".repeat(32);
  // another web worker, on its own connection to the same store, makes a make for the frame right after this request
  // looked it up; while this request holds the store for its lookup and insert, that worker's insert is refused
  const other = new DatabaseSync(process.env.STASH_DB!);
  let theirs: "made" | "busy" | null = null;
  afterLookup = () => {
    try {
      other.prepare("INSERT INTO makes SELECT workspace_id, created_by, ?, canvas_id, ?, make_type, title, status, item_id, rev, json, created_at, updated_at FROM makes WHERE id = ?").run(OTHER, f, seed.id);
      theirs = "made";
    } catch (e) { if (!/locked|busy/i.test(String(e))) throw e; theirs = "busy"; }
  };
  try {
    const res = await makesRoute.POST(send("/api/makes", "POST", { canvasId: "post-race", frameId: f, makeType: "clip", title: "Clip" }));
    const made = MakeResponseSchema.parse(await res.json()).make;
    // 201 says this request's insert made the make it answers with; a make another worker made first answers 200
    expect([res.status, made.id === OTHER]).toEqual([201, false]);
    expect(theirs).toBe("busy");
    expect(makes().byFrame("post-race", f)?.id).toBe(made.id);
  } finally { afterLookup = null; other.close(); }
});
