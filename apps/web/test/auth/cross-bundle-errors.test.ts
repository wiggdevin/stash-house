// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { STORE_ACCESS_ERROR_BRAND } from "@stash/data";
import { REQUEST_SCOPE_ERROR_BRAND } from "../../src/lib/auth/errors";

const notFoundSentinel = new Error("NEXT_NOT_FOUND");
const mockNotFound = vi.fn(() => { throw notFoundSentinel; }), mockAssertCanvas = vi.fn();
vi.mock("next/navigation", () => ({ notFound: () => mockNotFound(), forbidden: vi.fn(), unauthorized: vi.fn() }));
vi.mock("@stash/data", async (orig) => ({ ...(await orig<typeof import("@stash/data")>()), getIdentityStore: () => ({ db: {} }), requireCanvasPhase: () => {}, getStore: () => ({ assertCanvasReference: (id: string) => mockAssertCanvas(id) }) }));
vi.mock("@/lib/auth/page-context", () => ({ pageStoreScope: async () => ({ workspaceId: "ws_test", userId: "u_test", role: "owner" }), pageAgentCapabilities: async () => ({ agent: true, generation: false, authorityKey: null, openActorKey: "k" }) }));

import { scopedRoute } from "../../src/lib/auth/route-boundary";
import { guarded } from "../../src/library/server/http";
import { errorResponse } from "../../src/agent-server/errors";
import CanvasPage from "../../src/app/canvas/[canvasId]/page";

const makeErr = (name: string, status: number, msg: string, brand?: symbol) => Object.assign(new Error(msg), { name, status, ...(brand ? { [brand]: true } : {}) });
const grantReq = () => new Request("http://127.0.0.1:5988/api/canvases/missing/sync-grant", { method: "POST" });

describe("cross-bundle StoreAccessError and RequestScopeError handling", () => {
  it("scopedRoute handles branded duplicates with canonical messages and rethrows unbranded collisions", async () => {
    for (const [err, status, text] of [
      [makeErr("StoreAccessError", 404, "secret internal detail", STORE_ACCESS_ERROR_BRAND), 404, "not found"],
      [makeErr("RequestScopeError", 403, "secret auth detail", REQUEST_SCOPE_ERROR_BRAND), 403, "forbidden"],
    ] as const) {
      const res = await scopedRoute("/api/canvases/[canvasId]/sync-grant", "POST", async () => { throw err; })(grantReq());
      expect([res.status, await res.json()]).toEqual([status, { error: text }]);
    }
    for (const err of [makeErr("StoreAccessError", 404, "internal fixture detail"), makeErr("RequestScopeError", 403, "internal scope detail")]) {
      await expect(scopedRoute("/api/canvases/[canvasId]/sync-grant", "POST", async () => { throw err; })(grantReq())).rejects.toBe(err);
    }
  });
  it("guarded() and errorResponse() handle branded duplicates and hide unbranded error messages", async () => {
    const branded = makeErr("StoreAccessError", 404, "secret internal detail", STORE_ACCESS_ERROR_BRAND);
    const unbranded = makeErr("StoreAccessError", 404, "internal fixture detail");
    const r1 = await guarded(async () => { throw branded; })(), r2 = errorResponse(branded);
    expect([r1.status, await r1.json(), r2.status, await r2.json()]).toEqual([404, { error: "not found" }, 404, { error: "not found" }]);
    const r3 = await guarded(async () => { throw unbranded; })(), r4 = errorResponse(unbranded);
    expect([r3.status, await r3.json(), r4.status, await r4.json()]).toEqual([500, { error: "internal error" }, 500, { error: "internal error", code: "internal" }]);
  });
  it("CanvasPage calls notFound() for branded duplicates and rethrows unbranded collisions", async () => {
    const params = { params: Promise.resolve({ canvasId: "unregistered-canvas-xyz" }) };
    mockNotFound.mockClear();
    mockAssertCanvas.mockImplementationOnce(() => { throw makeErr("StoreAccessError", 404, "secret internal detail", STORE_ACCESS_ERROR_BRAND); });
    await expect(CanvasPage(params)).rejects.toBe(notFoundSentinel);
    expect(mockNotFound).toHaveBeenCalledTimes(1);
    mockNotFound.mockClear();
    const unbranded = makeErr("StoreAccessError", 404, "internal fixture detail");
    mockAssertCanvas.mockImplementationOnce(() => { throw unbranded; });
    await expect(CanvasPage(params)).rejects.toBe(unbranded);
    expect(mockNotFound).not.toHaveBeenCalled();
  });
});
