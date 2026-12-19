// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as mcp, GET as mcpGet, DELETE as mcpDelete } from "../../../src/app/api/agent/connect/mcp/route";
import { POST as worker } from "../../../src/app/api/agent/connect/companion/route";
import { resetBrokerForTests, ConnectError } from "../../../src/agent-server/connect/broker";
import { beginReviewMcp, claimPreview, storePreview, findReviewGrant, reviewStatsForTests, simulateRestartForTests } from "../../../src/agent-server/connect/review-grants";
import { reviewOwner } from "../../../src/agent-server/connect/review-owner";
import { reviewAction, REVIEW_TTL_MS } from "../../../src/contracts/frame-review";
import { connectSdkClient, deferred, hexId, makeConnectApi, UNTRUSTED_PREFIX } from "./_harness";

const frame = vi.hoisted(() => ({ renderReviewFrame: vi.fn(), assertReviewCurrent: vi.fn() }));
vi.mock("@/agent-server/connect/review-frame", () => frame);
const gate = vi.hoisted(() => ({ hold: null as Promise<void> | null, entered: null as (() => void) | null }));
const remote = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => Response.json({ jsonrpc: "2.0", id: 1, result: {} })));
vi.mock("@stash/agent/remote", async (orig) => {
  const real = await orig<typeof import("@stash/agent/remote")>();
  return {
    ...real, remoteMcp: remote,
    reviewMcp: async (...args: Parameters<typeof real.reviewMcp>) => {
      const hold = gate.hold; if (hold) { gate.hold = null; gate.entered?.(); await hold; }
      return real.reviewMcp(...args);
    },
  };
});

const api = makeConnectApi({ GET, POST, mcp, origin: "http://127.0.0.1:6092" });
const JPEG = (seed: number) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, seed, 1, 2, 3, 0xff, 0xd9]).toString("base64");
const IMAGE = { mimeType: "image/jpeg" as const, width: 640, height: 400, data: JPEG(7) };
const three: { name: string; client: "claude-code" | "codex" }[] = [{ name: "Ada", client: "claude-code" }, { name: "Bea", client: "codex" }, { name: "Cy", client: "claude-code" }];
const reviewer = (token: string) => connectSdkClient(api.mcpUrl, token, { POST: mcp, GET: mcpGet, DELETE: mcpDelete });

async function preview(cookie: string, frameId = "frame-1") {
  const res = await api.owner(cookie, { action: "reviewPreview", canvasId: "canvas-1", frameId });
  expect(res.status).toBe(200); expect(res.headers.get("cache-control")).toBe("no-store");
  return (await res.json()).preview as { previewId: string; revision: string; image: typeof IMAGE };
}
async function share(cookie: string, previewId: string, recipients = three, label = "Spring poster v3") {
  const res = await api.owner(cookie, { action: "reviewShare", previewId, label, recipients });
  expect(res.status).toBe(200); expect(res.headers.get("cache-control")).toBe("no-store");
  return res.json() as Promise<{ review: { id: string; recipients: { id: string; name: string; status: string; text: string | null }[] }; invitations: { recipientId: string; token: string }[] }>;
}

beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_AUTH_MODE", "open"); delete process.env.STASH_WEB_PORT;
  resetBrokerForTests(); simulateRestartForTests(); remote.mockClear(); gate.hold = null; gate.entered = null;
  frame.renderReviewFrame.mockReset().mockImplementation(async () => ({ revision: "rev-1", image: { ...IMAGE } }));
  frame.assertReviewCurrent.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in review tests"); }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); simulateRestartForTests(); });

describe("frame review contract & broker", () => {
  it("validates reviewAction schema (counts, names, clients, strict fields)", () => {
    const base = { action: "reviewShare", previewId: "a".repeat(32), label: "  Spring poster  ", recipients: [{ name: " Maya ", client: "claude-code" }, { name: "Kai", client: "codex" }] };
    expect(reviewAction.parse(base)).toMatchObject({ label: "Spring poster", recipients: [{ name: "Maya" }, { name: "Kai" }] });
    expect(reviewAction.safeParse({ ...base, recipients: [...base.recipients, { name: "Riley", client: "codex" }] }).success).toBe(true);
    for (const recipients of [[], base.recipients.slice(1), [...base.recipients, { name: "R", client: "codex" }, { name: "S", client: "codex" }], [...base.recipients, { name: "maya", client: "codex" }], [...base.recipients, { name: "  ", client: "codex" }], [...base.recipients, { name: "R", client: "text-only" }]]) {
      expect(reviewAction.safeParse({ ...base, recipients }).success).toBe(false);
    }
    for (const extra of [{ canvasId: "x" }, { frameId: "x" }, { data: "px" }, { expires: 1 }, { label: " " }]) expect(reviewAction.safeParse({ ...base, ...extra }).success).toBe(false);
    const id = "b".repeat(32);
    expect(reviewAction.safeParse({ action: "reviewPreview", canvasId: "c", frameId: "f" }).success).toBe(true);
    expect(reviewAction.safeParse({ action: "reviewPreview", canvasId: "", frameId: "f" }).success).toBe(false);
    expect(reviewAction.safeParse({ action: "reviewDiscard", previewId: id }).success).toBe(true);
    expect(reviewAction.safeParse({ action: "reviewList" }).success).toBe(true);
    expect(reviewAction.safeParse({ action: "reviewRevoke", reviewId: id, recipientId: id }).success).toBe(true);
    expect(reviewAction.safeParse({ action: "reviewEnd", reviewId: id }).success).toBe(true);
    expect(reviewAction.safeParse({ action: "reviewEnd", reviewId: id, text: "ok" }).success).toBe(false);
  });

  it.each(["reply", "decline"])("delivers identical frozen pixels to 3 reviewers, revokes queued B, keeps C's %s private and releases image", async (decision) => {
    const cookie = api.session(), p = await preview(cookie);
    expect(p.image).toEqual(IMAGE);
    const resShare = await api.owner(cookie, { action: "reviewShare", previewId: p.previewId, label: "Spring poster v3", recipients: three });
    expect(resShare.status).toBe(200);
    const renewed = resShare.headers.get("set-cookie");
    expect(renewed?.split(";")[0] === cookie && renewed.includes("Max-Age=86400")).toBe(true);
    const { review, invitations } = await resShare.json();
    expect(frame.assertReviewCurrent).toHaveBeenCalledWith(expect.objectContaining({ canvasId: "canvas-1", frameId: "frame-1" }), "rev-1");
    expect(frame.renderReviewFrame).toHaveBeenCalledTimes(1);
    const [a, b, c] = invitations.map((i: { token: string }) => i.token) as [string, string, string];
    const [ra, rb, rc] = review.recipients.map((r: { id: string }) => r.id);

    const A = await reviewer(a), B = await reviewer(b), C = await reviewer(c);
    for (const cl of [A, B, C]) {
      const { tools } = await cl.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(["read_review", "submit_review"]);
      const read = await cl.callTool({ name: "read_review", arguments: {} });
      expect(read.content).toEqual([{ type: "text", text: UNTRUSTED_PREFIX + "\nReview label: Spring poster v3" }, { type: "image", data: IMAGE.data, mimeType: "image/jpeg" }]);
    }

    // Revoke B while queued behind an in-flight call.
    const hold = deferred(), entered = deferred(); gate.hold = hold.promise; gate.entered = entered.resolve;
    const inFlight = B.callTool({ name: "read_review", arguments: {} }); await entered.promise;
    const queued = B.callTool({ name: "submit_review", arguments: { decision: "reply", text: "late B" } });
    await vi.waitFor(() => expect(reviewStatsForTests().queued).toBe(2));
    expect((await api.owner(cookie, { action: "reviewRevoke", reviewId: review.id, recipientId: rb })).status).toBe(200);
    hold.resolve();
    expect(await inFlight).toMatchObject({ isError: true, content: [{ type: "text", text: "This review has ended." }] });
    await expect(queued).rejects.toThrow(/Connection is expired or revoked/);
    expect((await api.mcpReq(b, "tools/list")).status).toBe(401);

    // A replies, C replies/declines independently; image drops after last grant ends.
    expect((await A.callTool({ name: "submit_review", arguments: { decision: "reply", text: "  Tighten headline.  " } })).isError).toBeFalsy();
    expect((await api.callTool(a, "submit_review", { decision: "decline" })).status).toBe(401);
    expect(reviewStatsForTests().reviewImages).toBe(1);
    expect(JSON.stringify(await C.callTool({ name: "read_review", arguments: {} }))).not.toContain("Tighten");
    expect((await C.callTool({ name: "submit_review", arguments: decision === "reply" ? { decision, text: "Keep colors." } : { decision } })).isError).toBeFalsy();
    expect(reviewStatsForTests().reviewImages).toBe(0);

    const listed = await (await api.owner(cookie, { action: "reviewList" })).json();
    expect(listed.reviews[0].recipients.map((r: any) => [r.id, r.status, r.text])).toEqual([[ra, "replied", "Tighten headline."], [rb, "revoked", null], decision === "reply" ? [rc, "replied", "Keep colors."] : [rc, "declined", null]]);
    for (const tok of [a, b, c, IMAGE.data]) expect(JSON.stringify(listed)).not.toContain(tok);
    expect(remote).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    await Promise.all([A, B, C].map((cl) => cl.close()));
  });

  it("isolates owners, never widens pairings, validates submissions, and handles single-use/stale/cancel/cap/expiry/restart/mode", async () => {
    const one = api.session(), two = api.session(), p1 = await preview(one);
    expect((await api.owner(two, { action: "reviewShare", previewId: p1.previewId, label: "x", recipients: three.slice(0, 2) })).status).toBe(404);
    const s1 = await share(one, p1.previewId, three.slice(0, 2), "Owner one");
    expect((await api.owner(two, { action: "reviewEnd", reviewId: s1.review.id })).status).toBe(404);
    expect((await worker(api.req({ action: "poll" }, { authorization: "Bearer " + s1.invitations[0]!.token }))).status).toBe(401);

    // Abort after queue admission cancels handlers cleanly.
    const ac = new AbortController(), qReq = api.req({}, { authorization: "Bearer " + s1.invitations[0]!.token }, api.mcpUrl, ac.signal);
    const { release, handlers } = await beginReviewMcp(qReq, findReviewGrant(qReq)!, true);
    try { ac.abort(); expect(() => handlers.read()).toThrow(/cancel/i); expect(() => handlers.submit({ decision: "reply", text: "late" })).toThrow(/cancel/i); } finally { release(); }

    // Bad submissions keep grant alive; valid 4000-char reply ends it.
    for (const bad of [{ decision: "reply", text: "x".repeat(4001) }, { decision: "reply", text: "   " }, { decision: "decline", text: "no" }, { decision: "reply", text: "ok", extra: true }]) {
      expect((await (await api.callTool(s1.invitations[0]!.token, "submit_review", bad)).json()).result).toMatchObject({ isError: true });
    }
    expect((await (await api.callTool(s1.invitations[0]!.token, "submit_review", { decision: "reply", text: "  " + "y".repeat(4000) + "  " })).json()).result.isError).toBeFalsy();
    expect((await api.mcpReq(s1.invitations[0]!.token, "tools/list")).status).toBe(401);

    // Existing pairing keeps its own 34 tools and never reaches review tools.
    vi.stubEnv("STASH_WEB_PORT", "5910");
    const paired = await (await api.owner(one, { action: "create", name: "Old", kind: "mcp", scope: { type: "canvas", canvasId: "canvas-1" } })).json();
    expect((await api.callTool(paired.token, "read_review", {})).status).toBe(200);
    const tools = (remote.mock.calls[0]![2] as { tools: Set<string> }).tools;
    expect(tools.size).toBe(34); expect(tools.has("read_review") || tools.has("submit_review")).toBe(false);

    // Concurrent Share, stale Share, abort/discard during recheck, cancelled render, preview cap & malformed render.
    const p2 = await preview(one), d1 = deferred();
    frame.assertReviewCurrent.mockImplementationOnce(() => d1.promise);
    const sh1 = api.owner(one, { action: "reviewShare", previewId: p2.previewId, label: "once", recipients: three });
    await vi.waitFor(() => expect(frame.assertReviewCurrent).toHaveBeenCalled());
    expect((await api.owner(one, { action: "reviewShare", previewId: p2.previewId, label: "twice", recipients: three })).status).toBe(409);
    d1.resolve(); expect((await sh1).status).toBe(200); expect((await api.owner(one, { action: "reviewShare", previewId: p2.previewId, label: "3", recipients: three })).status).toBe(404);

    const pStale = await preview(one); frame.assertReviewCurrent.mockRejectedValueOnce(new ConnectError(409, "Changed"));
    expect((await api.owner(one, { action: "reviewShare", previewId: pStale.previewId, label: "x", recipients: three })).status).toBe(409);
    expect(reviewStatsForTests().previews).toBe(0);

    for (const stop of ["abort", "discard"] as const) {
      const ps = await preview(one), ck = deferred(), ctrl = new AbortController();
      frame.assertReviewCurrent.mockImplementationOnce(() => ck.promise);
      const pend = api.owner(one, { action: "reviewShare", previewId: ps.previewId, label: "x", recipients: three }, ctrl.signal);
      await vi.waitFor(() => expect(frame.assertReviewCurrent).toHaveBeenCalled());
      if (stop === "abort") ctrl.abort(); else await api.owner(one, { action: "reviewDiscard", previewId: ps.previewId });
      ck.resolve(); expect((await pend).status).toBe(409);
    }

    const rd = deferred(), acR = new AbortController();
    frame.renderReviewFrame.mockImplementationOnce(async () => { await rd.promise; return { revision: "r", image: { ...IMAGE } }; });
    const pRender = api.owner(one, { action: "reviewPreview", canvasId: "canvas-1", frameId: "f" }, acR.signal);
    await vi.waitFor(() => expect(frame.renderReviewFrame).toHaveBeenCalled());
    acR.abort(); rd.resolve(); expect((await pRender).status).toBe(409); expect(reviewStatsForTests().rendering).toBe(0);

    await preview(one); const sec = await preview(one);
    expect((await api.owner(one, { action: "reviewPreview", canvasId: "canvas-1", frameId: "f" })).status).toBe(429);
    await api.owner(one, { action: "reviewDiscard", previewId: sec.previewId });
    frame.renderReviewFrame.mockResolvedValueOnce({ revision: "r", image: { ...IMAGE, mimeType: "image/png" } });
    expect((await api.owner(one, { action: "reviewPreview", canvasId: "canvas-1", frameId: "f" })).status).toBe(502);
    expect((await api.owner(one, { action: "reviewRevoke", reviewId: "nothex", recipientId: hexId(1) })).status).toBe(400);

    // Expiry timers, eviction bounds, restart, and mode/BYOA fence.
    simulateRestartForTests();
    const sc = { workspaceId: "personal", userId: "self" }, sp = storePreview("o", sc, { canvasId: "c", frameId: "f", revision: "r", image: IMAGE });
    const claim = claimPreview("o", sc, sp.previewId);
    const clk = vi.spyOn(Date, "now").mockReturnValueOnce(sp.expires - 1).mockReturnValue(sp.expires);
    expect(() => claim.commit("t", three.slice(0, 2), new AbortController().signal)).toThrow(/expired/); clk.mockRestore(); claim.finish();

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const ck = api.session(), idle = await preview(ck);
    vi.advanceTimersByTime(5 * 60_000 + 1); expect(reviewStatsForTests().previews).toBe(0);
    expect((await api.owner(ck, { action: "reviewShare", previewId: idle.previewId, label: "x", recipients: three })).status).toBe(404);
    const { invitations } = await share(ck, (await preview(ck)).previewId);
    vi.advanceTimersByTime(REVIEW_TTL_MS + 1); expect(reviewStatsForTests().reviewImages).toBe(0);
    expect((await api.mcpReq(invitations[0]!.token, "tools/list")).status).toBe(401);
    vi.advanceTimersByTime(24 * 60 * 60_000 + 1); expect(reviewStatsForTests().reviews).toBe(0);

    // Eviction keeps active review and caps finished at 10/owner, 128/total.
    const { review: activeRev } = await share(ck, (await preview(ck)).previewId);
    for (let i = 0; i < 12; i++) { const { review } = await share(ck, (await preview(ck)).previewId); await api.owner(ck, { action: "reviewEnd", reviewId: review.id }); }
    const kept = (await (await api.owner(ck, { action: "reviewList" })).json()).reviews;
    expect(kept).toHaveLength(10); expect(kept.at(-1).id).toBe(activeRev.id);
    for (let i = 0; i < 130; i++) { const o2 = api.session(); const { review } = await share(o2, (await preview(o2)).previewId); await api.owner(o2, { action: "reviewEnd", reviewId: review.id }); }
    expect(reviewStatsForTests()).toMatchObject({ reviews: 128, reviewImages: 1 });
    vi.useRealTimers();

    const { invitations: rInv } = await share(ck, (await preview(ck)).previewId);
    vi.stubEnv("STASH_AUTH_MODE", "google");
    expect(findReviewGrant(api.req({}, { authorization: "Bearer " + rInv[0]!.token }, api.mcpUrl))).toBeNull();
    await expect(reviewOwner(api.req({}), "owner", { action: "reviewList" })).rejects.toMatchObject({ status: 403 });
    vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_ENABLE_BYOA", "0");
    expect((await api.owner(ck, { action: "reviewList" })).status).toBe(404);
    vi.stubEnv("STASH_ENABLE_BYOA", "1"); simulateRestartForTests();
    expect((await api.mcpReq(rInv[0]!.token, "tools/list")).status).toBe(401);
  });
});
