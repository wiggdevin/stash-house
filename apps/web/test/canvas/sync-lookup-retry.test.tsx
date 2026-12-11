import { act, renderHook, waitFor } from "@testing-library/react";
import { createCanvasDoc, createSection, ops } from "@stash/doc";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { startSyncServer } from "../../../sync/src/server";
import { loadDocState } from "../../../sync/src/store";
import { fixtureGrant } from "../../../sync/test/fixture";

const NativeWS = createRequire(join(fileURLToPath(import.meta.url), "../../../../sync/package.json"))("ws") as typeof WebSocket;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
});

it("keeps cached edits through a lookup outage and saves them after retry", async () => {
  const canvasId = "lookup-retry";
  const grant = fixtureGrant(canvasId);
  let available = false;
  const resolveItem = vi.fn((id: string) => {
    if (!available) throw new Error("library offline");
    return { id, kind: "image" as const };
  });
  const server = await startSyncServer({ dbPath: process.env.STASH_CANVAS_DB!, port: 5821, resolveItem });
  try {
    vi.stubGlobal("WebSocket", NativeWS);
    const grants = vi.fn(async () => Response.json({ documentName: grant.name, token: fixtureGrant(canvasId).token }));
    vi.stubGlobal("fetch", grants);
    vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL", "ws://127.0.0.1:5821");
    vi.resetModules();
    const { loadOfflineState, saveOfflineState, useCanvasDoc } = await import("@/canvas/useCanvasDoc");
    const offline = createCanvasDoc();
    const card = ops.placeItem(offline, { itemId: "u_lookup", itemKind: "image", x: 0, y: 0 }, "local-user");
    const section = createSection(offline, { left: 400, top: 0, name: "Offline" }, "local-user");
    saveOfflineState(grant.name, offline);
    offline.destroy();

    const hook = renderHook(() => useCanvasDoc(canvasId, undefined, { workspaceId: "personal", userId: "A", mode: "open" }));
    try {
      const replica = hook.result.current.doc;
      expect(replica?.getMap("artboards").has(card)).toBe(true);
      await waitFor(() => {
        expect(resolveItem).toHaveBeenCalledWith("u_lookup", expect.anything());
        expect(hook.result.current.status === "disconnected" || hook.result.current.refusal !== null).toBe(true);
      });
      expect(hook.result.current.refusal).toBeNull();
      expect(hook.result.current.doc).toBe(replica);
      const cached = new Y.Doc();
      try {
        Y.applyUpdate(cached, loadOfflineState(grant.name)!);
        expect(cached.getMap("artboards").has(card)).toBe(true);
        expect(cached.getMap("sections").has(section)).toBe(true);
      } finally { cached.destroy(); }
      expect(server.hocuspocus.documents.get(grant.name)?.getMap("artboards").has(card)).not.toBe(true);

      // While the outage lasts the tab backs off (0.5 s, 1 s, 2 s, 4 s…): about four connects in 6.5 s. The
      // provider's own fixed one-second reconnect would make about seven (review S1 WARN 1).
      await new Promise((done) => setTimeout(done, 6500));
      expect(grants.mock.calls.length).toBeLessThanOrEqual(5);
      expect(hook.result.current.refusal).toBeNull();
      expect(hook.result.current.doc).toBe(replica);

      available = true;
      await waitFor(() => {
        const stored = new Y.Doc();
        try {
          Y.applyUpdate(stored, loadDocState(server.db, grant.name)!);
          expect(stored.getMap("artboards").has(card)).toBe(true);
          expect(stored.getMap("sections").has(section)).toBe(true);
        } finally { stored.destroy(); }
      }, { timeout: 12_000 });
      expect(hook.result.current.doc).toBe(replica);
      expect(hook.result.current.refusal).toBeNull();
    } finally { act(() => hook.unmount()); }
  } finally { await server.stop(); }
}, 40_000);
