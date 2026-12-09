/**
 * A denied request scope answers with its own status on every route wrapper, never 500 (slice 2 verify finding V2).
 * One route per wrapper: guarded, clipRoute, siteRoute, a direct errorResponse route, and the unguarded chat route.
 */
import { describe, expect, it, vi } from "vitest";
import { RequestScopeError } from "@/lib/auth/errors";

const denied = vi.hoisted(() => ({ status: 403 as 401 | 403 }));
vi.mock("@/lib/auth/context", async orig => {
  const real = await orig<typeof import("@/lib/auth/context")>();
  return { ...real, requestStoreScope: () => { throw new RequestScopeError(denied.status); } };
});

const origin = "http://127.0.0.1:5999";
const headers = { host: "127.0.0.1:5999", "sec-fetch-site": "same-origin", "content-type": "application/json" };
const makeId = `m_${"c".repeat(32)}`;
const params = { params: Promise.resolve({ makeId }) } as never;
const post = (path: string, body: unknown) => new Request(origin + path, { method: "POST", headers, body: JSON.stringify(body) });

const cases: [string, () => Promise<Response>][] = [
  ["guarded: GET /api/items", async () => (await import("@/app/api/items/route")).GET(new Request(`${origin}/api/items`, { headers }) as never)],
  ["clipRoute: GET /api/makes/[makeId]/clip", async () => (await import("@/app/api/makes/[makeId]/clip/route")).GET(new Request(`${origin}/api/makes/${makeId}/clip`, { headers }), params)],
  ["siteRoute: GET /api/makes/[makeId]/site", async () => (await import("@/app/api/makes/[makeId]/site/route")).GET(new Request(`${origin}/api/makes/${makeId}/site`, { headers }), params)],
  ["errorResponse: POST /api/generate/estimate", async () => (await import("@/app/api/generate/estimate/route")).POST(post("/api/generate/estimate", { mode: "generate", prompt: "p", sources: [] }) as never)],
  ["chat: POST /api/agent/chat", async () => (await import("@/app/api/agent/chat/route")).POST(post("/api/agent/chat", { scope: { type: "library" }, message: "hi", context: { surface: "library" } }))],
];

describe.each([[403, "forbidden"], [401, "authentication required"]] as const)("denied request scope (%i)", (status, error) => {
  it.each(cases)("%s", async (_name, call) => {
    denied.status = status;
    const res = await call();
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error });
  });
});
