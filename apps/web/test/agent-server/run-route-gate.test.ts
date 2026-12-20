// @vitest-environment node
// The #5 gate for every route that main records after its write has committed (Astra blocker 3 on 2906c9b): the
// items, components and picks routes, as well as boards (run-changes.test.ts), and the agent research save (Devin's
// blocker 3 on d41e07c). A run that cannot take the change gets nothing written. Two ways it cannot: its journal was set
// aside before the request (refused before the write), and the journal write of the change fails inside the write's
// transaction (the write rolls back). On #10 alone these fail: main's routes write, commit, and only then try to record,
// so the write stays with no journal line, no mark and no receipt. #5's agentWrite checks first and records inside the
// transaction; the research save moves onto it in #7 (lane 5, agreed with lane 4), so its cases pass only once #5 and
// #7 are both in the tree. These tests are not skipped, so #10 cannot pass its check, or land, before it carries them.
// The research save's fetch never leaves the process: DNS and fetch are stand-ins that serve one PNG.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { LiveRun } from "@/agent-server/state";
import type { RunJournal } from "@/agent-server/recovery/journal";
import { solidPng } from "@/agent-server/providers/mock";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

const net = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: net.lookup }));

const dir = tempStore("run-route-gate");
// The routes look items up in the library too: an empty one of the test's own, never the real one.
const lib = mkdtempSync(join(tmpdir(), "stash-run-route-gate-lib-"));
writeFileSync(join(lib, "library.json"), JSON.stringify({ version: 1, generated: new Date().toISOString(), boards: [], items: [] }));
const dataHome = process.env.STASH_DATA_HOME;
process.env.STASH_DATA_HOME = lib;
const { agentGlobals, closeRun, runChangeRefusal, settleJobs } = await import("@/agent-server/state");
const { openRunJournal, setJournalAside } = await import("@/agent-server/recovery/journal");
const { agentChangeMarks, buildUserItem, ComponentStore, getStore, PickStore } = await import("@stash/data");
const items = await import("@/app/api/items/route");
const components = await import("@/app/api/components/route");
const picks = await import("@/app/api/picks/route");
const research = await import("@/app/api/agent/research/route");

const RUN_HEADER = "x-stash-agent-run";
const made: string[] = [];
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); net.lookup.mockReset();
  for (const id of made.splice(0)) {
    const run = agentGlobals().runs.get(id);
    if (run) { if (typeof run.journal?.discard === "function") run.journal.discard(); closeRun(run); agentGlobals().runs.delete(id); }
  }
});
afterAll(async () => {
  await settleJobs();
  if (dataHome === undefined) delete process.env.STASH_DATA_HOME; else process.env.STASH_DATA_HOME = dataHome;
  rmSync(dir, { recursive: true, force: true }); rmSync(lib, { recursive: true, force: true });
});

/** A live library run as the routes see it, with a real journal. */
function liveRun(): LiveRun {
  const runId = `r_${randomBytes(16).toString("hex")}`, storeScope = fixtureScope();
  const run: LiveRun = {
    runId, scope: "library", agentName: "chat", conversationId: `c_${"a".repeat(32)}`, storeScope,
    allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push: () => undefined,
  };
  run.journal = openRunJournal(join(dirname(process.env.STASH_DB!), "agent-run-journal"), {
    runId, boot: randomBytes(16).toString("hex"), pid: process.pid, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 60_000,
    workspaceId: storeScope.workspaceId, userId: storeScope.userId, scope: "library", conversationId: run.conversationId, userMessageId: `m_${"b".repeat(32)}`,
  });
  agentGlobals().runs.set(runId, run);
  made.push(runId);
  return run;
}

/**
 * How the run cannot take the change. "set aside": its journal was set aside before the request, so the run refuses
 * every change from the start. "write fails": the journal is fine when the request starts, and the write of the
 * change's line fails (a full disk, say) while the route's write is in its transaction; the journal fails from then on.
 */
type Failure = "set aside" | "write fails";
function fail(run: LiveRun, how: Failure): void {
  const journal = run.journal!;
  if (how === "set aside") {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setJournalAside(journal.path);
    expect(runChangeRefusal(run.runId)).toBe("journal-unavailable");
    return;
  }
  let broken = false;
  run.journal = new Proxy(journal, {
    get(target, key) {
      if (key === "change") return () => { broken = true; return "failed"; };
      if (key === "failed") return broken || target.failed;
      if (key === "room") return broken ? 0 : target.room;
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as RunJournal;
  expect(runChangeRefusal(run.runId)).toBeNull();
}

const request = (path: string, method: string, body: unknown, runId?: string) =>
  new Request(BASE + path, { method, headers: { "content-type": "application/json", ...(runId ? { [RUN_HEADER]: runId } : {}) }, body: JSON.stringify(body) });
/** What a refused agent write answers: 503, nothing changed, the journal is the reason. */
async function refused(res: Response) {
  expect([res.status, await res.json()]).toEqual([503, expect.objectContaining({ reason: "journal-unavailable", changed: false })]);
}
const marks = (run: LiveRun) => [...agentChangeMarks(getStore(run.storeScope), run.runId)];
const changes = (run: LiveRun) => run.changes ?? [];
/** A user item to pick, made as a person makes it. */
function userItem(title: string): string {
  const store = getStore(fixtureScope()), item = buildUserItem({ kind: "prompt", title, payload: { text: title } });
  store.putItem(item);
  return item.id;
}
const canvasPicks = (canvasId: string) => new PickStore(getStore(fixtureScope())).list(canvasId);

describe("routes that write for an agent run commit nothing the run cannot record (Astra blocker 3 on 2906c9b)", () => {
  for (const how of ["set aside", "write fails"] as const) {
    it(`items POST: no item, no save, no mark when the journal is ${how === "set aside" ? "set aside" : "failing"}`, async () => {
      const run = liveRun(), store = getStore(run.storeScope), title = `Gate item ${how}`;
      const before = store.listItems().map((i) => i.id);
      fail(run, how);
      await refused(await items.POST(request("/api/items", "POST", { kind: "prompt", title, payload: { text: "hello" } }, run.runId)));
      expect([store.listItems().map((i) => i.id), marks(run), changes(run)]).toEqual([before, [], []]);
    });

    it(`components POST: no component, no mark when the journal is ${how === "set aside" ? "set aside" : "failing"}`, async () => {
      const run = liveRun(), store = getStore(run.storeScope), title = `Gate component ${how}`;
      const before = new ComponentStore(store).list(200).map((a) => a.id);
      fail(run, how);
      await refused(await components.POST(request("/api/components", "POST", { title, code: "<div>hi</div>" }, run.runId)));
      expect([new ComponentStore(store).list(200).map((a) => a.id), marks(run), changes(run)]).toEqual([before, [], []]);
    });

    it(`picks POST, PATCH and DELETE: the canvas's picks stay as they were, no mark, when the journal is ${how === "set aside" ? "set aside" : "failing"}`, async () => {
      const canvasId = `gate_${how === "set aside" ? "aside" : "fails"}`, a = userItem(`Pick A ${how}`), b = userItem(`Pick B ${how}`), c = userItem(`Pick C ${how}`);
      // A person's picks first: no run header, so these write as they always have.
      for (const itemId of [a, b]) expect((await picks.POST(request("/api/picks", "POST", { canvasId, itemId, role: "component" }))).status).toBe(200);
      const before = canvasPicks(canvasId);
      expect(before.map((p) => p.itemId)).toEqual([a, b]);
      const attempts: Array<[string, (runId: string) => Promise<Response>]> = [
        ["add", (runId) => picks.POST(request("/api/picks", "POST", { canvasId, itemId: c, role: "background" }, runId))],
        ["set a role", (runId) => picks.PATCH(request("/api/picks", "PATCH", { canvasId, itemId: a, role: "background" }, runId))],
        ["reorder", (runId) => picks.PATCH(request("/api/picks", "PATCH", { canvasId, items: [{ itemId: b }, { itemId: a }] }, runId))],
        ["remove", (runId) => picks.DELETE(request("/api/picks", "DELETE", { canvasId, itemId: a }, runId))],
        ["clear", (runId) => picks.DELETE(request("/api/picks", "DELETE", { canvasId, clear: true }, runId))],
      ];
      for (const [what, attempt] of attempts) {
        // A run of its own for each: a journal that failed refuses every later change, which would decide the next one.
        const run = liveRun();
        fail(run, how);
        await refused(await attempt(run.runId));
        expect([what, canvasPicks(canvasId), marks(run), changes(run)]).toEqual([what, before, [], []]);
      }
    });

    it(`agent research save POST: no item, no mark when the journal is ${how === "set aside" ? "set aside" : "failing"}`, async () => {
      const run = liveRun(), store = getStore(run.storeScope), tag = how === "set aside" ? "aside" : "fails";
      const before = store.listItems().map((i) => i.id);
      // A public host serving one PNG of its own (no other test's bytes, so it is never a duplicate).
      net.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
      const png = solidPng(16, 16, [20, 140, how === "set aside" ? 201 : 202]);
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(png), { status: 200, headers: { "content-type": "image/png" } })));
      fail(run, how);
      // Before (main's route, and #5 alone): the item was saved and committed, then recording it for the run failed, so
      // it stayed with no journal line, no mark and no receipt: 201.
      await refused(await research.POST(request("/api/agent/research", "POST", { action: "save", url: `https://cdn.example/gate-${tag}.png`, title: `Gate research ${tag}` }, run.runId)));
      expect([store.listItems().map((i) => i.id), marks(run), changes(run)]).toEqual([before, [], []]);
    });
  }
});
