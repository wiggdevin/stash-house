// @vitest-environment node
// An agent run's research save commits only together with its change on the run's receipt and journal (lane 4's
// commitAgentChange). A run that cannot take the change gets 409 (full) or 503 (journal unavailable) and nothing is
// fetched, written or recorded; a run that fills while the asset downloads is refused at commit and its uploaded
// bytes are removed. Requests without a run header save as before and record nothing.
// Local fixtures only: DNS and fetch are stubbed as in research-sources.test.ts.
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getStore, revertAgentChange } from "@stash/data";
import type { StashItem, StoreAgentChange } from "@stash/schema";
import { solidPng } from "@/agent-server/providers/mock";
import { openRunJournal } from "@/agent-server/recovery/journal";
import { agentGlobals, MAX_RUN_CHANGES, type LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";
import { breakJournal, canBreakJournal } from "./run-restart-helpers";

const dir = tempStore("research-journal");
const mocks = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
const route = await import("@/app/api/agent/research/route");

const scope = fixtureScope();
const store = () => getStore(scope);
const png = (seed: number) => new Response(new Uint8Array(solidPng(16, 16, [seed % 256, (seed * 7) % 256, (seed * 13) % 256])), { status: 200, headers: { "content-type": "image/png" } });
const save = (body: Record<string, unknown>, runId?: string) => route.POST(new Request(`${BASE}/api/agent/research`, {
  method: "POST",
  headers: { "content-type": "application/json", ...(runId ? { "x-stash-agent-run": runId } : {}) },
  body: JSON.stringify({ action: "save", ...body }),
}));
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });
const itemsAt = (url: string) => store().listItems().filter((i) => i.provenance.sourceUrl === url);
/** Every file under the media store, to see that a refused save leaves no uploaded bytes behind. */
function mediaFiles(root = process.env.STASH_STORE_MEDIA!): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? mediaFiles(path) : [path];
  });
}
function routeFetch(routes: Record<string, () => Response | Promise<Response>>) {
  const fn = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const answer = routes[url];
    if (!answer) throw new Error(`unrouted fetch ${url}`);
    return answer();
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const made: LiveRun[] = [];
/** A live run as the route sees it: no journal (memory only), a journal that could not open (null), or a real one. */
function liveRun(journal: "none" | "null" | "real" = "none", storeScope = fixtureScope()): LiveRun {
  const runId = `r_${randomBytes(16).toString("hex")}`;
  const run: LiveRun = {
    runId, scope: "library", agentName: "test-agent", conversationId: `c_${"7".repeat(32)}`, storeScope,
    allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), ended: new AbortController(), push: () => {},
  };
  if (journal === "null") run.journal = null;
  if (journal === "real") {
    run.journal = openRunJournal(join(dirname(process.env.STASH_DB!), "agent-run-journal"), {
      runId, boot: randomBytes(16).toString("hex"), pid: process.pid, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 60_000,
      workspaceId: storeScope.workspaceId, userId: storeScope.userId, scope: "library", conversationId: run.conversationId, userMessageId: `m_${"8".repeat(32)}`,
    });
  }
  agentGlobals().runs.set(runId, run);
  made.push(run);
  return run;
}

beforeEach(() => {
  agentGlobals().runs.clear();
  mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  mocks.lookup.mockReset();
  for (const run of made.splice(0)) { try { run.journal?.discard(); } catch { /* already closed */ } }
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("an agent run's research save", () => {
  it("records one change in the save's commit: create_item for a new item, the added board save for an existing one", async () => {
    const boardA = store().createBoard({ title: "Journal A" }), boardB = store().createBoard({ title: "Journal B" });
    const url = "https://journal.example/a.png";
    routeFetch({ [url]: () => png(1) });
    const run = liveRun();

    const created = await json(await save({ url, boardId: boardA.id }, run.runId));
    expect(created.status).toBe(201);
    expect(run.changes).toEqual([{ action: "create_item", itemId: created.body.item.id }]);
    expect(run.changeLabels).toEqual([`Saved web asset "${created.body.item.title}" to a board`]);
    expect(store().listSaves(boardA.id).map((s) => s.id)).toEqual(created.body.saveIds);

    const onB = await json(await save({ url, boardId: boardB.id }, run.runId));
    expect(onB).toMatchObject({ status: 200, body: { deduplicated: true, matchedBy: "url" } });
    const boardChange = run.changes!.at(-1) as StoreAgentChange;
    expect(boardChange).toMatchObject({ v: 2, kind: "store", action: "add_saves" });
    expect(boardChange.rows.saves.map((d) => d.after?.id)).toEqual(onB.body.saveIds);

    // A repeat changes nothing and records nothing.
    expect((await save({ url, boardId: boardB.id }, run.runId)).status).toBe(200);
    expect(run.changes).toHaveLength(2);

    // Undoing the board change removes only that save; the item and its first board stay.
    revertAgentChange(store(), boardChange);
    expect(store().listSaves(boardB.id)).toEqual([]);
    expect(store().listSaves(boardA.id)).toHaveLength(1);
    expect(itemsAt(url)).toHaveLength(1);
  });

  it(`refuses change ${MAX_RUN_CHANGES + 1} with 409 before fetching anything, and saves nothing`, async () => {
    const board = store().createBoard({ title: "Journal full" });
    const url = "https://journal.example/full.png";
    const fetchFn = routeFetch({ [url]: () => png(2) });
    const run = liveRun();
    run.changes = Array.from({ length: MAX_RUN_CHANGES }, (_, i) => ({ action: "noop", i }));

    const res = await json(await save({ url, boardId: board.id }, run.runId));
    expect(res).toEqual({ status: 409, body: expect.objectContaining({ reason: "full", changed: false, retryable: false }) });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(itemsAt(url)).toEqual([]);
    expect(store().listSaves(board.id)).toEqual([]);
    expect(run.changes).toHaveLength(MAX_RUN_CHANGES);
  });

  it("refuses with 503 when the run's journal could not be opened, and saves nothing", async () => {
    const url = "https://journal.example/no-journal.png";
    const fetchFn = routeFetch({ [url]: () => png(3) });
    const run = liveRun("null");

    const res = await json(await save({ url }, run.runId));
    expect(res).toEqual({ status: 503, body: expect.objectContaining({ reason: "journal-unavailable", changed: false, retryable: false }) });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(itemsAt(url)).toEqual([]);
    expect(run.changes ?? []).toEqual([]);
  });

  it("refuses at commit when the run fills while the asset downloads, and removes the uploaded bytes", async () => {
    const board = store().createBoard({ title: "Journal race" });
    const url = "https://journal.example/race.png";
    const run = liveRun();
    run.changes = Array.from({ length: MAX_RUN_CHANGES - 1 }, (_, i) => ({ action: "noop", i }));
    // Another write of the run lands while this asset is on its way.
    routeFetch({ [url]: () => { run.changes!.push({ action: "noop", late: true }); return png(4); } });
    const filesBefore = mediaFiles();

    const res = await json(await save({ url, boardId: board.id }, run.runId));
    expect(res).toMatchObject({ status: 409, body: { reason: "full", changed: false, retryable: false } });
    expect(itemsAt(url)).toEqual([]);
    expect(store().listSaves(board.id)).toEqual([]);
    expect(mediaFiles()).toEqual(filesBefore);
    expect(run.changes).toHaveLength(MAX_RUN_CHANGES);
  });

  it.skipIf(!canBreakJournal)("rolls the save back when the journal fails on its line, then refuses later saves", async () => {
    const first = "https://journal.example/broken-1.png", second = "https://journal.example/broken-2.png";
    routeFetch({ [first]: () => png(5), [second]: () => png(6) });
    const run = liveRun("real");
    const filesBefore = mediaFiles();
    breakJournal(run.journal!.path);

    expect(await json(await save({ url: first }, run.runId))).toMatchObject({ status: 503, body: { reason: "journal-unavailable", changed: false, retryable: false } });
    expect(itemsAt(first)).toEqual([]);
    expect(mediaFiles()).toEqual(filesBefore);
    expect(await json(await save({ url: second }, run.runId))).toMatchObject({ status: 503, body: { reason: "journal-unavailable" } });
    expect(itemsAt(second)).toEqual([]);
    expect(run.changes ?? []).toEqual([]);
  });

  it("refuses another person's run with 403 and saves nothing", async () => {
    const url = "https://journal.example/foreign.png";
    const fetchFn = routeFetch({ [url]: () => png(7) });
    const run = liveRun("none", { ...fixtureScope(), userId: `${fixtureScope().userId}-other` });

    expect(await json(await save({ url }, run.runId))).toMatchObject({ status: 403, body: { reason: "foreign-run", changed: false, retryable: false } });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(itemsAt(url)).toEqual([]);
  });

  it("saves without a run header as before and records nothing", async () => {
    const url = "https://journal.example/person.png";
    routeFetch({ [url]: () => png(8) });
    const run = liveRun();

    const res = await json(await save({ url }));
    expect(res.status).toBe(201);
    expect((res.body.item as StashItem).provenance.sourceUrl).toBe(url);
    expect(run.changes ?? []).toEqual([]);
  });
});
