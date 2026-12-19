import { describe, expect, it, vi } from "vitest";
import { RequestScopeError } from "@/lib/auth/errors";

const denied = vi.hoisted(() => ({ status: 403 as 401 | 403 }));
vi.mock("@/lib/auth/context", async (orig) => ({ ...(await orig<typeof import("@/lib/auth/context")>()), requestStoreScope: () => { throw new RequestScopeError(denied.status); } }));

const origin = "http://127.0.0.1:5999", makeId = `m_${"c".repeat(32)}`, params = { params: Promise.resolve({ makeId }) } as never;
const headers = { host: "127.0.0.1:5999", "sec-fetch-site": "same-origin", "content-type": "application/json" };
const get = (p: string) => new Request(origin + p, { headers }) as never;
const post = (p: string, body: unknown) => new Request(origin + p, { method: "POST", headers, body: JSON.stringify(body) }) as never;

const cases: [string, () => Promise<Response>][] = [
  ["guarded: GET /api/items", async () => (await import("@/app/api/items/route")).GET(get("/api/items"))],
  ["clipRoute: GET /api/makes/[makeId]/clip", async () => (await import("@/app/api/makes/[makeId]/clip/route")).GET(get(`/api/makes/${makeId}/clip`), params)],
  ["siteRoute: GET /api/makes/[makeId]/site", async () => (await import("@/app/api/makes/[makeId]/site/route")).GET(get(`/api/makes/${makeId}/site`), params)],
  ["errorResponse: POST /api/generate/estimate", async () => (await import("@/app/api/generate/estimate/route")).POST(post("/api/generate/estimate", { mode: "generate", prompt: "p", sources: [] }))],
  ["chat: POST /api/agent/chat", async () => (await import("@/app/api/agent/chat/route")).POST(post("/api/agent/chat", { scope: { type: "library" }, message: "hi", context: { surface: "library" } }))],
];
describe.each([[403, "forbidden"], [401, "authentication required"]] as const)("denied request scope (%i)", (status, error) => {
  it.each(cases)("%s", async (_name, call) => {
    denied.status = status;
    const res = await call();
    expect([res.status, await res.json()]).toEqual([status, { error }]);
  });
});
