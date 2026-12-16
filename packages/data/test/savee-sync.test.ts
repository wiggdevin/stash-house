import { fixtureMember, fixtureStore, type FixtureStore } from "./fixture-store";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";

const dir = mkdtempSync(join(tmpdir(), "stash-savee-sync-"));
process.env.STASH_STORE_MEDIA = join(dir, "store");
// A synthetic captured library (three rows), read only like the real one. Two rows carry the Savee page of a save
// in the export below, written the way captures vary (host case, query, no trailing slash, http).
const home = join(dir, "library");
mkdirSync(home);
const libRow = (id: string, sourceUrl: string) => ({
  id, source: "savee", boards: [], title: id, tags: [], kind: "image", file: null, remote: `https://example.com/${id}.png`,
  poster: null, width: 100, height: 100, sourceUrl,
});
const LIB_ON_BOARD = "lib-fixture-a"; // = save 7, which sits on the public board
const LIB_LOOSE = "lib-fixture-b"; // = save 8, on no board
const LIB_OTHER = "lib-fixture-c"; // a Savee page that is no save of this account
const libraryJson = JSON.stringify({
  version: 1,
  generated: "2026-12-13T00:00:00Z",
  boards: [],
  items: [
    libRow(LIB_ON_BOARD, "https://SAVEE.com/i/s7?utm_source=fixture"),
    libRow(LIB_LOOSE, "http://savee.com/i/s8"),
    libRow(LIB_OTHER, "https://savee.com/i/s9/"),
  ],
});
writeFileSync(join(home, "library.json"), libraryJson);
process.env.STASH_DATA_HOME = home;
const { Store, buildUserItem } = await import("../src/index");
const { SaveeExportError, applySync, itemIdFor, parseExportStream, placementId, planSync, saveeBoardIdOf, saveePageKey } = await import("../src/savee-sync");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4,
  0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);
const MP4 = new Uint8Array([
  0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32,
  0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76,
]);

const hex = (n: number) => n.toString(16).padStart(24, "0");
const save = (n: number, type: "image" | "video", isPrivate = false) => ({
  id: hex(n),
  name: `Save ${n}`,
  url: `https://savee.com/i/s${n}/`,
  is_private: isPrivate,
  media: { thumbnail: `https://dm.savee-cdn.com/asset-${type}/w420/${hex(1000 + n)}.avif`, width: 400, height: 300, type },
});
const board = (n: number, name: string, isPrivate: boolean, count: number) => ({
  id: hex(500 + n),
  name,
  url: `https://savee.com/owner/boards/${name}/`,
  is_private: isPrivate,
  saves_count: count,
});

type Call = { name: string; input: Record<string, unknown>; result: unknown };
/** A claude stream-json transcript with the given tool calls. */
function stream(calls: Call[], opts: { savee?: string; result?: string } = {}): string {
  const lines: unknown[] = [{ type: "system", subtype: "init", mcp_servers: [{ name: "savee", status: opts.savee ?? "connected" }] }];
  calls.forEach((c, i) => {
    lines.push({ type: "assistant", message: { content: [{ type: "tool_use", id: `t${i}`, name: `mcp__savee__${c.name}`, input: c.input }] } });
    lines.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: [{ type: "text", text: JSON.stringify(c.result) }] }] } });
  });
  lines.push({ type: "result", subtype: opts.result ?? "success" });
  return lines.map((l) => JSON.stringify(l)).join("\n");
}

const PUB = board(1, "website-sections", false, 2);
const PRIV = board(2, "private-refs", true, 2);
const s1 = save(1, "image");
const s2 = save(2, "video");
const s3 = save(3, "image"); // public flag, only on a private board: held back
const s4 = save(4, "image", true);
const s5 = save(5, "image"); // loose public save
const s6 = save(6, "video", true); // loose private save

function exportCalls(o: { pub?: unknown[]; dropPage2?: boolean; pubCount?: number; pubPrivate?: boolean } = {}): Call[] {
  const pubSaves = o.pub ?? [s1, s2];
  const pub = { ...PUB, saves_count: o.pubCount ?? pubSaves.length, is_private: o.pubPrivate ?? false };
  const calls: Call[] = [
    { name: "list_boards", input: {}, result: { boards: [pub, PRIV] } },
    { name: "list_board_saves", input: { board_id: PUB.id, limit: 100 }, result: { saves: pubSaves, next_cursor: null } },
    { name: "list_board_saves", input: { board_id: PRIV.id, limit: 100 }, result: { saves: [s3, s4], next_cursor: null } },
    { name: "list_saves", input: { limit: 3 }, result: { saves: [s6, s5, s4], next_cursor: "3" } },
  ];
  if (!o.dropPage2) calls.push({ name: "list_saves", input: { limit: 3, cursor: "3" }, result: { saves: [s3, s2, s1], next_cursor: null } });
  return calls;
}

let fetched: string[] = [];
/** CDN double: original avif is missing (falls back to jpg), mp4 and the w420 poster exist. */
const fetcher = async (url: string) => {
  fetched.push(url);
  if (url.endsWith(".mp4")) return MP4;
  if (url.endsWith(".jpg")) return PNG;
  return null;
};
const uploads = () => {
  try {
    return readdirSync(join(dir, "store", "workspaces", "personal", "uploads")).length;
  } catch {
    return 0;
  }
};

describe("parseExportStream", () => {
  it("reads every board and the whole save chain", () => {
    const exp = parseExportStream(stream(exportCalls()));
    expect(exp.saves.map((s) => s.id)).toEqual([s6, s5, s4, s3, s2, s1].map((s) => s.id));
    expect(exp.boardSaves.get(PUB.id)).toHaveLength(2);
  });

  it("refuses an export with a missing page, a short board, no savee or a failed run", () => {
    expect(() => parseExportStream(stream(exportCalls({ dropPage2: true })))).toThrow(SaveeExportError);
    expect(() => parseExportStream(stream(exportCalls({ pubCount: 3 })))).toThrow(/2 saves read, Savee counts 3/);
    expect(() => parseExportStream(stream(exportCalls(), { savee: "failed" }))).toThrow(/not connected/);
    expect(() => parseExportStream(stream(exportCalls(), { result: "error_max_turns" }))).toThrow(SaveeExportError);
    const wrote = [...exportCalls(), { name: "save_items", input: {}, result: {} }];
    expect(() => parseExportStream(stream(wrote))).toThrow(/outside the read set: mcp__savee__save_items/);
  });

  it("refuses an ambiguous export: a second board list, repeated board ids, clashing pages, odd cursors, bad shapes", () => {
    const calls = exportCalls();
    const shortList = { name: "list_boards", input: {}, result: { boards: [{ ...PUB, saves_count: 2 }] } };
    expect(() => parseExportStream(stream([...calls, shortList]))).toThrow(/list_boards was called more than once/);
    const dupBoards = [{ ...calls[0]!, result: { boards: [PUB, PRIV, { ...PRIV, is_private: false }] } }, ...calls.slice(1)];
    expect(() => parseExportStream(stream(dupBoards))).toThrow(/repeats a board id/);
    const paged = [{ ...calls[0]!, result: { boards: [PUB, PRIV], next_cursor: "2" } }, ...calls.slice(1)];
    expect(() => parseExportStream(stream(paged))).toThrow(/more than one page/);
    const clash = [...calls, { name: "list_saves", input: { limit: 3 }, result: { saves: [s1], next_cursor: null } }];
    expect(() => parseExportStream(stream(clash))).toThrow(/two different pages at cursor 1/);
    // One save id on two pages of a chain, with another Savee page or another privacy flag the second time.
    const twoUrls = [...calls.slice(0, 4), { ...calls[4]!, result: { saves: [s3, s2, s1, { ...s5, url: "https://savee.com/i/other/" }], next_cursor: null } }];
    expect(() => parseExportStream(stream(twoUrls))).toThrow(/appears twice with different details/);
    const twoFlags = [...calls.slice(0, 4), { ...calls[4]!, result: { saves: [s3, s2, s1, { ...s5, is_private: true }], next_cursor: null } }];
    expect(() => parseExportStream(stream(twoFlags))).toThrow(/appears twice with different details/);
    const sameTwice = [...calls.slice(0, 4), { ...calls[4]!, result: { saves: [s3, s2, s1, s5], next_cursor: null } }];
    expect(parseExportStream(stream(sameTwice)).saves).toHaveLength(6);
    const numeric = [...calls.slice(0, 4), { ...calls[4]!, input: { limit: 3, cursor: 3 } }];
    expect(() => parseExportStream(stream(numeric))).toThrow(/cursor that is not a string/);
    const shape = [{ ...calls[0]!, result: { boards: [{ ...PUB, is_private: "no" }, PRIV] } }, ...calls.slice(1)];
    expect(() => parseExportStream(stream(shape))).toThrow(SaveeExportError);
    const twoRuns = `${stream(calls)}\n${stream(calls)}`;
    expect(() => parseExportStream(twoRuns)).toThrow(SaveeExportError);
    const trailing = `${stream(calls)}\n${JSON.stringify({ type: "assistant", message: { content: [] } })}`;
    expect(() => parseExportStream(trailing)).toThrow(/exactly one run/);
  });
});

describe("planSync", () => {
  it("syncs allowlisted public boards and public saves, and holds back what only a private board has", () => {
    const plan = planSync(parseExportStream(stream(exportCalls())), [PUB.id, PRIV.id]);
    expect(plan.boards.map((b) => b.board.id)).toEqual([PUB.id]);
    expect(plan.skippedBoards).toEqual([{ id: PRIV.id, reason: "private-refs is private on Savee now" }]);
    expect(plan.saves.map((s) => s.id).sort()).toEqual([s1, s2, s5].map((s) => s.id).sort());
    expect(plan.heldBack.map((s) => s.id)).toEqual([s3.id]);
  });

  it("refuses an empty allowlist or an export with none of its boards (wrong account), and dedupes it", () => {
    const exp = parseExportStream(stream(exportCalls()));
    expect(() => planSync(exp, [])).toThrow(/allowlist is empty/);
    expect(() => planSync(exp, [hex(999)])).toThrow(/wrong Savee account/);
    expect(planSync(exp, [PUB.id, PUB.id]).boards).toHaveLength(1);
  });

  it("keeps a private-flagged save that sits on an allowlisted public board", () => {
    const priv = { ...s1, is_private: true };
    const plan = planSync(parseExportStream(stream(exportCalls({ pub: [priv, s2] }))), [PUB.id]);
    expect(plan.saves.map((s) => s.id)).toContain(s1.id);
  });
});

describe("applySync", () => {
  let store: InstanceType<typeof Store>;
  beforeEach(() => {
    rmSync(join(dir, "store"), { recursive: true, force: true });
    store = fixtureStore(":memory:");
    fetched = [];
  });
  const run = (calls: Call[]) => applySync(store, planSync(parseExportStream(stream(calls)), [PUB.id]), { fetcher });

  it("imports once; a second run adds no item, save, board or file", async () => {
    const first = await run(exportCalls());
    expect(first).toMatchObject({ itemsAdded: 3, boardsCreated: 1, savesAdded: 2, failed: [] });
    expect(first.boards).toEqual([expect.objectContaining({ saveeCount: 2, storeCount: 2 })]);
    const files = uploads();
    expect(files).toBe(4); // s1 jpg, s2 mp4 and poster, s5 jpg
    const video = store.getItem(itemIdFor(s2.id))!;
    expect(video.kind).toBe("video");
    expect(video.provenance).toMatchObject({ source: "savee", sourceUrl: s2.url, sourceMeta: { saveeId: s2.id } });
    expect(video.rights.commercialUse).toBe(false);
    const b = store.listBoards()[0]!;
    expect(saveeBoardIdOf(b)).toBe(PUB.id);
    expect(store.listSaves(b.id).map((s) => s.itemId)).toEqual([s1, s2].map((s) => itemIdFor(s.id)));

    fetched = [];
    const second = await run(exportCalls());
    expect(second).toMatchObject({ itemsAdded: 0, itemsKept: 3, boardsCreated: 0, savesAdded: 0, savesRemoved: 0 });
    expect(fetched).toEqual([]);
    expect(uploads()).toBe(files);
    expect(store.listBoards()).toHaveLength(1);
  });

  it("stamps items so the library lists them newest first, as Savee does", async () => {
    await run(exportCalls());
    expect(store.listItems().map((i) => i.id)).toEqual([s5, s2, s1].map((s) => itemIdFor(s.id)));
  });

  it("takes the Savee saves off a mirror whose board went private on Savee, and keeps team items and the items", async () => {
    await run(exportCalls());
    const boardId = store.listBoards()[0]!.id;
    const own = buildUserItem(CreateItemInputSchema.parse({ kind: "link", title: "team pick", payload: { url: "https://example.com" } }));
    store.putItem(own);
    store.addSaves(boardId, [own.id]);
    const r = await run(exportCalls({ pubPrivate: true }));
    expect(r.retired).toEqual([expect.objectContaining({ savee: PUB.id, boardId, savesRemoved: 2 })]);
    expect(store.listSaves(boardId).map((s) => s.itemId)).toEqual([own.id]);
    expect(store.getItem(itemIdFor(s1.id))).not.toBeNull();
  });

  it("finds its mirror after the description is edited or the board is copied, and creates no second board", async () => {
    await run(exportCalls());
    const b = store.listBoards()[0]!;
    store.updateBoard(b.id, { description: `${b.description} Team notes here.` });
    store.createBoard({ title: "copy", description: b.description });
    const r = await run(exportCalls({ pub: [s5, s1, s2] }));
    expect(r).toMatchObject({ boardsCreated: 0, savesAdded: 1 });
    expect(r.boards[0]!.boardId).toBe(b.id);
  });

  it("imports a save with a zero size with no size", async () => {
    const flat = { ...s5, media: { ...s5.media, width: 0, height: 0 } };
    const calls = exportCalls();
    calls[3] = { ...calls[3]!, result: { saves: [s6, flat, s4], next_cursor: "3" } };
    const r = await run(calls);
    expect(r.failed).toEqual([]);
    expect(store.getItem(itemIdFor(s5.id))!.payload).toMatchObject({ width: null, height: null });
  });

  it("reports a transient CDN failure and retries it next run instead of keeping a smaller variant", async () => {
    const flaky = async (url: string) => {
      if (url.endsWith(".mp4")) throw new Error("CDN answered 503");
      return fetcher(url);
    };
    const r1 = await applySync(store, planSync(parseExportStream(stream(exportCalls())), [PUB.id]), { fetcher: flaky });
    expect(r1.failed.map((f) => f.saveId)).toEqual([s2.id]);
    expect(store.getItem(itemIdFor(s2.id))).toBeNull();
    expect(uploads()).toBe(2); // s1 and s5 only: the poster fetched for s2 was never written
    const r2 = await run(exportCalls());
    expect(r2.itemsAdded).toBe(1);
    expect(store.getItem(itemIdFor(s2.id))!.kind).toBe("video");
  });

  it("puts a new save on top and takes a removed one off the board, never deleting items or other saves", async () => {
    await run(exportCalls());
    const boardId = store.listBoards()[0]!.id;
    const own = buildUserItem(CreateItemInputSchema.parse({ kind: "link", title: "team pick", payload: { url: "https://example.com" } }));
    store.putItem(own);
    store.addSaves(boardId, [own.id]);

    const r = await run(exportCalls({ pub: [s5, s1] }));
    expect(r).toMatchObject({ itemsAdded: 0, savesAdded: 1, savesRemoved: 1 });
    expect(store.listSaves(boardId).map((s) => s.itemId)).toEqual([itemIdFor(s5.id), itemIdFor(s1.id), own.id]);
    expect(store.getItem(itemIdFor(s2.id))).not.toBeNull();
    expect(r.boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2 });
  });

  it("reports a save with no usable media and leaves it off the board", async () => {
    const r = await applySync(store, planSync(parseExportStream(stream(exportCalls())), [PUB.id]), { fetcher: async () => null });
    expect(r.failed).toHaveLength(3);
    expect(r.failed[0]!.reason).toMatch(/no usable media/);
    expect(r.boards[0]).toMatchObject({ saveeCount: 2, storeCount: 0 });
  });
});

describe("saves already in the captured library", () => {
  let store: InstanceType<typeof Store>;
  beforeEach(() => {
    rmSync(join(dir, "store"), { recursive: true, force: true });
    store = fixtureStore(":memory:");
    fetched = [];
  });
  const s7 = save(7, "image");
  const s8 = save(8, "video");
  // Board: one library save (s7) and one new save (s1). Loose: one library save (s8) and one new save (s5).
  const calls = (pub: unknown[] = [s7, s1]): Call[] => [
    { name: "list_boards", input: {}, result: { boards: [{ ...PUB, saves_count: pub.length }] } },
    { name: "list_board_saves", input: { board_id: PUB.id, limit: 100 }, result: { saves: pub, next_cursor: null } },
    { name: "list_saves", input: { limit: 100 }, result: { saves: [s8, s7, s5, s1], next_cursor: null } },
  ];
  const run = (c: Call[]) => applySync(store, planSync(parseExportStream(stream(c)), [PUB.id]), { fetcher });
  const asset = (n: number) => hex(1000 + n);

  it("makes no second item, fetches no media and puts the library item on the board; a second run changes nothing", async () => {
    const first = await run(calls());
    expect(first).toMatchObject({ itemsAdded: 2, itemsKept: 0, boardsCreated: 1, savesAdded: 2, savesRemoved: 0, failed: [], alreadyInLibrary: 2, alreadyInLibraryOnBoard: 1 });
    expect(store.listItems().map((i) => i.id).sort()).toEqual([s1, s5].map((s) => itemIdFor(s.id)).sort());
    expect(store.getItem(itemIdFor(s7.id))).toBeNull();
    expect(store.getItem(itemIdFor(s8.id))).toBeNull();
    expect(fetched.filter((u) => u.includes(asset(7)) || u.includes(asset(8)))).toEqual([]);
    const b = store.listBoards()[0]!;
    expect(store.listSaves(b.id).map((s) => s.itemId)).toEqual([LIB_ON_BOARD, itemIdFor(s1.id)]);
    expect(first.boards).toEqual([expect.objectContaining({ saveeCount: 2, storeCount: 2 })]);

    fetched = [];
    const files = uploads();
    const second = await run(calls());
    expect(second).toMatchObject({ itemsAdded: 0, itemsKept: 2, boardsCreated: 0, savesAdded: 0, savesRemoved: 0, failed: [], alreadyInLibrary: 2, alreadyInLibraryOnBoard: 1 });
    expect(fetched).toEqual([]);
    expect(uploads()).toBe(files);
    expect(store.listSaves(b.id).map((s) => s.itemId)).toEqual([LIB_ON_BOARD, itemIdFor(s1.id)]);
    expect(readFileSync(join(home, "library.json"), "utf8")).toBe(libraryJson);
  });

  it("takes the library item off the board when it leaves the Savee board, and keeps a team pick from the library", async () => {
    await run(calls());
    const b = store.listBoards()[0]!;
    store.addSaves(b.id, [LIB_OTHER]);
    const r = await run(calls([s1]));
    expect(r).toMatchObject({ savesAdded: 0, savesRemoved: 1, alreadyInLibrary: 2, alreadyInLibraryOnBoard: 0 });
    expect(store.listSaves(b.id).map((s) => s.itemId)).toEqual([itemIdFor(s1.id), LIB_OTHER]);
    expect(r.boards[0]).toMatchObject({ saveeCount: 1, storeCount: 1 });
    expect(readFileSync(join(home, "library.json"), "utf8")).toBe(libraryJson);
  });

  it("the dry run shows the same counts", async () => {
    const { spawnSync } = await import("node:child_process");
    const { resolve } = await import("node:path");
    const root = resolve(process.cwd(), "../..");
    const transcript = join(dir, "dedupe-export.jsonl");
    writeFileSync(transcript, stream(calls()));
    const out = spawnSync(join(root, "apps/sync/node_modules/.bin/tsx"), [join(root, "packages/data/src/savee-sync-cli.ts"), "--stream", transcript, "--boards", PUB.id, "--dry-run"], {
      encoding: "utf8",
      env: { ...process.env, STASH_DATA_HOME: home },
    });
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toMatchObject({ dryRun: true, savesToSync: 4, alreadyInLibrary: 2, alreadyInLibraryOnBoard: 1 });
  }, 30_000);
});

describe("sync-owned placements: the sync removes only board saves it made itself", () => {
  let store: InstanceType<typeof Store>;
  beforeEach(() => {
    rmSync(join(dir, "store"), { recursive: true, force: true });
    store = fixtureStore(":memory:");
    fetched = [];
  });
  const s7 = save(7, "image"); // = LIB_ON_BOARD
  const s8 = save(8, "image"); // = LIB_LOOSE
  const OTHER = board(3, "other-public", false, 1);
  type Opts = { pub?: unknown[]; pubPrivate?: boolean; loose?: unknown[]; other?: unknown[]; priv?: unknown[] };
  const calls = (o: Opts = {}): Call[] => {
    const pub = o.pub ?? [s7, s1];
    const boards = [{ ...PUB, saves_count: pub.length, is_private: o.pubPrivate ?? false }];
    const out: Call[] = [{ name: "list_board_saves", input: { board_id: PUB.id, limit: 100 }, result: { saves: pub, next_cursor: null } }];
    for (const [b, saves] of [[OTHER, o.other], [PRIV, o.priv]] as const) {
      if (!saves) continue;
      boards.push({ ...b, saves_count: saves.length });
      out.push({ name: "list_board_saves", input: { board_id: b.id, limit: 100 }, result: { saves, next_cursor: null } });
    }
    return [
      { name: "list_boards", input: {}, result: { boards } },
      ...out,
      { name: "list_saves", input: { limit: 100 }, result: { saves: o.loose ?? [s8, s7, s5, s1], next_cursor: null }, },
    ];
  };
  const run = (o: Opts = {}) => applySync(store, planSync(parseExportStream(stream(calls(o))), [PUB.id]), { fetcher });
  const boardSaves = () => store.listSaves(store.listBoards()[0]!.id);

  it.each([
    ["loose on Savee", {}],
    ["on another Savee board", { other: [s8] }],
    ["held back on a private board", { priv: [s8] }],
    ["private-flagged and loose", { loose: [{ ...s8, is_private: true }, s7, s5, s1] }],
  ] as [string, Opts][])("keeps a library save a person put on the mirror when its Savee save is %s", async (_, o) => {
    await run(o);
    const boardId = store.listBoards()[0]!.id;
    const [mine] = store.addSaves(boardId, [LIB_LOOSE]);
    const r = await run(o);
    expect(r.savesRemoved).toBe(0);
    expect(boardSaves().find((s) => s.itemId === LIB_LOOSE)?.id).toBe(mine!.id);
    expect(r.boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2 });
  });

  it("keeps a person's save of a library item the sync later wants, and leaves it when Savee drops it", async () => {
    await run({ pub: [s1] });
    const boardId = store.listBoards()[0]!.id;
    const [mine] = store.addSaves(boardId, [LIB_ON_BOARD]);
    const wanted = await run();
    expect(wanted).toMatchObject({ savesAdded: 0, savesRemoved: 0 });
    expect(boardSaves().filter((s) => s.itemId === LIB_ON_BOARD).map((s) => s.id)).toEqual([mine!.id]);
    expect(wanted.boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2 });
    const dropped = await run({ pub: [s1] });
    expect(dropped.savesRemoved).toBe(0);
    expect(boardSaves().map((s) => s.id)).toContain(mine!.id);
    expect(dropped.boards[0]).toMatchObject({ saveeCount: 1, storeCount: 1 });
  });

  it("takes a library save off the mirror when the save is deleted from the whole Savee account", async () => {
    await run();
    expect(boardSaves().map((s) => s.itemId)).toEqual([LIB_ON_BOARD, itemIdFor(s1.id)]);
    const r = await run({ pub: [s1], loose: [s8, s5, s1] });
    expect(r.savesRemoved).toBe(1);
    expect(boardSaves().map((s) => s.itemId)).toEqual([itemIdFor(s1.id)]);
    expect(r.boards[0]).toMatchObject({ saveeCount: 1, storeCount: 1 });
  });

  it("empties a retired mirror of its library saves even when the save left the Savee account", async () => {
    await run();
    const boardId = store.listBoards()[0]!.id;
    const r = await run({ pub: [s1], pubPrivate: true, loose: [s8, s5, s1] });
    expect(r.retired).toEqual([expect.objectContaining({ boardId, savesRemoved: 2 })]);
    expect(store.listSaves(boardId)).toEqual([]);
  });

  it("counts two Savee saves of one library item on a board once and reports the collapse", async () => {
    const s7b = { ...save(17, "image"), url: "https://savee.com/i/s7?ref=fixture" };
    const o = { pub: [s7, s7b, s1], loose: [s8, s7b, s7, s5, s1] };
    const first = await run(o);
    expect(first.boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2, collapsed: 1 });
    expect(boardSaves().map((s) => s.itemId)).toEqual([LIB_ON_BOARD, itemIdFor(s1.id)]);
    const second = await run(o);
    expect(second).toMatchObject({ savesAdded: 0, savesRemoved: 0 });
    expect(second.boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2, collapsed: 1 });
  });

  describe("Google mode: a member's save of a Savee item on a mirror (audit neon-pkg-data-r1-2)", () => {
    const mode = process.env.STASH_AUTH_MODE;
    afterEach(() => {
      if (mode === undefined) delete process.env.STASH_AUTH_MODE;
      else process.env.STASH_AUTH_MODE = mode;
    });

    it("keeps it as person-held and still takes off the sync's own stale saves", async () => {
      await run();
      const boardId = store.listBoards()[0]!.id;
      process.env.STASH_AUTH_MODE = "google";
      const member = fixtureMember(store as FixtureStore, "member-b");
      const [theirs] = member.addSaves(boardId, [itemIdFor(s5.id)]);
      const r = await run({ pub: [s7] });
      expect(r.savesRemoved).toBe(1);
      expect(boardSaves().map((s) => s.id)).toEqual([placementId(boardId, LIB_ON_BOARD), theirs!.id]);
      expect(r.boards[0]).toMatchObject({ saveeCount: 1, storeCount: 1, personHeld: 0 });
    });

    it("retiring the mirror leaves the member's save and empties the rest", async () => {
      await run();
      const boardId = store.listBoards()[0]!.id;
      process.env.STASH_AUTH_MODE = "google";
      const member = fixtureMember(store as FixtureStore, "member-b");
      const [theirs] = member.addSaves(boardId, [itemIdFor(s5.id)]);
      const r = await run({ pubPrivate: true });
      expect(r.retired).toEqual([expect.objectContaining({ boardId, savesRemoved: 2 })]);
      expect(store.listSaves(boardId).map((s) => s.id)).toEqual([theirs!.id]);
    });
  });
});

describe("plan checks before any write", () => {
  const lib = (rows: [string, string][]) => ({ summaries: () => rows.map(([id, sourceUrl]) => ({ id, sourceUrl })) }) as never;
  const PUB2 = board(3, "second-public", false, 1);
  const a = save(7, "image");
  const b = save(8, "image");

  it("refuses an export that gives one save id two different Savee pages", () => {
    const exp = {
      boards: [PUB, PUB2],
      boardSaves: new Map([[PUB.id, [a, b]], [PUB2.id, [{ ...a, url: b.url }]]]),
      saves: [b, a],
    };
    const library = lib([["lib-fixture-a", a.url], ["lib-fixture-b", b.url]]);
    expect(() => planSync(exp as never, [PUB.id, PUB2.id], library)).toThrow(SaveeExportError);
    expect(() => planSync(exp as never, [PUB.id, PUB2.id], library)).toThrow(/two different pages/);
    // The same page written two ways is one page, not a conflict.
    const same = { ...exp, boardSaves: new Map([[PUB.id, [a, b]], [PUB2.id, [{ ...a, url: `${a.url}?ref=fixture` }]]]) };
    expect(planSync(same as never, [PUB.id, PUB2.id], library).boards.map((x) => x.collapsed)).toEqual([0, 0]);
  });

  it("does not count a library item and another save as one when the library id looks like a save key", () => {
    const exp = { boards: [PUB], boardSaves: new Map([[PUB.id, [s1, s2]]]), saves: [s2, s1] };
    const plan = planSync(exp as never, [PUB.id], lib([[`save:${s2.id}`, s1.url]]));
    expect(plan.boards[0]!.collapsed).toBe(0);
  });
});

describe("saveePageKey", () => {
  it("matches only /i/<id> pages on savee.com, keeps the id's case and drops a slug or a trailing slash", () => {
    expect(saveePageKey("https://savee.com/someone/")).toBeNull();
    expect(saveePageKey("https://savee.com/someone/boards/refs/")).toBeNull();
    expect(saveePageKey("https://example.com/i/AbC123")).toBeNull();
    expect(saveePageKey("https://savee.com/i/AbC123/some-slug")).toBe(saveePageKey("https://www.SAVEE.com/i/AbC123/?x=1"));
    expect(saveePageKey("https://savee.com/i/AbC123")).toBe("savee.com/i/AbC123");
    expect(saveePageKey("https://savee.com/i/abc123")).not.toBe(saveePageKey("https://savee.com/i/AbC123"));
  });
});

describe("scheduled import scope",()=>{
  it("a no-flag open-mode CLI imports to the stable personal owner; explicit other scope still works",async()=>{
    const {spawnSync}=await import("node:child_process");
    const {mkdirSync,writeFileSync,mkdtempSync,rmSync}=await import("node:fs");
    const {resolve,dirname}=await import("node:path");
    const {DatabaseSync}=await import("node:sqlite");
    const root=resolve(process.cwd(),"../..");
    const testRoot=join(root,".tmp/data-slice2");mkdirSync(testRoot,{recursive:true});
    const temp=mkdtempSync(join(testRoot,"savee-cli-"));
    const path=join(temp,"stash.db"), transcript=join(temp,"export.jsonl");
    const empty=board(9,"empty-synthetic",false,0);
    writeFileSync(transcript,stream([{name:"list_boards",input:{},result:{boards:[empty]}},{name:"list_board_saves",input:{board_id:empty.id,limit:100},result:{saves:[],next_cursor:null}},{name:"list_saves",input:{limit:100},result:{saves:[],next_cursor:null}}]));
    const call=(mode:string,flags:string[]=[])=>spawnSync(join(root,"apps/sync/node_modules/.bin/tsx"),[join(root,"packages/data/src/savee-sync-cli.ts"),"--stream",transcript,"--boards",empty.id,...flags],{encoding:"utf8",env:{...process.env,STASH_AUTH_MODE:mode,STASH_DB:path,STASH_CANVAS_DB:join(temp,"canvas.db"),STASH_STORE_MEDIA:join(temp,"store")}});
    try {
      const first=call("open");
      expect(first.status,first.stderr).toBe(0);
      const db=new DatabaseSync(path);
      let owner:string;
      try {
        owner=db.prepare("SELECT user_id FROM workspace_members WHERE workspace_id='personal' AND role='owner'").get()!.user_id as string;
        expect(db.prepare("SELECT count(*) AS n FROM boards WHERE workspace_id='personal' AND created_by=?").get(owner)!.n).toBe(1);
        db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
        db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)").run(owner);
      } finally {db.close();}
      expect(call("google").status).not.toBe(0);
      expect(call("").status).not.toBe(0);
      expect(call("open",["--workspace","other"]).status).not.toBe(0);
      expect(call("open",["--workspace","","--user",""]).status).not.toBe(0);
      expect(call("open",["--workspace","other","--user",owner!]).status).toBe(0);
      const after=new DatabaseSync(path);
      try {expect(after.prepare("SELECT workspace_id FROM boards ORDER BY workspace_id").all().map(r=>r.workspace_id)).toEqual(["other","personal"]);}
      finally {after.close();}
    } finally {rmSync(temp,{recursive:true,force:true});}
  },30_000);

  it("legacy scheduled shell invocation without flags passes scope preflight only in local open mode",async()=>{
    const {spawnSync}=await import("node:child_process");
    const {mkdirSync,writeFileSync,copyFileSync,mkdtempSync,rmSync}=await import("node:fs");
    const {resolve}=await import("node:path");
    const root=resolve(process.cwd(),"../.."), testRoot=join(root,".tmp/data-slice2");
    mkdirSync(testRoot,{recursive:true});
    const temp=mkdtempSync(join(testRoot,"savee-wrapper-"));
    const fakeTools=join(temp,"tools/savee-sync"), bin=join(temp,"bin"), script=join(fakeTools,"run.sh");
    mkdirSync(fakeTools,{recursive:true});mkdirSync(bin);
    copyFileSync(join(root,"tools/savee-sync/run.sh"),script);
    writeFileSync(join(fakeTools,"export-prompt.txt"),"synthetic export prompt");
    writeFileSync(join(bin,"claude"),"#!/bin/sh\nexit 42\n",{mode:0o700});
    try {
      const env={...process.env,SAVEE_SYNC_BOARDS:"fixture",SAVEE_SYNC_LOCKED:"1",STASH_AUTH_MODE:"open",PATH:bin+":"+process.env.PATH};
      // 42 proves the stub was reached; no real agent or importer is launched by this test.
      expect(spawnSync("/bin/sh",[script],{env,encoding:"utf8"}).status).toBe(42);
      const legacyEnv: NodeJS.ProcessEnv={...env};delete legacyEnv.STASH_AUTH_MODE;
      expect(spawnSync("/bin/sh",[script],{env:legacyEnv,encoding:"utf8"}).status).toBe(42);
      expect(spawnSync("/bin/sh",[script],{env:{...env,STASH_PUBLIC_ORIGIN:"https://fixture.invalid"},encoding:"utf8"}).status).toBe(64);
      expect(spawnSync("/bin/sh",[script],{env:{...env,STASH_AUTH_MODE:"google"},encoding:"utf8"}).status).toBe(64);
    } finally {rmSync(temp,{recursive:true,force:true});}
  });
});

describe("hold private saves (--hold-private-saves, owner 2026-12-14)", () => {
  let store: InstanceType<typeof Store>;
  beforeEach(() => {
    rmSync(join(dir, "store"), { recursive: true, force: true });
    store = fixtureStore(":memory:");
    fetched = [];
  });
  const HP = board(4, "fixture-public", false, 0);
  const ALLP = board(5, "fixture-all-private", false, 0);
  const s11 = save(11, "image");
  const s12 = save(12, "video");
  const p13 = save(13, "image", true); // private, on the public board and in the loose list
  const p14 = save(14, "image", true); // private on its board record, public on its loose record
  const p15 = save(15, "image", true); // the only save of a board
  const s16 = save(16, "image"); // loose public
  const p17 = save(17, "image", true); // loose private: never picked, with or without the option
  const p7 = save(7, "image", true); // private, and its Savee page is the library item LIB_ON_BOARD
  type Opts = { pub?: unknown[]; allp?: unknown[]; loose?: unknown[]; extra?: Call[]; allpPrivate?: boolean };
  const calls = (o: Opts = {}): Call[] => {
    const pub = o.pub ?? [p13, s11, p14, s12];
    const allp = o.allp ?? [p15];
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
  const plan = (o: Opts = {}, hold?: boolean, library?: Lib) =>
    planSync(parseExportStream(stream(calls(o))), [HP.id, ALLP.id], library, hold === undefined ? undefined : { holdPrivateSaves: hold });
  const run = (o: Opts = {}, hold?: boolean, library?: Lib) => applySync(store, plan(o, hold, library), { fetcher });
  /** A library with no row for any save of these fixtures. */
  const noMatch = { summaries: () => [] } as unknown as Lib;
  const mirror = (id: string) => store.listBoards().find((b) => saveeBoardIdOf(b) === id)!;

  it("off by default: a private save on an allowlisted public board still comes in, as before", () => {
    for (const p of [plan(), plan({}, false)]) {
      expect(ids(p.saves)).toEqual(ids([s11, s12, p13, p14, p15, s16]));
      expect(p.heldBack).toEqual([]);
      expect(p.heldBackPrivate).toEqual([]);
      expect(p.boards.map((b) => b.saves.length)).toEqual([4, 1]);
    }
  });

  it("on: no private save is picked, on a board or loose, when any record of it is private; counted apart from heldBack", () => {
    const off = plan({}, false);
    const on = plan({}, true);
    expect(ids(on.saves)).toEqual(ids([s11, s12, s16]));
    expect(ids(on.heldBackPrivate)).toEqual(ids([p13, p14, p15]));
    expect(on.heldBack).toEqual([]);
    expect(on.saves.length + on.heldBackPrivate.length).toBe(off.saves.length);
    expect(on.boards.map((b) => b.board.id)).toEqual([HP.id, ALLP.id]);
    expect(on.boards.map((b) => ids(b.saves))).toEqual([ids([s11, s12]), []]);
    expect(on.boards.map((b) => b.heldPrivate.length)).toEqual([2, 1]);
  });

  it("on: a held private library save is no library pointer and no board save", () => {
    const on = plan({ pub: [p7, s11, s12], loose: [p7, s12, s11] }, true);
    expect(on.inLibrary.size).toBe(0);
    expect(ids(on.heldBackPrivate)).toEqual(ids([p7, p15]));
    expect(on.boards[0]!.saves.map((s) => s.id)).toEqual([s11.id, s12.id]);
  });

  it("on: imports only public saves, creates the all-private board empty, and the board counts match", async () => {
    const r = await run({}, true);
    expect(r).toMatchObject({ itemsAdded: 3, boardsCreated: 2, savesAdded: 2, savesRemoved: 0, failed: [] });
    for (const p of [p13, p14, p15]) {
      expect(store.getItem(itemIdFor(p.id))).toBeNull();
      expect(fetched.filter((u) => u.includes(hex(1000 + Number.parseInt(p.id, 16))))).toEqual([]);
    }
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.itemId)).toEqual([s11, s12].map((s) => itemIdFor(s.id)));
    expect(store.listSaves(mirror(ALLP.id).id)).toEqual([]);
    expect(r.boards).toEqual([
      expect.objectContaining({ savee: HP.id, saveeCount: 2, storeCount: 2, placementsKept: 0 }),
      expect.objectContaining({ savee: ALLP.id, saveeCount: 0, storeCount: 0, placementsKept: 0 }),
    ]);
  });

  it("second run with the option on leaves earlier imports of private saves in place, and counts match", async () => {
    const o = { pub: [p7, p13, s11, p14, s12], loose: [p17, s16, p7, p13, { ...p14, is_private: false }, s12, s11, p15] };
    const first = await run(o); // option off: the private saves come in
    expect(first.boards[0]).toMatchObject({ saveeCount: 5, storeCount: 5 });
    const before = store.listSaves(mirror(HP.id).id).map((s) => s.id);
    const items = store.listItems().length;

    const second = await run(o, true);
    expect(second).toMatchObject({ itemsAdded: 0, savesAdded: 0, savesRemoved: 0, failed: [] });
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.id)).toEqual(before);
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.itemId)).toContain(LIB_ON_BOARD);
    expect(store.listSaves(mirror(ALLP.id).id).map((s) => s.itemId)).toEqual([itemIdFor(p15.id)]);
    expect(store.listItems()).toHaveLength(items);
    expect(second.boards).toEqual([
      expect.objectContaining({ savee: HP.id, saveeCount: 2, storeCount: 2, placementsKept: 3 }),
      expect.objectContaining({ savee: ALLP.id, saveeCount: 0, storeCount: 0, placementsKept: 1 }),
    ]);

    // A private save that really left the Savee board stays with the option on (the mirror only adds), reported.
    const left = { ...o, pub: [p7, s11, p14, s12] };
    const third = await run(left, true);
    expect(third).toMatchObject({ savesRemoved: 0, placementsKept: 4 });
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.id)).toEqual(before);
    expect(third.boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2, placementsKept: 3 });
    // A following run without the option takes it off; the item stays.
    const fourth = await run(left, false);
    expect(fourth).toMatchObject({ savesRemoved: 1, placementsKept: 0 });
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.itemId)).not.toContain(itemIdFor(p13.id));
    expect(store.getItem(itemIdFor(p13.id))).not.toBeNull();
    expect(fourth.boards[0]).toMatchObject({ saveeCount: 4, storeCount: 4, placementsKept: 0 });
  });

  it("on: a public save that left the Savee board stays placed and is reported; a run without the option removes it", async () => {
    await run({ pub: [s11, s12], loose: [s12, s11, p15] }, false);
    const before = store.listSaves(mirror(HP.id).id).map((s) => s.id);
    const o = { pub: [s12], loose: [s12, s11, p15] };
    const on = await run(o, true);
    expect(on).toMatchObject({ savesRemoved: 0, placementsKept: 2, failed: [] });
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.id)).toEqual(before);
    expect(on.boards).toEqual([
      expect.objectContaining({ savee: HP.id, saveeCount: 1, storeCount: 1, placementsKept: 1 }),
      expect.objectContaining({ savee: ALLP.id, saveeCount: 0, storeCount: 0, placementsKept: 1 }),
    ]);
    const off = await run(o, false);
    expect(off).toMatchObject({ savesRemoved: 1, placementsKept: 0 });
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.itemId)).toEqual([itemIdFor(s12.id)]);
    expect(off.boards[0]).toMatchObject({ saveeCount: 1, storeCount: 1, placementsKept: 0 });
  });

  it("on: an earlier library placement stays when another loose save now matches its library row", async () => {
    const o = { pub: [p7, s11, s12], loose: [s12, s11, p7, s16] };
    await run(o, false); // p7 is the library item LIB_ON_BOARD
    const before = store.listSaves(mirror(HP.id).id);
    expect(before.map((s) => s.itemId)).toContain(LIB_ON_BOARD);
    const moved = { summaries: () => [{ id: LIB_ON_BOARD, sourceUrl: s16.url }] } as unknown as Lib;
    const p = plan(o, true, moved);
    expect(p.inLibrary.get(s16.id)).toBe(LIB_ON_BOARD);
    const second = await applySync(store, p, { fetcher });
    expect(second.savesRemoved).toBe(0);
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.id)).toEqual(before.map((s) => s.id));
    expect(second.boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2, placementsKept: 1 });
  });

  it("on: a kept placement does not hide an eligible save whose media failed (0/1)", async () => {
    const s18 = save(18, "image");
    await run({ pub: [p13], loose: [p13, p15] }, false);
    const r = await applySync(store, plan({ pub: [s18, p13], loose: [s18, p13, p15] }, true), { fetcher: async () => null });
    expect(r.failed.map((f) => f.saveId)).toEqual([s18.id]);
    expect(r.boards[0]).toMatchObject({ saveeCount: 1, storeCount: 0, placementsKept: 1 });
  });

  it("on: a mirror whose board turned private keeps its placements and reports them; a run without the option retires it", async () => {
    await run({}, false);
    const o = { allpPrivate: true };
    const on = await run(o, true);
    expect(on).toMatchObject({ savesRemoved: 0 });
    expect(store.listSaves(mirror(ALLP.id).id).map((s) => s.itemId)).toEqual([itemIdFor(p15.id)]);
    expect(on.retired).toEqual([expect.objectContaining({ savee: ALLP.id, savesRemoved: 0, placementsKept: 1 })]);
    expect(on.placementsKept).toBe(on.boards.reduce((n, b) => n + b.placementsKept, 0) + 1);
    const off = await run(o, false);
    expect(off.retired).toEqual([expect.objectContaining({ savee: ALLP.id, savesRemoved: 1, placementsKept: 0 })]);
    expect(store.listSaves(mirror(ALLP.id).id)).toEqual([]);
  });

  // A save public on every record the parser keeps, private on a result page the parser discards.
  const s7 = save(7, "image"); // its Savee page is the library item LIB_ON_BOARD
  const discarded: [string, (saves: unknown[]) => Call][] = [
    ["a result page on an unlinked cursor", (saves) => ({ name: "list_saves", input: { limit: 100, cursor: "orphan" }, result: { saves, next_cursor: null } })],
    ["a page of a board that is not in the board list", (saves) => ({ name: "list_board_saves", input: { board_id: hex(599), limit: 100 }, result: { saves, next_cursor: null } })],
  ];
  it.each(discarded)("on: a save marked private only on %s comes in as no item, no board save and no pointer", async (_, page) => {
    const o: Opts = { pub: [s7, s11, s12], loose: [s12, s11, s7], extra: [page([{ ...s7, is_private: true }, { ...s11, is_private: true }])] };
    const p = plan(o, true);
    expect(ids(p.heldBackPrivate)).toEqual(ids([s7, s11, p15]));
    expect(p.inLibrary.has(s7.id)).toBe(false);
    const r = await applySync(store, p, { fetcher });
    expect(r).toMatchObject({ itemsAdded: 1, alreadyInLibrary: 0, failed: [] });
    expect(store.getItem(itemIdFor(s11.id))).toBeNull();
    expect(fetched.filter((u) => u.includes(hex(1011)) || u.includes(hex(1007)))).toEqual([]);
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.itemId)).toEqual([itemIdFor(s12.id)]);
    expect(r.boards[0]).toMatchObject({ saveeCount: 1, storeCount: 1 });
    // Off: the parser's discarded pages change nothing.
    expect(ids(plan(o, false).saves)).toEqual(ids([s7, s11, s12, p15]));
  });

  it("on: an earlier new item of a private save that now matches a library row keeps its placement (placementsKept)", async () => {
    const o = { pub: [p7, s11, s12], loose: [s12, s11, p7] };
    await run(o, false, noMatch); // p7 is no library row yet: imported as its own item
    const before = store.listSaves(mirror(HP.id).id).map((s) => s.id);
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.itemId)).toContain(itemIdFor(p7.id));
    const second = await run(o, true); // now p7's page is LIB_ON_BOARD
    expect(second.savesRemoved).toBe(0);
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.id)).toEqual(before);
    expect(store.getItem(itemIdFor(p7.id))).not.toBeNull();
    expect(second.boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2, placementsKept: 1 });
  });

  it("on: an earlier library pointer of a private save that no longer matches keeps its placement (placementsKept)", async () => {
    const o = { pub: [p7, s11, s12], loose: [s12, s11, p7] };
    await run(o, false); // p7 is the library item LIB_ON_BOARD
    const before = store.listSaves(mirror(HP.id).id).map((s) => s.id);
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.itemId)).toContain(LIB_ON_BOARD);
    const second = await run(o, true, noMatch); // the library row no longer matches p7
    expect(second.savesRemoved).toBe(0);
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.id)).toEqual(before);
    expect(store.listSaves(mirror(HP.id).id).map((s) => s.itemId)).toContain(LIB_ON_BOARD);
    expect(readFileSync(join(home, "library.json"), "utf8")).toBe(libraryJson); // the library item is untouched
    expect(second.boards[0]).toMatchObject({ saveeCount: 2, storeCount: 2, placementsKept: 1 });
  });

  it("a write run reports only boards that are really empty after the write; the dry run names boards with no eligible saves", async () => {
    const { spawnSync } = await import("node:child_process");
    const { mkdtempSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const root = resolve(process.cwd(), "../..");
    const testRoot = join(root, ".tmp/data-slice2");
    mkdirSync(testRoot, { recursive: true });
    const temp = mkdtempSync(join(testRoot, "savee-hold-cli-"));
    // Only library saves, so no run fetches any media: p7 (private, = LIB_ON_BOARD) is the board's one save.
    const transcript = join(temp, "export.jsonl");
    const only = { ...ALLP, saves_count: 1 };
    writeFileSync(transcript, stream([
      { name: "list_boards", input: {}, result: { boards: [only] } },
      { name: "list_board_saves", input: { board_id: ALLP.id, limit: 100 }, result: { saves: [p7], next_cursor: null } },
      { name: "list_saves", input: { limit: 100 }, result: { saves: [p7], next_cursor: null } },
    ]));
    const env: NodeJS.ProcessEnv = { ...process.env, STASH_AUTH_MODE: "open", STASH_DATA_HOME: home, STASH_DB: join(temp, "stash.db"), STASH_CANVAS_DB: join(temp, "canvas.db"), STASH_STORE_MEDIA: join(temp, "store") };
    delete env.STASH_PUBLIC_ORIGIN;
    const cli = (flags: string[]) =>
      spawnSync(join(root, "apps/sync/node_modules/.bin/tsx"), [join(root, "packages/data/src/savee-sync-cli.ts"), "--stream", transcript, "--boards", ALLP.id, ...flags], { encoding: "utf8", env });
    try {
      const first = cli([]); // option off: the private save is placed
      expect(first.status, first.stderr).toBe(0);
      expect(JSON.parse(first.stdout)).toMatchObject({ itemsAdded: 0, savesAdded: 1, failed: [] });
      const second = cli(["--hold-private-saves"]);
      expect(second.status, second.stderr).toBe(0);
      const out = JSON.parse(second.stdout);
      expect(out.boards).toEqual([expect.objectContaining({ savee: ALLP.id, placementsKept: 1, saveeCount: 0, storeCount: 0 })]);
      expect(out).toMatchObject({ itemsAdded: 0, savesRemoved: 0, emptyBoards: [] });
      const dry = cli(["--hold-private-saves", "--dry-run"]);
      expect(dry.status, dry.stderr).toBe(0);
      const dryJson = JSON.parse(dry.stdout);
      expect(dryJson).toMatchObject({ boardsWithNoEligibleSaves: [ALLP.id] });
      expect(dryJson).not.toHaveProperty("emptyBoards");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 60_000);

  it("the dry run prints heldBackPrivate and the empty board with the flag, and the old summary without it", async () => {
    const { spawnSync } = await import("node:child_process");
    const { resolve } = await import("node:path");
    const root = resolve(process.cwd(), "../..");
    const transcript = join(dir, "hold-private-export.jsonl");
    writeFileSync(transcript, stream(calls()));
    const cli = (flags: string[]) =>
      spawnSync(join(root, "apps/sync/node_modules/.bin/tsx"), [join(root, "packages/data/src/savee-sync-cli.ts"), "--stream", transcript, "--boards", `${HP.id},${ALLP.id}`, "--dry-run", ...flags], {
        encoding: "utf8",
        env: { ...process.env, STASH_DATA_HOME: home },
      });
    const on = cli(["--hold-private-saves"]);
    expect(on.status, on.stderr).toBe(0);
    const onJson = JSON.parse(on.stdout);
    expect(onJson).toMatchObject({ dryRun: true, savesToSync: 3, heldBack: 0, heldBackPrivate: 3, boardsWithNoEligibleSaves: [ALLP.id] });
    expect(onJson.boards).toEqual([
      expect.objectContaining({ id: HP.id, saves: 2, heldBackPrivate: 2 }),
      expect.objectContaining({ id: ALLP.id, saves: 0, heldBackPrivate: 1 }),
    ]);
    const off = cli([]);
    expect(off.status, off.stderr).toBe(0);
    const offJson = JSON.parse(off.stdout);
    expect(offJson).toMatchObject({ dryRun: true, savesToSync: 6, heldBack: 0 });
    expect(offJson).not.toHaveProperty("heldBackPrivate");
    expect(offJson).not.toHaveProperty("boardsWithNoEligibleSaves");
    expect(Object.keys(offJson.boards[0]).sort()).toEqual(["collapsed", "id", "name", "saves"]);
  }, 30_000);

  it("run.sh passes --hold-private-saves to both importer calls only when SAVEE_SYNC_HOLD_PRIVATE=1", async () => {
    const { spawnSync } = await import("node:child_process");
    const { copyFileSync, mkdtempSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const root = resolve(process.cwd(), "../..");
    const testRoot = join(root, ".tmp/data-slice2");
    mkdirSync(testRoot, { recursive: true });
    const temp = mkdtempSync(join(testRoot, "savee-hold-"));
    const fakeTools = join(temp, "tools/savee-sync"), bin = join(temp, "bin"), tsxDir = join(temp, "apps/sync/node_modules/.bin");
    mkdirSync(fakeTools, { recursive: true });
    mkdirSync(bin);
    mkdirSync(tsxDir, { recursive: true });
    const script = join(fakeTools, "run.sh");
    copyFileSync(join(root, "tools/savee-sync/run.sh"), script);
    writeFileSync(join(fakeTools, "export-prompt.txt"), "synthetic export prompt");
    // Stubs: no real agent, no real importer. The fake tsx records its arguments, one line per call.
    writeFileSync(join(bin, "claude"), "#!/bin/sh\necho '{}'\n", { mode: 0o700 });
    const argsLog = join(temp, "tsx-args.log");
    writeFileSync(join(tsxDir, "tsx"), `#!/bin/sh\necho "$*" >> '${argsLog}'\necho '{}'\n`, { mode: 0o700 });
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, SAVEE_SYNC_BOARDS: "fixture", SAVEE_SYNC_LOCKED: "1", STASH_AUTH_MODE: "open", STASH_DB: join(temp, "stash.db"), PATH: `${bin}:${process.env.PATH}` };
      // The calling shell may set it; each case below sets it or leaves it unset on purpose.
      delete env.SAVEE_SYNC_HOLD_PRIVATE;
      const runIt = (extra: Record<string, string>) => {
        rmSync(argsLog, { force: true });
        const r = spawnSync("/bin/sh", [script], { env: { ...env, ...extra }, encoding: "utf8" });
        expect(r.status, r.stderr).toBe(0);
        return readFileSync(argsLog, "utf8").trim().split("\n");
      };
      const on = runIt({ SAVEE_SYNC_HOLD_PRIVATE: "1" });
      expect(on).toHaveLength(2);
      for (const line of on) expect(line).toMatch(/--boards fixture --hold-private-saves/);
      expect(on[0]).toMatch(/--dry-run/);
      for (const v of [{}, { SAVEE_SYNC_HOLD_PRIVATE: "0" }, { SAVEE_SYNC_HOLD_PRIVATE: "" }] as Record<string, string>[]) {
        const off = runIt(v);
        expect(off).toHaveLength(2);
        for (const line of off) expect(line).not.toMatch(/hold-private/);
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 30_000);
});
