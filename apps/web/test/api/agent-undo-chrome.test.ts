// @vitest-environment node
// Toolbar chrome receipts: an agent run's PUT or DELETE on /api/chrome records `after`, and undo restores `before`
// only while the toolbar still equals `after`; a toolbar the person edited since is refused, never overwritten.
// Older changes without `after` keep their old restore.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ChromeStore, ReceiptStore, getStore } from "@stash/data";
import type { AgentReceipt, CanvasChromeConfig } from "@stash/schema";
import { agentGlobals, takeRunChanges, type LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

const dir = tempStore("undo-chrome");
const libDir = mkdtempSync(join(tmpdir(), "stash-undo-chrome-lib-"));
writeFileSync(join(libDir, "library.json"), JSON.stringify({ version: 1, generated: new Date().toISOString(), boards: [], items: [] }));
process.env.STASH_DATA_HOME = libDir;
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(libDir, { recursive: true, force: true });
});

const [undoRoute, chromeRoute] = await Promise.all([import("@/app/api/agent/undo/route"), import("@/app/api/chrome/route")]);
const store = () => getStore(fixtureScope());
const chrome = () => new ChromeStore(store());
let seq = 0;
const nextRunId = () => `r_${(0xc000 + ++seq).toString(16).padStart(32, "0")}`;
const nextScope = () => `canvas:chrome-${++seq}`;
const req = (path: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(`${BASE}${path}`, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });
const undo = async (receiptId: string) => json(await undoRoute.POST(req("/api/agent/undo", "POST", { receiptId })));

const tool = (name: string): CanvasChromeConfig => ({
  version: 1, tools: [{ id: "t1", name, icon: "sparkles", placement: "rail", order: 0, action: { kind: "prompt", prompt: "hi" } }],
} as CanvasChromeConfig);
/** Every ChromeStore.set stamps a new updatedAt, so configs are compared on everything else. */
const tools = (c: CanvasChromeConfig | null) => (c ? { ...c, updatedAt: undefined } : c);

function liveRunFor(runId: string): LiveRun {
  const base = fixtureScope();
  const run: LiveRun = {
    runId, scope: "library", agentName: "test-agent", conversationId: "c_" + "4".repeat(32), storeScope: { workspaceId: base.workspaceId, userId: base.userId },
    allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), ended: new AbortController(), push: () => {},
  };
  agentGlobals().runs.set(runId, run);
  return run;
}
function flush(run: LiveRun): AgentReceipt {
  const { changes, labels } = takeRunChanges(run);
  agentGlobals().runs.delete(run.runId);
  return new ReceiptStore(store()).record({ runId: run.runId, scope: run.scope, summary: labels.join(", ") || "changes", changes });
}

beforeEach(() => agentGlobals().runs.clear());

describe("toolbar chrome receipts", () => {
  it("records `after` on an agent PUT and refuses to overwrite a toolbar edited since the run", async () => {
    const scope = nextScope(), before = chrome().set(tool("Before"), scope);
    const runId = nextRunId(), run = liveRunFor(runId);
    const put = await json(await chromeRoute.PUT(req("/api/chrome", "PUT", { scope, config: tool("Agent") }, { "x-stash-agent-run": runId })));
    expect(put.status).toBe(200);
    expect(run.changes).toEqual([{ action: "update_chrome", scope, before, after: chrome().get(scope) }]);
    const receipt = flush(run);

    chrome().set(tool("Person"), scope);
    const refused = await undo(receipt.id);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ ok: false, undone: false });
    expect(refused.body.conflicts).toEqual([{ entity: "change", id: `chrome:${scope}`, code: "changed", message: `the toolbar (${scope}) was edited after the run` }]);
    expect(chrome().get(scope)?.tools[0]?.name).toBe("Person");
    expect(new ReceiptStore(store()).get(receipt.id)?.undoneAt).toBeNull();

    chrome().set(tool("Agent"), scope);
    const ok = await undo(receipt.id);
    expect(ok.status).toBe(200);
    expect(tools(chrome().get(scope))).toEqual(tools(before));
    expect((await undo(receipt.id)).body).toMatchObject({ alreadyUndone: true });
  });

  it("records `after: null` on an agent reset and refuses once the person set a toolbar again", async () => {
    const scope = nextScope(), before = chrome().set(tool("Before"), scope);
    const runId = nextRunId(), run = liveRunFor(runId);
    expect((await chromeRoute.DELETE(req(`/api/chrome?scope=${encodeURIComponent(scope)}`, "DELETE", undefined, { "x-stash-agent-run": runId }))).status).toBe(200);
    expect(run.changes).toEqual([{ action: "update_chrome", scope, before, after: null }]);
    expect(chrome().get(scope)).toBeNull();
    const receipt = flush(run);

    chrome().set(tool("Person"), scope);
    expect((await undo(receipt.id)).status).toBe(409);
    expect(chrome().get(scope)?.tools[0]?.name).toBe("Person");

    chrome().reset(scope);
    expect((await undo(receipt.id)).status).toBe(200);
    expect(tools(chrome().get(scope))).toEqual(tools(before));
  });

  it("records nothing without a run header, and refuses a change stored without `after` rather than overwrite a later toolbar", async () => {
    const scope = nextScope(), before = chrome().set(tool("Before"), scope);
    const run = liveRunFor(nextRunId());
    expect((await chromeRoute.PUT(req("/api/chrome", "PUT", { scope, config: tool("Plain") }))).status).toBe(200);
    expect(run.changes ?? []).toEqual([]);

    const legacy = new ReceiptStore(store()).record({ runId: nextRunId(), scope: "library", summary: "toolbar", changes: [{ action: "update_chrome", scope, before }] });
    const person = chrome().set(tool("Person"), scope);
    const res = await undo(legacy.id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", undone: false, conflicts: [expect.objectContaining({ entity: "change", id: `update_chrome:${scope}`, code: "unsupported" })] });
    expect(tools(chrome().get(scope))).toEqual(tools(person));
    expect(new ReceiptStore(store()).get(legacy.id)?.undoneAt).toBeNull();
  });
});
