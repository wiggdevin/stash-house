// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
/**
 * Dock intent (brief 2026-12-08), over a real sync server with fake CLIs and the mock image provider:
 * - decision 2: a mock result is not saved as a real image and never becomes an agent reference;
 * - decision 4: the run context names the frame this conversation last built;
 * - decisions 3, 5, 6, 7: the run instructions carry the answer-first, placeholder, retry, library and capability rules.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { FAKE, ndjson, post, tempStore, withApproval } from "./helpers";

const dir = tempStore("dock-intent");
// 1E: a chat to a canvas is refused unless the canvas is registered (open mode too).
(await import("../../fixture-store")).fixtureScope("intent-empty", "intent-rules", "longerr");
const { placeItem } = await import("@stash/doc");
const chat = await import("@/app/api/agent/chat/route");
const generate = await import("@/app/api/generate/route");
const { settleJobs, agentStore } = await import("@/agent-server/state");
const { getStore } = await import("@stash/data");
const { agentGlobals } = await import("@/agent-server/state");
const { checkRunSources } = await import("@/agent-server/jobs");
const { checkSiteRunItems } = await import("@/maker/site/route-kit");
const { localDay } = await import("@/agent-server/costs");

let sync: Awaited<ReturnType<typeof startTestSync>>;

beforeAll(async () => {
  // These canvas fixtures only use generated items; do not load a third-party library to resolve them.
  sync = await startTestSync({ dbPath: join(dir, "canvas.db"), resolveItem: (id, scope) => getStore(scope).getItem(id) });
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
  process.env.STASH_GEN_DAILY_CAP = "20";
}, 35000); // Allow isolated-port acquisition.

afterAll(async () => {
  await settleJobs();
  await sync.stop();
  rmSync(dir, { recursive: true, force: true });
});

const runs = () =>
  readFileSync(join(dir, "agent-work", "runs.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { argv: string[]; stdin: string });
const block = (stdin: string) => JSON.parse(stdin.slice(stdin.indexOf("<untrusted_context>") + 19, stdin.indexOf("</untrusted_context>")).trim());
const systemOf = (run: { argv: string[] }) => run.argv[run.argv.indexOf("--append-system-prompt") + 1]!;

const send = (bin: string, body: Record<string, unknown>, signal?: AbortSignal) => {
  process.env.STASH_CLAUDE_BIN = FAKE(bin);
  return chat.POST(post("/api/agent/chat", { message: "Make the mobile site now of the prompt you created.", ...body }, {}, signal));
};

/** A user-started mock generation, finished: returns its item id. */
async function mockImage(prompt: string): Promise<string> {
  const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt, maxCredits: 1, sources: [] })));
  expect(res.status).toBe(202);
  const { job } = (await res.json()) as { job: { itemId: string; provider: string } };
  expect(job.provider).toBe("mock");
  await settleJobs();
  return job.itemId;
}

// CI has no stash-library-data (see tools/ci/needs-library-web.txt): the tests that read a real library item skip there.
const noLibrary = process.env.STASH_CI_NO_LIBRARY === "1";

describe("a mock result is never a real image (decision 2)", () => {
  const CANVAS = "intent-mock";
  let mockItem = "";
  let mockNode = "";

  beforeAll(async () => {
    mockItem = await mockImage("a red chair");
    mockNode = await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => placeItem(doc, { itemId: mockItem, itemKind: "image", x: 0, y: 0 }, "local-user"));
  });

  const body = (selectedNodeIds: string[], itemIds: string[]) => ({
    scope: { type: "canvas", canvasId: CANVAS },
    context: { surface: "canvas", selectedNodeIds, itemIds },
  });

  it("a selected mock image is not in the agent's inspiration digest", async () => {
    await ndjson(await send("ok", body([mockNode], [mockItem]))).rest();
    const data = block(runs().at(-1)!.stdin);
    const ids = (data.inspiration?.items ?? []).map((r: { id: string }) => r.id);
    expect(ids).not.toContain(mockItem);
  });

  it("the agent may not use a mock image as a remix source or a reference", async () => {
    const stop = new AbortController();
    const stream = ndjson(await send("slow", body([mockNode], [mockItem]), stop.signal));
    const start = (await stream.next()) as Extract<ChatEvent, { type: "start" }>;
    await stream.until((e) => e.type === "tools");
    // Agent runs never start a generation (Neon review BLOCK 2): the source check is the estimate route's.
    const estimateRoute = await import("@/app/api/generate/estimate/route");
    const remix = await estimateRoute.POST(post("/api/generate/estimate", { mode: "remix", prompt: "warmer", sources: [{ itemId: mockItem }] }, { "x-stash-agent-run": start.runId }));
    expect(remix.status).toBe(403);
    const ref = await estimateRoute.POST(post("/api/generate/estimate", { mode: "generate", prompt: "a poster", sources: [{ itemId: mockItem }] }, { "x-stash-agent-run": start.runId }));
    expect(ref.status).toBe(403);
    stop.abort();
    await stream.rest();
  });

  // Neon review BLOCK 1: a mock result started in this run must not enter the run's sources before its item is saved.
  it("a mock result this run started never joins the run's sources, and a placeholder is refused at check time", async () => {
    const runId = "r_" + "b".repeat(32);
    const pushed: ChatEvent[] = [];
    const run = {
      runId, scope: `canvas:${CANVAS}`, agentName: "a", conversationId: "c", allowGeneration: true, maxGenerations: 4, generations: 0,
      storeScope: fixtureScope(), sourceItemIds: new Set<string>(), siteSourceItemIds: new Set<string>(), push: (e: ChatEvent) => void pushed.push(e),
    };
    agentGlobals().runs.set(runId, run as never);
    try {
      const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "a green vase", maxCredits: 1, sources: [] }), { "x-stash-agent-run": runId }));
      expect(res.status).toBe(202);
      const { job } = (await res.json()) as { job: { itemId: string; provider: string } };
      expect(job.provider).toBe("mock");
      expect(run.sourceItemIds.has(job.itemId)).toBe(false);
      await settleJobs();
      // A placeholder that reached the sets by any path is still refused when it is used.
      run.sourceItemIds.add(mockItem);
      run.siteSourceItemIds.add(mockItem);
      await expect(checkRunSources(run as never, [{ itemId: mockItem }])).rejects.toThrow(/placeholder/);
      const site = new Request("http://127.0.0.1:5346/x", { headers: { host: "127.0.0.1:5346", "x-stash-agent-run": runId } });
      await expect(checkSiteRunItems(site, [mockItem])).rejects.toThrow(/placeholder/);
    } finally {
      agentGlobals().runs.delete(runId);
    }
  });

  // Amendment (decision 2 changed): the mock result is still saved to the library, titled and badged as a placeholder.
  it("a mock generation's item title says it is a placeholder", () => {
    expect(getStore(fixtureScope()).getItem(mockItem)?.title).toMatch(/^Placeholder: /);
  });

  // Neon review NIT 1: a board's chip and digest totals leave placeholders out.
  it.skipIf(noLibrary)("a board's inspiration totals do not count mock placeholders", async () => {
    const { buildInspiration } = await import("@/agent-server/inspiration");
    const { listItems } = await import("@/library/server/catalog");
    const store = getStore(fixtureScope());
    const real = listItems({ limit: 50 }, store).items.find((i) => !i.title.startsWith("Placeholder"))!.id;
    const board = store.createBoard({ title: "NIT 1 board" });
    store.addSaves(board.id, [real, mockItem]);
    const req = { scope: { type: "library" }, message: "ok", context: { surface: "library", selectedNodeIds: [], itemIds: [], boardId: board.id } } as never;
    const r = await buildInspiration(fixtureScope(), req, { agentOrigin: "agent:chat", readCanvas: async () => [] });
    expect(r.chip.total).toBe(1);
    expect(r.digest?.total).toBe(1);
    expect(r.digest?.note).not.toMatch(/shows 1 of 2/);
  });

  it("with default settings a mock generation spends nothing, so it never counts against the daily cap", async () => {
    // vitest.config pins STASH_MOCK_GEN_CREDITS=1 for the ledger tests; this test checks the shipped default.
    const pinned = process.env.STASH_MOCK_GEN_CREDITS;
    delete process.env.STASH_MOCK_GEN_CREDITS;
    try {
      await settleJobs();
      const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
      const before = spent();
      process.env.STASH_GEN_DAILY_CAP = String(before);
      const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "a blue lamp", maxCredits: 0, sources: [] })));
      expect(res.status).toBe(202);
      await settleJobs();
      expect(spent()).toBe(before);
    } finally {
      process.env.STASH_MOCK_GEN_CREDITS = pinned;
      process.env.STASH_GEN_DAILY_CAP = "20";
    }
  });

  // Neon review WARN 4: a 0-credit job is always allowed, even on a day already over the cap.
  it("a 0-credit mock generation is allowed when today's spend is already past the cap", async () => {
    const pinned = process.env.STASH_MOCK_GEN_CREDITS;
    delete process.env.STASH_MOCK_GEN_CREDITS;
    try {
      await settleJobs();
      const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
      const before = spent();
      expect(before).toBeGreaterThan(0);
      process.env.STASH_GEN_DAILY_CAP = "0";
      const est = await (await import("@/app/api/generate/estimate/route")).POST(post("/api/generate/estimate", { mode: "generate", prompt: "a blue lamp", sources: [] }));
      expect(((await est.json()) as { estimate: { allowed: boolean } }).estimate.allowed).toBe(true);
      const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "a blue lamp", maxCredits: 0, sources: [] })));
      expect(res.status).toBe(202);
      await settleJobs();
      expect(spent()).toBe(before);
    } finally {
      process.env.STASH_MOCK_GEN_CREDITS = pinned;
      process.env.STASH_GEN_DAILY_CAP = "20";
    }
  });
});

// The events-based record (frameId, makeId, rev; resumed turns; selection; deleted frame) is in dock-intent-e2e.test.ts.
describe("follow-ups update the frame just built (decision 4)", () => {
  it("a fresh conversation has no last-built frame", async () => {
    await ndjson(await send("ok", { scope: { type: "canvas", canvasId: "intent-empty" }, context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } })).rest();
    expect(block(runs().at(-1)!.stdin).lastBuilt ?? null).toBeNull();
  });
});

describe("a refused tool call's error reaches the chat whole (decision 5)", () => {
  // Neon review WARN 2: up to 2000 characters only for the site make tools; any other tool's error stays at 300.
  it("keeps up to 2000 characters of a site make tool's error and cuts any other tool's at 300", async () => {
    const events = (await ndjson(await send("longerr", { scope: { type: "canvas", canvasId: "longerr" }, context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } })).rest()) as ChatEvent[];
    const failed = events.filter((e): e is Extract<ChatEvent, { type: "tool_result" }> => e.type === "tool_result" && !e.ok);
    const plain = failed.find((e) => e.name === "get_item");
    const site = failed.find((e) => e.name === "build_site");
    expect(plain?.error?.length).toBeLessThanOrEqual(300);
    expect(site?.error?.length).toBeGreaterThan(300);
    expect(site?.error?.length).toBeLessThanOrEqual(2000);
    expect(site?.error).toMatch(/^refused: data-sc-count/);
  });
});

describe("run instructions (decisions 3, 5, 6, 7)", () => {
  let system = "";
  beforeAll(async () => {
    // allowGeneration in the body is ignored (Neon review BLOCK 2).
    await ndjson(await send("ok", { scope: { type: "canvas", canvasId: "intent-rules" }, allowGeneration: true, context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } })).rest();
    system = systemOf(runs().at(-1)!);
  });

  it("the agent never starts an image: it estimates, and the user clicks Run on the card", () => {
    expect(system).toMatch(/never start an image generation yourself/);
    expect(system).toMatch(/Run button/);
    expect(system).not.toMatch(/allow generation for the next message|Image generation is allowed/);
  });

  it("answers first when the message asks for advice, a prompt or options, and offers to build", () => {
    expect(system).toMatch(/asks for advice, a prompt or options/i);
    expect(system).toMatch(/answer in chat/i);
    expect(system).toMatch(/offer to build/i);
  });

  it("a requested prompt is given in full, not cut to a short reply", () => {
    expect(system).not.toMatch(/Finish with a short reply \(1-3 sentences/);
  });

  it("builds with marked placeholders and asks in one line; never invents a brand name unmarked", () => {
    expect(system).toMatch(/placeholder/i);
    expect(system).toMatch(/ask in one line/i);
    expect(system).toMatch(/brand name/i);
  });

  it("follow-ups revise lastBuilt; a new frame only when asked", () => {
    expect(system).toMatch(/lastBuilt/);
    expect(system).toMatch(/new frame only when/i);
  });

  it("retries a refused tool input once before reporting a missing effect", () => {
    expect(system).toMatch(/retry once/i);
  });

  it("uses fitting library references before gradients and says which", () => {
    expect(system).toMatch(/library/i);
    expect(system).toMatch(/gradient/i);
  });

  it("a mobile site starts in a phone frame, and a size follow-up never makes a second frame (replay 2026-12-09)", () => {
    expect(system).toMatch(/presetId "site-phone"/);
    expect(system).toMatch(/never make a new frame only to change its size/i);
  });

  it("says plainly what this build cannot do (video) and offers what exists", () => {
    expect(system).toMatch(/cannot generate new video/i);
  });
});
