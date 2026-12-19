import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { MP4, PNG, fixtureMember, fixtureStore, type FixtureStore } from "./fixture-store";

const dir = mkdtempSync(join(tmpdir(), "stash-savee-sync-")), repoRoot = resolve(process.cwd(), "../.."), home = join(dir, "library");
process.env.STASH_STORE_MEDIA = join(dir, "store");
mkdirSync(home);
const libRow = (id: string, sourceUrl: string) => ({ id, source: "savee", boards: [], title: id, tags: [], kind: "image", file: null, remote: `https://example.com/${id}.png`, poster: null, width: 100, height: 100, sourceUrl });
const LIB_ON_BOARD = "lib-fixture-a", LIB_LOOSE = "lib-fixture-b", LIB_OTHER = "lib-fixture-c";
const libraryJson = JSON.stringify({ version: 1, generated: "2026-12-13T00:00:00Z", boards: [], items: [
  libRow(LIB_ON_BOARD, "https://SAVEE.com/i/s7?utm_source=fixture"), libRow(LIB_LOOSE, "http://savee.com/i/s8"), libRow(LIB_OTHER, "https://savee.com/i/s9/"),
] });
writeFileSync(join(home, "library.json"), libraryJson);
process.env.STASH_DATA_HOME = home;
const { Store, buildUserItem } = await import("../src/index");
const { SaveeExportError, applySync, itemIdFor, parseExportStream, planSync, saveeBoardIdOf, saveePageKey } = await import("../src/savee-sync");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const hex = (n: number) => n.toString(16).padStart(24, "0");
const save = (n: number, type: "image" | "video", isPrivate = false) => ({
  id: hex(n), name: `Save ${n}`, url: `https://savee.com/i/s${n}/`, is_private: isPrivate,
  media: { thumbnail: `https://dm.savee-cdn.com/asset-${type}/w420/${hex(1000 + n)}.avif`, width: 400, height: 300, type },
});
const board = (n: number, name: string, isPrivate: boolean, count: number) => ({ id: hex(500 + n), name, url: `https://savee.com/owner/boards/${name}/`, is_private: isPrivate, saves_count: count });
type Call = { name: string; input: Record<string, unknown>; result: unknown };
const stream = (calls: Call[], opts: { savee?: string; result?: string } = {}) => [
  { type: "system", subtype: "init", mcp_servers: [{ name: "savee", status: opts.savee ?? "connected" }] },
  ...calls.flatMap((c, i) => [
    { type: "assistant", message: { content: [{ type: "tool_use", id: `t${i}`, name: `mcp__savee__${c.name}`, input: c.input }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: [{ type: "text", text: JSON.stringify(c.result) }] }] } },
  ]),
  { type: "result", subtype: opts.result ?? "success" },
].map((l) => JSON.stringify(l)).join("\n");

const PUB = board(1, "website-sections", false, 2), PRIV = board(2, "private-refs", true, 2), OTHER = board(3, "other-public", false, 1);
const [s1, s2, s3, s4, s5, s6, s7, s8] = [save(1, "image"), save(2, "video"), save(3, "image"), save(4, "image", true), save(5, "image"), save(6, "video", true), save(7, "image"), save(8, "video")];
const exportCalls = (o: { pub?: unknown[]; dropPage2?: boolean; pubCount?: number; pubPrivate?: boolean } = {}): Call[] => {
  const pubSaves = o.pub ?? [s1, s2];
  return [
    { name: "list_boards", input: {}, result: { boards: [{ ...PUB, saves_count: o.pubCount ?? pubSaves.length, is_private: o.pubPrivate ?? false }, PRIV] } },
    { name: "list_board_saves", input: { board_id: PUB.id, limit: 100 }, result: { saves: pubSaves, next_cursor: null } },
    { name: "list_board_saves", input: { board_id: PRIV.id, limit: 100 }, result: { saves: [s3, s4], next_cursor: null } },
    { name: "list_saves", input: { limit: 3 }, result: { saves: [s6, s5, s4], next_cursor: "3" } },
    ...(o.dropPage2 ? [] : [{ name: "list_saves", input: { limit: 3, cursor: "3" }, result: { saves: [s3, s2, s1], next_cursor: null } }]),
  ];
};

let fetched: string[] = [];
const fetcher = async (url: string) => { fetched.push(url); return url.endsWith(".mp4") ? MP4 : url.endsWith(".jpg") ? PNG : null; };
const uploads = () => { try { return readdirSync(join(dir, "store", "workspaces", "personal", "uploads")).length; } catch { return 0; } };
const runCli = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  spawnSync(join(repoRoot, "apps/sync/node_modules/.bin/tsx"), [join(repoRoot, "packages/data/src/savee-sync-cli.ts"), ...args], { encoding: "utf8", env: { ...process.env, STASH_DATA_HOME: home, ...env } });

function makeRunShStub(prefix: string, claudeBody: string, tsxBody?: string) {
  const testRoot = join(repoRoot, ".tmp/data-slice2");
  mkdirSync(testRoot, { recursive: true });
  const temp = mkdtempSync(join(testRoot, prefix)), fakeTools = join(temp, "tools/savee-sync"), bin = join(temp, "bin"), script = join(fakeTools, "run.sh");
  mkdirSync(fakeTools, { recursive: true }); mkdirSync(bin);
  copyFileSync(join(repoRoot, "tools/savee-sync/run.sh"), script);
  writeFileSync(join(fakeTools, "export-prompt.txt"), "synthetic export prompt");
  writeFileSync(join(bin, "claude"), `#!/bin/sh\n${claudeBody}\n`, { mode: 0o700 });
  if (tsxBody) {
    const tsxDir = join(temp, "apps/sync/node_modules/.bin");
    mkdirSync(tsxDir, { recursive: true });
    writeFileSync(join(tsxDir, "tsx"), `#!/bin/sh\n${tsxBody}\n`, { mode: 0o700 });
  }
  return { temp, bin, script };
}

describe("parseExportStream, planSync & saveePageKey", () => {
  it("parses complete exports and refuses incomplete, ambiguous or write-tool streams", () => {
    const calls = exportCalls(), exp = parseExportStream(stream(calls));
    expect([exp.saves.map((s) => s.id), exp.boardSaves.get(PUB.id)?.length, parseExportStream(stream([...calls.slice(0, 4), { ...calls[4]!, result: { saves: [s3, s2, s1, s5], next_cursor: null } }])).saves.length])
      .toEqual([[s6, s5, s4, s3, s2, s1].map((s) => s.id), 2, 6]);
    const bad: [string, RegExp][] = [
      [stream(exportCalls({ dropPage2: true })), /missing/], [stream(exportCalls({ pubCount: 3 })), /2 saves read, Savee counts 3/],
      [stream(calls, { savee: "failed" }), /not connected/], [stream(calls, { result: "error_max_turns" }), /error_max_turns/],
      [stream([...calls, { name: "save_items", input: {}, result: {} }]), /outside the read set: mcp__savee__save_items/],
      [stream([...calls, { name: "list_boards", input: {}, result: { boards: [{ ...PUB, saves_count: 2 }] } }]), /more than once/],
      [stream([{ ...calls[0]!, result: { boards: [PUB, PRIV, { ...PRIV, is_private: false }] } }, ...calls.slice(1)]), /repeats a board id/],
      [stream([{ ...calls[0]!, result: { boards: [PUB, PRIV], next_cursor: "2" } }, ...calls.slice(1)]), /more than one page/],
      [stream([...calls, { name: "list_saves", input: { limit: 3 }, result: { saves: [s1], next_cursor: null } }]), /two different pages at cursor 1/],
      [stream([...calls.slice(0, 4), { ...calls[4]!, result: { saves: [s3, s2, s1, { ...s5, url: "https://savee.com/i/other/" }], next_cursor: null } }]), /appears twice with different details/],
      [stream([...calls.slice(0, 4), { ...calls[4]!, result: { saves: [s3, s2, s1, { ...s5, is_private: true }], next_cursor: null } }]), /appears twice with different details/],
      [stream([...calls.slice(0, 4), { ...calls[4]!, input: { limit: 3, cursor: 3 } }]), /cursor that is not a string/],
      [stream([{ ...calls[0]!, result: { boards: [{ ...PUB, is_private: "no" }, PRIV] } }, ...calls.slice(1)]), /unexpected shape/],
      [`${stream(calls)}\n${stream(calls)}`, /appears twice/],
      [`${stream(calls)}\n${JSON.stringify({ type: "assistant", message: { content: [] } })}`, /exactly one run/],
    ];
    for (const [src, re] of bad) expect(() => parseExportStream(src)).toThrow(re);
    expect(() => parseExportStream(stream(exportCalls({ dropPage2: true })))).toThrow(SaveeExportError);
  });

  it("plans allowlisted boards, checks conflicting pages/ids, and normalizes saveePageKey", () => {
    const exp = parseExportStream(stream(exportCalls())), plan = planSync(exp, [PUB.id, PRIV.id]);
    expect([plan.boards.map((b) => b.board.id), plan.skippedBoards, plan.saves.map((s) => s.id).sort(), plan.heldBack.map((s) => s.id)])
      .toEqual([[PUB.id], [{ id: PRIV.id, reason: "private-refs is private on Savee now" }], [s1, s2, s5].map((s) => s.id).sort(), [s3.id]]);
    expect(() => planSync(exp, [])).toThrow(/allowlist is empty/);
    expect(() => planSync(exp, [hex(999)])).toThrow(/wrong Savee account/);
    expect([planSync(exp, [PUB.id, PUB.id]).boards.length, planSync(parseExportStream(stream(exportCalls({ pub: [{ ...s1, is_private: true }, s2] }))), [PUB.id]).saves.some((s) => s.id === s1.id)]).toEqual([1, true]);

    const lib = (rows: [string, string][]) => ({ summaries: () => rows.map(([id, sourceUrl]) => ({ id, sourceUrl })) }) as never;
    const PUB2 = board(3, "second-public", false, 1), a = save(7, "image"), b = save(8, "image");
    const clash = { boards: [PUB, PUB2], boardSaves: new Map([[PUB.id, [a, b]], [PUB2.id, [{ ...a, url: b.url }]]]), saves: [b, a] };
    expect(() => planSync(clash as never, [PUB.id, PUB2.id], lib([["lib-a", a.url], ["lib-b", b.url]]))).toThrow(/two different pages/);
    expect(planSync({ ...clash, boardSaves: new Map([[PUB.id, [a, b]], [PUB2.id, [{ ...a, url: `${a.url}?ref=fixture` }]]]) } as never, [PUB.id, PUB2.id], lib([["lib-a", a.url], ["lib-b", b.url]])).boards.map((x) => x.collapsed)).toEqual([0, 0]);
    expect(planSync({ boards: [PUB], boardSaves: new Map([[PUB.id, [s1, s2]]]), saves: [s2, s1] } as never, [PUB.id], lib([[`save:${s2.id}`, s1.url]])).boards[0]!.collapsed).toBe(0);
    expect([saveePageKey("https://savee.com/someone/"), saveePageKey("https://savee.com/someone/boards/refs/"), saveePageKey("https://example.com/i/AbC123"), saveePageKey("https://savee.com/i/AbC123")])
      .toEqual([null, null, null, "savee.com/i/AbC123"]);
    expect(saveePageKey("https://savee.com/i/AbC123/some-slug")).toBe(saveePageKey("https://www.SAVEE.com/i/AbC123/?x=1"));
    expect(saveePageKey("https://savee.com/i/abc123")).not.toBe(saveePageKey("https://savee.com/i/AbC123"));
  });
});

describe("applySync", () => {
  let store: InstanceType<typeof Store>;
  const mode = process.env.STASH_AUTH_MODE;
  beforeEach(() => { rmSync(join(dir, "store"), { recursive: true, force: true }); store = fixtureStore(":memory:"); fetched = []; });
  afterEach(() => { if (mode === undefined) delete process.env.STASH_AUTH_MODE; else process.env.STASH_AUTH_MODE = mode; });
  const run = (calls: Call[], f = fetcher) => applySync(store, planSync(parseExportStream(stream(calls)), [PUB.id]), { fetcher: f });

  it("imports idempotently newest-first, handles mirror edits/copies, retirement, reordering, zero dims & CDN failures", async () => {
    expect(await run(exportCalls())).toMatchObject({ itemsAdded: 3, boardsCreated: 1, savesAdded: 2, failed: [] });
    expect([uploads(), store.listItems().map((i) => i.id)]).toEqual([4, [s5, s2, s1].map((s) => itemIdFor(s.id))]);
    expect(store.getItem(itemIdFor(s2.id))).toMatchObject({ kind: "video", provenance: { source: "savee", sourceUrl: s2.url, sourceMeta: { saveeId: s2.id } }, rights: { commercialUse: false } });
    const b = store.listBoards()[0]!;
    expect([saveeBoardIdOf(b), store.listSaves(b.id).map((s) => s.itemId)]).toEqual([PUB.id, [s1, s2].map((s) => itemIdFor(s.id))]);

    fetched = [];
    expect(await run(exportCalls())).toMatchObject({ itemsAdded: 0, itemsKept: 3, boardsCreated: 0, savesAdded: 0, savesRemoved: 0 });
    expect([fetched, uploads(), store.listBoards().length]).toEqual([[], 4, 1]);

    store.updateBoard(b.id, { description: `${b.description} Team notes.` });
    store.createBoard({ title: "copy", description: b.description });
    const own = store.putItem(buildUserItem(CreateItemInputSchema.parse({ kind: "link", title: "team pick", payload: { url: "https://example.com" } })));
    store.addSaves(b.id, [own.id]);
    const rAdd = await run(exportCalls({ pub: [s5, s1] }));
    expect(rAdd).toMatchObject({ boardsCreated: 0, savesAdded: 1, savesRemoved: 1 });
    expect([rAdd.boards[0]!.boardId, store.listSaves(b.id).map((s) => s.itemId)]).toEqual([b.id, [itemIdFor(s5.id), itemIdFor(s1.id), own.id]]);

    expect((await run(exportCalls({ pubPrivate: true }))).retired).toEqual([expect.objectContaining({ savee: PUB.id, boardId: b.id, savesRemoved: 2 })]);
    expect([store.listSaves(b.id).map((s) => s.itemId), store.getItem(itemIdFor(s1.id)) !== null]).toEqual([[own.id], true]);

    store = fixtureStore(":memory:"); rmSync(join(dir, "store"), { recursive: true, force: true });
    const flatCalls = exportCalls();
    flatCalls[3] = { ...flatCalls[3]!, result: { saves: [s6, { ...s5, media: { ...s5.media, width: 0, height: 0 } }, s4], next_cursor: "3" } };
    const rFlaky = await run(flatCalls, async (u) => { if (u.endsWith(".mp4")) throw new Error("CDN answered 503"); return fetcher(u); });
    expect([rFlaky.failed.map((f) => f.saveId), store.getItem(itemIdFor(s2.id)), uploads()]).toEqual([[s2.id], null, 2]);
    expect(store.getItem(itemIdFor(s5.id))!.payload).toMatchObject({ width: null, height: null });
    expect([(await run(flatCalls)).itemsAdded, store.getItem(itemIdFor(s2.id))!.kind]).toEqual([1, "video"]);

    store = fixtureStore(":memory:");
    const rNone = await run(exportCalls(), async () => null);
    expect([rNone.failed.length, rNone.boards[0]]).toEqual([3, expect.objectContaining({ saveeCount: 2, storeCount: 0 })]);
  });

  type LibOpts = { pub?: unknown[]; pubPrivate?: boolean; loose?: unknown[]; other?: unknown[]; priv?: unknown[] };
  const libCalls = (o: LibOpts = {}): Call[] => {
    const pub = o.pub ?? [s7, s1], boards = [{ ...PUB, saves_count: pub.length, is_private: o.pubPrivate ?? false }];
    const out: Call[] = [{ name: "list_board_saves", input: { board_id: PUB.id, limit: 100 }, result: { saves: pub, next_cursor: null } }];
    for (const [b, sv] of [[OTHER, o.other], [PRIV, o.priv]] as const) if (sv) (boards.push({ ...b, saves_count: sv.length }), out.push({ name: "list_board_saves", input: { board_id: b.id, limit: 100 }, result: { saves: sv, next_cursor: null } }));
    return [{ name: "list_boards", input: {}, result: { boards } }, ...out, { name: "list_saves", input: { limit: 100 }, result: { saves: o.loose ?? [s8, s7, s5, s1], next_cursor: null } }];
  };
  const runLib = (o: LibOpts = {}) => run(libCalls(o));
  const boardSaves = () => store.listSaves(store.listBoards()[0]!.id);

  it("reuses captured library items without fetching media, collapses duplicates, and respects person/member saves", async () => {
    expect(await runLib()).toMatchObject({ itemsAdded: 2, boardsCreated: 1, savesAdded: 2, alreadyInLibrary: 2, alreadyInLibraryOnBoard: 1, failed: [] });
    expect([store.getItem(itemIdFor(s7.id)), store.getItem(itemIdFor(s8.id)), fetched.filter((u) => u.includes(hex(1007)) || u.includes(hex(1008))), boardSaves().map((s) => s.itemId)])
      .toEqual([null, null, [], [LIB_ON_BOARD, itemIdFor(s1.id)]]);
    fetched = [];
    expect(await runLib()).toMatchObject({ itemsAdded: 0, itemsKept: 2, savesAdded: 0, savesRemoved: 0 });
    expect([fetched, readFileSync(join(home, "library.json"), "utf8")]).toEqual([[], libraryJson]);

    const bid = store.listBoards()[0]!.id;
    store.addSaves(bid, [LIB_OTHER]);
    expect(await runLib({ pub: [s1], loose: [s8, s5, s1] })).toMatchObject({ savesRemoved: 1, alreadyInLibrary: 1, alreadyInLibraryOnBoard: 0 });
    expect(boardSaves().map((s) => s.itemId)).toEqual([itemIdFor(s1.id), LIB_OTHER]);
    const s7b = { ...save(17, "image"), url: "https://savee.com/i/s7?ref=fixture" };
    expect((await runLib({ pub: [s7, s7b, s1], loose: [s8, s7b, s7, s5, s1] })).boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2, collapsed: 1 });

    process.env.STASH_AUTH_MODE = "google";
    const [theirs] = fixtureMember(store as FixtureStore, "member-b").addSaves(bid, [itemIdFor(s5.id)]);
    expect((await runLib({ pub: [s7] })).savesRemoved).toBe(1);
    expect(boardSaves().map((s) => s.id)).toContain(theirs!.id);
    expect((await runLib({ pubPrivate: true })).retired).toEqual([expect.objectContaining({ boardId: bid, savesRemoved: 1 })]);
    expect([boardSaves().map((s) => s.id).includes(theirs!.id), boardSaves().map((s) => s.itemId).includes(LIB_ON_BOARD)]).toEqual([true, false]);
  });

  it.each([["loose", {}], ["other board", { other: [s8] }], ["private board", { priv: [s8] }], ["private loose", { loose: [{ ...s8, is_private: true }, s7, s5, s1] }]] as [string, LibOpts][])(
    "keeps person's library save on mirror when Savee save is %s", async (_, o) => {
      await runLib(o);
      const [mine] = store.addSaves(store.listBoards()[0]!.id, [LIB_LOOSE]);
      expect([(await runLib(o)).savesRemoved, boardSaves().find((s) => s.itemId === LIB_LOOSE)?.id]).toEqual([0, mine!.id]);
    },
  );

  it("keeps person's save when Savee later wants and then drops it, and empties retired library placements", async () => {
    await runLib({ pub: [s1] });
    const [mine] = store.addSaves(store.listBoards()[0]!.id, [LIB_ON_BOARD]);
    expect(await runLib()).toMatchObject({ savesAdded: 0, savesRemoved: 0 });
    expect([(await runLib({ pub: [s1] })).savesRemoved, boardSaves().map((s) => s.id).includes(mine!.id)]).toEqual([0, true]);
    expect((await runLib({ pub: [s1], pubPrivate: true, loose: [s8, s5, s1] })).retired).toEqual([expect.objectContaining({ savesRemoved: 1 })]);
    expect(boardSaves().map((s) => s.id)).toEqual([mine!.id]);
  });
});

describe("hold private saves & CLI / run.sh", () => {
  let store: InstanceType<typeof Store>;
  beforeEach(() => { rmSync(join(dir, "store"), { recursive: true, force: true }); store = fixtureStore(":memory:"); fetched = []; });
  const HP = board(4, "fixture-public", false, 0), ALLP = board(5, "fixture-all-private", false, 0);
  const [s11, s12, p13, p14, p15, s16, p17, p7] = [save(11, "image"), save(12, "video"), save(13, "image", true), save(14, "image", true), save(15, "image", true), save(16, "image"), save(17, "image", true), save(7, "image", true)];
  type Opts = { pub?: unknown[]; allp?: unknown[]; loose?: unknown[]; extra?: Call[]; allpPrivate?: boolean };
  const calls = (o: Opts = {}): Call[] => {
    const pub = o.pub ?? [p13, s11, p14, s12], allp = o.allp ?? [p15];
    return [
      { name: "list_boards", input: {}, result: { boards: [{ ...HP, saves_count: pub.length }, { ...ALLP, saves_count: allp.length, is_private: o.allpPrivate ?? false }] } },
      { name: "list_board_saves", input: { board_id: HP.id, limit: 100 }, result: { saves: pub, next_cursor: null } },
      { name: "list_board_saves", input: { board_id: ALLP.id, limit: 100 }, result: { saves: allp, next_cursor: null } },
      { name: "list_saves", input: { limit: 100 }, result: { saves: o.loose ?? [p17, s16, p13, { ...p14, is_private: false }, s12, s11, p15], next_cursor: null } },
      ...(o.extra ?? []),
    ];
  };
  const ids = (xs: { id: string }[]) => xs.map((s) => s.id).sort();
  type Lib = Parameters<typeof planSync>[2];
  const noMatch = { summaries: () => [] } as unknown as Lib;
  const plan = (o: Opts = {}, hold?: boolean, library?: Lib) => planSync(parseExportStream(stream(calls(o))), [HP.id, ALLP.id], library, hold === undefined ? undefined : { holdPrivateSaves: hold });
  const run = (o: Opts = {}, hold?: boolean, library?: Lib) => applySync(store, plan(o, hold, library), { fetcher });
  const mirror = (id: string) => store.listBoards().find((b) => saveeBoardIdOf(b) === id)!;

  it("holds private saves on any record, keeps earlier placements when hold is on, and removes them once hold is off", async () => {
    for (const p of [plan(), plan({}, false)]) expect([ids(p.saves), p.heldBack, p.heldBackPrivate]).toEqual([ids([s11, s12, p13, p14, p15, s16]), [], []]);
    const on = plan({}, true);
    expect([ids(on.saves), ids(on.heldBackPrivate), on.boards.map((b) => b.heldPrivate.length), plan({ pub: [p7, s11, s12], loose: [p7, s12, s11] }, true).inLibrary.size])
      .toEqual([ids([s11, s12, s16]), ids([p13, p14, p15]), [2, 1], 0]);
    expect(await run({}, true)).toMatchObject({ itemsAdded: 3, boardsCreated: 2, savesAdded: 2, savesRemoved: 0, failed: [] });
    expect([store.getItem(itemIdFor(p13.id)), store.listSaves(mirror(ALLP.id).id)]).toEqual([null, []]);

    store = fixtureStore(":memory:");
    const o = { pub: [p7, p13, s11, p14, s12], loose: [p17, s16, p7, p13, { ...p14, is_private: false }, s12, s11, p15] };
    await run(o, false);
    const before = store.listSaves(mirror(HP.id).id).map((s) => s.id);
    expect(await run(o, true)).toMatchObject({ savesRemoved: 0, placementsKept: 4 });
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.id)).toEqual(before);
    const left = { ...o, pub: [p7, s11, p14, s12] };
    expect(await run(left, true)).toMatchObject({ savesRemoved: 0, placementsKept: 4 });
    expect(await run(left, false)).toMatchObject({ savesRemoved: 1, placementsKept: 0 });
    expect(store.getItem(itemIdFor(p13.id))).not.toBeNull();
    expect((await run({ allpPrivate: true }, true)).retired).toEqual([expect.objectContaining({ savee: ALLP.id, savesRemoved: 0, placementsKept: 1 })]);
    expect((await run({ allpPrivate: true }, false)).retired).toEqual([expect.objectContaining({ savee: ALLP.id, savesRemoved: 1, placementsKept: 0 })]);

    store = fixtureStore(":memory:");
    const oLib = { pub: [p7, s11, s12], loose: [s12, s11, p7, s16] };
    await run(oLib, false, noMatch);
    expect((await run(oLib, true)).boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2, placementsKept: 1 });
    store = fixtureStore(":memory:");
    await run(oLib, false);
    expect((await run(oLib, true, noMatch)).boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2, placementsKept: 1 });
    expect((await run(oLib, true, { summaries: () => [{ id: LIB_ON_BOARD, sourceUrl: s16.url }] } as unknown as Lib)).boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2, placementsKept: 1 });
    const s18 = save(18, "image"), rFail = await applySync(store, plan({ pub: [s18, p7], loose: [s18, p7, p15] }, true), { fetcher: async () => null });
    expect([rFail.failed.map((f) => f.saveId), rFail.boards[0]]).toEqual([[s18.id], expect.objectContaining({ saveeCount: 1, storeCount: 0, placementsKept: 3 })]);
  });

  it.each([
    ["unlinked cursor", (sv: unknown[]) => ({ name: "list_saves", input: { limit: 100, cursor: "orphan" }, result: { saves: sv, next_cursor: null } })],
    ["unlisted board", (sv: unknown[]) => ({ name: "list_board_saves", input: { board_id: hex(599), limit: 100 }, result: { saves: sv, next_cursor: null } })],
  ])("blocks saves marked private on discarded %s when hold is on", async (_, page) => {
    const o: Opts = { pub: [s7, s11, s12], loose: [s12, s11, s7], extra: [page([{ ...s7, is_private: true }, { ...s11, is_private: true }])] }, p = plan(o, true);
    expect([ids(p.heldBackPrivate), p.inLibrary.has(s7.id), ids(plan(o, false).saves)]).toEqual([ids([s7, s11, p15]), false, ids([s7, s11, s12, p15])]);
    expect(await applySync(store, p, { fetcher })).toMatchObject({ itemsAdded: 1, alreadyInLibrary: 0, failed: [] });
  });

  it("CLI handles dry-run, hold-private-saves, and scope preflight", () => {
    const tr = join(dir, "cli-export.jsonl"); writeFileSync(tr, stream(calls()));
    const dryOn = runCli(["--stream", tr, "--boards", `${HP.id},${ALLP.id}`, "--dry-run", "--hold-private-saves"]);
    expect(dryOn.status, dryOn.stderr).toBe(0);
    expect(JSON.parse(dryOn.stdout)).toMatchObject({ dryRun: true, savesToSync: 3, heldBackPrivate: 3, boardsWithNoEligibleSaves: [ALLP.id] });
    const dryOff = JSON.parse(runCli(["--stream", tr, "--boards", `${HP.id},${ALLP.id}`, "--dry-run"]).stdout);
    expect([dryOff, Object.keys(dryOff.boards[0]).sort()]).toEqual([expect.not.objectContaining({ heldBackPrivate: expect.anything() }), ["collapsed", "id", "name", "saves"]]);

    const testRoot = join(repoRoot, ".tmp/data-slice2"); mkdirSync(testRoot, { recursive: true });
    const temp = mkdtempSync(join(testRoot, "savee-cli-"));
    try {
      const dbPath = join(temp, "stash.db"), tr2 = join(temp, "one.jsonl");
      writeFileSync(tr2, stream([
        { name: "list_boards", input: {}, result: { boards: [{ ...ALLP, saves_count: 1 }] } },
        { name: "list_board_saves", input: { board_id: ALLP.id, limit: 100 }, result: { saves: [p7], next_cursor: null } },
        { name: "list_saves", input: { limit: 100 }, result: { saves: [p7], next_cursor: null } },
      ]));
      const env: NodeJS.ProcessEnv = { STASH_AUTH_MODE: "open", STASH_DB: dbPath, STASH_CANVAS_DB: join(temp, "canvas.db"), STASH_STORE_MEDIA: join(temp, "store") };
      delete env.STASH_PUBLIC_ORIGIN;
      const w1 = runCli(["--stream", tr2, "--boards", ALLP.id], env);
      expect(w1.status, w1.stderr).toBe(0);
      expect(JSON.parse(w1.stdout)).toMatchObject({ itemsAdded: 0, savesAdded: 1, failed: [] });
      expect(JSON.parse(runCli(["--stream", tr2, "--boards", ALLP.id, "--hold-private-saves"], env).stdout)).toMatchObject({ savesRemoved: 0, emptyBoards: [] });
      const db = new DatabaseSync(dbPath);
      let owner: string;
      try {
        owner = db.prepare("SELECT user_id FROM workspace_members WHERE workspace_id='personal' AND role='owner'").get()!.user_id as string;
        db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
        db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)").run(owner);
      } finally { db.close(); }
      expect(runCli(["--stream", tr2, "--boards", ALLP.id], { ...env, STASH_AUTH_MODE: "google" }).status).not.toBe(0);
      expect(runCli(["--stream", tr2, "--boards", ALLP.id, "--workspace", "other"], env).status).not.toBe(0);
      expect(runCli(["--stream", tr2, "--boards", ALLP.id, "--workspace", "other", "--user", owner], env).status).toBe(0);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 60_000);

  it("run.sh enforces scope preflight, isolates state folder by DB name, and forwards SAVEE_SYNC_HOLD_PRIVATE", () => {
    const stub1 = makeRunShStub("savee-wrap-", "exit 42");
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, SAVEE_SYNC_BOARDS: "fixture", SAVEE_SYNC_LOCKED: "1", STASH_AUTH_MODE: "open", PATH: `${stub1.bin}:${process.env.PATH}` };
      delete env.STASH_PUBLIC_ORIGIN;
      const legacy = { ...env }; delete legacy.STASH_AUTH_MODE;
      expect([env, legacy, { ...env, STASH_PUBLIC_ORIGIN: "https://fixture.invalid" }, { ...env, STASH_AUTH_MODE: "google" }]
        .map((e) => spawnSync("/bin/sh", [stub1.script], { env: e, encoding: "utf8" }).status)).toEqual([42, 42, 64, 64]);
      const stateOf = (dbPath: string | undefined) => {
        const e = { ...env }; if (dbPath === undefined) delete e.STASH_DB; else e.STASH_DB = dbPath;
        expect(spawnSync("/bin/sh", [stub1.script], { env: e, cwd: stub1.temp, encoding: "utf8" }).status).toBe(42);
        const found = [join(stub1.temp, "data"), join(stub1.temp, "staging"), stub1.temp]
          .flatMap((d) => (existsSync(d) ? readdirSync(d).filter((n) => n.startsWith("savee-sync")).map((n) => join(d, n)) : []))
          .filter((d) => existsSync(join(d, "export.jsonl.tmp")));
        expect(found).toHaveLength(1);
        rmSync(found[0]!, { recursive: true, force: true });
        return found[0]!;
      };
      mkdirSync(join(stub1.temp, "staging"), { recursive: true });
      expect([stateOf(undefined), stateOf(join(stub1.temp, "data/stash.db")), stateOf(join(stub1.temp, "staging/stash.db")), stateOf(join(stub1.temp, "data/staging-copy.db")), stateOf(join(stub1.temp, "data/stash"))])
        .toEqual([join(stub1.temp, "data/savee-sync"), join(stub1.temp, "data/savee-sync"), join(stub1.temp, "staging/savee-sync"), join(stub1.temp, "data/savee-sync-staging-copy"), join(stub1.temp, "data/savee-sync-stash")]);
    } finally { rmSync(stub1.temp, { recursive: true, force: true }); }

    const argsLog = join(dir, "tsx-args.log"), stub2 = makeRunShStub("savee-hold-", "echo '{}'", `echo "$*" >> '${argsLog}'\necho '{}'`);
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, SAVEE_SYNC_BOARDS: "fixture", SAVEE_SYNC_LOCKED: "1", STASH_AUTH_MODE: "open", STASH_DB: join(stub2.temp, "stash.db"), PATH: `${stub2.bin}:${process.env.PATH}` };
      delete env.SAVEE_SYNC_HOLD_PRIVATE;
      const runIt = (extra: Record<string, string>) => {
        rmSync(argsLog, { force: true });
        const r = spawnSync("/bin/sh", [stub2.script], { env: { ...env, ...extra }, encoding: "utf8" });
        expect(r.status, r.stderr).toBe(0);
        return readFileSync(argsLog, "utf8").trim().split("\n");
      };
      const on = runIt({ SAVEE_SYNC_HOLD_PRIVATE: "1" });
      expect([on.length, /--dry-run/.test(on[0]!)]).toEqual([2, true]);
      for (const l of on) expect(l).toMatch(/--boards fixture --hold-private-saves/);
      for (const v of [{}, { SAVEE_SYNC_HOLD_PRIVATE: "0" }, { SAVEE_SYNC_HOLD_PRIVATE: "" }] as Record<string, string>[])
        for (const l of runIt(v)) expect(l).not.toMatch(/hold-private/);
    } finally { rmSync(stub2.temp, { recursive: true, force: true }); }
  }, 30_000);
});
