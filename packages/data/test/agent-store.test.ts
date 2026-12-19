import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AgentContextSchema } from "@stash/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentStore } from "../src/agent-store";
import { addLoopColumns } from "../src/telemetry";
import { WORKSPACE_SCHEMA } from "../src/workspace-schema";
import { fixtureMember, fixtureStore, hex32, makeJob, tempDirs } from "./fixture-store";

const temps = tempDirs();
let dir: string, store: ReturnType<typeof fixtureStore>, agent: AgentStore;
beforeEach(() => { dir = temps.make("stash-agent-"); store = fixtureStore(join(dir, "stash.db")); agent = new AgentStore(store); });
afterEach(() => { vi.useRealTimers(); store.close(); temps.clean(); });

describe("schema, conversations, messages, jobs, spend & telemetry", () => {
  it("applies schema idempotently, creates/lists/deletes conversations preserving jobs/canvases, and validates claude sessions", async () => {
    const path = join(temps.make("stash-agent-schema-"), "stash.db"), sa = fixtureStore(path), board = sa.createBoard({ title: "Keep me" });
    sa.db.prepare("INSERT INTO favorites (workspace_id,user_id,item_id,created_at) VALUES (?,?,'x','2026-12-07')").run(sa.scope.workspaceId, sa.scope.userId);
    sa.db.exec(WORKSPACE_SCHEMA); sa.close();
    const sb = fixtureStore(path), tables = (sb.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of ["favorites", "agent_conversations", "agent_messages", "generation_jobs", "generation_spend"]) expect(tables).toContain(t);
    expect([sb.getBoard(board.id)?.title, sb.db.prepare("SELECT count(*) AS n FROM favorites").get()]).toEqual(["Keep me", { n: 1 }]);
    sb.close();

    store.registerCanvas("main", "Main");
    const a = agent.createConversation("library", "  first   chat ");
    expect([/^c_[0-9a-f]{32}$/.test(a.id), a.title]).toEqual([true, "first chat"]);
    await new Promise((r) => setTimeout(r, 5));
    const b = agent.createConversation("library", "second"); agent.createConversation("canvas:p1", "other scope");
    expect([agent.listConversations("library").map((c) => c.id), agent.listConversations("library", 1).length, agent.getConversation(a.id)?.title]).toEqual([[b.id, a.id], 1, "first chat"]);
    const j = agent.putJob(makeJob({ status: "success", canvasId: "main", requestedBy: "agent:chat" })), canvases = store.listCanvases();
    agent.appendMessage({ conversationId: a.id, role: "user", text: "hi" });
    expect([agent.deleteConversation(a.id), agent.deleteConversation(a.id), agent.getConversation(a.id), store.db.prepare("SELECT count(*) AS n FROM agent_messages").get(), agent.getJob(j.id), store.listCanvases()])
      .toEqual([true, false, null, { n: 0 }, j, canvases]);

    const c = agent.createConversation("library", "t"), sid = "0b7c1d2e-3f40-4a5b-9c6d-7e8f90a1b2c3";
    expect(agent.claudeSession(c.id)).toBeNull();
    expect(() => agent.setClaudeSession(c.id, "--evil")).toThrow();
    agent.setClaudeSession(c.id, sid); expect(agent.claudeSession(c.id)).toBe(sid);
    agent.setClaudeSession(c.id, null); expect(agent.claudeSession(c.id)).toBeNull();
    store.db.prepare("UPDATE agent_conversations SET claude_session='--resume x' WHERE id=?").run(c.id);
    expect(agent.claudeSession(c.id)).toBeNull();
  });

  it("renames with create rules, preserves activity order and session, scopes to actor, and cleans titles", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z")); const older = agent.createConversation("canvas:main", "Older");
    vi.setSystemTime(new Date("2026-12-10T10:00:00.000Z")); const newer = agent.createConversation("canvas:main", "Newer");
    agent.appendMessage({ conversationId: newer.id, role: "user", text: "hi" });
    agent.setAgentSession(older.id, "claude-opus-5-5", "11111111-1111-4111-8111-111111111111");
    const before = agent.getConversation(older.id)!, sessionBefore = agent.agentSession(older.id);
    vi.setSystemTime(new Date("2026-12-10T11:00:00.000Z"));
    expect(agent.renameConversation(older.id, "  Hero\n\tpass   final ")).toEqual({ ...before, title: "Hero pass final" });
    expect([agent.renameConversation(older.id, "   ")!.title, agent.renameConversation(older.id, "x".repeat(200))!.title.length, agent.listConversations("canvas:main").map((c) => c.id), agent.agentSession(older.id), agent.renameConversation(`c_${hex32("f")}`, "x")])
      .toEqual(["Conversation", 80, [newer.id, older.id], sessionBefore, null]);

    const theirs = new AgentStore(fixtureMember(store, "someone-else")), tc = theirs.createConversation("canvas:main", "Theirs");
    expect([agent.renameConversation(tc.id, "Mine"), theirs.getConversation(tc.id)!.title]).toEqual([null, "Theirs"]);
    const { cleanTitle } = await import("@stash/data/title");
    expect([cleanTitle("Pay\u202Eload\u200B\u2066 <b>x</b>\u0000"), cleanTitle("a\u0007b\u0085c\u009Fd\u200Ee\uFEFFf"), cleanTitle("Café — 字体 ✨"), cleanTitle("\u200B\u202E\u0007  ")])
      .toEqual(["Payload <b>x</b>", "a b c def", "Café — 字体 ✨", ""]);
    const c = agent.createConversation("canvas:main", "Hero\u202E pass\u200B");
    expect([c.title, agent.renameConversation(c.id, "\u2066\u2069")!.title]).toEqual(["Hero pass", "Conversation"]);
  });

  it("appends messages, strips visible band, reads future tool events as tool_other, and enforces strict writes", () => {
    const c = agent.createConversation("canvas:p1", "t");
    const ctx = { surface: "canvas" as const, selectedNodeIds: ["n1"], itemIds: ["i1"], visible: { x: -100, y: 20, width: 800, height: 600 } };
    const m = agent.appendMessage({ conversationId: c.id, role: "user", text: "place it", context: ctx });
    agent.appendMessage({ conversationId: c.id, role: "assistant", text: "done", events: [{ type: "tool_call", callId: "t1", name: "place_item", input: { itemId: "i1" } }] });
    const ms = agent.listMessages(c.id);
    const raw = (store.db.prepare("SELECT context FROM agent_messages WHERE id=?").get(m.id) as { context: string }).context;
    const OldContextSchema = AgentContextSchema.omit({ visible: true });
    expect([ms.map((x) => x.role), ms[0]!.context, "visible" in (m.context ?? {}), OldContextSchema.safeParse(JSON.parse(raw)).success, OldContextSchema.safeParse({ ...JSON.parse(raw), visible: ctx.visible }).success, agent.getConversation(c.id)!.updatedAt >= c.updatedAt])
      .toEqual([["user", "assistant"], { surface: "canvas", selectedNodeIds: ["n1"], itemIds: ["i1"] }, false, true, false, true]);
    expect(ms[1]!.events[0]).toMatchObject({ type: "tool_call", name: "place_item" });
    expect(() => agent.appendMessage({ conversationId: `c_${hex32("f")}`, role: "user", text: "x" })).toThrow();

    const rawRow = (events: unknown[]) => {
      const c2 = agent.createConversation("canvas:p1", "t"), m2 = agent.appendMessage({ conversationId: c2.id, role: "assistant", text: "done" });
      store.db.prepare("UPDATE agent_messages SET events=? WHERE id=?").run(JSON.stringify(events), m2.id);
      return c2.id;
    };
    const text = { type: "text", text: "Checked." }, build = { type: "tool_result", callId: "b1", name: "build_site", ok: true, summary: "site rev 1", error: null };
    const id = rawRow([build, { type: "tool_call", callId: "k1", name: "check_site_future", input: { frameId: "f" } }, { type: "tool_result", callId: "k1", name: "check_site_future", ok: true, summary: "3 pages fine", error: null }, text]);
    expect(agent.listMessages(id)[0]!.events).toEqual([build, { type: "tool_other", callId: "k1", name: "check_site_future", phase: "call" }, { type: "tool_other", callId: "k1", name: "check_site_future", phase: "result", ok: true, summary: "3 pages fine" }, text]);
    expect(() => agent.listMessages(rawRow([{ type: "tool_result", callId: "b1", name: "build_site", ok: "yes" }]))).toThrow();
    const c3 = agent.createConversation("canvas:p1", "t");
    expect(() => agent.appendMessage({ conversationId: c3.id, role: "assistant", text: "x", events: [{ type: "tool_call", callId: "k1", name: "check_site_future", input: {} } as never] })).toThrow();
    expect(() => agent.appendMessage({ conversationId: c3.id, role: "assistant", text: "x", events: [{ type: "tool_other", callId: "k1", name: "check_site_future", phase: "call" }] })).toThrow();
    expect(agent.listMessages(c3.id)).toEqual([]);
  });

  it("manages jobs, provenance/approval reads, and spend ledger across connections", () => {
    agent.putJob(makeJob()); agent.putJob(makeJob({ id: `g_${hex32("c")}`, status: "in_progress" })); agent.putJob(makeJob({ id: `g_${hex32("d")}`, status: "success" }));
    store.db.prepare("UPDATE generation_jobs SET json='{broken' WHERE id=?").run(`g_${hex32("c")}`);
    expect(agent.listOpenJobs().map((j) => j.id)).toEqual([`g_${hex32("a")}`]);
    agent.putJob(makeJob({ status: "failure", errorCode: "internal", updatedAt: "2026-12-07T10:01:00.000Z" }));
    expect(agent.getJob(`g_${hex32("a")}`)).toMatchObject({ status: "failure", errorCode: "internal" });
    expect([agent.listOpenJobs(), agent.getJob(`g_${hex32("e")}`)]).toEqual([[], null]);
    expect(() => agent.putJob({ ...makeJob(), id: "bad" })).toThrow();

    const put = (id: string, json: string, at: string) => store.prepare("INSERT INTO items (workspace_id,created_by,id,kind,json,created_at,updated_at) VALUES (:workspace,:actor,?,'image',?,?,?)").run(id, json, at, at);
    const generation = { jobId: `g_${hex32("a")}`, mode: "remix", provider: "mock", model: "mock-image-1", prompt: "p", sourceItemIds: [`u_${hex32("c")}`] };
    put(`u_${hex32("1")}`, JSON.stringify({ provenance: { generation } }), "2026-12-07T10:00:00.000Z");
    put(`u_${hex32("2")}`, JSON.stringify({ provenance: { generation } }), "2026-12-07T11:00:00.000Z");
    put(`u_${hex32("3")}`, "{not json", "2026-12-07T11:01:00.000Z");
    put(`u_${hex32("4")}`, JSON.stringify({ provenance: { generation: { mode: "remix" } } }), "2026-12-07T11:02:00.000Z");
    put(`u_${hex32("5")}`, JSON.stringify({ provenance: {} }), "2026-12-07T11:03:00.000Z");
    expect(agent.listGeneratedItemsSince("2026-12-07T10:30:00.000Z").map((r) => [r.itemId, r.createdAt, r.generation.mode])).toEqual([[`u_${hex32("2")}`, "2026-12-07T11:00:00.000Z", "remix"]]);

    const a = agent.createConversation("library", "a"), b = agent.createConversation("library", "b"), key = `a_${hex32("e")}`;
    agent.appendMessage({ conversationId: b.id, role: "assistant", text: "", events: [{ type: "estimate", callId: "e1", estimate: { provider: "mock", model: "mock-image-1", credits: 1, spentToday: 0, dailyCap: 10, allowed: true, reason: null, sendsMedia: [], approvalKey: key } } as never] });
    expect([agent.approvalKeyInOtherConversation(a.id, [key]), agent.approvalKeyInOtherConversation(b.id, [key]), agent.approvalKeyInOtherConversation(a.id, [`a_${hex32("f")}`])]).toEqual([true, false, false]);

    const day = "2026-12-07";
    agent.recordSpend(`g_${hex32("1")}`, "mock", 1, day); agent.recordSpend(`g_${hex32("2")}`, "higgsfield", 2.5, day); agent.recordSpend(`g_${hex32("3")}`, "mock", 4, "2026-12-06");
    expect([agent.spentOn(day), agent.spentOn(day, "mock")]).toEqual([3.5, 1]);
    agent.setSpend(`g_${hex32("1")}`, 2.5); expect(agent.spentOn(day)).toBe(5);
    expect(() => agent.setSpend(`g_${hex32("1")}`, Number.NaN)).toThrow();
    agent.refundSpend(`g_${hex32("2")}`); expect(agent.spentOn(day)).toBe(2.5);
    expect(() => agent.recordSpend(`g_${hex32("4")}`, "mock", -1, day)).toThrow();
    expect(() => agent.recordSpend(`g_${hex32("4")}`, "mock", 1, "12/07")).toThrow();

    const other = new AgentStore(fixtureStore(join(dir, "stash.db")));
    try {
      expect([agent.reserveSpend(`g_${hex32("5")}`, "mock", 16.5, day, 20), other.reserveSpend(`g_${hex32("6")}`, "mock", 2, day, 20), other.reserveSpend(`g_${hex32("6")}`, "mock", 1, day, 20), agent.spentOn(day), agent.reserveSpend(`g_${hex32("7")}`, "mock", 1, "2026-12-08", 20)])
        .toEqual([true, false, true, 20, true]);
      expect(() => agent.reserveSpend(`g_${hex32("5")}`, "mock", 0, day, 20)).toThrow();
    } finally { other.store.close(); }
  });

  it("adds telemetry loop columns idempotently under write lock and tolerates duplicate-column race", () => {
    const OLD = "CREATE TABLE telemetry_runs (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, conversationId TEXT, scope TEXT NOT NULL, door TEXT NOT NULL, driver TEXT NOT NULL, model TEXT NOT NULL, startedAt TEXT NOT NULL, endedAt TEXT, reason TEXT, state TEXT NOT NULL DEFAULT 'running', failed INTEGER NOT NULL DEFAULT 0, reports INTEGER NOT NULL DEFAULT 0)";
    const oldDb = () => { const p = join(temps.make("telemetry-cols-"), "stash.db"), d = new DatabaseSync(p); d.exec(OLD); d.close(); return p; };
    const ins = (d: DatabaseSync) => d.prepare("INSERT INTO telemetry_runs (id,workspace,scope,door,driver,model,startedAt,loopId,seat,round) VALUES (?,?,?,?,?,?,?,?,?,?)").run("r_1", "personal", "canvas:c", "chat", "codex-cli", "gpt-6.3-astra", "2026-12-15T00:00:00.000Z", "l_1", 2, 1);
    const racing = (db: DatabaseSync, between: () => void, stale = false): DatabaseSync => new Proxy(db, {
      get(target, key) {
        if (key === "prepare") return (sql: string) => { if (!sql.startsWith("PRAGMA table_info")) return target.prepare(sql); const rows = stale ? [] : target.prepare(sql).all(); between(); return { all: () => rows }; };
        const v = Reflect.get(target, key, target); return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const p1 = oldDb(), a = new DatabaseSync(p1), b = new DatabaseSync(p1);
    try {
      addLoopColumns(a); addLoopColumns(b); ins(b);
      expect([(a.prepare("PRAGMA table_info(telemetry_runs)").all() as { name: string }[]).map((c) => c.name).filter((c) => ["loopId", "seat", "round"].includes(c)), a.prepare("SELECT loopId, seat, round FROM telemetry_runs").get()])
        .toEqual([["loopId", "seat", "round"], { loopId: "l_1", seat: 2, round: 1 }]);
    } finally { a.close(); b.close(); }
    const p2 = oldDb(), c = new DatabaseSync(p2), d = new DatabaseSync(p2);
    let other: string | null = null;
    try {
      c.exec("PRAGMA busy_timeout = 0");
      addLoopColumns(racing(d, () => { try { c.exec("ALTER TABLE telemetry_runs ADD COLUMN loopId TEXT"); other = "added"; } catch (e) { other = String((e as Error).message); } }));
      expect(other).toMatch(/locked|busy/i); ins(d);
    } finally { c.close(); d.close(); }
    const p3 = oldDb(), e = new DatabaseSync(p3), f = new DatabaseSync(p3);
    try { addLoopColumns(e); expect(() => addLoopColumns(racing(f, () => {}, true))).not.toThrow(); ins(f); } finally { e.close(); f.close(); }
  });
});
