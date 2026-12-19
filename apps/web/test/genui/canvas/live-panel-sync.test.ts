// @vitest-environment node
import { startTestSync, fixtureGrant } from "../../../../sync/test/fixture";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, createFrame, createUndoManager, getFrame, getLivePanel, listLivePanels, LOCAL, ops, pinLivePanel, remove } from "@stash/doc";
import type * as Y from "yjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { actOnLivePanel } from "@/genui/canvas/intents";
import { livePanelProgram, livePanelTitle } from "@/genui/canvas/program";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.unstubAllGlobals(); });

async function until(cond: () => boolean, what: string, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 20)); }
}
async function peer(port: number, canvasId: string) {
  const doc = createCanvasDoc(), p = new HocuspocusProvider({ url: `ws://127.0.0.1:${port}`, name: canvasDocName("personal", canvasId), token: fixtureGrant(canvasId).token, document: doc });
  cleanups.push(() => p.destroy());
  await until(() => p.isSynced, "initial sync");
  return { doc, p };
}
const flushed = (...ps: HocuspocusProvider[]) => until(() => ps.every((p) => p.isSynced && !p.hasUnsyncedChanges), "server ack");
const panelJson = (d: Y.Doc) => JSON.stringify(listLivePanels(d));
const SOURCE = 'root = Palette("Tidewater", ["#0B3D4F", "#F2E8D5", "#C2563A"])';

describe("live panel through apps/sync (two peers)", () => {
  it("pin, move, state change, undo and restart converge; rehydrate makes zero calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-2a-gate-")), dbPath = join(dir, "canvas.db");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const server = await startTestSync({ dbPath });
    cleanups.push(() => server.stop());
    const [a, b] = [await peer(server.port, "gate2a"), await peer(server.port, "gate2a")], undoA = createUndoManager(a.doc, LOCAL);

    const frameId = createFrame(a.doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    undoA.stopCapturing();
    const id = pinLivePanel(a.doc, { libraryId: "chat", version: 1, source: SOURCE, targetIds: [frameId], x: 900, y: 0, name: "Tidewater" }, LOCAL);
    undoA.stopCapturing();
    await until(() => !!getLivePanel(b.doc, id), "pin on peer B");
    expect(getLivePanel(b.doc, id)).toMatchObject({ source: SOURCE, targetIds: [frameId], state: {} });

    ops.moveNodes(b.doc, [id], 40, -20, LOCAL);
    await until(() => getLivePanel(a.doc, id)?.left === 940 && getLivePanel(a.doc, id)?.top === -20, "move on peer A");

    const swatches = ["#0B3D4F", "#F2E8D5", "#C2563A"];
    expect(actOnLivePanel(a.doc, id, { kind: "apply_palette", swatches })).toBe("applied");
    await until(() => Array.isArray(getLivePanel(b.doc, id)?.state.applied), "state on peer B");
    expect(getLivePanel(b.doc, id)!.state).toEqual({ applied: ["#0b3d4f", "#f2e8d5", "#c2563a"], appliedTo: frameId });
    expect(getFrame(b.doc, frameId)!.background).toBe("#0b3d4f");
    expect(actOnLivePanel(b.doc, id, { kind: "apply_palette", swatches })).toBe("already");
    await flushed(a.p, b.p);

    undoA.undo();
    await until(() => JSON.stringify(getLivePanel(b.doc, id)?.state) === "{}", "undo on peer B");
    expect(getFrame(b.doc, frameId)!.background).toBe("#ffffff");
    expect(actOnLivePanel(b.doc, id, { kind: "apply_palette", swatches })).toBe("applied");
    await until(() => getLivePanel(a.doc, id)?.state.appliedTo === frameId, "second click on peer A");
    await flushed(a.p, b.p);
    const final = panelJson(a.doc);
    expect(panelJson(b.doc)).toBe(final);

    a.p.destroy(); b.p.destroy(); await server.stop();
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetchSpy);
    const second = await startTestSync({ dbPath });
    cleanups.push(() => second.stop());
    const c = await peer(second.port, "gate2a");
    await until(() => !!getLivePanel(c.doc, id), "rehydrated panel");
    expect(panelJson(c.doc)).toBe(final);
    const node = getLivePanel(c.doc, id)!;
    expect([livePanelProgram(node), livePanelTitle(node)]).toEqual(['root = Palette("Tidewater", ["#0B3D4F","#F2E8D5","#C2563A"])', "Tidewater"]);
    expect(fetchSpy).not.toHaveBeenCalled();
    remove(c.doc, [frameId], LOCAL);
    expect(actOnLivePanel(c.doc, id, { kind: "apply_palette", swatches: ["#111111"] })).toBe("no-target");
  }, 70000);
});
