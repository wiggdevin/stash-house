// @vitest-environment node
// Review of feat/vu-insights at 949c02d, worker items 6, 12, 14 and 15: each failed for the stated reason first.
import { getEventListeners } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema, type StashItem } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { fixtureScope } from "../fixture-store";
import { fakeOllama, syntheticImage } from "./fake-ollama";
import { saver, useInsightHome } from "./flow-kit";

useInsightHome("worker-review");
const data = await import("@stash/data");
const worker = await import("@/insights-server/worker");
const { requeueIfMediaChanged } = await import("@/insights-server/media");
const { setOllamaTransport } = await import("@/insights-server/ollama");

const fake = fakeOllama();
const db = () => data.getIdentityStore().db;
const scope = fixtureScope();
let save: (title: string, bytes: Uint8Array) => StashItem;
const RED = () => syntheticImage("E8552A", "F2A03C");
const ready = async (title: string) => {
  const x = save(title, RED());
  db().exec("UPDATE item_insights SET next_at=0");
  await worker.runInsightsPass({ db: db(), transport: fake.transport });
  expect(data.readInsightRow(db(), scope.workspaceId, x.id)?.status).toBe("ready");
  return x;
};

beforeAll(async () => { save = await saver(scope); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.stubEnv("STASH_DATA_HOME", process.env.STASH_DATA_HOME!); });
afterAll(async () => { await worker.stopInsightsWorker(); setOllamaTransport(null); vi.unstubAllEnvs(); });

describe("12: an idle worker loop does not pile up abort listeners", () => {
  it("keeps at most one listener on its signal over many idle sleeps", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect(worker.startInsightsWorker({ force: true })).toBe(true);
    const signal = (globalThis as unknown as Record<symbol, { ctl: AbortController }>)[Symbol.for("stash.insights.worker")]!.ctl.signal;
    for (let i = 0; i < 25; i++) await vi.advanceTimersByTimeAsync(worker.IDLE_MS + 1);
    expect(getEventListeners(signal, "abort").length).toBeLessThanOrEqual(1);
    vi.useRealTimers();
    await worker.stopInsightsWorker();
  });
});

describe("6: a heartbeat that throws (locked database) aborts the item instead of escaping its timer", () => {
  it("aborts the analysis, leaves the lease to expire, and throws nothing out of the timer", async () => {
    const x = await ready("(hb) Pinterest");
    data.requeueInsightEmbedding(db(), scope.workspaceId, x.id, data.readInsightRow(db(), scope.workspaceId, x.id)!.mediaKey);
    let locked = false, entered!: () => void;
    const inEmbed = new Promise<void>((r) => { entered = r; });
    const real = db();
    const proxied = new Proxy(real, {
      get(t, p) {
        if (p === "prepare") return (sql: string) => { if (locked) throw new Error("database is locked"); return t.prepare(sql); };
        const v = Reflect.get(t, p, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) as DatabaseSync;
    const transport = async (req: { path: string; body: unknown; signal?: AbortSignal }) => {
      if (req.path === "/api/embed") {
        entered(); locked = true;
        await new Promise((_, reject) => req.signal?.addEventListener("abort", () => reject(req.signal!.reason), { once: true }));
      }
      return fake.transport(req as never);
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const run = worker.runInsightsPass({ db: proxied, transport, max: 1 });
    await inEmbed;
    expect(() => vi.advanceTimersByTime(worker.HEARTBEAT_MS)).not.toThrow();
    const out = await run;
    locked = false;
    const lease = real.prepare("SELECT lease_token, lease_until FROM item_insights WHERE workspace_id=? AND item_id=?").get(scope.workspaceId, x.id);
    expect([out.outcomes, lease?.lease_token != null, Number(lease?.lease_until) > Date.now()]).toEqual([{ fenced: 1 }, true, true]);
    real.prepare("UPDATE item_insights SET lease_token=NULL, lease_until=NULL WHERE workspace_id=? AND item_id=?").run(scope.workspaceId, x.id);
  });
});

describe("15: a different embedding model makes ready embeddings stale", () => {
  it("requeues every embedding made by the old model and drops the old vector meanwhile", async () => {
    const x = await ready("(model) Pinterest");
    vi.stubEnv("STASH_INSIGHTS_EMBED_MODEL", "another-embed-model");
    const found = await worker.discoverInsights(db());
    const row = data.readInsightRow(db(), scope.workspaceId, x.id)!;
    expect([found.queued >= 1, row.status, row.embedding, row.embedKey]).toEqual([true, "partial", null, null]);
    await worker.runInsightsPass({ db: db(), transport: fake.transport });
    const again = data.readInsightRow(db(), scope.workspaceId, x.id)!;
    expect([again.status, again.embedding !== null, again.embedKey?.split(".")[0] === row.embedKey]).toEqual(["ready", true, false]);
    vi.unstubAllEnvs(); vi.stubEnv("STASH_DATA_HOME", process.env.STASH_DATA_HOME!);
    await worker.discoverInsights(db()); await worker.runInsightsPass({ db: db(), transport: fake.transport });
  });
});

describe("15 on upgrade: an embedding key from before keys named their model", () => {
  it("is re-embedded once, keeping its vector meanwhile so search never goes dark", async () => {
    const x = await ready("(legacy key) Pinterest");
    db().prepare("UPDATE item_insights SET embed_key=? WHERE workspace_id=? AND item_id=?").run("0123456789abcdef", scope.workspaceId, x.id);
    await worker.discoverInsights(db());
    const row = data.readInsightRow(db(), scope.workspaceId, x.id)!;
    expect([row.status, row.embedding !== null]).toEqual(["partial", true]);
    await worker.runInsightsPass({ db: db(), transport: fake.transport });
    expect(data.readInsightRow(db(), scope.workspaceId, x.id)!.embedKey).toContain(".");
  });
});

describe("14: an item whose last picture is removed loses its insight", () => {
  it("removes the row on the owner's edit and in discovery", async () => {
    const store = data.getStore(scope);
    for (const via of ["edit", "discovery"] as const) {
      const x = await ready(`(${via}) Pinterest`);
      const bare = { ...data.buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "No picture now" })), id: x.id, createdAt: x.createdAt };
      store.putItem(bare);
      if (via === "edit") requeueIfMediaChanged(store, store.getItem(x.id)!);
      else await worker.discoverInsights(db(), { catchUp: true, library: false });
      expect(data.readInsightRow(db(), scope.workspaceId, x.id)).toBeNull();
    }
  });
});
