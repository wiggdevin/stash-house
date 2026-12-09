import { startTestSync,fixtureGrant } from "../../../../sync/test/fixture";
// @vitest-environment node
/**
 * Slice 2A first gate: two peers through a real apps/sync server (port 0, temp SQLite file). Pin, move, state change
 * (a palette click), undo and a server restart converge, and rehydrating the panel after the restart makes zero
 * requests and zero tool calls (the panel renders from the node alone).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, createUndoManager, getFrame, getLivePanel, listLivePanels, LOCAL, ops, pinLivePanel, remove } from "@stash/doc";
import { createFrame } from "@stash/doc";
import type * as Y from "yjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startSyncServer, type SyncServerHandle } from "../../../../sync/src/server";
import { actOnLivePanel } from "@/genui/canvas/intents";
import { livePanelProgram, livePanelTitle } from "@/genui/canvas/program";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllGlobals();
});

async function until(cond: () => boolean, what: string, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function start(dbPath: string): Promise<SyncServerHandle> {
  const s = await startTestSync({dbPath});
  cleanups.push(() => s.stop());
  return s;
}

async function peer(port: number, canvasId: string): Promise<{ doc: Y.Doc; p: HocuspocusProvider }> {
  const doc = createCanvasDoc();
  const p = new HocuspocusProvider({ url: `ws://127.0.0.1:${port}`, name: canvasDocName("personal",canvasId),token:fixtureGrant(canvasId).token, document: doc });
  cleanups.push(() => p.destroy());
  await until(() => p.isSynced, "initial sync");
  return { doc, p };
}
const flushed = (...ps: HocuspocusProvider[]) => until(() => ps.every((p) => p.isSynced && !p.hasUnsyncedChanges), "server ack");
const panelJson = (d: Y.Doc) => JSON.stringify(listLivePanels(d));
const SOURCE = 'root = Palette("Tidewater", ["#0B3D4F", "#F2E8D5", "#C2563A"])';

describe("live panel through apps/sync (two peers)", () => {
  it("pin, move, state change, undo and restart converge; rehydrate makes zero calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-2a-gate-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "canvas.db");
    const server = await start(dbPath);
    const a = await peer(server.port, "gate2a");
    const b = await peer(server.port, "gate2a");
    const undoA = createUndoManager(a.doc, LOCAL);

    // A makes a frame and pins a panel bound to it.
    const frameId = createFrame(a.doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    undoA.stopCapturing();
    const id = pinLivePanel(a.doc, { libraryId: "chat", version: 1, source: SOURCE, targetIds: [frameId], x: 900, y: 0, name: "Tidewater" }, LOCAL);
    undoA.stopCapturing();
    await until(() => !!getLivePanel(b.doc, id), "pin on peer B");
    expect(getLivePanel(b.doc, id)).toMatchObject({ source: SOURCE, targetIds: [frameId], state: {} });

    // B moves it; A sees the move.
    ops.moveNodes(b.doc, [id], 40, -20, LOCAL);
    await until(() => getLivePanel(a.doc, id)?.left === 940 && getLivePanel(a.doc, id)?.top === -20, "move on peer A");

    // A clicks Apply in the panel: the palette lands on the target frame and the panel state says so, on both peers.
    expect(actOnLivePanel(a.doc, id, { kind: "apply_palette", swatches: ["#0B3D4F", "#F2E8D5", "#C2563A"] })).toBe("applied");
    await until(() => Array.isArray(getLivePanel(b.doc, id)?.state.applied), "state on peer B");
    expect(getLivePanel(b.doc, id)!.state).toEqual({ applied: ["#0b3d4f", "#f2e8d5", "#c2563a"], appliedTo: frameId });
    expect(getFrame(b.doc, frameId)!.background).toBe("#0b3d4f");
    // A second click (from B) writes nothing more.
    const before = panelJson(b.doc);
    expect(actOnLivePanel(b.doc, id, { kind: "apply_palette", swatches: ["#0B3D4F", "#F2E8D5", "#C2563A"] })).toBe("already");
    expect(panelJson(b.doc)).toBe(before);
    await flushed(a.p, b.p);

    // A undoes the click: palette and state go back together, on both peers.
    undoA.undo();
    await until(() => JSON.stringify(getLivePanel(b.doc, id)?.state) === "{}", "undo on peer B");
    // The frame goes back to the fill it was made with (a new frame has one, verify R2).
    expect(getFrame(b.doc, frameId)!.background).toBe("#ffffff");
    await until(() => panelJson(a.doc) === panelJson(b.doc), "identical panels");
    // Click again so the stored doc has a state to rehydrate.
    expect(actOnLivePanel(b.doc, id, { kind: "apply_palette", swatches: ["#0B3D4F", "#F2E8D5", "#C2563A"] })).toBe("applied");
    await until(() => getLivePanel(a.doc, id)?.state.appliedTo === frameId, "second click on peer A");
    await flushed(a.p, b.p);
    const final = panelJson(a.doc);
    expect(panelJson(b.doc)).toBe(final);

    // Restart the server; a fresh peer rehydrates the same panel, and rendering it asks nothing of anyone.
    a.p.destroy();
    b.p.destroy();
    await server.stop();
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetchSpy);
    const second = await start(dbPath);
    const c = await peer(second.port, "gate2a");
    await until(() => !!getLivePanel(c.doc, id), "rehydrated panel");
    expect(panelJson(c.doc)).toBe(final);
    const node = getLivePanel(c.doc, id)!;
    expect(livePanelProgram(node)).toBe('root = Palette("Tidewater", ["#0B3D4F","#F2E8D5","#C2563A"])');
    expect(livePanelTitle(node)).toBe("Tidewater");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Deleting the target makes a click do nothing (no throw, no write).
    remove(c.doc, [frameId], LOCAL);
    const after = panelJson(c.doc);
    expect(actOnLivePanel(c.doc, id, { kind: "apply_palette", swatches: ["#111111"] })).toBe("no-target");
    expect(panelJson(c.doc)).toBe(after);
  }, 70000); // Two isolated-port leases; each state wait retains its own 5s deadline.
});
