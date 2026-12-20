// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { fixtureScope } from "../fixture-store";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { createCanvasDoc, createFrame, setFrameMake } from "@stash/doc";
import { MakeResponseSchema, type Make } from "@stash/schema";
import { cleanupTempStore, initTempStore, mctx, send } from "./library/helpers";

// DELETE /api/makes/<id> from an agent run is refused (the #4 review of 8b00c76): no run deletes a make, since a person
// can link a frame to it or start a render of it right after any check, so the route reads nothing for one. An owner's
// own request deletes as before, with the saved and running-render checks read in the delete's store transaction. POST
// /api/makes answers 201 only for the make its own insert made. The sync server is stood in for by one document per
// canvas (POST reads it to check the frame).

const dir = initTempStore("stash-make-delete-");
const docs = new Map<string, Y.Doc>(), reads: string[] = [];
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

beforeAll(() => { fixtureScope("del-free", "del-linked", "del-down", "del-run", "del-owner", "del-render", "post-race"); });
afterAll(() => cleanupTempStore(() => getStore(fixtureScope()).close(), dir));

const REFUSED = "an agent run does not delete makes: a make a run left stays until a person deletes it";

it.each(["del-free", "del-linked", "del-down"] as const)("refuses an agent run's delete before it reads anything (%s): the make stays", async (canvasId) => {
  // the canvas check at POST reads the same canvas, so a make on a canvas that cannot be read is recorded directly
  const f = canvasId === "del-down" ? "f-down" : frame(canvasId, 0), make = canvasId === "del-down" ? makes().ensure({ canvasId, frameId: f, makeType: "clip", title: "Clip" }) : await newMake(canvasId, f);
  if (canvasId === "del-linked") setFrameMake(doc(canvasId), f, make.id, "local-user");
  const before = reads.length;
  const res = await del(make.id);
  expect([res.status, await res.json()]).toEqual([403, { error: REFUSED }]);
  expect(reads.length).toBe(before); // no canvas read
  expect(makes().get(make.id)?.id).toBe(make.id);
});

it("refuses an agent run's delete of a make that does not exist the same way: a run learns nothing from it", async () => {
  const res = await del("m_" + "7".repeat(32));
  expect([res.status, await res.json()]).toEqual([403, { error: REFUSED }]);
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

it("keeps the make on an owner's request while a render is queued for it", async () => {
  const make = await newMake("del-render", frame("del-render", 0));
  createRenderJob(getStore(fixtureScope()), make.id);
  const res = await del(make.id, {});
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
