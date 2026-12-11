import { fixtureMember, fixtureStore } from "./fixture-store";
/** W1-C: AgentStore.renameConversation changes only the title, inside the caller's workspace and actor. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GenJob } from "@stash/schema";
import { AgentStore } from "../src/agent-store";

let dir: string;
let store: ReturnType<typeof fixtureStore>;
let agent: AgentStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "stash-agent-rename-"));
  store = fixtureStore(join(dir, "stash.db"));
  agent = new AgentStore(store);
});
afterEach(() => {
  vi.useRealTimers();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it("renames with the same title rules as create and keeps activity order and the stored session", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z"));
  const older = agent.createConversation("canvas:main", "Older");
  vi.setSystemTime(new Date("2026-12-10T10:00:00.000Z"));
  const newer = agent.createConversation("canvas:main", "Newer");
  agent.appendMessage({ conversationId: newer.id, role: "user", text: "hi" });
  agent.setAgentSession(older.id, "claude-opus-5-5", "11111111-1111-4111-8111-111111111111");
  const before = agent.getConversation(older.id)!;
  const sessionBefore = agent.agentSession(older.id);

  vi.setSystemTime(new Date("2026-12-10T11:00:00.000Z"));
  const renamed = agent.renameConversation(older.id, "  Hero\n\tpass   final ");
  expect(renamed).toEqual({ ...before, title: "Hero pass final" });
  expect(agent.getConversation(older.id)).toEqual(renamed);
  expect(agent.renameConversation(older.id, "   ")!.title).toBe("Conversation");
  expect(agent.renameConversation(older.id, "x".repeat(200))!.title).toHaveLength(80);
  // Renaming is not activity: the list order stays newest activity first.
  expect(agent.listConversations("canvas:main").map((c) => c.id)).toEqual([newer.id, older.id]);
  expect(sessionBefore).not.toBeNull();
  expect(agent.agentSession(older.id)).toEqual(sessionBefore);
});

it("returns null for a missing id and for another actor's conversation", () => {
  expect(agent.renameConversation(`c_${"f".repeat(32)}`, "x")).toBeNull();
  const theirs = new AgentStore(fixtureMember(store, "someone-else"));
  const c = theirs.createConversation("canvas:main", "Theirs");
  expect(agent.renameConversation(c.id, "Mine now")).toBeNull();
  expect(theirs.getConversation(c.id)!.title).toBe("Theirs");
});

it("cleans titles with one shared cleaner: control, zero-width and bidi characters go, ordinary Unicode stays (fix batch 1, NIT 1)", async () => {
  const { cleanTitle } = await import("@stash/data/title");
  expect(cleanTitle("Pay\u202Eload\u200B\u2066 <b>x</b>\u0000")).toBe("Payload <b>x</b>");
  expect(cleanTitle("a\u0007b\u0085c\u009Fd\u200Ee\uFEFFf")).toBe("a b c def");
  expect(cleanTitle("Café — 字体 ✨")).toBe("Café — 字体 ✨");
  expect(cleanTitle("\u200B\u202E\u0007  ")).toBe("");
  expect(cleanTitle("x".repeat(200))).toHaveLength(80);
  // The store uses it on create and rename; a title blank once cleaned keeps the store's "Conversation" fallback.
  const c = agent.createConversation("canvas:main", "Hero\u202E pass\u200B");
  expect(c.title).toBe("Hero pass");
  expect(agent.renameConversation(c.id, "\u2066\u2069")!.title).toBe("Conversation");
});

it("deleting a conversation removes its messages and leaves generation jobs and the canvas alone (fix batch 1, WARN 6)", () => {
  store.registerCanvas("main", "Main");
  const c = agent.createConversation("canvas:main", "Hero pass");
  agent.appendMessage({ conversationId: c.id, role: "user", text: "make a red square" });
  const job: GenJob = {
    id: `g_${"a".repeat(32)}`,
    status: "success",
    mode: "generate",
    provider: "mock",
    model: "mock-image-1",
    prompt: "a red square",
    sources: [],
    credits: 1,
    itemId: `u_${"b".repeat(32)}`,
    canvasId: "main",
    nodeId: null,
    requestedBy: "agent:chat",
    errorCode: null,
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:00:00.000Z",
  };
  agent.putJob(job);
  const jobBefore = agent.getJob(job.id);
  const canvases = store.listCanvases();
  expect(agent.deleteConversation(c.id)).toBe(true);
  expect(agent.getConversation(c.id)).toBeNull();
  expect(store.db.prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE conversation_id = ?").get(c.id)).toEqual({ n: 0 });
  expect(jobBefore).not.toBeNull();
  expect(agent.getJob(job.id)).toEqual(jobBefore);
  expect(store.listCanvases()).toEqual(canvases);
});
