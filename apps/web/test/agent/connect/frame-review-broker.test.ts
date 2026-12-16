// @vitest-environment node
// Frame review (#13) broker and invitation-only MCP. Synthetic data only: the renderer is mocked, the canvas peer and
// existing remote adapter are spies that must stay unused by reviewers, and reviewers speak the real MCP SDK protocol
// (SDK Client + Streamable HTTP transport) to the real route and the real review server.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../../../src/app/api/agent/connect/route";
import { POST as mcp, GET as mcpGet, DELETE as mcpDelete } from "../../../src/app/api/agent/connect/mcp/route";
import { POST as worker } from "../../../src/app/api/agent/connect/companion/route";
import { resetBrokerForTests, ConnectError } from "../../../src/agent-server/connect/broker";
import { UNTRUSTED_PREFIX } from "@stash/agent/tools";
import { beginReviewMcp, claimPreview, storePreview, findReviewGrant, reviewStatsForTests, simulateRestartForTests } from "../../../src/agent-server/connect/review-grants";
import { reviewOwner } from "../../../src/agent-server/connect/review-owner";
import { REVIEW_TTL_MS } from "../../../src/contracts/frame-review";

const frame = vi.hoisted(() => ({ renderReviewFrame: vi.fn(), assertReviewCurrent: vi.fn() }));
vi.mock("@/agent-server/connect/review-frame", () => frame);

// `hold` parks the next review request inside its invitation queue, after the grant check, so a later one queues.
const gate = vi.hoisted(() => ({ hold: null as Promise<void> | null, entered: null as (() => void) | null }));
const remote = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => Response.json({ jsonrpc: "2.0", id: 1, result: {} })));
vi.mock("@stash/agent/remote", async (importOriginal) => {
  const real = await importOriginal<typeof import("@stash/agent/remote")>();
  return {
    ...real,
    remoteMcp: remote,
    reviewMcp: async (...args: Parameters<typeof real.reviewMcp>) => {
      const hold = gate.hold;
      if (hold) { gate.hold = null; gate.entered?.(); await hold; }
      return real.reviewMcp(...args);
    },
  };
});

const sdk = createRequire(fileURLToPath(new URL("../../../../../packages/agent/package.json", import.meta.url)));
type SdkClient = {
  connect(t: unknown): Promise<void>; close(): Promise<void>;
  listTools(): Promise<{ tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] }>;
  callTool(p: { name: string; arguments: Record<string, unknown> }): Promise<{ isError?: boolean; content: { type: string; text?: string; data?: string; mimeType?: string }[] }>;
};
const { Client } = await import(sdk.resolve("@modelcontextprotocol/sdk/client/index.js")) as { Client: new (i: { name: string; version: string }) => SdkClient };
const { StreamableHTTPClientTransport } = await import(sdk.resolve("@modelcontextprotocol/sdk/client/streamableHttp.js")) as {
  StreamableHTTPClientTransport: new (u: URL, o: { requestInit: RequestInit; fetch: (u: string | URL, i?: RequestInit) => Promise<Response> }) => unknown;
};

const base = "http://127.0.0.1:6092/api/agent/connect";
const mcpUrl = base + "/mcp";
const JPEG = (seed: number) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, seed, 1, 2, 3, 0xff, 0xd9]).toString("base64");
const IMAGE = { mimeType: "image/jpeg" as const, width: 640, height: 400, data: JPEG(7) };
const hex = (n: number) => n.toString(16).padStart(32, "0");

function req(body?: unknown, headers: Record<string, string> = {}, url = base, signal?: AbortSignal) {
  return new Request(url, {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, signal,
  });
}
const session = () => GET(req()).headers.get("set-cookie")!.split(";")[0]!;
const owner = (cookie: string, body: unknown, signal?: AbortSignal) => POST(req(body, { cookie }, base, signal));
const rpc = (token: string, method: string, params: unknown = {}) =>
  mcp(req({ jsonrpc: "2.0", id: 1, method, params }, { authorization: "Bearer " + token }, mcpUrl));
const deferred = <T = void>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const three = [{ name: "Ada", client: "claude-code" }, { name: "Bea", client: "codex" }, { name: "Cy", client: "claude-code" }];

async function preview(cookie: string, frameId = "frame-1") {
  const res = await owner(cookie, { action: "reviewPreview", canvasId: "canvas-1", frameId });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  return (await res.json()).preview as { previewId: string; revision: string; image: typeof IMAGE };
}
async function share(cookie: string, previewId: string, recipients = three, label = "Spring poster v3") {
  const res = await owner(cookie, { action: "reviewShare", previewId, label, recipients });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  return res.json() as Promise<{ review: { id: string; recipients: { id: string; name: string; status: string; text: string | null }[] }; invitations: { recipientId: string; token: string }[] }>;
}
async function reviewer(token: string): Promise<SdkClient> {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { authorization: "Bearer " + token } },
    fetch: async (url, init) => {
      const r = new Request(url, init);
      return r.method === "POST" ? mcp(r) : r.method === "DELETE" ? mcpDelete(r) : mcpGet(r);
    },
  });
  const client = new Client({ name: "synthetic-reviewer", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

beforeEach(() => {
  vi.stubEnv("STASH_ENABLE_BYOA", "1");
  vi.stubEnv("STASH_AUTH_MODE", "open");
  delete process.env.STASH_WEB_PORT; // the review path needs neither the loopback API nor sync
  resetBrokerForTests(); simulateRestartForTests();
  remote.mockClear(); gate.hold = null; gate.entered = null;
  frame.renderReviewFrame.mockReset().mockImplementation(async () => ({ revision: "rev-1", image: { ...IMAGE } }));
  frame.assertReviewCurrent.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in review tests"); }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); simulateRestartForTests(); });

describe("frame review: three independent invitations", () => {
  it("renews the same owner session when sharing", async () => {
    const cookie = session();
    const { previewId } = await preview(cookie);
    const res = await owner(cookie, { action: "reviewShare", previewId, label: "Test", recipients: three });
    expect(res.status).toBe(200);
    const renewed = res.headers.get("set-cookie");
    expect(renewed?.split(";")[0] === cookie && renewed.includes("Max-Age=86400")).toBe(true);
  });

  it("cancels reads and replies even after admission to the invitation queue", async () => {
    const cookie = session();
    const { invitations } = await share(cookie, (await preview(cookie)).previewId);
    const ac = new AbortController();
    const request = req({}, { authorization: "Bearer " + invitations[0]!.token }, mcpUrl, ac.signal);
    const access = findReviewGrant(request)!;
    const { release, handlers } = await beginReviewMcp(request, access, true);
    try {
      ac.abort();
      expect(() => handlers.read()).toThrow(/cancel/i);
      expect(() => handlers.submit({ decision: "reply", text: "Too late" })).toThrow(/cancel/i);
      expect(access.recipient.status).toBe("waiting");
    } finally { release(); }
  });

  it("refuses a preview expiring during the final capacity check", () => {
    const scope = { workspaceId: "personal", userId: "self" };
    const p = storePreview("owner", scope, { canvasId: "c", frameId: "f", revision: "r", image: IMAGE });
    const claim = claimPreview("owner", scope, p.previewId);
    const clock = vi.spyOn(Date, "now").mockReturnValueOnce(p.expires - 1).mockReturnValue(p.expires);
    try {
      expect(() => claim.commit("test", [{ name: "A", client: "codex" }, { name: "B", client: "codex" }], new AbortController().signal)).toThrow(/expired/);
      expect(reviewStatsForTests().reviews).toBe(0);
    } finally { clock.mockRestore(); claim.finish(); }
  });

  it.each(["reply", "decline"])("shows identical pixels, revokes B while queued and keeps C's %s private", async decision => {
    const cookie = session();
    const p = await preview(cookie);
    expect(p.image).toEqual(IMAGE);
    expect(frame.renderReviewFrame).toHaveBeenCalledTimes(1);
    expect(frame.renderReviewFrame.mock.calls[0]![0]).toMatchObject({ canvasId: "canvas-1", frameId: "frame-1", origin: "http://127.0.0.1:6092" });
    const { review, invitations } = await share(cookie, p.previewId);
    expect(frame.assertReviewCurrent).toHaveBeenCalledWith(expect.objectContaining({ canvasId: "canvas-1", frameId: "frame-1" }), "rev-1");
    expect(frame.renderReviewFrame).toHaveBeenCalledTimes(1); // Share rechecks, it never renders again
    expect(invitations).toHaveLength(3);
    expect(new Set(invitations.map(i => i.token)).size).toBe(3);
    const [a, b, c] = invitations.map(i => i.token) as [string, string, string];
    const [ra, rb, rc] = review.recipients.map(r => r.id);

    // Discovery: exactly two tools, derived from the live grant; submit_review advertises its fields.
    const A = await reviewer(a), B = await reviewer(b), C = await reviewer(c);
    for (const client of [A, B, C]) {
      const { tools } = await client.listTools();
      expect(tools.map(t => t.name).sort()).toEqual(["read_review", "submit_review"]);
      expect(Object.keys(tools.find(t => t.name === "submit_review")!.inputSchema.properties ?? {}).sort()).toEqual(["decision", "text"]);
    }
    // Identical frozen pixels and label for all three.
    const reads = await Promise.all([A, B, C].map(cl => cl.callTool({ name: "read_review", arguments: {} })));
    for (const r of reads) {
      expect(r.isError).toBeFalsy();
      expect(r.content).toEqual([{ type: "text", text: UNTRUSTED_PREFIX + "\nReview label: Spring poster v3" }, { type: "image", data: IMAGE.data, mimeType: "image/jpeg" }]);
    }

    // B: one request parked inside its queue, a second one queued behind it; then the owner revokes B.
    const hold = deferred(), entered = deferred();
    gate.hold = hold.promise; gate.entered = entered.resolve;
    const inFlight = B.callTool({ name: "read_review", arguments: {} });
    await entered.promise;
    const queued = B.callTool({ name: "submit_review", arguments: { decision: "reply", text: "late B" } });
    await vi.waitFor(() => expect(reviewStatsForTests().queued).toBe(2)); // one parked in flight, one waiting behind it
    const revoked = await owner(cookie, { action: "reviewRevoke", reviewId: review.id, recipientId: rb });
    expect(revoked.status).toBe(200);
    expect((await revoked.json()).review.recipients.map((r: { status: string }) => r.status)).toEqual(["waiting", "revoked", "waiting"]);
    hold.resolve();
    expect(await inFlight).toMatchObject({ isError: true, content: [{ type: "text", text: "This review has ended." }] });
    await expect(queued).rejects.toThrow(/Connection is expired or revoked/); // the HTTP 401 body
    expect((await rpc(b, "tools/list")).status).toBe(401);
    expect((await rpc(b, "tools/call", { name: "read_review", arguments: {} })).status).toBe(401);

    // A and C reply independently; neither can see the other's reply, and each grant ends on its result.
    expect(reviewStatsForTests().reviewImages).toBe(1);
    const fromA = await A.callTool({ name: "submit_review", arguments: { decision: "reply", text: "  Tighten the headline.  " } });
    expect(fromA.isError).toBeFalsy();
    expect(JSON.stringify(fromA)).not.toContain("late B");
    expect((await rpc(a, "tools/call", { name: "submit_review", arguments: { decision: "decline" } })).status).toBe(401);
    expect(reviewStatsForTests().reviewImages).toBe(1); // C still holds a grant
    const readC = await C.callTool({ name: "read_review", arguments: {} });
    expect(JSON.stringify(readC)).not.toContain("Tighten");
    expect((await C.callTool({ name: "submit_review", arguments: decision === "reply" ? { decision, text: "Keep the colors." } : { decision } })).isError).toBeFalsy();
    expect(reviewStatsForTests().reviewImages).toBe(0); // released after the last grant ended

    const list = await owner(cookie, { action: "reviewList" });
    expect(list.headers.get("cache-control")).toBe("no-store");
    const body = await list.json();
    expect(body.reviews[0].recipients.map((r: { id: string; status: string; text: string | null }) => [r.id, r.status, r.text])).toEqual([
      [ra, "replied", "Tighten the headline."], [rb, "revoked", null], decision === "reply" ? [rc, "replied", "Keep the colors."] : [rc, "declined", null],
    ]);
    const raw = JSON.stringify(body);
    for (const t of [a, b, c]) expect(raw).not.toContain(t);
    expect(raw).not.toContain(IMAGE.data);
    // End keeps replies and statuses.
    expect((await owner(cookie, { action: "reviewEnd", reviewId: review.id }).then(r => r.json())).review.recipients.map((r: { status: string }) => r.status))
      .toEqual(["replied", "revoked", decision === "reply" ? "replied" : "declined"]);
    // Reviewers never opened a canvas peer, the loopback API or the existing adapter.
    expect(remote).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    await Promise.all([A, B, C].map(cl => cl.close()));
  });

  it("keeps owners and reviews apart and never widens an existing connection", async () => {
    const one = session(), two = session();
    const p1 = await preview(one);
    // Another owner cannot discard, share, list, revoke or end what is not theirs.
    expect((await owner(two, { action: "reviewDiscard", previewId: p1.previewId }).then(r => r.json()))).toEqual({ discarded: true });
    expect((await owner(two, { action: "reviewShare", previewId: p1.previewId, label: "x", recipients: three.slice(0, 2) })).status).toBe(404);
    const s1 = await share(one, p1.previewId, three.slice(0, 2), "Owner one");
    frame.renderReviewFrame.mockImplementation(async () => ({ revision: "rev-2", image: { ...IMAGE, data: JPEG(9) } }));
    const s2 = await share(two, (await preview(two, "frame-2")).previewId, three.slice(0, 2), "Owner two");
    expect((await owner(two, { action: "reviewList" }).then(r => r.json())).reviews.map((r: { id: string }) => r.id)).toEqual([s2.review.id]);
    for (const body of [
      { action: "reviewRevoke", reviewId: s1.review.id, recipientId: s1.review.recipients[0]!.id },
      { action: "reviewEnd", reviewId: s1.review.id },
      { action: "reviewRevoke", reviewId: s2.review.id, recipientId: s1.review.recipients[0]!.id },
    ]) expect((await owner(two, body)).status).toBe(404);

    // Each token reads only its own review.
    const read = async (token: string) => (await rpc(token, "tools/call", { name: "read_review", arguments: {} }).then(r => r.json())).result.content;
    expect(await read(s1.invitations[0]!.token)).toEqual([{ type: "text", text: UNTRUSTED_PREFIX + "\nReview label: Owner one" }, { type: "image", data: IMAGE.data, mimeType: "image/jpeg" }]);
    expect(await read(s2.invitations[0]!.token)).toEqual([{ type: "text", text: UNTRUSTED_PREFIX + "\nReview label: Owner two" }, { type: "image", data: JPEG(9), mimeType: "image/jpeg" }]);
    // A review token is not a connection or companion credential.
    expect((await worker(req({ action: "poll" }, { authorization: "Bearer " + s1.invitations[0]!.token }))).status).toBe(401);
    expect((await GET(req(undefined, { cookie: one })).json()).connections).toEqual([]);

    // An existing canvas pairing keeps its own inventory and never reaches the review tools.
    vi.stubEnv("STASH_WEB_PORT", "5910");
    const paired = await owner(one, { action: "create", name: "Old pairing", kind: "mcp", scope: { type: "canvas", canvasId: "canvas-1" } }).then(r => r.json());
    expect((await rpc(paired.token, "tools/call", { name: "read_review", arguments: {} })).status).toBe(200);
    expect(remote).toHaveBeenCalledTimes(1);
    const tools = (remote.mock.calls[0]![2] as { tools: Set<string> }).tools;
    expect(tools.size).toBe(34); // 33 + add_elements (2026-12-15)
    expect(tools.has("report_friction")).toBe(true);
    for (const name of ["view_frame","view_items","setup_workspace"]) expect(tools.has(name)).toBe(false);
    expect(tools.has("read_review") || tools.has("submit_review")).toBe(false);
    expect(reviewStatsForTests().reviewImages).toBe(2);
  });
});

describe("frame review: previews and Share", () => {
  it("rejects loose input with no-store 400s", async () => {
    const cookie = session();
    const { previewId } = await preview(cookie);
    for (const body of [
      { action: "reviewPreview", canvasId: "canvas-1", frameId: "f", extra: 1 },
      { action: "reviewShare", previewId, label: "x", recipients: three.slice(0, 1) },
      { action: "reviewShare", previewId, label: "x", recipients: [...three, { name: "Dee", client: "codex" }] },
      { action: "reviewShare", previewId, label: "x", recipients: [{ name: "Ada", client: "codex" }, { name: "ada", client: "codex" }] },
      { action: "reviewShare", previewId, label: "x", recipients: [{ name: "Ada", client: "grok" }, { name: "Bea", client: "codex" }] },
      { action: "reviewRevoke", reviewId: "nothex", recipientId: hex(1) },
      { action: "reviewList", owner: "someone" },
    ]) {
      const res = await owner(cookie, body);
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("shares a preview once, even with concurrent Shares", async () => {
    const cookie = session();
    const { previewId } = await preview(cookie);
    const check = deferred();
    frame.assertReviewCurrent.mockImplementationOnce(() => check.promise);
    const first = owner(cookie, { action: "reviewShare", previewId, label: "once", recipients: three });
    await vi.waitFor(() => expect(frame.assertReviewCurrent).toHaveBeenCalled());
    const second = await owner(cookie, { action: "reviewShare", previewId, label: "twice", recipients: three });
    expect(second.status).toBe(409);
    check.resolve();
    expect((await first).status).toBe(200);
    expect((await owner(cookie, { action: "reviewShare", previewId, label: "again", recipients: three })).status).toBe(404);
    expect(frame.assertReviewCurrent).toHaveBeenCalledTimes(1);
    expect(reviewStatsForTests()).toMatchObject({ previews: 0, previewImages: 0 });
  });

  it("refuses a stale preview with 409 and consumes it", async () => {
    const cookie = session();
    const { previewId } = await preview(cookie);
    frame.assertReviewCurrent.mockRejectedValueOnce(new ConnectError(409, "The frame changed; preview again"));
    const res = await owner(cookie, { action: "reviewShare", previewId, label: "x", recipients: three });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("The frame changed; preview again");
    expect(reviewStatsForTests()).toMatchObject({ previews: 0, previewImages: 0, reviewImages: 0 });
    expect((await owner(cookie, { action: "reviewShare", previewId, label: "x", recipients: three })).status).toBe(404);
    expect((await owner(cookie, { action: "reviewList" }).then(r => r.json())).reviews).toEqual([]);
  });

  it("drops the preview when Share is cancelled or the preview is discarded during the recheck", async () => {
    const cookie = session();
    for (const stop of ["abort", "discard"] as const) {
      const { previewId } = await preview(cookie);
      const check = deferred(), ac = new AbortController();
      frame.assertReviewCurrent.mockImplementationOnce(() => check.promise);
      const pending = owner(cookie, { action: "reviewShare", previewId, label: "x", recipients: three }, ac.signal);
      await vi.waitFor(() => expect(frame.assertReviewCurrent).toHaveBeenCalled());
      if (stop === "abort") ac.abort(); else await owner(cookie, { action: "reviewDiscard", previewId });
      check.resolve();
      expect((await pending).status).toBe(409);
      expect(reviewStatsForTests()).toMatchObject({ previews: 0, previewImages: 0, reviewImages: 0 });
    }
    expect((await owner(cookie, { action: "reviewList" }).then(r => r.json())).reviews).toEqual([]);
  });

  it("refuses a Share whose preview expired during the recheck", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const cookie = session();
    const { previewId } = await preview(cookie);
    const check = deferred();
    frame.assertReviewCurrent.mockImplementationOnce(() => check.promise);
    const pending = owner(cookie, { action: "reviewShare", previewId, label: "x", recipients: three });
    await vi.waitFor(() => expect(frame.assertReviewCurrent).toHaveBeenCalled());
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    check.resolve();
    const res = await pending;
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/expired/);
    expect(reviewStatsForTests()).toMatchObject({ previews: 0, previewImages: 0, reviewImages: 0 });
  });

  it("never stores a preview whose request was cancelled during render", async () => {
    const cookie = session();
    const render = deferred(), ac = new AbortController();
    frame.renderReviewFrame.mockImplementationOnce(async () => { await render.promise; return { revision: "rev-1", image: { ...IMAGE } }; });
    const pending = owner(cookie, { action: "reviewPreview", canvasId: "canvas-1", frameId: "f" }, ac.signal);
    await vi.waitFor(() => expect(frame.renderReviewFrame).toHaveBeenCalled());
    expect(reviewStatsForTests().rendering).toBe(1);
    ac.abort(); render.resolve();
    expect((await pending).status).toBe(409);
    expect(reviewStatsForTests()).toMatchObject({ previews: 0, previewImages: 0, rendering: 0 });
  });

  it("caps open previews per owner and rejects a malformed render", async () => {
    const cookie = session();
    await preview(cookie); const second = await preview(cookie);
    expect((await owner(cookie, { action: "reviewPreview", canvasId: "canvas-1", frameId: "f" })).status).toBe(429);
    await owner(cookie, { action: "reviewDiscard", previewId: second.previewId });
    frame.renderReviewFrame.mockResolvedValueOnce({ revision: "rev", image: { ...IMAGE, mimeType: "image/png" } });
    expect((await owner(cookie, { action: "reviewPreview", canvasId: "canvas-1", frameId: "f" })).status).toBe(502);
    expect((await owner(cookie, { action: "reviewDiscard", previewId: hex(3) }).then(r => r.json()))).toEqual({ discarded: true });
  });
});

describe("frame review: expiry, restart, terminal results and mode", () => {
  it("expires idle previews and reviews on a timer, with no request needed", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const cookie = session();
    const idle = await preview(cookie);
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(reviewStatsForTests()).toMatchObject({ previews: 0, previewImages: 0 });
    expect((await owner(cookie, { action: "reviewShare", previewId: idle.previewId, label: "x", recipients: three })).status).toBe(404);

    const { review, invitations } = await share(cookie, (await preview(cookie)).previewId);
    expect(reviewStatsForTests().reviewImages).toBe(1);
    vi.advanceTimersByTime(REVIEW_TTL_MS + 1);
    expect(reviewStatsForTests().reviewImages).toBe(0);
    expect((await rpc(invitations[0]!.token, "tools/list")).status).toBe(401);
    const listed = (await owner(cookie, { action: "reviewList" }).then(r => r.json())).reviews[0];
    expect(listed.id).toBe(review.id);
    expect(listed.recipients.map((r: { status: string }) => r.status)).toEqual(["expired", "expired", "expired"]);
    vi.advanceTimersByTime(24 * 60 * 60_000 + 1);
    expect(reviewStatsForTests().reviews).toBe(0); // finished reviews are forgotten after the owner cookie's lifetime
  });

  it("releases a preview whose Share recheck stalls past the preview expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const cookie = session();
    const { previewId } = await preview(cookie);
    const check = deferred();
    frame.assertReviewCurrent.mockImplementationOnce(() => check.promise);
    const pending = owner(cookie, { action: "reviewShare", previewId, label: "x", recipients: three });
    await vi.waitFor(() => expect(frame.assertReviewCurrent).toHaveBeenCalled());
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(reviewStatsForTests()).toMatchObject({ previews: 0, previewImages: 0 });
    await preview(cookie); await preview(cookie); // the stalled Share no longer holds a slot
    check.resolve();
    const res = await pending;
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/expired/);
    expect(reviewStatsForTests().reviewImages).toBe(0);
  });

  it("releases expiry timers when old results are evicted and keeps an active review", async () => {
    vi.useFakeTimers();
    const cookie = session();
    const { review: first } = await share(cookie, (await preview(cookie)).previewId);
    let atLimit = 0;
    for (let i = 1; i <= 12; i++) {
      const { review } = await share(cookie, (await preview(cookie)).previewId);
      await owner(cookie, { action: "reviewEnd", reviewId: review.id });
      if (i === 9) atLimit = vi.getTimerCount();
    }
    const { reviews } = await (await owner(cookie, { action: "reviewList" })).json();
    expect(reviews).toHaveLength(10);
    expect(reviews.at(-1).id).toBe(first.id);
    expect(reviewStatsForTests().reviewImages).toBe(1);
    expect(vi.getTimerCount()).toBe(atLimit);
  });

  it("bounds finished review history across owners without evicting live grants", async () => {
    vi.useFakeTimers();
    const first = session();
    await share(first, (await preview(first)).previewId);
    for (let i = 0; i < 130; i++) {
      const cookie = session();
      const { review } = await share(cookie, (await preview(cookie)).previewId);
      await owner(cookie, { action: "reviewEnd", reviewId: review.id });
    }
    expect(reviewStatsForTests()).toMatchObject({ reviews: 128, reviewImages: 1 });
    expect(vi.getTimerCount()).toBe(128);
  });

  it("ends every invitation on restart", async () => {
    const cookie = session();
    const { invitations } = await share(cookie, (await preview(cookie)).previewId);
    expect((await rpc(invitations[0]!.token, "tools/list")).status).toBe(200);
    simulateRestartForTests(); // in-memory state only: a new process starts with none
    for (const { token } of invitations) expect((await rpc(token, "tools/list")).status).toBe(401);
    expect((await owner(cookie, { action: "reviewList" }).then(r => r.json())).reviews).toEqual([]);
  });

  it("accepts one bounded plain-text result and rejects bad submissions without ending the grant", async () => {
    const cookie = session();
    const { invitations } = await share(cookie, (await preview(cookie)).previewId, three.slice(0, 2));
    const call = async (args: Record<string, unknown>) => (await rpc(invitations[0]!.token, "tools/call", { name: "submit_review", arguments: args })).json();
    expect((await call({ decision: "reply", text: "x".repeat(4001) })).result).toMatchObject({ isError: true });
    expect((await call({ decision: "reply", text: "   " })).result).toMatchObject({ isError: true });
    expect((await call({ decision: "decline", text: "no" })).result).toMatchObject({ isError: true });
    expect((await call({ decision: "reply", text: "ok", extra: true })).result).toMatchObject({ isError: true });
    const unknown = await rpc(invitations[0]!.token, "tools/call", { name: "get_canvas", arguments: {} }).then(r => r.json());
    expect(JSON.stringify(unknown)).toMatch(/not found|Tool get_canvas/i);
    const ok = await rpc(invitations[0]!.token, "tools/call", { name: "submit_review", arguments: { decision: "reply", text: "  " + "y".repeat(4000) + "  " } });
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect((await ok.json()).result.isError).toBeFalsy();
    const row = (await owner(cookie, { action: "reviewList" }).then(r => r.json())).reviews[0].recipients[0];
    expect(row).toMatchObject({ status: "replied", text: "y".repeat(4000) });
    expect((await rpc(invitations[0]!.token, "tools/list")).status).toBe(401);
  });

  it("fails closed outside the personal open mode", async () => {
    const cookie = session();
    const { invitations } = await share(cookie, (await preview(cookie)).previewId);
    // Google mode needs a full deployment config at the route boundary, so the review modules are checked directly.
    vi.stubEnv("STASH_AUTH_MODE", "google");
    const bearer = new Request(mcpUrl, { method: "POST", headers: { authorization: "Bearer " + invitations[0]!.token } });
    expect(findReviewGrant(bearer)).toBeNull();
    await expect(reviewOwner(req({}), "owner", { action: "reviewList" })).rejects.toMatchObject({ status: 403 });
    await expect(reviewOwner(req({}), "owner", { action: "reviewPreview", canvasId: "canvas-1", frameId: "f" })).rejects.toMatchObject({ status: 403 });
    vi.stubEnv("STASH_AUTH_MODE", "open");
    expect(findReviewGrant(bearer)).not.toBeNull();
    vi.stubEnv("STASH_ENABLE_BYOA", "0");
    expect((await owner(cookie, { action: "reviewList" })).status).toBe(404);
    expect((await rpc(invitations[0]!.token, "tools/list")).status).toBe(404);
    expect(frame.renderReviewFrame).toHaveBeenCalledTimes(1);
  });
});
