// @vitest-environment node
// Regression tests for U4 (review 6): brand-only cross-bundle StoreAccessError/RequestScopeError matching
// and canonical status messages (unbranded name collisions must return 500 without leaking their message).
import { describe, expect, it, vi } from "vitest";
import { STORE_ACCESS_ERROR_BRAND } from "@stash/data";
import { REQUEST_SCOPE_ERROR_BRAND } from "../../src/lib/auth/errors";

const notFoundSentinel = new Error("NEXT_NOT_FOUND");
const mockNotFound = vi.fn(() => {
  throw notFoundSentinel;
});

vi.mock("next/navigation", () => ({
  notFound: () => mockNotFound(),
  forbidden: vi.fn(),
  unauthorized: vi.fn(),
}));

const mockAssertCanvasReference = vi.fn();
vi.mock("@stash/data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stash/data")>();
  return {
    ...actual,
    getIdentityStore: () => ({ db: {} }),
    requireCanvasPhase: () => {},
    getStore: () => ({
      assertCanvasReference: (id: string) => mockAssertCanvasReference(id),
    }),
  };
});

vi.mock("@/lib/auth/page-context", () => ({
  pageStoreScope: async () => ({ workspaceId: "ws_test", userId: "u_test", role: "owner" }),
  pageAgentCapabilities: async () => ({ agent: true, generation: false, authorityKey: null, openActorKey: "k" }),
}));

import { scopedRoute } from "../../src/lib/auth/route-boundary";
import { guarded } from "../../src/library/server/http";
import { errorResponse } from "../../src/agent-server/errors";
import CanvasPage from "../../src/app/canvas/[canvasId]/page";

/** Simulates a second bundled copy of StoreAccessError from another Turbopack chunk (same shared Symbol brand). */
class BrandedDuplicateStoreAccessError extends Error {
  readonly [STORE_ACCESS_ERROR_BRAND] = true;
  override readonly name = "StoreAccessError";
  constructor(readonly status: 403 | 404, msg = "secret internal detail") {
    super(msg);
  }
}

/** Simulates a second bundled copy of RequestScopeError from another Turbopack chunk (same shared Symbol brand). */
class BrandedDuplicateRequestScopeError extends Error {
  readonly [REQUEST_SCOPE_ERROR_BRAND] = true;
  override readonly name = "RequestScopeError";
  constructor(readonly status: 401 | 403, msg = "secret auth detail") {
    super(msg);
  }
}

/** Unbranded error colliding only on name + status must NOT be treated as StoreAccessError or leak its message. */
class UnbrandedStoreAccessError extends Error {
  override readonly name = "StoreAccessError";
  constructor(readonly status: 403 | 404, msg = "internal fixture detail") {
    super(msg);
  }
}

/** Unbranded error colliding only on name + status must NOT be treated as RequestScopeError or leak its message. */
class UnbrandedRequestScopeError extends Error {
  override readonly name = "RequestScopeError";
  constructor(readonly status: 401 | 403, msg = "internal scope detail") {
    super(msg);
  }
}

describe("cross-bundle StoreAccessError and RequestScopeError handling (U4)", () => {
  it("scopedRoute handles branded duplicates with canonical messages and rethrows unbranded name collisions", async () => {
    const handler404 = scopedRoute("/api/canvases/[canvasId]/sync-grant", "POST", async () => {
      throw new BrandedDuplicateStoreAccessError(404, "secret internal detail");
    });
    const res404 = await handler404(new Request("http://127.0.0.1:5988/api/canvases/missing/sync-grant", { method: "POST" }));
    expect(res404.status).toBe(404);
    expect(await res404.json()).toEqual({ error: "not found" });

    const handler403 = scopedRoute("/api/canvases/[canvasId]/sync-grant", "POST", async () => {
      throw new BrandedDuplicateRequestScopeError(403, "secret auth detail");
    });
    const res403 = await handler403(new Request("http://127.0.0.1:5988/api/canvases/missing/sync-grant", { method: "POST" }));
    expect(res403.status).toBe(403);
    expect(await res403.json()).toEqual({ error: "forbidden" });

    // Unbranded name collision must NOT match
    const unbranded = new UnbrandedStoreAccessError(404, "internal fixture detail");
    const handlerUnbranded = scopedRoute("/api/canvases/[canvasId]/sync-grant", "POST", async () => {
      throw unbranded;
    });
    await expect(
      handlerUnbranded(new Request("http://127.0.0.1:5988/api/canvases/missing/sync-grant", { method: "POST" })),
    ).rejects.toBe(unbranded);

    const unbrandedScope = new UnbrandedRequestScopeError(403, "internal scope detail");
    const handlerUnbrandedScope = scopedRoute("/api/canvases/[canvasId]/sync-grant", "POST", async () => {
      throw unbrandedScope;
    });
    await expect(
      handlerUnbrandedScope(new Request("http://127.0.0.1:5988/api/canvases/missing/sync-grant", { method: "POST" })),
    ).rejects.toBe(unbrandedScope);
  });

  it("guarded() and agent errorResponse() return canonical 404 for branded duplicates and 500 without message for unbranded collisions", async () => {
    const gBranded = guarded(async () => {
      throw new BrandedDuplicateStoreAccessError(404, "secret internal detail");
    });
    const r1 = await gBranded();
    expect(r1.status).toBe(404);
    expect(await r1.json()).toEqual({ error: "not found" });

    const r2 = errorResponse(new BrandedDuplicateStoreAccessError(404, "secret internal detail"));
    expect(r2.status).toBe(404);
    expect(await r2.json()).toEqual({ error: "not found" });

    // Unbranded name collision -> 500 without its message
    const gUnbranded = guarded(async () => {
      throw new UnbrandedStoreAccessError(404, "internal fixture detail");
    });
    const r3 = await gUnbranded();
    expect(r3.status).toBe(500);
    const body3 = await r3.json();
    expect(body3).toEqual({ error: "internal error" });
    expect(JSON.stringify(body3)).not.toContain("internal fixture detail");

    const r4 = errorResponse(new UnbrandedStoreAccessError(404, "internal fixture detail"));
    expect(r4.status).toBe(500);
    const body4 = await r4.json();
    expect(body4).toEqual({ error: "internal error", code: "internal" });
    expect(JSON.stringify(body4)).not.toContain("internal fixture detail");
  });

  it("CanvasPage calls notFound() for a branded duplicate and rethrows an unbranded name collision", async () => {
    mockNotFound.mockClear();
    mockAssertCanvasReference.mockImplementationOnce(() => {
      throw new BrandedDuplicateStoreAccessError(404, "secret internal detail");
    });
    await expect(CanvasPage({ params: Promise.resolve({ canvasId: "unregistered-canvas-xyz" }) })).rejects.toBe(notFoundSentinel);
    expect(mockNotFound).toHaveBeenCalledTimes(1);

    mockNotFound.mockClear();
    const unbranded = new UnbrandedStoreAccessError(404, "internal fixture detail");
    mockAssertCanvasReference.mockImplementationOnce(() => {
      throw unbranded;
    });
    await expect(CanvasPage({ params: Promise.resolve({ canvasId: "unregistered-canvas-xyz" }) })).rejects.toBe(unbranded);
    expect(mockNotFound).not.toHaveBeenCalled();
  });
});
