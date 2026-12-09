// @vitest-environment node
import { expect, it, vi } from "vitest";

vi.mock("@/lib/auth/route-boundary", () => ({
  scopedRoute: () => async () => new Response("request denied", { status: 403 }),
  scopedOptions: vi.fn(),
}));

it("2a-fix-N2: a non-JSON scoped refusal keeps its status and a null opIndex", async () => {
  const { POST } = await import("@/app/api/makes/[makeId]/site/change/route");
  const res = await POST(new Request("http://127.0.0.1:5660/x", { method: "POST" }), { params: Promise.resolve({ makeId: "unused" }) });
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ error: "request failed", opIndex: null });
});
