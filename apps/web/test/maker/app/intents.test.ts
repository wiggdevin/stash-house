/** App panel intents (A1): add state below its screen as one undo step, link, focus, play, refusals. */
import { addShape, addText, createCanvasDoc, createFrame, createUndoManager, frameChildren, getFrame, joinMake, LOCAL, makeFrames, setFrameMake, setLink, setLocked } from "@stash/doc";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { overlaps, rectOf } from "@/maker/app/flow";
import { appIntents, type AppIntentCtx } from "@/maker/app/intents";
import { appPlayer } from "@/maker/app/player-store";

const MAKE = "m_" + "c".repeat(32);
const STEP = 393 + 80;

/** Three iPhone screens in a row (the make_app_screens layout), a button on screen 1 linked to screen 2. */
function flow() {
  const doc = createCanvasDoc();
  const ids = ["Welcome", "Sign up", "Done"].map((name, i) => {
    const id = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: i * STEP, y: 0, name, background: "#ffffff" }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    return id;
  });
  const button = addShape(doc, { frameId: ids[0]!, x: 32, y: 724, width: 329, height: 56, shape: "rect", name: "Button" }, LOCAL);
  addText(doc, { frameId: ids[0]!, x: 60, y: 740, width: 273, height: 24, text: "Get started" }, LOCAL);
  setLink(doc, button, ids[1]!, LOCAL);
  const ctx: AppIntentCtx = { doc, canvasId: "qa-a1", makeId: MAKE };
  return { doc, ids, button, ctx };
}
const order = (doc: Y.Doc) => makeFrames(doc, MAKE).map((f) => f.name);
function countTx(doc: Y.Doc) {
  let n = 0;
  const on = (tr: Y.Transaction) => {
    if (tr.changed.size) n++;
  };
  doc.on("afterTransaction", on);
  return () => {
    doc.off("afterTransaction", on);
    return n;
  };
}

afterEach(() => appPlayer.close());

describe("app.addState", () => {
  it("puts a copy in the same make directly below the screen, clear of screen 2, as one transaction", () => {
    const { doc, ids, ctx } = flow();
    const s1 = getFrame(doc, ids[0]!)!;
    const s2 = getFrame(doc, ids[1]!)!;
    const stop = countTx(doc);
    const r = appIntents["app.addState"]({ frameId: s1.id, state: "empty" }, ctx);
    expect(stop()).toBe(1);
    expect(r).toMatchObject({ ok: true, status: "Added Welcome · empty" });
    const copy = getFrame(doc, (r as { frameId: string }).frameId)!;
    expect(copy.makeId).toBe(MAKE);
    expect(copy.name).toBe("Welcome · empty");
    expect(copy.left).toBe(s1.left);
    expect(rectOf(copy).t).toBeGreaterThan(rectOf(s1).b);
    expect(overlaps(rectOf(copy), rectOf(s2))).toBe(false);
    // Paged right after its parent; the layers came along and sit inside the copy.
    expect(order(doc)).toEqual(["Welcome", "Welcome · empty", "Sign up", "Done"]);
    const kids = frameChildren(doc, copy.id);
    expect(kids).toHaveLength(2);
    for (const k of kids) expect(overlaps(rectOf(k), rectOf(copy))).toBe(true);
    // The copied button keeps its link.
    expect(kids.find((k) => k.name === "Button")?.linkTo).toBe(s2.id);
  });

  it("stacks a second state under the first and is undone in one step", () => {
    const { doc, ids, ctx } = flow();
    const undo = createUndoManager(doc, LOCAL);
    const first = appIntents["app.addState"]({ frameId: ids[0], state: "empty" }, ctx) as { frameId: string };
    undo.stopCapturing();
    const second = appIntents["app.addState"]({ frameId: ids[0], state: "error" }, ctx) as { frameId: string };
    const a = getFrame(doc, first.frameId)!;
    const b = getFrame(doc, second.frameId)!;
    expect(b.left).toBe(a.left);
    expect(rectOf(b).t).toBeGreaterThan(rectOf(a).b);
    expect(order(doc)).toEqual(["Welcome", "Welcome · empty", "Welcome · error", "Sign up", "Done"]);
    undo.stopCapturing();
    undo.undo();
    expect(getFrame(doc, second.frameId)).toBeNull();
    expect(order(doc)).toEqual(["Welcome", "Welcome · empty", "Sign up", "Done"]);
  });

  it("refuses a state the screen already has, a locked screen and a screen of another make, changing nothing", () => {
    const { doc, ids, ctx } = flow();
    appIntents["app.addState"]({ frameId: ids[1], state: "loading" }, ctx);
    const before = order(doc);
    expect(appIntents["app.addState"]({ frameId: ids[1], state: "loading" }, ctx)).toEqual({ ok: false, reason: "Sign up already has a loading state." });
    setLocked(doc, [ids[2]!], true, LOCAL);
    expect(appIntents["app.addState"]({ frameId: ids[2], state: "empty" }, ctx)).toMatchObject({ ok: false });
    const other = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 3000, name: "Other" }, LOCAL);
    expect(appIntents["app.addState"]({ frameId: other, state: "empty" }, ctx)).toEqual({ ok: false, reason: "That screen is no longer in this flow." });
    expect(appIntents["app.addState"]({ frameId: ids[0], state: "sideways" }, ctx)).toMatchObject({ ok: false });
    expect(order(doc)).toEqual(before);
  });
});

describe("app.link", () => {
  it("links, relinks and clears; refuses its own screen and a foreign make", () => {
    const { doc, ids, button, ctx } = flow();
    expect(appIntents["app.link"]({ nodeId: button, toFrameId: ids[2] }, ctx)).toEqual({ ok: true, status: "Linked to Done" });
    expect(frameChildren(doc, ids[0]!).find((n) => n.id === button)?.linkTo).toBe(ids[2]);
    expect(appIntents["app.link"]({ nodeId: button, toFrameId: ids[0] }, ctx)).toEqual({ ok: false, reason: "A layer cannot link to its own screen." });
    const other = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 3000, name: "Other" }, LOCAL);
    expect(appIntents["app.link"]({ nodeId: button, toFrameId: other }, ctx)).toMatchObject({ ok: false });
    expect(appIntents["app.link"]({ nodeId: button, toFrameId: null }, ctx)).toEqual({ ok: true, status: "Link removed" });
    expect(frameChildren(doc, ids[0]!).find((n) => n.id === button)?.linkTo).toBeUndefined();
  });
});

describe("focus, play and export", () => {
  it("focuses a screen through the host", () => {
    const { ids, ctx } = flow();
    const focus = vi.fn();
    expect(appIntents["app.focusScreen"]({ frameId: ids[1] }, { ...ctx, focus })).toEqual({ ok: true, status: "Sign up" });
    expect(focus).toHaveBeenCalledWith([ids[1]]);
  });

  it("opens the player on the first screen, or the one asked for", () => {
    const { ids, ctx } = flow();
    expect(appIntents["app.play"]({}, ctx)).toEqual({ ok: true, status: "Playing from Welcome" });
    expect(appPlayer.get()).toEqual({ canvasId: "qa-a1", makeId: MAKE, startFrameId: ids[0] });
    appIntents["app.play"]({ frameId: ids[2] }, ctx);
    expect(appPlayer.get()?.startFrameId).toBe(ids[2]);
  });

  it("reports the export status, or why it failed", async () => {
    const { ctx } = flow();
    expect(await appIntents["app.exportFlow"]({ format: "pdf" }, { ...ctx, exportFlow: async (f, s) => `Flow sheet saved (${f} ${s}x)` })).toEqual({ ok: true, status: "Flow sheet saved (pdf 1x)" });
    expect(await appIntents["app.exportFlow"]({}, { ...ctx, exportFlow: async () => { throw new Error("Chromium is busy."); } })).toEqual({ ok: false, reason: "Chromium is busy." });
    expect(await appIntents["app.exportFlow"]({}, ctx)).toMatchObject({ ok: false });
  });
});
