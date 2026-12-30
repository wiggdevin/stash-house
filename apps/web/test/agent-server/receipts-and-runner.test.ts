// @vitest-environment node
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getStore, ReceiptStore } from "@stash/data";
import type { AgentContext, AgentToolName, ChatEvent, ChatRequest, StoreScope } from "@stash/schema";
import type { LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, FAKE, mcpEnvOf, ndjson, post, readRuns, sleep, systemArg, tempStore } from "../agent/server/helpers";

const dir = tempStore("moves-1-3");
const { allowedTools, intentRules, recapOf, resultItems, runChat, summarize, systemRules } = await import("@/agent-server/runner");
const { agentGlobals, closeRun, recordRunChange, settleJobs, takeRunChanges } = await import("@/agent-server/state");
const chat = await import("@/app/api/agent/chat/route");

const LIB = { type: "library" } as const;
const CTX_LIB: AgentContext = { surface: "library", selectedNodeIds: [], itemIds: [] };
const CTX_CANVAS: AgentContext = { surface: "canvas", selectedNodeIds: [], itemIds: [] };

const canvasReq = (extra: Partial<ChatRequest> = {}): ChatRequest => ({
  scope: { type: "canvas", canvasId: "c_test" },
  message: "help with workspace",
  context: CTX_CANVAS,
  ...extra,
});
const libraryReq = (extra: Partial<ChatRequest> = {}): ChatRequest => ({
  scope: LIB,
  message: "help with library",
  context: CTX_LIB,
  ...extra,
});

function makeFakeWidgetCli(filePath: string, toolName: AgentToolName, artifactId: string, result?: object): string {
  const payload = JSON.stringify(result ?? {
    artifact: { id: artifactId, title: "Motion Card", version: 1, runtime: "react" },
    keyframes: 6,
  });
  const script = `#!/usr/bin/env node
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => {
  emit({ type: "system", subtype: "init", session_id: "0b6f6f4e-2c1d-4c1a-9a51-6f1e2d3c4b5a", mcp_servers: [{ name: "stash", status: "connected" }], tools: ["mcp__stash__${toolName}"] });
  emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_1", name: "mcp__stash__${toolName}", input: {} }] } });
  emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: false, content: ${JSON.stringify(`[untrusted tool output]\n${payload}`)} }] } });
  emit({ type: "assistant", message: { content: [{ type: "text", text: "Created interactive widget." }] } });
  emit({ type: "result", subtype: "success", result: "Created interactive widget.", session_id: "0b6f6f4e-2c1d-4c1a-9a51-6f1e2d3c4b5a" });
});
`;
  writeFileSync(filePath, script, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await settleJobs();
  rmSync(dir, { recursive: true, force: true });
});

describe("Move 1: per-run receipt collector & SSE emission", () => {
  it("records changes on live runs up to 500 entries and drains on takeRunChanges", () => {
    const scope: StoreScope = fixtureScope();
    const runId = "r_" + "1".repeat(32);
    const live: LiveRun = {
      runId,
      scope: "library",
      agentName: "chat.test",
      conversationId: "c_" + "1".repeat(32),
      storeScope: scope,
      allowGeneration: false,
      maxGenerations: 0,
      generations: 0,
      sourceItemIds: new Set(),
      push: () => undefined,
    };
    agentGlobals().runs.set(runId, live);
    try {
      for (let i = 0; i < 510; i++) {
        recordRunChange(runId, { op: "create_board", id: `b_${i}` }, i < 3 ? `board ${i}` : undefined);
      }
      // Unknown or null runId is safely ignored
      recordRunChange(null, { op: "noop" }, "ignored");
      recordRunChange("r_missing", { op: "noop" }, "ignored");

      const first = takeRunChanges(live);
      expect(first.changes).toHaveLength(500);
      expect(first.labels).toEqual(["board 0", "board 1", "board 2"]);

      // Second drain is empty
      expect(takeRunChanges(live)).toEqual({ changes: [], labels: [] });

      // Closed run refuses further recording
      closeRun(live);
      recordRunChange(runId, { op: "after_close" }, "nope");
      expect(takeRunChanges(live)).toEqual({ changes: [], labels: [] });
    } finally {
      agentGlobals().runs.delete(runId);
    }
  });

  it("persists receipt and emits SSE receipt event before done on normal completion", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("slow");
    const ctrl = new AbortController();
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, context: CTX_LIB, message: "create a board" }, {}, ctrl.signal));
    expect(res.status).toBe(200);
    const stream = ndjson(res);
    const start = (await stream.until((e) => e.type === "start")) as Extract<ChatEvent, { type: "start" }>;

    recordRunChange(start.runId, { op: "create_board", boardId: "b_1" }, "Created board Mood");
    recordRunChange(start.runId, { op: "add_saves", boardId: "b_1", itemIds: ["it_1"] }, "Saved 1 item");

    // Abort mid-run to verify interrupted/aborted runs STILL persist and emit receipts!
    ctrl.abort();
    const events = await stream.rest();
    const receiptIdx = events.findIndex((e) => e.type === "receipt");
    const endIdx = events.findIndex((e) => e.type === "error" || e.type === "done");
    expect(receiptIdx).toBeGreaterThan(-1);
    expect(receiptIdx).toBeLessThan(endIdx);

    const receiptEv = events[receiptIdx] as Extract<ChatEvent, { type: "receipt" }>;
    expect(receiptEv).toMatchObject({
      type: "receipt",
      undoable: true,
      changeCount: 2,
      summary: "Created board Mood, Saved 1 item",
    });

    const stored = new ReceiptStore(getStore(fixtureScope())).get(receiptEv.receiptId);
    expect(stored).not.toBeNull();
    expect(stored?.runId).toBe(start.runId);
    expect(stored?.changes).toHaveLength(2);
  });

  it("marks a canvas change that no receipt will hold, and only that", async () => {
    const cases: [AgentToolName, object, true | undefined][] = [
      ["build_site", { makeId: "m_1", frameId: "f_1" }, true], ["add_card", { nodeId: "n_1" }, true],
      ["set_text", { undoRecorded: false, nodeId: "n_1" }, true], ["set_text", { nodeId: "n_1" }, undefined],
      ["create_component", { artifact: { id: "cmp_1" }, pinned: { nodeId: "n_1" } }, true], ["create_component", { artifact: { id: "cmp_1" } }, undefined],
      ["place_assets", { canvasId: "c_test", placed: [] }, true], ["place_assets", { canvasId: "c_other", placed: [] }, undefined],
      ["save_web_asset", { placed: { canvasId: "c_test", nodeId: "n_1" } }, true], ["save_web_asset", { placed: { canvasId: "c_other", nodeId: "n_1" } }, undefined],
      ["read_site", { makeId: "m_1" }, undefined], ["create_board", { id: "b_1" }, undefined],
    ];
    getStore(fixtureScope()).registerCanvas("c_test", "Fixture");
    for (const [i, [name, result, want]] of cases.entries()) {
      process.env.STASH_CLAUDE_BIN = makeFakeWidgetCli(join(dir, `fake-no-undo-${i}.mjs`), name, "", result);
      const events: ChatEvent[] = [];
      for await (const ev of runChat(fixtureScope(), canvasReq(), { apiBase: BASE, signal: new AbortController().signal })) events.push(ev);
      const done = events.find((e) => e.type === "tool_result");
      expect(done, name).toMatchObject({ name, ok: true });
      expect(done?.type === "tool_result" && done.noUndo, `${name} ${JSON.stringify(result)}`).toBe(want);
    }
    // Twelve runs, each of a new script: about half a second apiece on a busy Mac.
  }, 30_000);

  it("persists receipt before done on normal completion and never crashes finish() if ReceiptStore throws", async () => {
    const scope: StoreScope = fixtureScope();
    const fakeCli = makeFakeWidgetCli(join(dir, "fake-receipt-ok.mjs"), "create_component", "cmp_receipt_ok");
    process.env.STASH_CLAUDE_BIN = fakeCli;

    const q = runChat(scope, libraryReq(), { apiBase: BASE, signal: new AbortController().signal });
    const events: ChatEvent[] = [];
    for await (const ev of q) {
      events.push(ev);
      if (ev.type === "start") {
        recordRunChange(ev.runId, { op: "create_component", artifactId: "cmp_receipt_ok" }, "Created widget");
      }
    }
    const receiptIdx = events.findIndex((e) => e.type === "receipt");
    const doneIdx = events.findIndex((e) => e.type === "done");
    expect(receiptIdx).toBeGreaterThan(-1);
    expect(doneIdx).toBeGreaterThan(receiptIdx);

    // Now force ReceiptStore.prototype.record to throw and verify finish() still completes cleanly
    vi.spyOn(ReceiptStore.prototype, "record").mockImplementation(() => {
      throw new Error("disk full");
    });
    const q2 = runChat(scope, libraryReq(), { apiBase: BASE, signal: new AbortController().signal });
    const events2: ChatEvent[] = [];
    for await (const ev of q2) {
      events2.push(ev);
      if (ev.type === "start") {
        recordRunChange(ev.runId, { op: "create_board", boardId: "b_fail" }, "Board fail");
      }
    }
    expect(events2.some((e) => e.type === "done")).toBe(true);
    expect(events2.some((e) => e.type === "receipt")).toBe(false);
    await sleep(20);
  });
});

describe("Move 2: decouple allowGeneration from autonomous", () => {
  it("passes STASH_AGENT_OWNER_AUTONOMY without forcing STASH_AGENT_ALLOW_GENERATE, and vice versa", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("ok");

    // 1. autonomous: true, allowGeneration omitted -> OWNER_AUTONOMY=1, ALLOW_GENERATE=0
    const r1 = await chat.POST(post("/api/agent/chat", { scope: LIB, context: CTX_LIB, message: "organize boards", autonomous: true }));
    expect(r1.status).toBe(200);
    await ndjson(r1).rest();
    const run1 = readRuns(dir).at(-1)!;
    const env1 = mcpEnvOf(run1.argv);
    expect(env1.STASH_AGENT_OWNER_AUTONOMY).toBe("1");
    expect(env1.STASH_AGENT_ALLOW_GENERATE).toBe("0");
    expect(systemArg(run1.argv)).toContain("Owner-autonomy is active");
    expect(systemArg(run1.argv)).toContain("never start an image generation yourself");

    // 2. allowGeneration: true, autonomous omitted -> paid generation stays gated behind Run button (ALLOW_GENERATE=0), OWNER_AUTONOMY unset
    const r2 = await chat.POST(post("/api/agent/chat", { scope: LIB, context: CTX_LIB, message: "make a placeholder", allowGeneration: true }));
    expect(r2.status).toBe(200);
    await ndjson(r2).rest();
    const run2 = readRuns(dir).at(-1)!;
    const env2 = mcpEnvOf(run2.argv);
    expect(env2.STASH_AGENT_ALLOW_GENERATE).toBe("0");
    expect(env2.STASH_AGENT_OWNER_AUTONOMY).toBeUndefined();
    expect(systemArg(run2.argv)).not.toContain("Owner-autonomy is active");
    expect(systemArg(run2.argv)).toContain("never start an image generation yourself");
  });

  it.each([
    ["1", undefined, true], ["1", false, false], ["1", true, true],
    ["", undefined, false], ["", false, false], ["", true, true],
  ])("STASH_AGENT_AUTONOMOUS=%j with autonomous %j in the request: autonomy %j", async (env, autonomous, on) => {
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    vi.stubEnv("STASH_AGENT_AUTONOMOUS", env);
    try {
      const res = await chat.POST(post("/api/agent/chat", { scope: LIB, context: CTX_LIB, message: "organize boards", ...(autonomous === undefined ? {} : { autonomous }) }));
      expect(res.status).toBe(200);
      await ndjson(res).rest();
    } finally { vi.unstubAllEnvs(); }
    const run = readRuns(dir).at(-1)!;
    expect(mcpEnvOf(run.argv).STASH_AGENT_OWNER_AUTONOMY).toBe(on ? "1" : undefined);
    expect(systemArg(run.argv).includes("Owner-autonomy is active")).toBe(on);
  });
});

describe("Move 3: READ_ONLY_TOOLS, library get_canvas, capability prompt, SUMMARIZERS, resultItems & widget panel", () => {
  it("treats list_canvases, research_web, list_components, get_component as read-only in recapOf", () => {
    const msg = {
      id: "m1",
      conversationId: "c1",
      role: "assistant" as const,
      text: "Checked everything.",
      context: null,
      createdAt: "2026-12-19T00:00:00Z",
      events: [
        { type: "tool_result" as const, callId: "1", name: "list_canvases" as const, ok: true, summary: "2 canvases", error: null },
        { type: "tool_result" as const, callId: "2", name: "research_web" as const, ok: true, summary: "4 web results", error: null },
        { type: "tool_result" as const, callId: "3", name: "list_components" as const, ok: true, summary: "done", error: null },
        { type: "tool_result" as const, callId: "4", name: "get_component" as const, ok: true, summary: "done", error: null },
      ],
    };
    const [turn] = recapOf([msg]);
    expect(turn?.wrote).toBeUndefined();
  });

  it("allows get_canvas in library scope in open mode while keeping canvas write tools excluded", () => {
    const libTools = allowedTools(libraryReq());
    expect(libTools.has("get_canvas")).toBe(true);
    expect(libTools.has("place_item")).toBe(false);
    expect(libTools.has("view_frame")).toBe(false);
  });

  it("builds capability-aware systemRules without 'you cannot save them' contradiction", () => {
    const autoRules = systemRules(canvasReq(), false, true, false, true, true);
    expect(autoRules).not.toContain("you cannot save them");
    expect(autoRules).toContain("Owner-autonomy is active");
    for (const token of [
      "research_web",
      "save_web_asset",
      "list_boards",
      "get_board",
      "merge_boards",
      "preview: true",
      "manage_saves",
      "get_canvas(canvasId)",
      "place_assets",
      "ui_command",
      "manage_chrome",
      "create_component",
      "update_component",
      "list_components",
      "get_component",
      "video_to_component",
      "manage_live_panel",
      "undo_run",
    ]) {
      expect(autoRules).toContain(token);
    }

    // Both states name the button the user sees, and a new chat is offered only with the live UI tool.
    const offRules = systemRules(canvasReq(), false, true, false, true, false);
    expect(autoRules).toContain('"Autonomous mode" in the chat header is on for this message');
    expect(autoRules).toContain("Only the canvas-node part depends on this mode");
    expect(offRules).toContain('"Autonomous mode" in the chat header is off for this message');
    expect(offRules).not.toContain("Owner-autonomy is active");
    for (const r of [autoRules, offRules, systemRules(libraryReq(), false)]) expect(r).toContain('"chat:new"');

    // Restricted tool set omits unavailable workspace capabilities
    const minimalRules = systemRules(canvasReq(), false, true, false, true, false, new Set(["search_library", "get_canvas"]));
    expect(minimalRules).not.toContain("ui_command");
    expect(minimalRules).not.toContain("chat:new");
    expect(minimalRules).not.toContain("manage_chrome");
    expect(minimalRules).not.toContain("undo_run");
    expect(intentRules(canvasReq(), true, true, false, new Set(["search_library"]))).toBeInstanceOf(Array);
  });

  it("formats component artifact IDs and place_assets summaries accurately", () => {
    expect(summarize("create_component", JSON.stringify({ artifact: { id: "cmp_abc123", version: 1 } }))).toBe("component cmp_abc123 v1 created");
    expect(summarize("update_component", JSON.stringify({ artifact: { id: "cmp_abc123", version: 3 } }))).toBe("component cmp_abc123 v3 updated");
    expect(summarize("video_to_component", JSON.stringify({ itemId: "v1", open: "/motion?item=v1" }))).toBe("Motion: /motion?item=v1");
    expect(summarize("place_assets", JSON.stringify({ canvasId: "board-1", placed: [{ itemId: "a", nodeId: "n1" }, { itemId: "b", nodeId: "n2" }] }))).toBe("placed 2 on board-1");
    expect(summarize("place_assets", JSON.stringify({ canvasId: "board-1", placed: [{ itemId: "a", nodeId: "n1" }], failed: [{ itemId: "bad" }] }))).toBe("placed 1 on board-1 (1 failed)");
  });

  it("counts a place_assets result by its own counts: nodes an earlier call placed are not new, failures are not lost", () => {
    const at = { x: 0, y: 0 }, part = null;
    const outcomes = [
      { index: 0, itemId: "i_a", part, status: "already_placed", nodeId: "n_a" },
      { index: 1, itemId: "i_b", part, status: "failed", code: "not_found", error: "no such item", retryable: false },
    ];
    // 0 placed, 1 already placed, 1 failed: nodeIds still lists the node that was already there.
    const result = { canvasId: "board-1", layout: "grid", outcomes, counts: { requested: 2, placed: 0, alreadyPlaced: 1, failed: 1 }, nodeIds: ["n_a"], placed: [] };
    expect(summarize("place_assets", JSON.stringify(result))).toBe("placed 0 on board-1, 1 already there (1 failed)");
    // Counts win over the lists; without counts the outcomes are counted; without either, the older lists.
    const mixed = { ...result, outcomes: [...outcomes, { index: 2, itemId: "i_c", part, status: "placed", nodeId: "n_c", ...at }], nodeIds: ["n_a", "n_c"], placed: [{ nodeId: "n_c", itemId: "i_c", part, ...at }] };
    expect(summarize("place_assets", JSON.stringify({ ...mixed, counts: { requested: 3, placed: 1, alreadyPlaced: 1, failed: 1 } }))).toBe("placed 1 on board-1, 1 already there (1 failed)");
    expect(summarize("place_assets", JSON.stringify({ ...mixed, counts: undefined }))).toBe("placed 1 on board-1, 1 already there (1 failed)");
    expect(summarize("place_assets", JSON.stringify({ canvasId: "board-1", nodeIds: ["n1", "n2"] }))).toBe("placed 2 on board-1");
    expect(summarize("place_assets", JSON.stringify({ canvasId: "board-1", counts: { placed: -1, alreadyPlaced: "x", failed: 2 }, placed: [], outcomes: [] }))).toBe("placed 0 on board-1 (2 failed)");
  });

  it("extracts ToolResultItems from create_item, update_item, crop_item, save_web_asset, and place_assets", () => {
    const db = new Map([
      ["it_1", { title: "Hero Photo", cover: null }],
      ["it_2", { title: "Cropped Detail", cover: null }],
      ["it_3", { title: "Web Reference", cover: null }],
    ]);
    const resolve = (id: string) => db.get(id) ?? null;

    expect(resultItems("create_item", JSON.stringify({ item: { id: "it_1" } }), resolve)).toEqual([{ itemId: "it_1", title: "Hero Photo", cover: null }]);
    expect(resultItems("update_item", JSON.stringify({ item: { id: "it_1" } }), resolve)).toEqual([{ itemId: "it_1", title: "Hero Photo", cover: null }]);
    expect(resultItems("crop_item", JSON.stringify({ item: { id: "it_2" } }), resolve)).toEqual([{ itemId: "it_2", title: "Cropped Detail", cover: null }]);
    expect(resultItems("save_web_asset", JSON.stringify({ item: { id: "it_3" }, placed: { canvasId: "c1", nodeId: "node_9" } }), resolve)).toEqual([
      { itemId: "it_3", title: "Web Reference", cover: null, nodeIds: ["node_9"] },
    ]);
    expect(
      resultItems(
        "place_assets",
        JSON.stringify({
          canvasId: "c1",
          placed: [
            { itemId: "it_1", nodeId: "node_1" },
            { itemId: "it_2", nodeId: "node_2" },
          ],
        }),
        resolve,
      ),
    ).toEqual([
      { itemId: "it_1", title: "Hero Photo", cover: null, nodeIds: ["node_1"] },
      { itemId: "it_2", title: "Cropped Detail", cover: null, nodeIds: ["node_2"] },
    ]);
  });

  it.each(["create_component"] as const)("emits widget panel event when %s succeeds", async (toolName) => {
    const artifactId = `cmp_live_${toolName}`;
    process.env.STASH_CLAUDE_BIN = makeFakeWidgetCli(join(dir, `fake-${toolName}.mjs`), toolName, artifactId);
    const scope: StoreScope = fixtureScope();
    const q = runChat(scope, libraryReq(), { apiBase: BASE, signal: new AbortController().signal });
    const events: ChatEvent[] = [];
    for await (const ev of q) events.push(ev);

    const panelEv = events.find((e) => e.type === "panel");
    expect(panelEv).toEqual({
      type: "panel",
      libraryId: "widget",
      version: 1,
      source: `widget:${artifactId}`,
    });
    const toolRes = events.find((e) => e.type === "tool_result" && e.name === toolName);
    expect(toolRes && toolRes.type === "tool_result" && toolRes.summary).toContain(artifactId);
  });
});
