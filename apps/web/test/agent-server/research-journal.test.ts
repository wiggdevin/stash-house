// @vitest-environment node
// An agent run's research save commits only together with its change on the run's receipt and journal (lane 4's
// commitAgentChange). A run that cannot take the change gets 409 (full) or 503 (journal unavailable) and nothing is
// fetched, written or recorded; a run that fills while the asset downloads is refused at commit and its uploaded
// bytes are removed. Requests without a run header save as before and record nothing.
// Local fixtures only: DNS and fetch are stubbed as in research-sources.test.ts.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getIdentityStore, getStore, readItemRow, ReceiptStore, revertAgentChange, type Store } from "@stash/data";
import type { StashItem, StoreAgentChange } from "@stash/schema";
import { solidPng } from "@/agent-server/providers/mock";
import { openRunJournal } from "@/agent-server/recovery/journal";
import { agentGlobals, MAX_RUN_CHANGES, takeRunChanges, type LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";
import { breakJournal, canBreakJournal } from "./run-restart-helpers";

const dir = tempStore("research-journal");
// The person routes used below read the library home: an empty one, as lane 4's journal tests use.
const libDir = mkdtempSync(join(tmpdir(), "stash-research-journal-lib-"));
writeFileSync(join(libDir, "library.json"), JSON.stringify({ version: 1, generated: new Date().toISOString(), boards: [], items: [] }));
process.env.STASH_DATA_HOME = libDir;
const mocks = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
const route = await import("@/app/api/agent/research/route");
const [savesRoute, itemRoute, boardRoute, undoRoute] = await Promise.all([
  import("@/app/api/saves/route"),
  import("@/app/api/items/[id]/route"),
  import("@/app/api/boards/[id]/route"),
  import("@/app/api/agent/undo/route"),
]);
const { saveWebAsset } = await import("@/agent-server/research");
type SaveCommit = import("@/agent-server/research").SaveCommit;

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
/** A fixture answer that also checks no store transaction is open while the asset is on the network. */
const offline = (answer: () => Response) => () => {
  expect(getIdentityStore().db.isTransaction).toBe(false);
  return answer();
};
const undo = (change: Record<string, unknown>) => revertAgentChange(store(), change as StoreAgentChange);
/** The typed change of a new item saved with a board: exactly the item row and the board save rows it wrote. */
const createdWith = (itemId: string, saveIds: readonly string[]) => expect.objectContaining({
  v: 2, kind: "store", action: "create_item",
  rows: expect.objectContaining({
    items: [{ before: null, after: expect.objectContaining({ id: itemId }) }],
    saves: saveIds.map((id) => ({ before: null, after: expect.objectContaining({ id, itemId }) })),
    boards: [], memberships: [], picks: [],
  }),
});
const person = (path: string, method: string, body: unknown) =>
  new Request(`${BASE}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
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
  rmSync(libDir, { recursive: true, force: true });
});

describe("an agent run's research save", () => {
  it("records one change in the save's commit: create_item for a new item, the added board save for an existing one", async () => {
    const boardA = store().createBoard({ title: "Journal A" }), boardB = store().createBoard({ title: "Journal B" });
    const url = "https://journal.example/a.png";
    routeFetch({ [url]: offline(() => png(1)) });
    const run = liveRun();

    const created = await json(await save({ url, boardId: boardA.id }, run.runId));
    expect(created.status).toBe(201);
    expect(run.changes).toEqual([createdWith(created.body.item.id, created.body.saveIds)]);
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
    // Undoing the first change removes the item and the board save it was made with: one record covers both writes.
    undo(run.changes![0]!);
    expect(itemsAt(url)).toEqual([]);
    expect(store().listSaves(boardA.id)).toEqual([]);
  });

  it("fits a new item and its board save in the run's last slot as one record that undoes both", async () => {
    const board = store().createBoard({ title: "Journal last slot" });
    const url = "https://journal.example/last-slot.png";
    routeFetch({ [url]: offline(() => png(9)) });
    const run = liveRun("real");
    run.changes = Array.from({ length: MAX_RUN_CHANGES - 1 }, (_, i) => ({ action: "noop", i }));

    const res = await json(await save({ url, boardId: board.id }, run.runId));
    expect(res.status).toBe(201);
    expect(run.changes).toHaveLength(MAX_RUN_CHANGES);
    const last = run.changes!.at(-1)!;
    expect(last).toEqual(createdWith(res.body.item.id, res.body.saveIds));
    expect(store().listSaves(board.id).map((s) => s.itemId)).toEqual([res.body.item.id]);
    // The run is full now: the next save is refused whole.
    const next = "https://journal.example/after-last-slot.png";
    routeFetch({ [next]: () => png(10) });
    expect(await json(await save({ url: next, boardId: board.id }, run.runId))).toMatchObject({ status: 409, body: { reason: "full", changed: false } });
    expect(itemsAt(next)).toEqual([]);

    undo(last);
    expect(itemsAt(url)).toEqual([]);
    expect(store().listSaves(board.id)).toEqual([]);
  });

  it("keeps the new item with a board warning, recorded alone, when its board goes away during the download", async () => {
    const board = store().createBoard({ title: "Journal gone board" });
    const url = "https://journal.example/gone-board.png";
    routeFetch({ [url]: offline(() => { expect(store().deleteBoard(board.id)).toBe(true); return png(17); }) });
    const run = liveRun("real");

    const res = await json(await save({ url, boardId: board.id }, run.runId));
    // The board was there when the save began, so the item is kept as before (main's boardWarning), without a save.
    expect(res.status).toBe(201);
    expect(res.body.boardWarning).toContain(`adding to board ${board.id} failed`);
    expect(res.body.saveIds).toBeUndefined();
    expect(itemsAt(url)).toHaveLength(1);
    // One record, the typed create_item of the item row only: the refused board save wrote nothing and names nothing.
    expect(run.changes).toEqual([createdWith(res.body.item.id, [])]);
    expect(run.changeLabels).toEqual([`Saved web asset "${res.body.item.title}"`]);

    undo(run.changes![0]!);
    expect(itemsAt(url)).toEqual([]);
  });

  it("saves one result once although its redirect moved between two saves, and keeps unrelated links with identical HTML apart (Astra review of 9ae94d5)", async () => {
    const board = store().createBoard({ title: "Journal moving redirect" });
    const url = "https://moving.example/page", unrelated = "https://unrelated.example/page";
    const ddg = `https://api.duckduckgo.com/?q=${encodeURIComponent("moving page")}&format=json&no_html=1&skip_disambig=1`;
    const page = () => new Response("<html><head><title>Moving page</title></head><body><p>Same body</p></body></html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    let hops = 0;
    routeFetch({
      [ddg]: () => Response.json({ Heading: "Moving page", AbstractURL: url, AbstractText: "A page that moves" }),
      // Each request for the result URL redirects somewhere new: /page?request=1, then /page?request=2, ...
      [url]: offline(() => new Response(null, { status: 302, headers: { location: `/page?request=${++hops}` } })),
      ...Object.fromEntries([1, 2, 3, 4].map((n) => [`${url}?request=${n}`, offline(page)])),
      [unrelated]: offline(page),
    });
    const found = await json(await route.POST(new Request(`${BASE}/api/agent/research`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "moving page", sources: ["web"] }),
    })));
    expect(found.status).toBe(200);
    const result = (found.body.results as Array<Record<string, any>>).find((r) => r.url === url)!;
    const run = liveRun();
    const body = { url, resultId: result.id, provenance: result.provenance, boardId: board.id };

    const first = await json(await save(body, run.runId));
    expect(first.status).toBe(201);
    expect(first.body.provenance).toMatchObject({ resultId: result.id, verified: true, evidence: "matched" });
    expect(first.body.item.provenance.sourceUrl).toBe(`${url}?request=1`);
    // The same result, the same verified provenance and board: its redirect now ends at /page?request=2.
    const second = await json(await save(body, run.runId));
    expect(hops).toBe(2);
    expect(second).toMatchObject({ status: 200, body: { deduplicated: true, matchedBy: "url", item: { id: first.body.item.id } } });
    expect(second.body.saveIds ?? []).toEqual([]);
    // One item, one board save and one creation record.
    expect(store().listItems().filter((i) => [`${url}?request=1`, `${url}?request=2`].includes(i.provenance.sourceUrl ?? ""))).toHaveLength(1);
    expect(store().listSaves(board.id).map((s) => s.itemId)).toEqual([first.body.item.id]);
    expect(run.changes).toEqual([createdWith(first.body.item.id, first.body.saveIds)]);

    // The requested URL matches by URL identity, so another spelling of it finds the item too.
    expect(await json(await save({ url: "https://Moving.Example/page" }))).toMatchObject({ status: 200, body: { deduplicated: true, matchedBy: "url", item: { id: first.body.item.id } } });
    // A link saved by its final URL alone still de-duplicates as before.
    expect(await json(await save({ url: `${url}?request=1` }))).toMatchObject({ status: 200, body: { deduplicated: true, matchedBy: "url", item: { id: first.body.item.id } } });
    // An unrelated link with identical HTML is its own item.
    const other = await json(await save({ url: unrelated }));
    expect(other).toMatchObject({ status: 201, body: { deduplicated: false } });
    expect(other.body.item.id).not.toBe(first.body.item.id);
  });

  it("saves one page with a preview image once although its redirect moved between two saves (Astra review of 9ae94d5)", async () => {
    const board = store().createBoard({ title: "Journal moving preview" });
    const url = "https://moving-preview.example/page", og = "https://cdn.moving-preview.example/og.png";
    const page = () => new Response(`<html><head><title>Moving preview</title><meta property="og:image" content="${og}"></head><body></body></html>`, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    let hops = 0;
    routeFetch({
      [url]: offline(() => new Response(null, { status: 302, headers: { location: `/page?request=${++hops}` } })),
      [`${url}?request=1`]: offline(page), [`${url}?request=2`]: offline(page),
      [og]: offline(() => png(19)),
    });
    const run = liveRun();
    const first = await json(await save({ url, boardId: board.id }, run.runId));
    expect(first.status).toBe(201);
    expect(first.body.item.kind).toBe("site-template");
    const filesAfterFirst = mediaFiles().length;

    const second = await json(await save({ url, boardId: board.id }, run.runId));
    expect(hops).toBe(2);
    expect(second).toMatchObject({ status: 200, body: { deduplicated: true, matchedBy: "url", item: { id: first.body.item.id } } });
    // One item, one board save, one creation record, and the second preview's bytes are not kept.
    expect(store().listItems().filter((i) => i.kind === "site-template" && i.title === "Moving preview")).toHaveLength(1);
    expect(store().listSaves(board.id).map((s) => s.itemId)).toEqual([first.body.item.id]);
    expect(run.changes).toEqual([createdWith(first.body.item.id, first.body.saveIds)]);
    expect(mediaFiles().length).toBe(filesAfterFirst);
  });

  it("stops matching an agent's item by the URL it was requested with once a person repoints it", async () => {
    const url = "https://repointed.example/page", landing = "https://repointed.example/landing", elsewhere = "https://elsewhere.example/other";
    const page = () => new Response("<html><head><title>Repointed</title></head><body></body></html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    // The result URL keeps redirecting to the same landing page.
    routeFetch({ [url]: offline(() => new Response(null, { status: 302, headers: { location: "/landing" } })), [landing]: offline(page) });
    const first = await json(await save({ url }, liveRun().runId));
    expect(first.status).toBe(201);
    expect(first.body.item.provenance.sourceUrl).toBe(landing);
    const itemId = first.body.item.id as string;
    // A person points the link somewhere else: the item no longer stands for the URL it was saved from.
    const patched = await itemRoute.PATCH(person(`/api/items/${itemId}`, "PATCH", { payload: { url: elsewhere } }), { params: Promise.resolve({ id: itemId }) });
    expect(patched.status).toBeLessThan(300);
    expect(readItemRow(store(), itemId)).toBeTruthy();
    expect(store().getItem(itemId)?.provenance.sourceUrl).toBe(elsewhere);

    const again = await json(await save({ url }, liveRun().runId));
    expect(again).toMatchObject({ status: 201, body: { deduplicated: false } });
    expect(again.body.item.id).not.toBe(itemId);
  });

  it("undoes an agent's new item exactly, and refuses whole while a person's later save or edit depends on it", async () => {
    const boardA = store().createBoard({ title: "Undo A" }), boardB = store().createBoard({ title: "Undo B" });
    const url = "https://journal.example/undo-guard.png";
    routeFetch({ [url]: () => png(13) });
    const runId = liveRun().runId, run = agentGlobals().runs.get(runId)!;

    // The agent saves a new asset to board A; the run's one change goes on its receipt.
    const saved = await json(await save({ url, boardId: boardA.id }, runId));
    expect(saved.status).toBe(201);
    const itemId = saved.body.item.id as string;
    const { changes } = takeRunChanges(run);
    const receipt = new ReceiptStore(store()).record({ runId, scope: "library", summary: "Saved a web asset", changes });

    // A person then saves the same item to board B, on their own.
    expect((await savesRoute.POST(person("/api/saves", "POST", { boardId: boardB.id, itemIds: [itemId] }))).status).toBeLessThan(300);
    const state = () => JSON.stringify({ item: readItemRow(store(), itemId), a: store().listSaves(boardA.id), b: store().listSaves(boardB.id) });
    const before = state();
    expect(store().listSaves(boardA.id)).toHaveLength(1);
    expect(store().listSaves(boardB.id)).toHaveLength(1);

    // Undo is refused whole: the item, its board A save and the person's board B save all stay.
    const refused = await json(await undoRoute.POST(person("/api/agent/undo", "POST", { receiptId: receipt.id })));
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("dependents_added");
    expect(state()).toBe(before);

    // Once the person's save is gone, a person's edit of the item still stops it.
    const bSave = store().listSaves(boardB.id)[0]!;
    expect((await savesRoute.DELETE(person("/api/saves", "DELETE", { saveIds: [bSave.id] }))).status).toBeLessThan(300);
    const renamed = await itemRoute.PATCH(person(`/api/items/${itemId}`, "PATCH", { title: "Renamed by a person" }), { params: Promise.resolve({ id: itemId }) });
    expect(renamed.status).toBeLessThan(300);
    const edited = state();
    expect((await json(await undoRoute.POST(person("/api/agent/undo", "POST", { receiptId: receipt.id })))).status).toBe(409);
    expect(state()).toBe(edited);
  });

  it("refuses to undo an agent's new item once a person made it a board's cover, and changes nothing", async () => {
    const board = store().createBoard({ title: "Undo cover" });
    const url = "https://journal.example/undo-cover.png";
    routeFetch({ [url]: () => png(15) });
    const runId = liveRun().runId, run = agentGlobals().runs.get(runId)!;
    const saved = await json(await save({ url, boardId: board.id }, runId));
    expect(saved.status).toBe(201);
    const itemId = saved.body.item.id as string;
    const receipt = new ReceiptStore(store()).record({ runId, scope: "library", summary: "Saved a web asset", changes: takeRunChanges(run).changes });

    // A person makes the new item the board's cover.
    const covered = await boardRoute.PATCH(person(`/api/boards/${board.id}`, "PATCH", { cover: itemId }), { params: Promise.resolve({ id: board.id }) });
    expect(covered.status).toBeLessThan(300);
    expect(store().getBoard(board.id)?.cover).toBe(itemId);
    const state = () => JSON.stringify({ item: readItemRow(store(), itemId), saves: store().listSaves(board.id), cover: store().getBoard(board.id)?.cover });
    const before = state();

    const refused = await json(await undoRoute.POST(person("/api/agent/undo", "POST", { receiptId: receipt.id })));
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("dependents_added");
    expect(state()).toBe(before);
  });

  it("undoes an agent's new item and its board save when nothing changed since", async () => {
    const board = store().createBoard({ title: "Undo clean" });
    const url = "https://journal.example/undo-clean.png";
    routeFetch({ [url]: () => png(14) });
    const runId = liveRun().runId, run = agentGlobals().runs.get(runId)!;
    const saved = await json(await save({ url, boardId: board.id }, runId));
    expect(saved.status).toBe(201);
    const receipt = new ReceiptStore(store()).record({ runId, scope: "library", summary: "Saved a web asset", changes: takeRunChanges(run).changes });

    const undone = await json(await undoRoute.POST(person("/api/agent/undo", "POST", { receiptId: receipt.id })));
    expect(undone.status).toBe(200);
    expect(itemsAt(url)).toEqual([]);
    expect(store().listSaves(board.id)).toEqual([]);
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
    const board = store().createBoard({ title: "Journal unavailable" });
    const url = "https://journal.example/no-journal.png";
    const fetchFn = routeFetch({ [url]: () => png(3) });
    const run = liveRun("null");

    const res = await json(await save({ url, boardId: board.id }, run.runId));
    expect(res).toEqual({ status: 503, body: expect.objectContaining({ reason: "journal-unavailable", changed: false, retryable: false }) });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(itemsAt(url)).toEqual([]);
    expect(store().listSaves(board.id)).toEqual([]);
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

  it("records only the board save when a run's asset is already in the library, and keeps no second copy", async () => {
    const board = store().createBoard({ title: "Journal duplicate" });
    const original = "https://journal.example/original.png", copy = "https://journal.example/copy.png";
    routeFetch({ [original]: () => png(11), [copy]: offline(() => png(11)) });
    const kept = await json(await save({ url: original }));
    expect(kept.status).toBe(201);
    const filesBefore = mediaFiles();
    const run = liveRun();

    // The same bytes at another URL: the existing item goes on the board, and that save is the run's one record.
    const dup = await json(await save({ url: copy, boardId: board.id }, run.runId));
    expect(dup).toMatchObject({ status: 200, body: { deduplicated: true, matchedBy: "content", item: { id: kept.body.item.id } } });
    expect(run.changes).toHaveLength(1);
    expect(run.changes![0]).toMatchObject({ v: 2, kind: "store", action: "add_saves" });
    expect(mediaFiles()).toEqual(filesBefore);
    // Nothing new to put on the board: nothing is recorded.
    expect((await save({ url: copy, boardId: board.id }, run.runId)).status).toBe(200);
    expect(run.changes).toHaveLength(1);

    // The same duplicate in a full run is refused before anything is written.
    const other = store().createBoard({ title: "Journal duplicate, full" });
    const full = liveRun();
    full.changes = Array.from({ length: MAX_RUN_CHANGES }, (_, i) => ({ action: "noop", i }));
    expect(await json(await save({ url: original, boardId: other.id }, full.runId))).toMatchObject({ status: 409, body: { reason: "full", changed: false } });
    expect(store().listSaves(other.id)).toEqual([]);
    expect(itemsAt(original)).toHaveLength(1);
  });

  it("reuses an equal item that lands just before the commit, and removes the bytes it had uploaded", async () => {
    const first = "https://journal.example/race-a.png", second = "https://journal.example/race-b.png";
    routeFetch({ [first]: () => png(12), [second]: () => png(12) });
    const kept = (await json(await save({ url: first }))).body.item as StashItem;
    store().deleteItem(kept.id);
    const filesBefore = mediaFiles();
    // Another writer (another process on the same store) puts the equal item back between the check and the commit.
    const racing = (<T,>(s: Store, write: () => T) => { s.putItem(kept); return s.transaction(write); }) as SaveCommit;

    const out = await saveWebAsset(scope, { url: second }, { commit: racing });
    expect(out).toMatchObject({ deduplicated: true, matchedBy: "content", item: { id: kept.id } });
    expect(itemsAt(second)).toEqual([]);
    expect(mediaFiles()).toEqual(filesBefore);
  });

  it("saves without a run header as before, board included, and records nothing", async () => {
    const board = store().createBoard({ title: "Journal person" });
    const url = "https://journal.example/person.png";
    routeFetch({ [url]: () => png(8) });
    const run = liveRun();

    const res = await json(await save({ url, boardId: board.id }));
    expect(res.status).toBe(201);
    expect((res.body.item as StashItem).provenance.sourceUrl).toBe(url);
    expect(store().listSaves(board.id).map((s) => s.itemId)).toEqual([res.body.item.id]);
    expect(run.changes ?? []).toEqual([]);
  });
});
