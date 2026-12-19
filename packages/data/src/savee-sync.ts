import { z } from "zod";
import { CreateItemInputSchema, UPLOAD_MAX_BYTES, type Board, type Rights, type StashItem } from "@stash/schema";
import { getLibrary, type Library } from "./library";
import type { Store } from "./store";
import { deleteUploads, saveUpload, sniffUpload } from "./uploads";
import { buildUserItem } from "./user-items";
import { sha256 } from "./util";

const SAVEE_SOURCE = "savee", CDN = "https://dm.savee-cdn.com", ID24 = z.string().regex(/^[0-9a-f]{24}$/);
const SaveeSaveSchema = z.object({ id: ID24, name: z.string(), url: z.string(), is_private: z.boolean(), media: z.object({ thumbnail: z.string(), width: z.number().nullable().optional(), height: z.number().nullable().optional(), type: z.enum(["image", "video"]) }) });
const SaveeBoardSchema = z.object({ id: ID24, name: z.string(), url: z.string(), is_private: z.boolean(), saves_count: z.number().int().nonnegative() });
const PageSchema = z.object({ saves: z.array(SaveeSaveSchema), next_cursor: z.string().nullable() });
const BoardsSchema = z.object({ boards: z.array(SaveeBoardSchema), next_cursor: z.string().nullable().optional() });
type SaveeSave = z.infer<typeof SaveeSaveSchema>;
type SaveeBoard = z.infer<typeof SaveeBoardSchema>;
interface SaveeExport { boards: SaveeBoard[]; boardSaves: Map<string, SaveeSave[]>; saves: SaveeSave[]; privateIds?: ReadonlySet<string> }

const READ_TOOLS = new Set(["list_boards", "list_board_saves", "list_saves", "get_usage"].map((t) => `mcp__savee__${t}`));
export class SaveeExportError extends Error {}

function parseAs<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
  const r = schema.safeParse(json);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  throw new SaveeExportError(`${what} has an unexpected shape (${issue?.path.join(".") || "root"}: ${issue?.message})`);
}
const textOf = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (x && typeof x === "object" && "text" in x ? String((x as { text: unknown }).text) : "")).join("") : "";

function walkChain(label: string, pages: Map<string, z.infer<typeof PageSchema>>): SaveeSave[] {
  const out: SaveeSave[] = [], seen = new Map<string, SaveeSave>();
  for (let key = "", hops = 0; ; hops++) {
    const page = pages.get(key);
    if (!page) throw new SaveeExportError(`${label}: page ${key ? `at cursor ${key}` : "1"} is missing from the export`);
    for (const s of page.saves) {
      const first = seen.get(s.id);
      if (!first) (seen.set(s.id, s), out.push(s));
      else if (saveePageKey(first.url) !== saveePageKey(s.url) || first.is_private !== s.is_private)
        throw new SaveeExportError(`${label}: save ${s.id} appears twice with different details`);
    }
    if (page.next_cursor === null) return out;
    if (hops > 1000) throw new SaveeExportError(`${label}: cursor chain does not end`);
    key = page.next_cursor;
  }
}

export function parseExportStream(jsonl: string): SaveeExport {
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>(), results = new Map<string, { text: string; isError: boolean }>();
  let finished: string | null = null, savee: string | null = null, inits = 0, resultCount = 0, lastType: string | undefined;
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let e: { type?: string; subtype?: string; is_error?: boolean; message?: { content?: unknown }; mcp_servers?: { name: string; status: string }[] };
    try { e = JSON.parse(line); } catch { throw new SaveeExportError("the export stream has a line that is not JSON"); }
    if (!e || typeof e !== "object") throw new SaveeExportError("the export stream has a line that is not an event");
    lastType = e.type;
    if (e.type === "system" && e.subtype === "init") (inits++, (savee = e.mcp_servers?.find((s) => s.name === "savee")?.status ?? "absent"));
    if (e.type === "result") (resultCount++, (finished = e.is_error ? "an error" : (e.subtype ?? "unknown")));
    for (const c of Array.isArray(e.message?.content) ? (e.message.content as unknown[]) : []) {
      if (!c || typeof c !== "object") continue;
      const b = c as Record<string, unknown>;
      if (e.type === "assistant" && b.type === "tool_use") {
        if (calls.has(String(b.id))) throw new SaveeExportError(`tool call ${String(b.id)} appears twice`);
        calls.set(String(b.id), { name: String(b.name), input: (b.input && typeof b.input === "object" ? b.input : {}) as Record<string, unknown> });
      }
      if (e.type === "user" && b.type === "tool_result") {
        if (results.has(String(b.tool_use_id))) throw new SaveeExportError(`tool result ${String(b.tool_use_id)} appears twice`);
        results.set(String(b.tool_use_id), { text: textOf(b.content), isError: b.is_error === true });
      }
    }
  }
  if (inits !== 1 || resultCount !== 1 || lastType !== "result") throw new SaveeExportError("the export stream is not exactly one run (one init, one result at the end)");
  if (savee !== "connected") throw new SaveeExportError(`the savee MCP server was ${savee ?? "not reported"}, not connected`);
  if (finished !== "success") throw new SaveeExportError(`the export run ended with ${finished ?? "no result"}`);
  const stray = [...calls.values()].map((c) => c.name).filter((n) => !READ_TOOLS.has(n));
  if (stray.length) throw new SaveeExportError(`the export run called tools outside the read set: ${[...new Set(stray)].join(", ")}`);

  let boards: SaveeBoard[] | null = null;
  const allPages = new Map<string, z.infer<typeof PageSchema>>(), boardPages = new Map<string, Map<string, z.infer<typeof PageSchema>>>(), privateIds = new Set<string>();
  for (const [id, call] of calls) {
    const tool = call.name.replace(/^mcp__savee__/, "");
    if (!["list_boards", "list_saves", "list_board_saves"].includes(tool)) continue;
    const res = results.get(id);
    if (!res || res.isError) throw new SaveeExportError(`${tool} call ${id} has ${res ? "an error" : "no result"}`);
    let json: unknown;
    try { json = JSON.parse(res.text); } catch { throw new SaveeExportError(`${tool} result is not JSON (cut off?)`); }
    if (tool === "list_boards") {
      if (boards) throw new SaveeExportError("list_boards was called more than once");
      const list = parseAs(BoardsSchema, json, "list_boards");
      if (list.next_cursor != null) throw new SaveeExportError("list_boards has more than one page");
      if (new Set(list.boards.map((b) => b.id)).size !== list.boards.length) throw new SaveeExportError("list_boards repeats a board id");
      boards = list.boards;
      continue;
    }
    const page = parseAs(PageSchema, json, `${tool} result`), raw = call.input.cursor;
    for (const s of page.saves) if (s.is_private) privateIds.add(s.id);
    if (raw != null && typeof raw !== "string") throw new SaveeExportError(`${tool} call ${id} has a cursor that is not a string`);
    const cursor = raw ?? "", boardId = String(call.input.board_id ?? "");
    const pages = tool === "list_saves" ? allPages : (boardPages.get(boardId) ?? new Map<string, z.infer<typeof PageSchema>>());
    if (tool === "list_board_saves") boardPages.set(boardId, pages);
    const prev = pages.get(cursor);
    if (prev && JSON.stringify(prev) !== JSON.stringify(page)) throw new SaveeExportError(`${tool}: two different pages at cursor ${cursor || "1"}`);
    pages.set(cursor, page);
  }
  if (!boards) throw new SaveeExportError("list_boards is missing from the export");
  const saves = walkChain("list_saves", allPages), boardSaves = new Map<string, SaveeSave[]>();
  for (const b of boards) {
    const got = walkChain(`board ${b.name}`, boardPages.get(b.id) ?? new Map());
    if (got.length !== b.saves_count) throw new SaveeExportError(`board ${b.name}: ${got.length} saves read, Savee counts ${b.saves_count}`);
    boardSaves.set(b.id, got);
  }
  return { boards, boardSaves, saves, privateIds };
}

interface SyncPlan {
  boards: { board: SaveeBoard; saves: SaveeSave[]; collapsed: number; heldPrivate: SaveeSave[] }[];
  skippedBoards: { id: string; reason: string }[]; saves: SaveeSave[]; heldBack: SaveeSave[];
  heldBackPrivate: SaveeSave[]; inLibrary: Map<string, string>; holdPrivateSaves: boolean;
}

export function saveePageKey(url: string | null | undefined): string | null {
  if (!url) return null;
  let u: URL;
  try { u = new URL(url.trim()); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const m = host === "savee.com" ? u.pathname.match(/^\/i\/([^/]+)(?:\/[^/]+)?\/*$/) : null;
  return m ? `${host}/i/${m[1]}` : null;
}

export function planSync(exp: SaveeExport, allow: readonly string[], library: Pick<Library, "summaries"> = getLibrary(), opts: { holdPrivateSaves?: boolean } = {}): SyncPlan {
  const byId = new Map(exp.boards.map((b) => [b.id, b])), ids = [...new Set(allow)];
  if (!ids.length) throw new SaveeExportError("the board allowlist is empty");
  if (!ids.some((id) => byId.has(id))) throw new SaveeExportError("none of the allowlisted boards is in this export (wrong Savee account?)");
  const boards: { board: SaveeBoard; saves: SaveeSave[] }[] = [], skippedBoards: SyncPlan["skippedBoards"] = [];
  for (const id of ids) {
    const b = byId.get(id);
    if (!b) skippedBoards.push({ id, reason: "not on Savee any more" });
    else if (b.is_private) skippedBoards.push({ id, reason: `${b.name} is private on Savee now` });
    else boards.push({ board: b, saves: exp.boardSaves.get(id) ?? [] });
  }
  const allRecords = [...exp.saves, ...exp.boards.flatMap((b) => exp.boardSaves.get(b.id) ?? [])], pageOf = new Map<string, string | null>();
  for (const s of allRecords) {
    const page = saveePageKey(s.url);
    if (pageOf.has(s.id) && pageOf.get(s.id) !== page) throw new SaveeExportError(`save ${s.id} has two different pages in this export`);
    pageOf.set(s.id, page);
  }
  const privateIds = new Set<string>(opts.holdPrivateSaves ? [...(exp.privateIds ?? []), ...allRecords.filter((s) => s.is_private).map((s) => s.id)] : []);
  const onSynced = new Set(boards.flatMap((b) => b.saves.map((s) => s.id)));
  const onPrivate = new Set(exp.boards.filter((b) => b.is_private).flatMap((b) => (exp.boardSaves.get(b.id) ?? []).map((s) => s.id)));
  const heldBack: SaveeSave[] = [], pick = new Map<string, SaveeSave>();
  for (const b of boards) for (const s of b.saves) pick.set(s.id, s);
  for (const s of exp.saves) {
    if (s.is_private || pick.has(s.id)) continue;
    if (onPrivate.has(s.id) && !onSynced.has(s.id)) heldBack.push(s); else pick.set(s.id, s);
  }
  const heldBackPrivate: SaveeSave[] = [];
  for (const [id, s] of pick) if (privateIds.has(id)) (pick.delete(id), heldBackPrivate.push(s));
  const order = new Map(exp.saves.map((s, i) => [s.id, i]));
  const saves = [...pick.values()].sort((a, b) => (order.get(b.id) ?? -1) - (order.get(a.id) ?? -1));
  const index = new Map<string, string>(), inLibrary = new Map<string, string>();
  for (const s of library.summaries()) { const k = saveePageKey(s.sourceUrl); if (k && !index.has(k)) index.set(k, s.id); }
  for (const s of saves) { const id = index.get(saveePageKey(s.url) ?? ""); if (id) inLibrary.set(s.id, id); }
  const withCollapse = boards.map((all) => {
    const kept = all.saves.filter((s) => !privateIds.has(s.id)), heldPrivate = all.saves.filter((s) => privateIds.has(s.id));
    const libIds = new Set(kept.flatMap((s) => inLibrary.get(s.id) ?? [])), otherIds = new Set(kept.filter((s) => !inLibrary.has(s.id)).map((s) => s.id));
    return { ...all, saves: kept, collapsed: kept.length - libIds.size - otherIds.size, heldPrivate };
  });
  return { boards: withCollapse, skippedBoards, saves, heldBack, heldBackPrivate, inLibrary, holdPrivateSaves: opts.holdPrivateSaves === true };
}

export function libraryCounts(plan: SyncPlan): { alreadyInLibrary: number; alreadyInLibraryOnBoard: number } {
  const onBoard = new Set(plan.boards.flatMap((b) => b.saves.map((s) => s.id)));
  return { alreadyInLibrary: plan.inLibrary.size, alreadyInLibraryOnBoard: [...plan.inLibrary.keys()].filter((id) => onBoard.has(id)).length };
}

export const placementId = (boardId: string, itemId: string): string => `s_${sha256(`savee-placement:${boardId}:${itemId}`).slice(0, 32)}`;
export const itemIdFor = (saveId: string): string => `u_${sha256(`savee:${saveId}`).slice(0, 32)}`;
export const saveeBoardIdOf = (board: Board): string | null => board.description?.match(/\(savee board ([0-9a-f]{24})\)/)?.[1] ?? null;

type Fetcher = (url: string) => Promise<Uint8Array | null>;
const cdnFetch: Fetcher = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000), redirect: "error" });
  if ([403, 404, 410].includes(res.status)) return (await res.body?.cancel(), null);
  if (!res.ok) throw (await res.body?.cancel(), new Error(`CDN answered ${res.status} for ${url}`));
  if (Number(res.headers.get("content-length") ?? 0) > UPLOAD_MAX_BYTES || !res.body) return (await res.body?.cancel(), null);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of res.body) { size += c.length; if (size > UPLOAD_MAX_BYTES) return (await res.body.cancel().catch(() => {}), null); chunks.push(c); }
  return size > 0 ? Buffer.concat(chunks, size) : null;
};
interface Fetched { kind: "image" | "video"; media: string; poster: string | null; variant: string }
async function firstOf(urls: string[], want: "image" | "video", fetcher: Fetcher): Promise<{ bytes: Uint8Array; url: string } | null> {
  for (const url of urls) { const bytes = await fetcher(url); if (bytes && sniffUpload(bytes)?.kind === want) return { bytes, url }; }
  return null;
}

export async function fetchMedia(save: SaveeSave, fetcher: Fetcher, store: Store): Promise<Fetched | null> {
  const m = save.media.thumbnail.match(/^https:\/\/dm\.savee-cdn\.com\/asset-(image|video)\/w\d+\/([0-9a-f]{24})\.avif$/);
  if (!m) return null;
  const stills = (k: string) => [`${CDN}/asset-${k}/original/${m[2]}.avif`, `${CDN}/asset-${k}/original/${m[2]}.jpg`, `${CDN}/asset-${k}/w420/${m[2]}.jpg`];
  if (m[1] === "video") {
    const poster = await firstOf(stills("video"), "image", fetcher), video = await firstOf([`${CDN}/asset-video/original/${m[2]}.mp4`], "video", fetcher);
    if (video) return { kind: "video", media: saveUpload(video.bytes, store).path, poster: poster ? saveUpload(poster.bytes, store).path : null, variant: `video original mp4, poster ${poster?.url ?? "none"}` };
    return poster ? { kind: "image", media: saveUpload(poster.bytes, store).path, poster: null, variant: `video unavailable, poster ${poster.url}` } : null;
  }
  const still = await firstOf(stills("image"), "image", fetcher);
  return still ? { kind: "image", media: saveUpload(still.bytes, store).path, poster: null, variant: still.url } : null;
}

function saveeItem(save: SaveeSave, got: Fetched, now: string): StashItem {
  const dim = (n: number | null | undefined) => (typeof n === "number" && n > 0 && n <= 100_000 ? n : null);
  const size = { width: dim(save.media.width), height: dim(save.media.height) }, media = { root: "store" as const, path: got.media };
  const payload = got.kind === "video" ? { media, poster: got.poster ? { root: "store" as const, path: got.poster } : null, ...size } : { media, ...size };
  const rights: Rights = { use: "educational", educationalUse: true, commercialUse: false, redistribution: false, attribution: "Saved on Savee by the account owner. Credit the original maker named at the source.", note: "Mirrored from the user's Savee account.", basis: "savee save, rights not reviewed", setAt: now.slice(0, 10) };
  return buildUserItem(CreateItemInputSchema.parse({ kind: got.kind, title: save.name.trim().slice(0, 200) || "Untitled save", payload }), {
    id: itemIdFor(save.id), now, origin: { source: SAVEE_SOURCE, sourceUrl: save.url, sourceMeta: { saveeId: save.id, saveeType: save.media.type, mediaVariant: got.variant }, rights },
  });
}

interface SyncReport {
  itemsAdded: number; alreadyInLibrary: number; alreadyInLibraryOnBoard: number; itemsKept: number; boardsCreated: number; savesAdded: number; savesRemoved: number; placementsKept: number;
  failed: { saveId: string; url: string; reason: string }[];
  boards: { savee: string; title: string; boardId: string; saveeCount: number; storeCount: number; collapsed: number; personHeld: number; placementsKept: number }[];
  retired: { savee: string; title: string; boardId: string; reason: string; savesRemoved: number; placementsKept: number }[];
}
const mirrorOf = (store: Store, id: string): Board | undefined => store.listBoards().find((b) => saveeBoardIdOf(b) === id);

export async function applySync(store: Store, plan: SyncPlan, opts: { fetcher?: Fetcher; now?: () => Date; log?: (s: string) => void } = {}): Promise<SyncReport> {
  const fetcher = opts.fetcher ?? cdnFetch, log = opts.log ?? (() => {}), hold = plan.holdPrivateSaves;
  const report: SyncReport = { itemsAdded: 0, ...libraryCounts(plan), itemsKept: 0, boardsCreated: 0, savesAdded: 0, savesRemoved: 0, placementsKept: 0, failed: [], boards: [], retired: [] };
  let lastStamp = 0;
  const stamp = () => new Date((lastStamp = Math.max((opts.now?.() ?? new Date()).getTime(), lastStamp + 1))).toISOString();
  const byActor = store.prepare("SELECT 1 FROM saves WHERE workspace_id=:workspace AND id=? AND created_by=:actor");
  const isOwn = (s: { id: string; boardId: string; itemId: string }) => (s.id === placementId(s.boardId, s.itemId) || store.getItem(s.itemId)?.provenance.source === SAVEE_SOURCE) && !!byActor.get(s.id);
  const targetOf = (s: SaveeSave) => plan.inLibrary.get(s.id) ?? (store.getItem(itemIdFor(s.id)) ? itemIdFor(s.id) : null);
  for (const save of plan.saves) {
    if (plan.inLibrary.has(save.id)) continue;
    if (store.getItem(itemIdFor(save.id))) { report.itemsKept++; continue; }
    let got: Fetched | null = null;
    try {
      if (!(got = await fetchMedia(save, fetcher, store))) throw new Error("no usable media on the CDN");
      store.putItem(saveeItem(save, got, stamp()));
      report.itemsAdded++;
    } catch (e) {
      // Cleanup must not hide the failure: a delete that cannot run keeps the files for the sweep.
      if (got) try { deleteUploads(got.poster ? [got.media, got.poster] : [got.media], store); } catch (cleanup) { log(`kept the files of ${save.url}: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`); }
      const reason = e instanceof Error ? e.message : String(e);
      report.failed.push({ saveId: save.id, url: save.url, reason }); log(`${save.url}: ${reason}`);
    }
  }
  for (const { board: sb, saves, collapsed, heldPrivate } of plan.boards) {
    report.boards.push(store.transaction(() => {
      let board = mirrorOf(store, sb.id);
      if (!board) { board = store.createBoard({ title: sb.name, description: `Synced from Savee, one way: ${sb.url} (savee board ${sb.id})`, isPrivate: false }); report.boardsCreated++; }
      else if (board.title !== sb.name) board = store.updateBoard(board.id, { title: sb.name })!;
      const boardId = board.id, want = [...new Set(saves.map(targetOf).filter((id): id is string => id !== null))], wantSet = new Set(want);
      const whole = () => store.listSaves(boardId).filter((s) => s.part === null);
      const stale = whole().filter((s) => !wantSet.has(s.itemId) && isOwn(s));
      if (hold) { if (stale.length) log(`kept ${stale.length} placements on ${sb.name} (hold private saves: the mirror only adds)`); }
      else report.savesRemoved += store.removeSaves(stale.map((s) => s.id));
      const keptIds = new Set(hold ? stale.map((s) => s.id) : []), have = new Set(whole().map((s) => s.itemId)), missing = want.filter((id) => !have.has(id));
      if (missing.length) {
        const wasEmpty = store.listSaves(boardId).length === 0, added = store.addSaves(boardId, missing, null, (itemId) => placementId(boardId, itemId));
        report.savesAdded += added.length;
        if (!wasEmpty) {
          const byItem = new Map(added.map((s) => [s.itemId, s.id]));
          for (const id of [...missing].reverse()) { const first = store.listSaves(boardId)[0]!, sid = byItem.get(id)!; if (first.id !== sid) store.moveSave(sid, null, first.id); }
        }
      }
      const counted = whole().filter((s) => wantSet.has(s.itemId) || (isOwn(s) && !keptIds.has(s.id)));
      report.placementsKept += keptIds.size;
      return { savee: sb.id, title: sb.name, boardId, saveeCount: sb.saves_count - heldPrivate.length - collapsed, storeCount: counted.length, collapsed, personHeld: counted.filter((s) => !isOwn(s)).length, placementsKept: keptIds.size };
    }));
  }
  for (const skip of plan.skippedBoards) {
    store.transaction(() => {
      const board = mirrorOf(store, skip.id);
      const off = board ? store.listSaves(board.id).filter((s) => s.part === null && isOwn(s)) : [];
      if (!board || !off.length) return;
      const n = hold ? 0 : store.removeSaves(off.map((s) => s.id)), kept = hold ? off.length : 0;
      if (!hold && !n) return;
      report.savesRemoved += n; report.placementsKept += kept;
      report.retired.push({ savee: skip.id, title: board.title, boardId: board.id, reason: skip.reason, savesRemoved: n, placementsKept: kept });
      log(hold ? `kept ${kept} Savee saves on ${board.title} (hold private saves: the mirror only adds): ${skip.reason}` : `took ${n} Savee saves off ${board.title}: ${skip.reason}`);
    });
  }
  return report;
}
