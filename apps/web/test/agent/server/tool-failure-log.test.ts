// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BASE, FAKE, ndjson, post, tempStore } from "./helpers";

tempStore("tool-failure-log");
process.env.STASH_ENABLE_BYOA = "1";
const host = new URL(BASE).host;
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "127.0.0.1:5351" }), cookies: async () => ({ get: () => undefined, getAll: () => [] }) }));
vi.mock("@/lib/auth/page-context", () => ({ pageStoreScope: async () => ({ workspaceId: (await import("@stash/data")).PERSONAL_WORKSPACE_ID }) }));

// a log written before failures had a code and a status
const { getIdentityStore, PERSONAL_WORKSPACE_ID } = await import("@stash/data");
getIdentityStore().db.exec(`CREATE TABLE telemetry_runs (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, conversationId TEXT, scope TEXT NOT NULL, door TEXT NOT NULL, driver TEXT NOT NULL, model TEXT NOT NULL, startedAt TEXT NOT NULL, endedAt TEXT, reason TEXT, state TEXT NOT NULL DEFAULT 'running', failed INTEGER NOT NULL DEFAULT 0, reports INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE telemetry_events (id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES telemetry_runs(id) ON DELETE CASCADE, at TEXT NOT NULL, kind TEXT NOT NULL, feature TEXT, what TEXT, idea TEXT, severity TEXT, tool TEXT, durationMs INTEGER, error TEXT)`);
getIdentityStore().db.prepare("INSERT INTO telemetry_runs(id,workspace,scope,door,driver,model,startedAt,endedAt,state,failed) VALUES('old',?,'library','chat','fake','fixture','2026-12-01T00:00:00.000Z','2026-12-01T00:01:00.000Z','finished',1)").run(PERSONAL_WORKSPACE_ID);
getIdentityStore().db.exec("INSERT INTO telemetry_events(id,runId,at,kind,tool,durationMs,error) VALUES('old-event','old','2026-12-01T00:00:30.000Z','tool','add_layer',4,'Tool failed or refused')");

const { telemetry } = await import("@/agent-server/telemetry");
const { GET } = await import("@/app/api/agent/telemetry/route");
const { POST: chat } = await import("@/app/api/agent/chat/route");
const { default: AgentLog } = await import("@/app/(library)/(browse)/agent-log/page");

const ITEM = "u_" + "a".repeat(32);
const readLog = async () => (await (await GET(new Request(`${BASE}/api/agent/telemetry`, { headers: { host } }))).json()).records as Record<string, unknown>[];

describe("the agent log says why a tool failed", () => {
  it("upgrades an existing log in place, stores code, status and reason, and holds nothing from hostile errors", async () => {
    const log = telemetry(PERSONAL_WORKSPACE_ID);
    log.start({ id: "new", door: "chat", model: "fixture", driver: "fake", scope: "library" });
    log.tool("new", "add_layer", 5, { code: "source_not_allowed", status: 403, message: `not allowed: ${ITEM} titled 'Private Board'` });
    log.tool("new", "ui_command", 5, { code: "invalid_href", status: 400, message: "ui_command navigate was not applied: /w/x?token=hunter2" });
    log.tool("new", "get_item", 5, "Bearer sk-live-1 password=hunter2 /Users/me/secret https://x.test/?q=private prompt: a private cat");
    log.tool("new", "get_item", 5);

    const raw = JSON.stringify(getIdentityStore().db.prepare("SELECT * FROM telemetry_events").all());
    const json = await readLog(), html = renderToStaticMarkup(await AgentLog());
    for (const text of [raw, JSON.stringify(json), html]) expect(text).not.toMatch(/Private Board|hunter2|sk-live|secret|private|\/w\/x|\/Users\//);

    expect(json).toContainEqual(expect.objectContaining({ tool: "add_layer", ok: false, code: "source_not_allowed", status: 403, error: `The item is not one this run may use (${ITEM})` }));
    expect(json).toContainEqual(expect.objectContaining({ tool: "ui_command", code: "invalid_href", status: 400, error: "ui_command navigate was not applied: The link is not one the app may open" }));
    expect(json).toContainEqual(expect.objectContaining({ tool: "get_item", ok: true, code: null, status: null, error: null }));
    expect(json).toContainEqual(expect.objectContaining({ id: "old-event", ok: false, code: null, status: null, error: "Tool failed or refused" }));
    expect(html).toContain("source_not_allowed · HTTP 403");
    expect(html).toContain("invalid_href · HTTP 400");
    expect(html).toContain("Tool failed or refused");

    // the upgrade runs again on the upgraded database and keeps the rows
    vi.resetModules();
    expect((await import("@/agent-server/telemetry")).telemetry(PERSONAL_WORKSPACE_ID).list({ limit: 100 }).filter((r) => r.tool)).toHaveLength(5);
  });

  it("takes the code and status from a chat run's tool result and keeps the code line out of the thread", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("coded-error");
    const events = await ndjson(await chat(post("/api/agent/chat", { scope: { type: "library" }, message: "Read it", context: { surface: "library", selectedNodeIds: [], itemIds: [] } }))).rest();
    const result = events.find((e) => e.type === "tool_result");
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(events)).not.toContain("stash-error");
    expect(await readLog()).toContainEqual(expect.objectContaining({ tool: "get_item", code: "source_not_allowed", status: 403 }));
  });

  it("reads a result that ends with the calls-left note as if the note were not there", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("few-calls-left");
    const events = await ndjson(await chat(post("/api/agent/chat", { scope: { type: "library" }, message: "Count it", context: { surface: "library", selectedNodeIds: [], itemIds: [] } }))).rest();
    expect(events.find((e) => e.type === "tool_result")).toMatchObject({ ok: true, summary: "0 of 7 items" });
    expect(JSON.stringify(events)).not.toContain("calls sent in this run");
  });
});
