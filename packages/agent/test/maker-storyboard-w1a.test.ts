/**
 * W1-A: storyboard shots look right. make_storyboard and create_frame give new storyboard frames the dark fill, a
 * selected (or named) empty storyboard frame becomes shot 1, and a failure part-way puts everything back.
 */
import { addText, createCanvasDoc, createFrame, docInternals, frameChildren, getFrame, joinMake, listFrames, LOCAL, makeFrames, placeItem, resizeFrame, setFrameMake, setLocked, setParent, setShot } from "@stash/doc";
import { STORYBOARD_FILL, STORYBOARD_MAKER_TOOL_INPUTS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { readConfig } from "../src/config";
import { descriptions } from "../src/maker/storyboard";
import { TOOL_HANDLERS as H, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const NEW = "m_" + "d".repeat(32);
const OLD = "m_" + "a".repeat(32);
const OTHER = "m_" + "b".repeat(32);
interface Call {
  path: string;
  method: string;
  body: any;
}
type Route = (c: Call) => [number, unknown];

const makeRow = (id: string, frameId: string, over: Record<string, unknown> = {}) => ({
  id,
  canvasId: "main",
  frameId,
  makeType: "storyboard",
  title: "Board",
  status: "draft",
  itemId: null,
  rev: 0,
  outputs: [],
  madeFrom: [],
  spec: null,
  createdAt: "t",
  updatedAt: "t",
  ...over,
});

function makeCtx(doc: Y.Doc, routes: Record<string, Route>, selected: string[] = []) {
  const calls: Call[] = [];
  const ctx: ToolContext = {
    config: readConfig({
      STASH_API: "http://127.0.0.1:5340/api",
      STASH_SYNC: "ws://127.0.0.1:5341",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
      STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: selected, itemIds: [] }),
      STASH_AGENT_RUN: "r_" + "c".repeat(32),
    }),
    canvas: doc,
    budget: { generations: 0, removals: 0 },
    jobs: new Set(),
    async api(path, init) {
      const method = init?.method ?? "GET";
      const c: Call = { path, method, body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      const r = routes[`${method} ${path.split("?")[0]}`];
      if (!r) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      const [status, body] = r(c);
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    },
  };
  return { ctx, calls };
}
const parse = (s: unknown) => JSON.parse((s as string).slice(UNTRUSTED_PREFIX.length + 1));
const okRoutes: Record<string, Route> = {
  "POST /makes": (c) => [201, { make: makeRow(NEW, c.body.frameId) }],
  [`DELETE /makes/${NEW}`]: () => [200, {}],
};
const input = (n: number, extra: Record<string, unknown> = {}, presetId = "sb-wide") =>
  STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId, shots: Array.from({ length: n }, (_, i) => ({ caption: `Shot caption ${i + 1}` })), ...extra });

/** A hand-made empty storyboard frame (the toolbar path stores #151515), away from the origin. */
function handFrame(doc: Y.Doc, presetId = "sb-wide", at = { x: 5000, y: 3000 }) {
  return createFrame(doc, { makeType: "storyboard", presetId, x: at.x, y: at.y, name: "Storyboard · Wide", background: "#151515" }, LOCAL);
}

describe("W1-A fill: a new storyboard frame with no fill is #151515", () => {
  it("STORYBOARD_FILL is #151515", () => {
    expect(STORYBOARD_FILL).toBe("#151515");
  });

  it("make_storyboard: every shot frame of a new row", async () => {
    const doc = createCanvasDoc();
    const { ctx } = makeCtx(doc, okRoutes);
    await H.make_storyboard(ctx, input(3));
    expect(makeFrames(doc, NEW).map((f) => f.background)).toEqual(["#151515", "#151515", "#151515"]);
  });

  it("create_frame with makeType storyboard and no background", async () => {
    const doc = createCanvasDoc();
    const { ctx } = makeCtx(doc, okRoutes);
    const out = (await H.create_frame(ctx, { makeType: "storyboard", presetId: "sb-wide" } as never)) as { frameId: string };
    expect(getFrame(doc, out.frameId)!.background).toBe("#151515");
  });

  it("create_frame: a passed fill wins, and other make types keep the white default", async () => {
    const doc = createCanvasDoc();
    const { ctx } = makeCtx(doc, okRoutes);
    const a = (await H.create_frame(ctx, { makeType: "storyboard", presetId: "sb-wide", background: "#334455" } as never)) as { frameId: string };
    const b = (await H.create_frame(ctx, { makeType: "ad", presetId: "ad-square" } as never)) as { frameId: string };
    expect(getFrame(doc, a.frameId)!.background).toBe("#334455");
    expect(getFrame(doc, b.frameId)!.background).toBe("#ffffff");
  });
});

describe("W1-A reuse: the selected empty storyboard frame becomes shot 1", () => {
  it("the selected frame (no make) is shot 1: same id, position, size and preset; shots 2..N continue its row", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc, "sb-scope");
    const before = getFrame(doc, f)!;
    const { ctx, calls } = makeCtx(doc, okRoutes, [f]);
    const out = parse(await H.make_storyboard(ctx, input(8))); // asks for sb-wide; the frame's sb-scope wins
    expect(out.frameIds[0]).toBe(f);
    expect(out.reusedFrameId).toBe(f);
    const frames = makeFrames(doc, NEW);
    expect(frames).toHaveLength(8);
    expect(frames[0]).toMatchObject({ id: f, left: before.left, top: before.top, width: before.width, height: before.height, presetId: "sb-scope", background: "#151515", name: before.name, page: 0, shotCaption: "Shot caption 1" });
    frames.slice(1).forEach((s, i) => {
      expect(s).toMatchObject({ width: 1920, height: 804, presetId: "sb-scope", background: "#151515", top: before.top, page: i + 1 });
      expect(s.left).toBe(before.left + (i + 1) * (1920 + 80));
    });
    // The make was minted for the selected frame; 7 frames were taken from the run's node cap.
    expect(calls.find((c) => c.method === "POST")!.body).toMatchObject({ frameId: f, makeType: "storyboard" });
    expect(ctx.budget.maker?.nodes).toBe(7);
    expect(listFrames(doc)).toHaveLength(8);
  });

  it("a frame that is the single frame of its own draft make keeps that make", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    setFrameMake(doc, f, OLD, LOCAL);
    const { ctx, calls } = makeCtx(doc, { ...okRoutes, [`GET /makes/${OLD}`]: () => [200, { make: makeRow(OLD, f) }] }, [f]);
    const out = parse(await H.make_storyboard(ctx, input(3)));
    expect(out.makeId).toBe(OLD);
    expect(makeFrames(doc, OLD).map((x) => x.id)).toEqual(out.frameIds);
    expect(out.frameIds[0]).toBe(f);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("an explicit frameId the agent may edit is shot 1 too", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    const { ctx } = makeCtx(doc, okRoutes, [f]);
    const out = parse(await H.make_storyboard(ctx, input(2, { frameId: f })));
    expect(out.frameIds[0]).toBe(f);
  });

  const fallThrough: [string, (doc: Y.Doc, f: string) => string[]][] = [
    ["locked", (doc, f) => (setLocked(doc, [f], true, LOCAL), [f])],
    ["has layers", (doc, f) => (addText(doc, { frameId: f, text: "x", width: 100, height: 40 }, LOCAL), [f])],
    ["two frames selected", (doc, f) => [f, handFrame(doc, "sb-wide", { x: 5000, y: 9000 })]],
    ["a card selected", (doc) => [placeItem(doc, { itemId: "lib-9", itemKind: "image", x: 0, y: 0, width: 400, height: 300 }, LOCAL)]],
    ["a frame of another type", (doc) => [createFrame(doc, { makeType: "ad", presetId: "ad-wide", x: 5000, y: 9000 }, LOCAL)]],
    ["a frame of a multi-frame make", (doc, f) => {
      setFrameMake(doc, f, OTHER, LOCAL);
      const g = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 9000, y: 3000 }, LOCAL);
      joinMake(doc, g, OTHER, 1, LOCAL);
      return [f];
    }],
  ];
  for (const [name, setup] of fallThrough) {
    it(`falls through to a new row when the selection is not one usable frame: ${name}`, async () => {
      const doc = createCanvasDoc();
      const f = handFrame(doc);
      const sel = setup(doc, f);
      const kept = JSON.stringify(getFrame(doc, f));
      const { ctx } = makeCtx(doc, { ...okRoutes, [`GET /makes/${OTHER}`]: () => [200, { make: makeRow(OTHER, f) }] }, sel);
      const out = parse(await H.make_storyboard(ctx, input(2)));
      expect(out.frameIds).not.toContain(f);
      expect(out.reusedFrameId ?? null).toBeNull();
      expect(makeFrames(doc, NEW)).toHaveLength(2);
      expect(JSON.stringify(getFrame(doc, f))).toBe(kept);
    });
  }

  it("falls through when the selected frame's make is built (saved) and says why", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    setFrameMake(doc, f, OLD, LOCAL);
    const { ctx } = makeCtx(doc, { ...okRoutes, [`GET /makes/${OLD}`]: () => [200, { make: makeRow(OLD, f, { status: "saved", itemId: "u_" + "1".repeat(32), rev: 2 }) }] }, [f]);
    const out = parse(await H.make_storyboard(ctx, input(2)));
    expect(out.frameIds).not.toContain(f);
    expect(out.note).toMatch(/selected frame/);
    expect(getFrame(doc, f)!.makeId).toBe(OLD);
  });

  const refused: [string, (doc: Y.Doc, f: string) => void, RegExp, Record<string, Route>?][] = [
    ["locked", (doc, f) => setLocked(doc, [f], true, LOCAL), /locked/],
    ["has layers", (doc, f) => void addText(doc, { frameId: f, text: "x", width: 100, height: 40 }, LOCAL), /layers/],
    ["frame of a built make", (doc, f) => setFrameMake(doc, f, OLD, LOCAL), /saved|built/, { [`GET /makes/${OLD}`]: () => [200, { make: makeRow(OLD, "x", { status: "saved", rev: 1 }) }] }],
    ["frame of a multi-frame make", (doc, f) => {
      setFrameMake(doc, f, OTHER, LOCAL);
      const g = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 9000, y: 3000 }, LOCAL);
      joinMake(doc, g, OTHER, 1, LOCAL);
    }, /shots|frames/],
    ["not a storyboard frame", () => undefined, /storyboard/],
  ];
  for (const [name, setup, why, extra] of refused) {
    it(`refuses an explicit frameId that fails the rule, with a plain reason and no new row: ${name}`, async () => {
      const doc = createCanvasDoc();
      const f = name === "not a storyboard frame" ? createFrame(doc, { makeType: "ad", presetId: "ad-wide", x: 0, y: 0 }, LOCAL) : handFrame(doc);
      setup(doc, f);
      const kept = JSON.stringify(getFrame(doc, f));
      const count = listFrames(doc).length;
      const { ctx, calls } = makeCtx(doc, { ...okRoutes, ...(extra ?? {}) }, [f]);
      await expect(H.make_storyboard(ctx, input(2, { frameId: f }))).rejects.toThrow(why);
      expect(listFrames(doc)).toHaveLength(count);
      expect(JSON.stringify(getFrame(doc, f))).toBe(kept);
      expect(calls.some((c) => c.method === "POST")).toBe(false);
    });
  }

  it("refuses an explicit frameId the agent did not make and the user did not select", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    const { ctx } = makeCtx(doc, okRoutes, []);
    await expect(H.make_storyboard(ctx, input(2, { frameId: f }))).rejects.toThrow(/not selected/);
    expect(listFrames(doc)).toHaveLength(1);
  });

  it("an explicit frameId whose row is blocked is refused; a selected one falls through to a new row", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc, "sb-wide", { x: 0, y: 0 });
    placeItem(doc, { itemId: "lib-9", itemKind: "image", x: 2000, y: 0, width: 400, height: 300 }, LOCAL);
    const a = makeCtx(doc, okRoutes, [f]);
    await expect(H.make_storyboard(a.ctx, input(2, { frameId: f }))).rejects.toThrow(/not free/);
    const b = makeCtx(doc, okRoutes, [f]);
    const out = parse(await H.make_storyboard(b.ctx, input(2)));
    expect(out.frameIds).not.toContain(f);
    expect(out.note).toMatch(/not free/);
  });

  it("checks the frame again after the awaits: one that got a layer meanwhile is refused and the new make deleted", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    const { ctx, calls } = makeCtx(
      doc,
      {
        ...okRoutes,
        "POST /makes": (c) => {
          addText(doc, { frameId: f, text: "typed meanwhile", width: 100, height: 40 }, LOCAL);
          return [201, { make: makeRow(NEW, c.body.frameId) }];
        },
      },
      [f],
    );
    await expect(H.make_storyboard(ctx, input(3))).rejects.toThrow(/changed/);
    expect(listFrames(doc)).toHaveLength(1);
    expect(getFrame(doc, f)!.makeId).toBeNull();
    expect(calls.some((c) => c.method === "DELETE" && c.path === `/makes/${NEW}`)).toBe(true);
  });

  it("the description tells the model about the selected frame and frameId", () => {
    expect(descriptions.make_storyboard).toMatch(/selected/);
    expect(descriptions.make_storyboard).toMatch(/frameId/);
    expect(descriptions.make_storyboard.length).toBeLessThanOrEqual(4000);
  });
});

describe("W1-A rollback: a failure part-way leaves nothing of this call", () => {
  const badAt = (n: number, at: number, firstText?: string) => {
    const shots: { caption: string; durationS: number; text?: string }[] = Array.from({ length: n }, (_, i) => ({ caption: `Shot caption ${i + 1}`, durationS: 2 }));
    // Bypasses zod on purpose: shot `at` fails inside setShot after earlier shots (and the reused frame) were written.
    shots[at]!.durationS = 99;
    if (firstText) shots[0]!.text = firstText;
    return { title: "Board", presetId: "sb-wide", shots } as never;
  };

  it("fails at shot 5 of 8 on a new make: no frame or make of this call remains; the reused frame has its old fields", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    setShot(doc, f, { shotTransition: "fade", shotCaption: "kept" }, LOCAL);
    const before = getFrame(doc, f)!;
    const { ctx, calls } = makeCtx(doc, okRoutes, [f]);
    // Shot 1 also gets a text node on the reused frame before shot 5 fails.
    await expect(H.make_storyboard(ctx, badAt(8, 4, "INT. NIGHT"))).rejects.toThrow();
    expect(listFrames(doc).map((x) => x.id)).toEqual([f]);
    expect(getFrame(doc, f)).toEqual(before);
    expect("shotType" in getFrame(doc, f)!).toBe(false);
    expect(frameChildren(doc, f)).toHaveLength(0);
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([`/makes/${NEW}`]);
  });

  it("fails at shot 5 of 8 on a make that existed before: the make is untouched and keeps its frame", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    setFrameMake(doc, f, OLD, LOCAL);
    // Another board on the canvas, made before the call.
    const g = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: -9000, y: 0 }, LOCAL);
    setFrameMake(doc, g, OTHER, LOCAL);
    const before = getFrame(doc, f)!;
    const beforeOther = getFrame(doc, g)!;
    const { ctx, calls } = makeCtx(doc, { ...okRoutes, [`GET /makes/${OLD}`]: () => [200, { make: makeRow(OLD, f) }] }, [f]);
    await expect(H.make_storyboard(ctx, badAt(8, 4))).rejects.toThrow();
    expect(listFrames(doc).map((x) => x.id).sort()).toEqual([f, g].sort());
    expect(getFrame(doc, f)).toEqual(before);
    expect(getFrame(doc, g)).toEqual(beforeOther);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("fails at shot 5 of 8 on a new row: nothing of this call remains", async () => {
    const doc = createCanvasDoc();
    const { ctx, calls } = makeCtx(doc, okRoutes);
    await expect(H.make_storyboard(ctx, badAt(8, 4))).rejects.toThrow();
    expect(listFrames(doc)).toHaveLength(0);
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([`/makes/${NEW}`]);
  });
});

/**
 * Fix batch 1 (review of 1bf00d6d). A flush that fails stands for a sync that did not answer: `failFlush` runs a second
 * client's edit, then rejects once; the rollback flush resolves unless `always`.
 */
describe("W1-A fix batch 1", () => {
  const AGENT = "agent:chat" as const;
  const failFlush = (ctx: ToolContext, edit: () => void, always = false) => {
    let n = 0;
    ctx.flush = async () => {
      if (n++ === 0) {
        edit();
        throw new Error("sync did not answer");
      }
      if (always) throw new Error("sync did not answer");
    };
  };
  const shots8 = () => input(8);

  // BLOCK 1: the make POST is an ensure. 200 = an existing record: it must be this frame's own draft, and it is never deleted.
  it("BLOCK 1: a 200 own draft make is kept on a later failure, never deleted", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    const { ctx, calls } = makeCtx(doc, { "POST /makes": (c) => [200, { make: makeRow(OLD, c.body.frameId) }], [`DELETE /makes/${OLD}`]: () => [200, {}] }, [f]);
    failFlush(ctx, () => undefined);
    await expect(H.make_storyboard(ctx, shots8())).rejects.toThrow();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(listFrames(doc).map((x) => x.id)).toEqual([f]);
    expect(getFrame(doc, f)!.makeId).toBeNull();
  });

  it("BLOCK 1: a 200 make with outputs is refused; nothing is made or deleted", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    const out = { kind: "png", media: { root: "store", path: `makes/${OLD}/a.png` }, width: 10, height: 10, bytes: 1, rev: 1, createdAt: "t" };
    const { ctx, calls } = makeCtx(doc, { "POST /makes": (c) => [200, { make: makeRow(OLD, c.body.frameId, { outputs: [out] }) }], [`DELETE /makes/${OLD}`]: () => [200, {}] }, [f]);
    await expect(H.make_storyboard(ctx, input(3))).rejects.toThrow(/saved or exported/);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(listFrames(doc).map((x) => x.id)).toEqual([f]);
    expect(getFrame(doc, f)!.makeId).toBeNull();
  });

  it("BLOCK 1: the panel linking the same make during the POST is not a change", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    const { ctx, calls } = makeCtx(doc, { "POST /makes": (c) => (setFrameMake(doc, f, OLD, LOCAL), [200, { make: makeRow(OLD, c.body.frameId) }]) }, [f]);
    const res = parse(await H.make_storyboard(ctx, input(3)));
    expect(res.makeId).toBe(OLD);
    expect(res.reusedFrameId).toBe(f);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  // BLOCK 2: rollback puts back only keys this call wrote, and only while they still hold what it wrote.
  it("BLOCK 2: a second client's caption, transition and make link made during the sync wait survive the rollback", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    setShot(doc, f, { shotCaption: "Old", shotTransition: "fade" }, LOCAL);
    const { ctx } = makeCtx(doc, okRoutes, [f]);
    failFlush(ctx, () => {
      setShot(doc, f, { shotCaption: "User edit", shotTransition: "cut" }, LOCAL);
      setFrameMake(doc, f, OTHER, LOCAL);
    });
    await expect(H.make_storyboard(ctx, shots8())).rejects.toThrow();
    expect(getFrame(doc, f)).toMatchObject({ shotCaption: "User edit", shotTransition: "cut", makeId: OTHER });
    // Keys only this call wrote and nobody changed go back (shotType was unset).
    expect("shotType" in getFrame(doc, f)!).toBe(false);
    expect(listFrames(doc).map((x) => x.id)).toEqual([f]);
  });

  // BLOCK 3: a created frame is removed only with nothing but this call's nodes in it; the make goes only when unused.
  it("BLOCK 3: an older same-chat layer moved into new shot 2 survives; shot 2 and the make stay and the error says so", async () => {
    const doc = createCanvasDoc();
    const old = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: -9000, y: 0 }, AGENT);
    const older = addText(doc, { frameId: old, text: "older work", width: 200, height: 40 }, AGENT);
    const { ctx, calls } = makeCtx(doc, okRoutes);
    let shot2 = "";
    failFlush(ctx, () => {
      shot2 = makeFrames(doc, NEW)[1]!.id;
      setParent(doc, [older], shot2, LOCAL);
    });
    const err = await H.make_storyboard(ctx, shots8()).then(() => null, (e: Error) => e);
    expect(err?.message).toContain(shot2);
    expect(frameChildren(doc, shot2).map((n) => n.id)).toEqual([older]);
    expect(makeFrames(doc, NEW).map((x) => x.id)).toEqual([shot2]);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("BLOCK 3: a new shot locked during the sync wait stays with its make, and the error says it was locked", async () => {
    const doc = createCanvasDoc();
    const { ctx, calls } = makeCtx(doc, okRoutes);
    let shot3 = "";
    failFlush(ctx, () => {
      shot3 = makeFrames(doc, NEW)[2]!.id;
      setLocked(doc, [shot3], true, LOCAL);
    });
    const err = await H.make_storyboard(ctx, shots8()).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/locked/);
    expect(err?.message).toContain(shot3);
    expect(makeFrames(doc, NEW).map((x) => x.id)).toEqual([shot3]);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  // Verify R1: a layer this call made is still this call's after somebody moves it out of its shot.
  it("R1: a layer made on the reused shot and moved to another frame during the sync wait is removed too", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: -9000, y: 0 }, LOCAL);
    const { ctx } = makeCtx(doc, okRoutes, [f]);
    failFlush(ctx, () => {
      const made = frameChildren(doc, f).map((n) => n.id);
      expect(made).toHaveLength(1);
      setParent(doc, made, ad, LOCAL);
    });
    await expect(H.make_storyboard(ctx, input(2, { shots: [{ caption: "a", text: "hello" }, { caption: "b" }] }))).rejects.toThrow();
    expect(frameChildren(doc, ad)).toEqual([]);
    expect(listFrames(doc).map((x) => x.id).sort()).toEqual([f, ad].sort());
  });

  // WARN 1: cleanup outcomes are named; no DELETE while the doc state is unknown.
  it("WARN 1: a refused DELETE is named in the error; a failed rollback sync keeps the make and says so", async () => {
    const doc = createCanvasDoc();
    const a = makeCtx(doc, { ...okRoutes, [`DELETE /makes/${NEW}`]: () => [409, { error: "a render is running for this make; cancel it first" }] });
    await expect(H.make_storyboard(a.ctx, badAt8())).rejects.toThrow(/render is running/);
    const doc2 = createCanvasDoc();
    const b = makeCtx(doc2, okRoutes);
    failFlush(b.ctx, () => undefined, true);
    await expect(H.make_storyboard(b.ctx, shots8())).rejects.toThrow(new RegExp(`${NEW}.*kept`));
    expect(b.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  // WARN 2: the preset is part of the check, before and after the awaits.
  it("WARN 2: a preset changed at the same size during the POST is refused and the new make deleted", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    const { ctx, calls } = makeCtx(doc, { ...okRoutes, "POST /makes": (c) => (resizeFrame(doc, f, { presetId: "custom", width: 1920, height: 1080 }, LOCAL), [201, { make: makeRow(NEW, c.body.frameId) }]) }, [f]);
    await expect(H.make_storyboard(ctx, input(3))).rejects.toThrow(/preset changed/);
    expect(listFrames(doc).map((x) => x.id)).toEqual([f]);
    expect(calls.some((c) => c.method === "DELETE" && c.path === `/makes/${NEW}`)).toBe(true);
  });

  it("WARN 2: a storyboard frame with an unknown named preset is refused up front (named) or not used (selected)", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    docInternals.patch(doc, "artboards", f, { presetId: "ad-square" });
    const a = makeCtx(doc, okRoutes, [f]);
    await expect(H.make_storyboard(a.ctx, input(3, { frameId: f }))).rejects.toThrow(/not a storyboard preset/);
    expect(a.calls.some((c) => c.method === "POST")).toBe(false);
    const b = makeCtx(doc, okRoutes, [f]);
    const res = parse(await H.make_storyboard(b.ctx, input(3)));
    expect(res.frameIds).not.toContain(f);
    expect(res.note).toMatch(/not a storyboard preset/);
  });

  it("WARN 2: a custom-size storyboard frame is shot 1 and the other shots take its size", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc);
    resizeFrame(doc, f, { presetId: "custom", width: 1600, height: 900 }, LOCAL);
    const { ctx } = makeCtx(doc, okRoutes, [f]);
    const res = parse(await H.make_storyboard(ctx, input(3)));
    expect(res.reusedFrameId).toBe(f);
    expect(makeFrames(doc, NEW).map((x) => [x.presetId, x.width, x.height])).toEqual(Array(3).fill(["custom", 1600, 900]));
  });

  it("WARN 2: a stale explicit frameId is refused and nothing is made", async () => {
    const doc = createCanvasDoc();
    const { ctx, calls } = makeCtx(doc, okRoutes, ["01a26339-0000-7000-8000-000000000000"]);
    await expect(H.make_storyboard(ctx, input(3, { frameId: "01a26339-0000-7000-8000-000000000000" }))).rejects.toThrow(/Nothing was made/);
    expect(listFrames(doc)).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  // WARN 3: the free-row check of the reuse path includes each new shot's caption band.
  it("WARN 3: a card just under slot 2, inside its caption band, blocks the reuse row", async () => {
    const doc = createCanvasDoc();
    const f = handFrame(doc, "sb-wide", { x: 0, y: 0 });
    // Slot 2 is centred at x 2000, bottom edge y 540; the card's top is 40 px below it.
    placeItem(doc, { itemId: "lib-9", itemKind: "image", x: 2000, y: 540 + 40 + 50, width: 400, height: 100 }, LOCAL);
    const { ctx } = makeCtx(doc, okRoutes, [f]);
    await expect(H.make_storyboard(ctx, input(2, { frameId: f }))).rejects.toThrow(/not free/);
  });
});

const badAt8 = () => {
  const shots: { caption: string; durationS: number }[] = Array.from({ length: 8 }, (_, i) => ({ caption: `Shot caption ${i + 1}`, durationS: 2 }));
  shots[4]!.durationS = 99;
  return { title: "Board", presetId: "sb-wide", shots } as never;
};
