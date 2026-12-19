import { expect, it } from "vitest";
import { ensurePersonalOwner, mintSyncGrant, checkSyncGrant, openIdentityStore, Store } from "../src";

it("lists canvases newest first and soft-deletes one, revoking its sync grants", () => {
  const identity = openIdentityStore(":memory:");
  try {
    const scope = ensurePersonalOwner(identity);
    const store = new Store(scope, identity.db);
    store.registerCanvas("old", "Old");
    identity.db.prepare("UPDATE canvases SET created_at='2026-01-01T00:00:00.000Z' WHERE id='old'").run();
    store.registerCanvas("new", "New");
    expect(store.listCanvasSummaries().map(c => [c.id, c.title, c.makes])).toEqual([["new", "New", 0], ["old", "Old", 0]]);
    const grant = mintSyncGrant(identity, { ...scope, sessionId: null, canvasId: "old", purpose: "browser", jobId: null }, "open")!;
    expect(checkSyncGrant(identity, grant.token, "open")).not.toBeNull();
    expect(store.deleteCanvas("old")).toBe(true);
    expect(store.deleteCanvas("old")).toBe(false);
    expect(store.deleteCanvas("missing")).toBe(false);
    expect(store.listCanvases()).toEqual([{ id: "new", title: "New" }]);
    expect(store.listCanvasSummaries().map(c => c.id)).toEqual(["new"]);
    expect(checkSyncGrant(identity, grant.token, "open", false)).toBeNull();
    expect(() => store.assertCanvasReference("old")).toThrow();
  } finally { identity.db.close(); }
});
