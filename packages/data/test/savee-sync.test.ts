import { fixtureStore } from "./fixture-store";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";

const dir = mkdtempSync(join(tmpdir(), "stash-savee-sync-"));
process.env.STASH_STORE_MEDIA = join(dir, "store");
const { Store, buildUserItem } = await import("../src/index");
const { SaveeExportError, applySync, itemIdFor, parseExportStream, planSync, saveeBoardIdOf } = await import("../src/savee-sync");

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
