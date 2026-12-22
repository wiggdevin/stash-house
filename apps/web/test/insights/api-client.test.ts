// @vitest-environment node
// Review of feat/vu-insights at 949c02d, item 18: the client functions (the screens are the UI builder's).
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, ApiPendingError } from "@/library/api-client";

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })));
afterEach(() => vi.unstubAllGlobals());

describe("18: api-client", () => {
  it("an image query still being analysed (202) is a pending error with its retry delay, never a page", async () => {
    reply(202, { status: "pending", code: "pending", error: "The image is still being analysed; try again shortly." }, { "retry-after": "1" });
    const err = await api.items({ imageQueryId: "iq_1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiPendingError);
    expect([(err as ApiPendingError).status, (err as ApiPendingError).retryAfterMs, (err as ApiPendingError).code]).toEqual([202, 1000, "pending"]);
  });
  it("passes nearColor and imageQueryId through to the listing", async () => {
    reply(200, { items: [], pageInfo: { nextCursor: null, total: 0 } });
    await api.items({ nearColor: "c0392b" }, "r1.0123456789abcdef.30");
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toMatch(/nearColor=c0392b.*cursor=r1\.0123456789abcdef\.30/);
  });
  it("a board delete keeps its undoId, sends the preview digest, and its refusals keep code and impact", async () => {
    const digest = "a".repeat(64);
    reply(200, { preview: true, impact: { boardIds: ["b1"], removedSaves: 2, digest } });
    expect(await api.previewDeleteBoard("b1")).toEqual({ boardIds: ["b1"], removedSaves: 2, digest });
    reply(200, { deleted: "b1", boardIds: ["b1"], removedSaves: 2, undoId: "bd_" + "0".repeat(32) });
    expect((await api.deleteBoard("b1", digest)).undoId).toBe("bd_" + "0".repeat(32));
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain(`digest=${digest}`);
    reply(409, { error: "These boards changed since the preview.", code: "changed", impact: { boardIds: ["b1"], removedSaves: 3, digest } });
    const err = await api.deleteBoard("b1", digest).catch((e: unknown) => e) as ApiError;
    expect([err.status, err.code, (err.body as { impact: { removedSaves: number } }).impact.removedSaves]).toEqual([409, "changed", 3]);
  });
});
