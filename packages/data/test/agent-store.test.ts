import { fixtureStore } from "./fixture-store";
/** AgentStore: conversations, messages, jobs and the spend ledger on a temp store.db. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentContextSchema, type GenJob } from "@stash/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentStore } from "../src/agent-store";
import { Store } from "../src/store";

let dir: string;
let store: ReturnType<typeof fixtureStore>;
let agent: AgentStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "stash-agent-store-"));
  store = fixtureStore(join(dir, "stash.db"));
  agent = new AgentStore(store);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const hex = (c: string) => c.repeat(32);
const job = (over: Partial<GenJob> = {}): GenJob => ({
  id: `g_${hex("a")}`,
  status: "initiated",
  mode: "generate",
  provider: "mock",
  model: "mock-image-1",
  prompt: "a red square",
  sources: [],
  credits: 1,
  itemId: `u_${hex("b")}`,
  canvasId: null,
  nodeId: null,
  requestedBy: "user",
  errorCode: null,
  createdAt: "2026-12-07T10:00:00.000Z",
  updatedAt: "2026-12-07T10:00:00.000Z",
  ...over,
});

describe("conversations", () => {
  it("creates, lists newest first per scope, and deletes with messages", async () => {
    const a = agent.createConversation("library", "  first   chat ");
    expect(a.id).toMatch(/^c_[0-9a-f]{32}$/);
    expect(a.title).toBe("first chat");
    await new Promise((r) => setTimeout(r, 5));
    const b = agent.createConversation("library", "second");
    agent.createConversation("canvas:p1", "other scope");
    expect(agent.listConversations("library").map((c) => c.id)).toEqual([b.id, a.id]);
    expect(agent.listConversations("library", 1)).toHaveLength(1);
    expect(agent.getConversation(a.id)?.title).toBe("first chat");

    agent.appendMessage({ conversationId: a.id, role: "user", text: "hi" });
    expect(agent.deleteConversation(a.id)).toBe(true);
    expect(agent.deleteConversation(a.id)).toBe(false);
    expect(agent.getConversation(a.id)).toBeNull();
    expect(store.db.prepare("SELECT count(*) AS n FROM agent_messages").get()).toEqual({ n: 0 });
  });

  it("stores only UUID claude sessions and can clear them", () => {
    const c = agent.createConversation("library", "t");
    expect(agent.claudeSession(c.id)).toBeNull();
    expect(() => agent.setClaudeSession(c.id, "--evil")).toThrow();
    const sid = "0b7c1d2e-3f40-4a5b-9c6d-7e8f90a1b2c3";
    agent.setClaudeSession(c.id, sid);
    expect(agent.claudeSession(c.id)).toBe(sid);
    agent.setClaudeSession(c.id, null);
    expect(agent.claudeSession(c.id)).toBeNull();
    // a value written behind our back is never returned
    store.db.prepare("UPDATE agent_conversations SET claude_session = '--resume x' WHERE id = ?").run(c.id);
    expect(agent.claudeSession(c.id)).toBeNull();
  });
});

describe("messages", () => {
  it("appends and lists oldest first with events and context, and bumps updatedAt", () => {
    const c = agent.createConversation("canvas:p1", "t");
    const ctx = { surface: "canvas" as const, selectedNodeIds: ["n1"], itemIds: ["i1"] };
    agent.appendMessage({ conversationId: c.id, role: "user", text: "place it", context: ctx });
    agent.appendMessage({
      conversationId: c.id,
      role: "assistant",
      text: "done",
      events: [{ type: "tool_call", callId: "t1", name: "place_item", input: { itemId: "i1" } }],
    });
    const ms = agent.listMessages(c.id);
    expect(ms.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(ms[0]!.context).toEqual(ctx);
    expect(ms[1]!.events[0]).toMatchObject({ type: "tool_call", name: "place_item" });
    expect(agent.getConversation(c.id)!.updatedAt >= c.updatedAt).toBe(true);
  });

  it("keeps the visible band out of stored history, so a build from before slice 2G still parses it (review 2z B6)", () => {
    const c = agent.createConversation("canvas:p1", "t");
    const ctx = { surface: "canvas" as const, selectedNodeIds: [], itemIds: [], visible: { x: -100, y: 20, width: 800, height: 600 } };
    const m = agent.appendMessage({ conversationId: c.id, role: "user", text: "place it", context: ctx });
    expect(m.context).not.toHaveProperty("visible");
    const raw = (store.db.prepare("SELECT context FROM agent_messages WHERE id = ?").get(m.id) as { context: string }).context;
    expect(raw).not.toContain("visible");
    // The strict context schema of 1281511 (before `visible`): it must parse what this build stored.
    const OldContextSchema = AgentContextSchema.omit({ visible: true });
    expect(OldContextSchema.safeParse(JSON.parse(raw)).success).toBe(true);
    expect(OldContextSchema.safeParse({ ...JSON.parse(raw), visible: ctx.visible }).success).toBe(false);
    expect(agent.listMessages(c.id)[0]!.context).toEqual({ surface: "canvas", selectedNodeIds: [], itemIds: [] });
  });

  it("refuses a message for a missing conversation (foreign key)", () => {
    expect(() => agent.appendMessage({ conversationId: `c_${hex("f")}`, role: "user", text: "x" })).toThrow();
  });
});

describe("jobs", () => {
  it("puts, updates, gets and lists open jobs", () => {
    agent.putJob(job());
    agent.putJob(job({ id: `g_${hex("c")}`, status: "success" }));
    expect(agent.listOpenJobs().map((j) => j.id)).toEqual([`g_${hex("a")}`]);
    agent.putJob(job({ status: "failure", errorCode: "internal", updatedAt: "2026-12-07T10:01:00.000Z" }));
    expect(agent.getJob(`g_${hex("a")}`)).toMatchObject({ status: "failure", errorCode: "internal" });
    expect(agent.listOpenJobs()).toEqual([]);
    expect(agent.getJob(`g_${hex("d")}`)).toBeNull();
    expect(() => agent.putJob({ ...job(), id: "bad" })).toThrow();
  });
});

describe("reads for chat reference numbers", () => {
  it("lists generated items since a time row by row, skipping rows without a valid provenance", () => {
    const put = (id: string, json: string, at: string) =>
      store.prepare("INSERT INTO items (workspace_id, created_by, id, kind, json, created_at, updated_at) VALUES (:workspace, :actor, ?, 'image', ?, ?, ?)").run(id, json, at, at);
    const generation = { jobId: `g_${hex("a")}`, mode: "remix", provider: "mock", model: "mock-image-1", prompt: "p", sourceItemIds: [`u_${hex("c")}`] };
    put(`u_${hex("1")}`, JSON.stringify({ provenance: { generation } }), "2026-12-07T10:00:00.000Z"); // before `since`
    put(`u_${hex("2")}`, JSON.stringify({ provenance: { generation } }), "2026-12-07T11:00:00.000Z");
    put(`u_${hex("3")}`, "{not json", "2026-12-07T11:01:00.000Z");
    put(`u_${hex("4")}`, JSON.stringify({ provenance: { generation: { mode: "remix" } } }), "2026-12-07T11:02:00.000Z");
    put(`u_${hex("5")}`, JSON.stringify({ provenance: {} }), "2026-12-07T11:03:00.000Z");
    const rows = agent.listGeneratedItemsSince("2026-12-07T10:30:00.000Z");
    expect(rows.map((r) => [r.itemId, r.createdAt, r.generation.mode])).toEqual([[`u_${hex("2")}`, "2026-12-07T11:00:00.000Z", "remix"]]);
  });

  it("finds an approval key in another of this actor's conversations, not in this one", () => {
    const a = agent.createConversation("library", "a");
    const b = agent.createConversation("library", "b");
    const key = `a_${hex("e")}`;
    const estimate = { provider: "mock", model: "mock-image-1", credits: 1, spentToday: 0, dailyCap: 10, allowed: true, reason: null, sendsMedia: [], approvalKey: key };
    agent.appendMessage({ conversationId: b.id, role: "assistant", text: "", events: [{ type: "estimate", callId: "e1", estimate } as never] });
    expect(agent.approvalKeyInOtherConversation(a.id, [key])).toBe(true);
    expect(agent.approvalKeyInOtherConversation(b.id, [key])).toBe(false);
    expect(agent.approvalKeyInOtherConversation(a.id, [`a_${hex("f")}`])).toBe(false);
  });
});

describe("spend ledger", () => {
  it("records, sums per day and provider, and refunds", () => {
    agent.recordSpend(`g_${hex("1")}`, "mock", 1, "2026-12-07");
    agent.recordSpend(`g_${hex("2")}`, "higgsfield", 2.5, "2026-12-07");
    agent.recordSpend(`g_${hex("3")}`, "mock", 4, "2026-12-06");
    expect(agent.spentOn("2026-12-07")).toBe(3.5);
    expect(agent.spentOn("2026-12-07", "mock")).toBe(1);
    agent.refundSpend(`g_${hex("2")}`);
    expect(agent.spentOn("2026-12-07")).toBe(1);
    expect(() => agent.recordSpend(`g_${hex("4")}`, "mock", -1, "2026-12-07")).toThrow();
    expect(() => agent.recordSpend(`g_${hex("4")}`, "mock", 1, "12/07")).toThrow();
  });

  it("reserves atomically up to the cap and never over it", () => {
    const day = "2026-12-07";
    expect(agent.reserveSpend(`g_${hex("1")}`, "mock", 15, day, 20)).toBe(true);
    expect(agent.reserveSpend(`g_${hex("2")}`, "mock", 6, day, 20)).toBe(false);
    expect(agent.spentOn(day)).toBe(15);
    expect(agent.reserveSpend(`g_${hex("3")}`, "higgsfield", 5, day, 20)).toBe(true);
    expect(agent.spentOn(day)).toBe(20);
    expect(agent.reserveSpend(`g_${hex("4")}`, "mock", 0.5, day, 20)).toBe(false);
    // a duplicate job id rolls back and leaves the ledger as it was
    expect(() => agent.reserveSpend(`g_${hex("1")}`, "mock", 0, day, 20)).toThrow();
    expect(agent.spentOn(day)).toBe(20);
    expect(agent.reserveSpend(`g_${hex("5")}`, "mock", 1, "2026-12-08", 20)).toBe(true);
  });

  it("a second connection sees the cap that the first reserved (two processes)", () => {
    const other = new AgentStore(fixtureStore(join(dir, "stash.db")));
    try {
      expect(agent.reserveSpend(`g_${hex("1")}`, "mock", 19, "2026-12-07", 20)).toBe(true);
      expect(other.reserveSpend(`g_${hex("2")}`, "mock", 2, "2026-12-07", 20)).toBe(false);
      expect(other.reserveSpend(`g_${hex("2")}`, "mock", 1, "2026-12-07", 20)).toBe(true);
    } finally {
      other.store.close();
    }
  });
});

describe("audit 2026-12-08", () => {
  it("listOpenJobs returns only initiated and in_progress jobs and skips rows that no longer parse", () => {
    agent.putJob(job());
    agent.putJob(job({ id: `g_${hex("c")}`, status: "in_progress" }));
    agent.putJob(job({ id: `g_${hex("d")}`, status: "success" }));
    store.db.prepare("UPDATE generation_jobs SET json = '{broken' WHERE id = ?").run(`g_${hex("c")}`);
    expect(agent.listOpenJobs().map((j) => j.id)).toEqual([`g_${hex("a")}`]);
  });

  it("setSpend corrects a job's credits in place", () => {
    agent.recordSpend(`g_${hex("a")}`, "mock", 4, "2026-12-07");
    agent.setSpend(`g_${hex("a")}`, 2.5);
    expect(agent.spentOn("2026-12-07")).toBe(2.5);
    expect(() => agent.setSpend(`g_${hex("a")}`, Number.NaN)).toThrow();
  });
});
