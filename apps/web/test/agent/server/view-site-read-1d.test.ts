// @vitest-environment node
/**
 * Spec 1D: view_frame renders a built site the user selected, or one this chat built in an earlier turn, through the
 * real POST /api/agent/view route. The grants come from siteReadGrants (awareness.ts) at run start, bound to the make
 * and its rev. A site that changed since is refused; a site neither selected nor built here is still skipped; google
 * mode is still refused; the view budget is unchanged. The frame reader and the renderer are mocked.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import type { ChatMessage } from "@stash/schema";
import { post, tempStore } from "./helpers";

const dir = tempStore("view-site-read-1d");

const REAL_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCABkAFADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AnATtgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//Z",
  "base64",
);

/** frameId -> make id of the site frames the mocked reader returns (a frame not listed is a plain frame). */
const siteFrames = new Map<string, string>();
const renders: string[] = [];
vi.mock("@/library/server/export/frame-source", async (orig) => ({
  ...(await orig<object>()),
  readFrame: vi.fn(async (_canvasId: string, frameId: string) => {
    const makeId = siteFrames.get(frameId);
    return { frame: { id: frameId, name: `Frame ${frameId}`, width: 1280, height: 800, makeType: makeId ? "site" : "ad", ...(makeId ? { makeId } : {}) }, children: [] };
  }),
}));
vi.mock("@stash/maker/export", async (orig) => ({
  ...(await orig<object>()),
  renderPage: vi.fn(async (r: { url: string }) => {
    renders.push(r.url);
    return { bytes: REAL_JPEG, contentType: "image/jpeg", blocked: [] };
  }),
}));

const route = await import("@/app/api/agent/view/route");
const { agentGlobals } = await import("@/agent-server/state");
const { siteReadGrants } = await import("@/agent-server/awareness");
const { viewFrames, VIEW_MAX_CALLS } = await import("@/agent-server/view");
const { fixtureScope } = await import("../../fixture-store");
const { getStore, MakeStore } = await import("@stash/data");
type LiveRun = import("@/agent-server/state").LiveRun;
type CanvasSnap = import("@/agent-server/awareness").CanvasSnap;

const scope = fixtureScope("c1", "c2");
const makes = new MakeStore(getStore(scope));
const RUN = "r_" + "d".repeat(32);
const THIS_CHAT = "c_" + "a".repeat(32);
const OTHER_CHAT = "c_" + "b".repeat(32);
const ensureSite = (frameId: string, canvasId = "c1") => makes.ensure({ canvasId, frameId, makeType: "site", title: frameId }).id;

const own = ensureSite("own"); // built by this chat in an earlier turn, not selected now
const foreign = ensureSite("foreign"); // built by another chat, selected now
const plain = ensureSite("plain"); // built by another chat, neither selected nor built here
const elsewhere = ensureSite("moved", "c2"); // its make names another canvas
for (const [f, m] of [["own", own], ["foreign", foreign], ["plain", plain], ["moved", elsewhere]] as const) siteFrames.set(f, m);

const snap: CanvasSnap = {
  frames: [
    { id: "own", name: "Own", makeType: "site", makeId: own, createdBy: `agent:chat.${THIS_CHAT}` },
    { id: "foreign", name: "Foreign", makeType: "site", makeId: foreign, createdBy: `agent:chat.${OTHER_CHAT}` },
    { id: "plain", name: "Plain", makeType: "site", makeId: plain, createdBy: `agent:chat.${OTHER_CHAT}` },
    { id: "moved", name: "Moved", makeType: "site", makeId: elsewhere, createdBy: null },
  ],
  items: [],
  sections: [],
  cards: 0,
};
const builtEarlier = (makeId: string): ChatMessage => ({
  id: "m1", conversationId: THIS_CHAT, role: "assistant", text: "", createdAt: "2026-12-15T00:00:00.000Z", context: null,
  events: [{ type: "tool_result", callId: "t1", name: "build_site", ok: true, summary: `Built 1 page, make ${makeId}`, error: null }],
} as unknown as ChatMessage);

function addRun(selected: string[], history: ChatMessage[] = [builtEarlier(own)]): LiveRun {
  const run = {
    runId: RUN, scope: "canvas:c1", storeScope: scope, views: 0, tools: new Set(["view_frame", "get_canvas"]),
    siteReads: siteReadGrants(scope, "c1", snap, history, selected),
  } as unknown as LiveRun;
  agentGlobals().runs.set(RUN, run);
  return run;
}
const call = (frames: string[]) => route.POST(post("/api/agent/view", { frames }, { "x-stash-agent-run": RUN }));

beforeEach(() => {
  renders.length = 0;
});
afterEach(() => {
  agentGlobals().runs.delete(RUN);
  vi.unstubAllEnvs();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("Spec 1D: view_frame reads a selected site or one this chat built earlier", () => {
  it("grants exactly the earlier own site and the selected one, each at its current rev", () => {
    const run = addRun(["foreign"]);
    expect([...run.siteReads!.entries()]).toEqual([
      ["foreign", { makeId: foreign, rev: 0 }],
      ["own", { makeId: own, rev: 0 }],
    ]);
  });

  it("renders the earlier own site (not selected) and the selected foreign site from their pinned previews", async () => {
    addRun(["foreign"]);
    const res = await call(["own", "foreign"]);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.skipped).toEqual([]);
    expect(body.images.map((i: { frameId: string }) => i.frameId)).toEqual(["own", "foreign"]);
    expect(renders).toHaveLength(2);
    expect(renders[0]).toMatch(new RegExp(`/makes/site/${own}/0/index\\.html$`));
    expect(renders[1]).toMatch(new RegExp(`/makes/site/${foreign}/0/index\\.html$`));
    expect(agentGlobals().runs.get(RUN)!.views).toBe(1);
  });

  it("a site neither selected nor built by this chat is still skipped, and so is a make bound to another canvas", async () => {
    const run = addRun(["moved"]);
    expect(run.siteReads!.has("plain")).toBe(false);
    expect(run.siteReads!.has("moved")).toBe(false);
    const body = await (await call(["plain", "moved"])).json();
    expect(body.images).toEqual([]);
    expect(body.skipped.map((s: { frameId: string }) => s.frameId)).toEqual(["plain", "moved"]);
    expect(renders).toEqual([]);
  });

  it("a site edited since the turn started is refused (stale rev), and nothing is rendered", async () => {
    const stale = ensureSite("stale");
    siteFrames.set("stale", stale);
    const staleSnap = { ...snap, frames: [...snap.frames, { id: "stale", name: "Stale", makeType: "site", makeId: stale, createdBy: null }] };
    const run = { runId: RUN, scope: "canvas:c1", storeScope: scope, views: 0, tools: new Set(["view_frame"]), siteReads: siteReadGrants(scope, "c1", staleSnap, [], ["stale"]) } as unknown as LiveRun;
    agentGlobals().runs.set(RUN, run);
    expect(run.siteReads!.get("stale")).toEqual({ makeId: stale, rev: 0 });
    makes.update(stale, { title: "Edited" }, { bumpRev: true });
    const body = await (await call(["stale"])).json();
    expect(body.images).toEqual([]);
    expect(body.skipped).toEqual([{ frameId: "stale", reason: expect.stringMatching(/^the site changed since this turn started/) }]);
    expect(renders).toEqual([]);
  });

  it("a frame rebound to another make since the grant is refused", async () => {
    addRun([]);
    siteFrames.set("own", foreign);
    try {
      const body = await (await call(["own"])).json();
      expect(body.skipped).toEqual([{ frameId: "own", reason: expect.stringMatching(/^the site changed since this turn started/) }]);
      expect(renders).toEqual([]);
    } finally {
      siteFrames.set("own", own);
    }
  });

  it("google mode is still refused with 403 before any read", async () => {
    addRun(["foreign"]);
    for (const [k, v] of Object.entries({
      STASH_AUTH_MODE: "google",
      STASH_PUBLIC_ORIGIN: "https://fixture.test",
      STASH_GOOGLE_CLIENT_ID: "fixture",
      STASH_GOOGLE_CLIENT_SECRET: "fixture",
      STASH_OWNER_EMAIL: "fixture@example.test",
      STASH_WEB_PORT: "5550",
      STASH_SYNC_URL: "ws://127.0.0.1:5551",
      NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5551",
    }))
      vi.stubEnv(k, v);
    const res = await call(["own", "foreign"]);
    expect(res.status).toBe(403);
    expect(renders).toEqual([]);
  });

  // Review item 10: the route test above is refused by sign-in before the renderer, so these call the renderer itself.
  it("the renderer itself refuses google mode with 403 before any read or count", async () => {
    const run = addRun(["foreign"]);
    vi.stubEnv("STASH_AUTH_MODE", "google");
    await expect(viewFrames(run, ["own", "foreign"], "http://127.0.0.1:5550")).rejects.toMatchObject({ status: 403 });
    expect(renders).toEqual([]);
    expect(run.views).toBe(0);
  });

  it("the renderer refuses a spent view budget with 429, renders nothing and counts nothing more", async () => {
    const run = addRun(["foreign"]);
    run.views = VIEW_MAX_CALLS;
    await expect(viewFrames(run, ["own", "foreign"], "http://127.0.0.1:5550")).rejects.toMatchObject({ status: 429, message: `this run may view images at most ${VIEW_MAX_CALLS} times` });
    expect(renders).toEqual([]);
    expect(run.views).toBe(VIEW_MAX_CALLS);
  });
});
