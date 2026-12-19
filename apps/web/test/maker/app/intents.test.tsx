import { addShape, addText, createCanvasDoc, createFrame, createUndoManager, frameChildren, getFrame, groupNodes, joinMake, listFrames, LOCAL, makeFrames, remove, setFrameMake, setLink, setLocked } from "@stash/doc";
import type { FrameNode, NativeNode } from "@stash/schema";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { flowColumns } from "@/genui/lib/app/parts";
import { overlaps, rectOf } from "@/maker/app/flow";
import { appIntents as I, type AppIntentCtx } from "@/maker/app/intents";
import { FlowPlayer } from "@/maker/app/player";
import { appPlayer } from "@/maker/app/player-store";
import { readFlow } from "@/maker/app/use-flow";
import { Panel } from "@/maker/panels/app-screen";

const MAKE = "m_" + "c".repeat(32);
afterEach(() => { cleanup(); appPlayer.close(); vi.unstubAllGlobals(); });

function makeFlow(names = ["Welcome", "Sign up", "Done"], chainAll = false) {
  const doc = createCanvasDoc();
  const ids = names.map((name, i) => {
    const id = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: i * 473, y: 0, name, background: "#ffffff" }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL); else joinMake(doc, id, MAKE, i, LOCAL);
    return id;
  });
  const buttons = (chainAll ? ids : [ids[0]!]).map((id, i) => {
    const b = addShape(doc, { frameId: id, x: 32, y: 724, width: 329, height: 56, shape: "rect", name: chainAll ? `Next ${i}` : "Button" }, LOCAL);
    setLink(doc, b, ids[i + 1] ?? ids[1]!, LOCAL);
    return b;
  });
  if (!chainAll) addText(doc, { frameId: ids[0]!, x: 60, y: 740, width: 273, height: 24, text: "Get started" }, LOCAL);
  return { doc, ids, button: buttons[0]!, buttons, ctx: { doc, canvasId: "qa-a1", makeId: MAKE } as AppIntentCtx };
}
const order = (doc: Y.Doc) => makeFrames(doc, MAKE).map((f) => f.name);

describe("appIntents", () => {
  it("addState duplicates below in one undoable tx, stacks states, and refuses duplicates/locks/locked groups/foreign frames", () => {
    const { doc, ids, ctx } = makeFlow(), s1 = getFrame(doc, ids[0]!)!, s2 = getFrame(doc, ids[1]!)!;
    const undo = createUndoManager(doc, LOCAL);
    let txCount = 0;
    const onTx = (tr: Y.Transaction) => { if (tr.changed.size) txCount++; };
    doc.on("afterTransaction", onTx);
    const r = I["app.addState"]({ frameId: s1.id, state: "empty" }, ctx) as { ok: true; status: string; frameId: string };
    doc.off("afterTransaction", onTx);
    expect([txCount, r.ok, r.status]).toEqual([1, true, "Added Welcome · empty"]);
    const copy = getFrame(doc, r.frameId)!;
    expect(copy.left).toBe(s1.left);
    expect(rectOf(copy).t).toBeGreaterThan(rectOf(s1).b);
    expect([overlaps(rectOf(copy), rectOf(s2)), order(doc)]).toEqual([false, ["Welcome", "Welcome · empty", "Sign up", "Done"]]);
    expect(frameChildren(doc, copy.id).find((k) => k.name === "Button")?.linkTo).toBe(s2.id);

    undo.stopCapturing();
    const r2 = I["app.addState"]({ frameId: ids[0], state: "error" }, ctx) as { frameId: string };
    expect(order(doc)).toEqual(["Welcome", "Welcome · empty", "Welcome · error", "Sign up", "Done"]);
    undo.stopCapturing(); undo.undo();
    expect(getFrame(doc, r2.frameId)).toBeNull();

    const other = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 3000, name: "Other" }, LOCAL);
    expect(I["app.addState"]({ frameId: ids[0], state: "empty" }, ctx)).toEqual({ ok: false, reason: "Welcome already has an empty state." });
    expect(I["app.addState"]({ frameId: ids[0], state: "sideways" }, ctx)).toMatchObject({ ok: false });
    expect(I["app.addState"]({ frameId: other, state: "empty" }, ctx)).toEqual({ ok: false, reason: "That screen is no longer in this flow." });
    setLocked(doc, [ids[2]!], true, LOCAL);
    expect(I["app.addState"]({ frameId: ids[2], state: "empty" }, ctx)).toMatchObject({ ok: false });

    const gDoc = createCanvasDoc(), gId = createFrame(gDoc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 0, name: "Home", background: "#ffffff" }, LOCAL);
    setFrameMake(gDoc, gId, MAKE, LOCAL);
    setLocked(gDoc, [groupNodes(gDoc, [gId], "Flow", LOCAL)], true, LOCAL);
    expect(I["app.addState"]({ frameId: gId, state: "empty" }, { doc: gDoc, canvasId: "qa-w3", makeId: MAKE })).toEqual({ ok: false, reason: "Unlock the group to add a state." });
  });

  it("handles link, focusScreen, play, and exportFlow", async () => {
    const { doc, ids, button, ctx } = makeFlow();
    const other = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 3000, name: "Other" }, LOCAL);
    expect(I["app.link"]({ nodeId: button, toFrameId: ids[2] }, ctx)).toEqual({ ok: true, status: "Linked to Done" });
    expect(I["app.link"]({ nodeId: button, toFrameId: ids[0] }, ctx)).toEqual({ ok: false, reason: "A layer cannot link to its own screen." });
    expect(I["app.link"]({ nodeId: button, toFrameId: other }, ctx)).toMatchObject({ ok: false });
    expect(I["app.link"]({ nodeId: button, toFrameId: null }, ctx)).toEqual({ ok: true, status: "Link removed" });
    expect(frameChildren(doc, ids[0]!).find((n) => n.id === button)?.linkTo).toBeUndefined();

    const focus = vi.fn();
    expect(I["app.focusScreen"]({ frameId: ids[1] }, { ...ctx, focus })).toEqual({ ok: true, status: "Sign up" });
    expect(focus).toHaveBeenCalledWith([ids[1]]);
    expect(I["app.play"]({}, ctx)).toEqual({ ok: true, status: "Playing from Welcome" });
    expect(appPlayer.get()).toEqual({ canvasId: "qa-a1", makeId: MAKE, startFrameId: ids[0] });
    I["app.play"]({ frameId: ids[2] }, ctx);
    expect(appPlayer.get()?.startFrameId).toBe(ids[2]);

    expect(await I["app.exportFlow"]({ format: "pdf" }, { ...ctx, exportFlow: async (f, s) => `Flow sheet saved (${f} ${s}x)` })).toEqual({ ok: true, status: "Flow sheet saved (pdf 1x)" });
    expect(await I["app.exportFlow"]({}, { ...ctx, exportFlow: async () => { throw new Error("Chromium is busy."); } })).toEqual({ ok: false, reason: "Chromium is busy." });
    expect(await I["app.exportFlow"]({}, ctx)).toMatchObject({ ok: false });
  });
});

describe("readFlow, Panel broken links, flowColumns, and FlowPlayer history", () => {
  it("reads make flow, reports broken links, clears unlocked broken links, and groups flowColumns", () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const { doc, ids, button } = makeFlow();
    createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 2000, name: "Elsewhere", background: "#ffffff" }, LOCAL);
    expect(readFlow(doc, MAKE).screens.map((s) => s.name)).toEqual(["Welcome", "Sign up", "Done"]);
    const unlocked = addShape(doc, { frameId: ids[0]!, width: 100, height: 60, shape: "rect", name: "Back" }, LOCAL);
    setLink(doc, unlocked, ids[1]!, LOCAL); setLocked(doc, [button], true, LOCAL); remove(doc, [ids[1]!], LOCAL);
    expect(readFlow(doc, MAKE).broken.map((b) => b.nodeId)).toEqual([button, unlocked]);
    render(<Panel canvasId="c" doc={doc} frame={getFrame(doc, ids[0]!)!} selectedNodeIds={[ids[0]!]} />);
    fireEvent.click(screen.getByTestId("app-broken-clear"));
    expect(readFlow(doc, MAKE).broken.map((b) => b.nodeId)).toEqual([button]);
    expect(screen.getByTestId("app-status").textContent).toBe("Cleared 1 broken link. Unlock “Button” on “Welcome” to clear the remaining link.");

    const s = (id: string, name: string) => ({ id, name }) as FrameNode;
    expect(flowColumns([s("a", "Welcome"), s("b", "Welcome · empty"), s("c", "Sign up"), s("d", "Welcome · error"), s("e", "Sign up · loading")]).map((c) => c.map((f) => f.id))).toEqual([["a", "b", "d"], ["c", "e"]]);
    expect(flowColumns([s("a", "Ghost · empty"), s("b", "Done")]).map((c) => c.map((f) => f.id))).toEqual([["a"], ["b"]]);
  });

  it("keeps FlowPlayer Back history accurate when current, intermediate, or start screens are deleted", () => {
    const viewOf = (doc: Y.Doc, startId: string) => {
      const frames = listFrames(doc), kids = new Map<string, readonly NativeNode[]>(frames.map((f) => [f.id, frameChildren(doc, f.id) as NativeNode[]]));
      return <FlowPlayer view={{ canvasId: "qa-w3", makeId: MAKE, startFrameId: startId }} frames={frames} childrenOf={kids} />;
    };
    const title = () => screen.getByTestId("app-player").querySelector("[aria-live] .font-medium")?.textContent;

    const f1 = makeFlow(["A", "B", "C"], true), r1 = render(viewOf(f1.doc, f1.ids[0]!));
    for (const b of f1.buttons) fireEvent.click(screen.getByTestId(`app-player-hotspot-${b}`));
    expect(title()).toBe("B");
    remove(f1.doc, [f1.ids[2]!], LOCAL); r1.rerender(viewOf(f1.doc, f1.ids[0]!));
    expect(title()).toBe("B");
    fireEvent.click(screen.getByTestId("app-player-back"));
    expect([title(), (screen.getByTestId("app-player-back") as HTMLButtonElement).disabled]).toEqual(["A", true]);
    cleanup();

    const f2 = makeFlow(["A", "B", "C"], true), r2 = render(viewOf(f2.doc, f2.ids[0]!));
    remove(f2.doc, [f2.ids[0]!], LOCAL); r2.rerender(viewOf(f2.doc, f2.ids[0]!));
    expect(title()).toBe("B");
    fireEvent.click(screen.getByTestId(`app-player-hotspot-${f2.buttons[1]}`));
    expect(title()).toBe("C");
    fireEvent.click(screen.getByTestId("app-player-back"));
    expect(title()).toBe("B");
  });
});
