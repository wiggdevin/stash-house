/**
 * One-way Savee -> store sync (2026-12-07). Savee is read only: nothing here calls Savee or writes to it.
 *
 * The export is the stream-json transcript of a headless `claude -p` run that called only the savee read tools
 * (`tools/savee-sync/run.sh`). Tool results are read verbatim from that stream, so no model ever retypes data.
 * The import goes through the store's own write path (saveUpload, buildUserItem, putItem, createBoard, addSaves,
 * removeSaves). Items are keyed on the Savee save id, boards on the Savee board id, so a second run adds nothing.
 * A save whose Savee page is already a captured library row (same `sourceUrl`) is that library item: no new item,
 * no media fetch, and a synced board gets the library item (user-notes S1, 2026-12-13). The sync puts a library item
 * on a mirror with a placement id (`placementId`) and takes off only saves with that id, so a save a person made
 * stays, and a placement goes when its save left Savee, whatever the current export holds (review H, 2026-12-14).
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { CreateItemInputSchema, UPLOAD_MAX_BYTES, type Board, type Rights, type StashItem } from "@stash/schema";
import { getLibrary, type Library } from "./library";
import type { Store } from "./store";
import { deleteUploads, saveUpload, sniffUpload } from "./uploads";
import { buildUserItem } from "./user-items";

export const SAVEE_SOURCE = "savee";
const CDN = "https://dm.savee-cdn.com";

// ---------------------------------------------------------------------------
// Export: parse and check the claude stream
// ---------------------------------------------------------------------------

const SaveeSaveSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{24}$/),
  name: z.string(),
  url: z.string(),
  is_private: z.boolean(),
  media: z.object({
    thumbnail: z.string(),
    width: z.number().nullable().optional(),
    height: z.number().nullable().optional(),
    type: z.enum(["image", "video"]),
  }),
});
export type SaveeSave = z.infer<typeof SaveeSaveSchema>;

const SaveeBoardSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{24}$/),
  name: z.string(),
  url: z.string(),
  is_private: z.boolean(),
  saves_count: z.number().int().nonnegative(),
});
export type SaveeBoard = z.infer<typeof SaveeBoardSchema>;

const PageSchema = z.object({ saves: z.array(SaveeSaveSchema), next_cursor: z.string().nullable() });
const BoardsSchema = z.object({ boards: z.array(SaveeBoardSchema), next_cursor: z.string().nullable().optional() });

export interface SaveeExport {
  boards: SaveeBoard[];
  /** Every board's saves in Savee order (newest first). Every board is complete. */
  boardSaves: Map<string, SaveeSave[]>;
  /** All of the user's saves in Savee order (newest first), complete. */
  saves: SaveeSave[];
  /**
   * Ids of saves marked private on any validated result page of the export, also a page no cursor chain reaches or a
   * page of a board that is not in the board list. Only `holdPrivateSaves` reads it.
   */
  privateIds?: ReadonlySet<string>;
}

/** The only tools the export run may call. Anything else in the stream means the run was not read-only. */
const READ_TOOLS = new Set(["list_boards", "list_board_saves", "list_saves", "get_usage"].map((t) => `mcp__savee__${t}`));

/** The export is missing a page, a board or a result: nothing may be written from it. */
export class SaveeExportError extends Error {}

function parseAs<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
  const r = schema.safeParse(json);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  throw new SaveeExportError(`${what} has an unexpected shape (${issue?.path.join(".") || "root"}: ${issue?.message})`);
}

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : "")).join("")
      : "";

/**
 * Follow a cursor chain from the first page (no cursor) to `next_cursor: null`. Pages may arrive in any order and
 * repeats are harmless; a missing link means the model stopped early, which is an error.
 */
function walkChain(label: string, pages: Map<string, z.infer<typeof PageSchema>>): SaveeSave[] {
  const out: SaveeSave[] = [];
  const seen = new Map<string, SaveeSave>();
  let key = "";
  for (let hops = 0; ; hops++) {
    const page = pages.get(key);
    if (!page) throw new SaveeExportError(`${label}: page ${key ? `at cursor ${key}` : "1"} is missing from the export`);
    for (const s of page.saves) {
      const first = seen.get(s.id);
      if (!first) (seen.set(s.id, s), out.push(s));
      // A repeat must be the same save: another page or another privacy flag would let the first record read decide
      // which library item the save is, or whether a private save comes in.
      else if (saveePageKey(first.url) !== saveePageKey(s.url) || first.is_private !== s.is_private)
        throw new SaveeExportError(`${label}: save ${s.id} appears twice with different details`);
    }
    if (page.next_cursor === null) return out;
    if (hops > 1000) throw new SaveeExportError(`${label}: cursor chain does not end`);
    key = page.next_cursor;
  }
}

/** Parse a `claude -p --output-format stream-json --verbose` transcript into a complete export, or throw. */
export function parseExportStream(jsonl: string): SaveeExport {
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  const results = new Map<string, { text: string; isError: boolean }>();
  let finished: string | null = null;
  let savee: string | null = null;
  let inits = 0;
  let resultCount = 0;
  let lastType: string | undefined;
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let e: { type?: string; subtype?: string; is_error?: boolean; message?: { content?: unknown }; mcp_servers?: { name: string; status: string }[] };
    try {
      e = JSON.parse(line);
    } catch {
      throw new SaveeExportError("the export stream has a line that is not JSON");
    }
    if (!e || typeof e !== "object") throw new SaveeExportError("the export stream has a line that is not an event");
    lastType = e.type;
    if (e.type === "system" && e.subtype === "init") {
      inits++;
      savee = e.mcp_servers?.find((s) => s.name === "savee")?.status ?? "absent";
    }
    if (e.type === "result") {
      resultCount++;
      finished = e.is_error ? "an error" : (e.subtype ?? "unknown");
    }
    const content = Array.isArray(e.message?.content) ? (e.message.content as unknown[]) : [];
    for (const c of content) {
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
  const allPages = new Map<string, z.infer<typeof PageSchema>>();
  const boardPages = new Map<string, Map<string, z.infer<typeof PageSchema>>>();
  const privateIds = new Set<string>();
  for (const [id, call] of calls) {
    const tool = call.name.replace(/^mcp__savee__/, "");
    if (!["list_boards", "list_saves", "list_board_saves"].includes(tool)) continue;
    const res = results.get(id);
    if (!res || res.isError) throw new SaveeExportError(`${tool} call ${id} has ${res ? "an error" : "no result"}`);
    let json: unknown;
    try {
      json = JSON.parse(res.text);
    } catch {
      throw new SaveeExportError(`${tool} result is not JSON (cut off?)`);
    }
    if (tool === "list_boards") {
      // One board list, one page, no repeated ids: a second or partial list could hide a private board.
      if (boards) throw new SaveeExportError("list_boards was called more than once");
      const list = parseAs(BoardsSchema, json, "list_boards");
      if (list.next_cursor != null) throw new SaveeExportError("list_boards has more than one page");
      if (new Set(list.boards.map((b) => b.id)).size !== list.boards.length) throw new SaveeExportError("list_boards repeats a board id");
      boards = list.boards;
      continue;
    }
    const page = parseAs(PageSchema, json, `${tool} result`);
    // Before any chain is walked or any board filtered: a private flag on a page the export later discards still counts.
    for (const s of page.saves) if (s.is_private) privateIds.add(s.id);
    const raw = call.input.cursor;
    if (raw != null && typeof raw !== "string") throw new SaveeExportError(`${tool} call ${id} has a cursor that is not a string`);
    const cursor = raw ?? "";
    const boardId = String(call.input.board_id ?? "");
    const pages = tool === "list_saves" ? allPages : (boardPages.get(boardId) ?? new Map<string, z.infer<typeof PageSchema>>());
    if (tool === "list_board_saves") boardPages.set(boardId, pages);
    // The same page twice is harmless; two different pages at one cursor means the export cannot be trusted.
    const prev = pages.get(cursor);
    if (prev && JSON.stringify(prev) !== JSON.stringify(page)) throw new SaveeExportError(`${tool}: two different pages at cursor ${cursor || "1"}`);
    pages.set(cursor, page);
  }
  if (!boards) throw new SaveeExportError("list_boards is missing from the export");
  const saves = walkChain("list_saves", allPages);
  const boardSaves = new Map<string, SaveeSave[]>();
  for (const b of boards) {
    const got = walkChain(`board ${b.name}`, boardPages.get(b.id) ?? new Map());
    if (got.length !== b.saves_count) throw new SaveeExportError(`board ${b.name}: ${got.length} saves read, Savee counts ${b.saves_count}`);
    boardSaves.set(b.id, got);
  }
  return { boards, boardSaves, saves, privateIds };
}

// ---------------------------------------------------------------------------
// Plan: what the team may see
// ---------------------------------------------------------------------------

export interface SyncPlan {
  /**
   * Allowlisted boards that are public on Savee now, with their saves in Savee order. `collapsed` counts saves that
   * resolve to the same library item as an earlier save on the board (addresses that differ only by query or slash):
   * the board holds that item once.
   */
  boards: {
    board: SaveeBoard;
    saves: SaveeSave[];
    collapsed: number;
    /** With `holdPrivateSaves`: the board's private saves, left out of `saves` and of its count. Else empty. */
    heldPrivate: SaveeSave[];
  }[];
  /** Allowlisted boards left out this run (private on Savee now, or gone). Their mirrors lose their Savee saves. */
  skippedBoards: { id: string; reason: string }[];
  /** Every save to import, oldest first (so the newest gets the latest createdAt). */
  saves: SaveeSave[];
  /** Public saves held back because they sit on a private board and on no synced board. */
  heldBack: SaveeSave[];
  /**
   * With `holdPrivateSaves`: saves a record of the export marks private that would otherwise be picked (on a synced
   * board, or a loose save whose other record is public). Never imported or placed. Else empty.
   */
  heldBackPrivate: SaveeSave[];
  /** Saves in `saves` whose Savee page is already a library item: save id -> library item id. */
  inLibrary: Map<string, string>;
  /** The plan's `holdPrivateSaves`: with it on, `applySync` removes no board placement (the mirror only adds). */
  holdPrivateSaves: boolean;
}

/**
 * A Savee save page for comparing: `savee.com/i/<id>`, the id's case kept. Scheme, host case, `www.`, query, fragment,
 * trailing slashes and one slug segment after the id do not change it. Null for anything else (another site, or a
 * savee.com user or board page): only save pages can match.
 */
export function saveePageKey(url: string | null | undefined): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (host !== "savee.com") return null;
  const m = u.pathname.match(/^\/i\/([^/]+)(?:\/[^/]+)?\/*$/);
  return m ? `${host}/i/${m[1]}` : null;
}

/** Savee page key -> library item id. The first row in library order wins when two rows share a page. */
function libraryIndex(library: Pick<Library, "summaries">): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of library.summaries()) {
    const key = saveePageKey(s.sourceUrl);
    if (key && !out.has(key)) out.set(key, s.id);
  }
  return out;
}

export interface PlanOptions {
  holdPrivateSaves?: boolean;
}

/**
 * Synced = the allowlisted public boards (whatever each save's own flag says: Devin chose those boards by name) plus
 * every public save that is not on a private board. A save on a private board reaches the team only through a
 * synced board.
 *
 * `holdPrivateSaves` (owner, 2026-12-14; off by default): a save that any record of the export marks private is not
 * picked at all, also on an allowlisted board. It is counted in `heldBackPrivate`, and a synced board's count leaves it out.
 * With the option on the mirror only adds; a save that left Savee stays until a run without the option.
 */
export function planSync(exp: SaveeExport, allow: readonly string[], library: Pick<Library, "summaries"> = getLibrary(), opts: PlanOptions = {}): SyncPlan {
  const byId = new Map(exp.boards.map((b) => [b.id, b]));
  const ids = [...new Set(allow)];
  if (ids.length === 0) throw new SaveeExportError("the board allowlist is empty");
  // A wrong Savee account has none of Devin's boards; its loose public saves must not come in.
  if (!ids.some((id) => byId.has(id))) throw new SaveeExportError("none of the allowlisted boards is in this export (wrong Savee account?)");
  const boards: { board: SaveeBoard; saves: SaveeSave[] }[] = [];
  const skippedBoards: SyncPlan["skippedBoards"] = [];
  for (const id of ids) {
    const b = byId.get(id);
    if (!b) skippedBoards.push({ id, reason: "not on Savee any more" });
    else if (b.is_private) skippedBoards.push({ id, reason: `${b.name} is private on Savee now` });
    else boards.push({ board: b, saves: exp.boardSaves.get(id) ?? [] });
  }
  // One save id is one Savee page. Two pages for one id would let the last record read decide which library item
  // the save is, on every board at once, so such an export is refused before anything is planned.
  const pageOf = new Map<string, string | null>();
  for (const s of [...exp.saves, ...exp.boards.flatMap((b) => exp.boardSaves.get(b.id) ?? [])]) {
    const page = saveePageKey(s.url);
    if (pageOf.has(s.id) && pageOf.get(s.id) !== page) throw new SaveeExportError(`save ${s.id} has two different pages in this export`);
    pageOf.set(s.id, page);
  }
  // Private on any record: board records and list_saves records are separate reads and may disagree.
  const privateIds = new Set<string>();
  if (opts.holdPrivateSaves) {
    for (const id of exp.privateIds ?? []) privateIds.add(id);
    for (const s of [...exp.saves, ...exp.boards.flatMap((b) => exp.boardSaves.get(b.id) ?? [])]) if (s.is_private) privateIds.add(s.id);
  }
  const onSynced = new Set(boards.flatMap((b) => b.saves.map((s) => s.id)));
  const onPrivate = new Set(exp.boards.filter((b) => b.is_private).flatMap((b) => (exp.boardSaves.get(b.id) ?? []).map((s) => s.id)));
  const heldBack: SaveeSave[] = [];
  const pick = new Map<string, SaveeSave>();
  for (const b of boards) for (const s of b.saves) pick.set(s.id, s);
  for (const s of exp.saves) {
    if (s.is_private || pick.has(s.id)) continue;
    if (onPrivate.has(s.id) && !onSynced.has(s.id)) heldBack.push(s);
    else pick.set(s.id, s);
  }
  const heldBackPrivate: SaveeSave[] = [];
  for (const [id, s] of pick) if (privateIds.has(id)) (pick.delete(id), heldBackPrivate.push(s));
  // Savee order is newest first, so this sorts oldest first; a save on a board but not in list_saves goes last.
  const order = new Map(exp.saves.map((s, i) => [s.id, i]));
  const saves = [...pick.values()].sort((a, b) => (order.get(b.id) ?? -1) - (order.get(a.id) ?? -1));
  const index = libraryIndex(library);
  const libraryOf = (s: SaveeSave) => index.get(saveePageKey(s.url) ?? "");
  const inLibrary = new Map<string, string>();
  for (const s of saves) {
    const id = libraryOf(s);
    if (id) inLibrary.set(s.id, id);
  }
  // Decided here, before any write: a board holds each library item once, so its count is its distinct members.
  // Library items and other saves are counted apart: a library id may be any text, also one that looks like a save id.
  const withCollapse = boards.map((all) => {
    const b = { ...all, saves: all.saves.filter((s) => !privateIds.has(s.id)) };
    const heldPrivate = all.saves.filter((s) => privateIds.has(s.id));
    const libraryItems = new Set(b.saves.flatMap((s) => inLibrary.get(s.id) ?? []));
    const otherSaves = new Set(b.saves.filter((s) => !inLibrary.has(s.id)).map((s) => s.id));
    return { ...b, collapsed: b.saves.length - libraryItems.size - otherSaves.size, heldPrivate };
  });
  return { boards: withCollapse, skippedBoards, saves, heldBack, heldBackPrivate, inLibrary, holdPrivateSaves: opts.holdPrivateSaves === true };
}

/** Plan counts for the report and the dry run: saves already in the library, and those of them on a synced board. */
export function libraryCounts(plan: SyncPlan): { alreadyInLibrary: number; alreadyInLibraryOnBoard: number } {
  const onBoard = new Set(plan.boards.flatMap((b) => b.saves.map((s) => s.id)));
  return { alreadyInLibrary: plan.inLibrary.size, alreadyInLibraryOnBoard: [...plan.inLibrary.keys()].filter((id) => onBoard.has(id)).length };
}

// ---------------------------------------------------------------------------
// Apply: write through the store
// ---------------------------------------------------------------------------

/**
 * Save id the sync gives a library item it puts on a mirror (same `s_<32 hex>` shape as other saves). Only saves with
 * this id are the sync's library placements; a person's save of the same item keeps its random id and is never taken
 * off. Savee user items are the sync's own by provenance (earlier runs gave their saves random ids).
 */
export function placementId(boardId: string, itemId: string): string {
  return `s_${createHash("sha256").update(`savee-placement:${boardId}:${itemId}`).digest("hex").slice(0, 32)}`;
}

/** Stable store id for a Savee save (same `u_<32 hex>` shape as other user items). */
export function itemIdFor(saveId: string): string {
  return `u_${createHash("sha256").update(`savee:${saveId}`).digest("hex").slice(0, 32)}`;
}

const MARKER = /\(savee board ([0-9a-f]{24})\)/;
/** Board description: the Savee board it mirrors. The trailing marker is the board's key; keep it when editing. */
export const boardDescription = (b: SaveeBoard) => `Synced from Savee, one way: ${b.url} (savee board ${b.id})`;
export const saveeBoardIdOf = (board: Board): string | null => board.description?.match(MARKER)?.[1] ?? null;

export function saveeRights(setAt: string): Rights {
  return {
    use: "educational",
    educationalUse: true,
    commercialUse: false,
    redistribution: false,
    attribution: "Saved on Savee by the account owner. Credit the original maker named at the source.",
    note: "Mirrored from Devin's Savee account. Reference only, internal team use (COPYRIGHT.md).",
    basis: "savee save, rights not reviewed",
    setAt,
  };
}

/** Bytes, or null when the file is not there. Throws on a transient failure. */
export type Fetcher = (url: string) => Promise<Uint8Array | null>;

/**
 * GET a CDN file with a timeout and the upload size cap. Null only when the file is not there (403/404/410) or is
 * too large, so the next variant is tried. Anything else (5xx, 429, timeout, network) throws: the save is reported as
 * failed and retried on the next run, instead of being kept for good as a smaller variant.
 */
export const cdnFetch: Fetcher = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000), redirect: "error" });
  if ([403, 404, 410].includes(res.status)) return (await res.body?.cancel(), null);
  if (!res.ok) throw (await res.body?.cancel(), new Error(`CDN answered ${res.status} for ${url}`));
  if (Number(res.headers.get("content-length") ?? 0) > UPLOAD_MAX_BYTES || !res.body) return (await res.body?.cancel(), null);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > UPLOAD_MAX_BYTES) return (await res.body.cancel().catch(() => {}), null);
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) (bytes.set(c, at), (at += c.length));
  return size > 0 ? bytes : null;
};

const ASSET = /^https:\/\/dm\.savee-cdn\.com\/asset-(image|video)\/w\d+\/([0-9a-f]{24})\.avif$/;

interface Fetched {
  kind: "image" | "video";
  media: string;
  poster: string | null;
  variant: string;
}

/** First URL whose bytes are the wanted type. */
async function firstOf(urls: string[], want: "image" | "video", fetcher: Fetcher): Promise<{ bytes: Uint8Array; url: string } | null> {
  for (const url of urls) {
    const bytes = await fetcher(url);
    if (bytes && sniffUpload(bytes)?.kind === want) return { bytes, url };
  }
  return null;
}

/**
 * Download a save's media into the uploads folder. Full size first (original avif or jpg; original mp4 for video),
 * the w420 jpg last. A video whose mp4 is gone becomes an image of its poster. Null = nothing usable.
 */
export async function fetchMedia(save: SaveeSave, fetcher: Fetcher, store:Store): Promise<Fetched | null> {
  const m = save.media.thumbnail.match(ASSET);
  if (!m) return null;
  const asset = m[2]!;
  const stills = (kind: string) => [`${CDN}/asset-${kind}/original/${asset}.avif`, `${CDN}/asset-${kind}/original/${asset}.jpg`, `${CDN}/asset-${kind}/w420/${asset}.jpg`];
  if (m[1] === "video") {
    const poster = await firstOf(stills("video"), "image", fetcher);
    const video = await firstOf([`${CDN}/asset-video/original/${asset}.mp4`], "video", fetcher);
    if (video) {
      return { kind: "video", media: saveUpload(video.bytes,store).path, poster: poster ? saveUpload(poster.bytes,store).path : null, variant: `video original mp4, poster ${poster?.url ?? "none"}` };
    }
    if (poster) return { kind: "image", media: saveUpload(poster.bytes,store).path, poster: null, variant: `video unavailable, poster ${poster.url}` };
    return null;
  }
  const still = await firstOf(stills("image"), "image", fetcher);
  return still ? { kind: "image", media: saveUpload(still.bytes,store).path, poster: null, variant: still.url } : null;
}

/** One Savee save as a store item (not yet written). */
export function saveeItem(save: SaveeSave, got: Fetched, now: string): StashItem {
  // The item schema takes 1..100000 px; Savee sends 0 or nothing for some saves.
  const dim = (n: number | null | undefined) => (typeof n === "number" && n > 0 && n <= 100_000 ? n : null);
  const size = { width: dim(save.media.width), height: dim(save.media.height) };
  const media = { root: "store" as const, path: got.media };
  const payload =
    got.kind === "video" ? { media, poster: got.poster ? { root: "store" as const, path: got.poster } : null, ...size } : { media, ...size };
  const input = CreateItemInputSchema.parse({ kind: got.kind, title: save.name.trim().slice(0, 200) || "Untitled save", payload });
  return buildUserItem(input, {
    id: itemIdFor(save.id),
    now,
    origin: {
      source: SAVEE_SOURCE,
      sourceUrl: save.url,
      sourceMeta: { saveeId: save.id, saveeType: save.media.type, mediaVariant: got.variant },
      rights: saveeRights(now.slice(0, 10)),
    },
  });
}

export interface SyncReport {
  itemsAdded: number;
  /** Saves that are already library items: no item made for them (see libraryCounts). */
  alreadyInLibrary: number;
  /** Of those, the ones on a synced board: the board holds the library item. */
  alreadyInLibraryOnBoard: number;
  itemsKept: number;
  boardsCreated: number;
  savesAdded: number;
  savesRemoved: number;
  /** With `holdPrivateSaves`: the sync's placements left in place that a run without it would remove. Else 0. */
  placementsKept: number;
  failed: { saveId: string; url: string; reason: string }[];
  /**
   * `saveeCount`: the board's distinct members on Savee (its saves less `collapsed`). `storeCount`: whole saves on the
   * mirror the sync answers for (its own placements and Savee items, and a person's save of a wanted item, of which
   * there are `personHeld`). `placementsKept`: with `holdPrivateSaves`, the sync's saves on the mirror that a run
   * without it would remove (held private saves, and saves that left the Savee board); they stay and are in neither count.
   */
  boards: { savee: string; title: string; boardId: string; saveeCount: number; storeCount: number; collapsed: number; personHeld: number; placementsKept: number }[];
  /**
   * Mirrors of skipped boards (private on Savee now, or gone): their Savee saves taken off this run, or with
   * `holdPrivateSaves` left in place (`placementsKept`).
   */
  retired: { savee: string; title: string; boardId: string; reason: string; savesRemoved: number; placementsKept: number }[];
}

const isSaveeItem = (item: StashItem | null) => item?.provenance.source === SAVEE_SOURCE;

/** Mirrored boards by Savee board id. A copy of a mirror carries the same marker; the oldest board wins. */
function mirrorsOf(store: Store): Map<string, Board> {
  const out = new Map<string, Board>();
  for (const b of store.listBoards()) {
    const id = saveeBoardIdOf(b);
    if (id && !out.has(id)) out.set(id, b);
  }
  return out;
}

/**
 * Bring the store in line with the plan. Adds missing items (downloading their media once), creates or renames
 * mirrored boards, adds missing saves at the top in Savee order, and takes Savee items off a mirrored board when they
 * left the Savee board or the board left the sync. A save already in the library is its library item (see SyncPlan
 * inLibrary), placed with `placementId`. Never deletes an item, and never takes off a save the sync did not make.
 * With the plan's `holdPrivateSaves` it takes off nothing: every save it would remove stays and is counted in
 * `placementsKept`.
 * Items are imported once: a later change to a save on Savee does not update its item.
 */
export async function applySync(store: Store, plan: SyncPlan, opts: { fetcher?: Fetcher; now?: () => Date; log?: (s: string) => void } = {}): Promise<SyncReport> {
  const fetcher = opts.fetcher ?? cdnFetch;
  const log = opts.log ?? (() => {});
  const report: SyncReport = { itemsAdded: 0, ...libraryCounts(plan), itemsKept: 0, boardsCreated: 0, savesAdded: 0, savesRemoved: 0, placementsKept: 0, failed: [], boards: [], retired: [] };
  // Oldest first, each a little later than the last, so the library (newest createdAt first) shows Savee's order.
  let lastStamp = 0;
  const stamp = () => {
    lastStamp = Math.max((opts.now?.() ?? new Date()).getTime(), lastStamp + 1);
    return new Date(lastStamp).toISOString();
  };

  // The sync's own save on a mirror: a save the sync's user made that is a library placement (its id says so) or a
  // save of a Savee user item. Another member's save of a Savee item is theirs: never taken off, counted as held.
  const byActor = store.prepare("SELECT 1 FROM saves WHERE workspace_id=:workspace AND id=? AND created_by=:actor");
  const isOwn = (s: { id: string; boardId: string; itemId: string }) =>
    (s.id === placementId(s.boardId, s.itemId) || isSaveeItem(store.getItem(s.itemId))) && !!byActor.get(s.id);
  /** Store or library id a save resolves to, or null when it is not in the store (failed or not imported). */
  const targetOf = (s: SaveeSave) => plan.inLibrary.get(s.id) ?? (store.getItem(itemIdFor(s.id)) ? itemIdFor(s.id) : null);

  for (const save of plan.saves) {
    if (plan.inLibrary.has(save.id)) continue;
    if (store.getItem(itemIdFor(save.id))) {
      report.itemsKept++;
      continue;
    }
    let got: Fetched | null = null;
    try {
      got = await fetchMedia(save, fetcher,store);
      if (!got) throw new Error("no usable media on the CDN");
      store.putItem(saveeItem(save, got, stamp()));
      report.itemsAdded++;
    } catch (e) {
      if (got) deleteUploads(got.poster ? [got.media, got.poster] : [got.media],store);
      const reason = e instanceof Error ? e.message : String(e);
      report.failed.push({ saveId: save.id, url: save.url, reason });
      log(`${save.url}: ${reason}`);
    }
  }

  const hold = plan.holdPrivateSaves;
  for (const { board: sb, saves, collapsed, heldPrivate } of plan.boards) {
    // Find, decide and write in one transaction, so a web edit in between cannot be undone or misread.
    const row = store.transaction(() => {
      let board = mirrorsOf(store).get(sb.id);
      if (!board) {
        board = store.createBoard({ title: sb.name, description: boardDescription(sb), isPrivate: false });
        report.boardsCreated++;
      } else if (board.title !== sb.name) {
        board = store.updateBoard(board.id, { title: sb.name })!;
      }
      const boardId = board.id;
      const want = [...new Set(saves.map(targetOf).filter((id): id is string => id !== null))];
      const wantSet = new Set(want);
      // With hold on, a stale save may be an earlier import of a held private save (the mapping cannot prove whose
      // placement it was), so nothing is removed: kept and reported.
      const whole = () => store.listSaves(boardId).filter((s) => s.part === null);
      const stale = whole().filter((s) => !wantSet.has(s.itemId) && isOwn(s));
      if (hold) {
        if (stale.length > 0) log(`kept ${stale.length} placements on ${sb.name} (hold private saves: the mirror only adds)`);
      } else report.savesRemoved += store.removeSaves(stale.map((s) => s.id));
      const keptIds = new Set(hold ? stale.map((s) => s.id) : []);
      const have = new Set(whole().map((s) => s.itemId));
      const missing = want.filter((id) => !have.has(id));
      if (missing.length > 0) {
        const wasEmpty = store.listSaves(boardId).length === 0;
        const added = store.addSaves(boardId, missing, null, (itemId) => placementId(boardId, itemId));
        report.savesAdded += added.length;
        // A board's first fill is already in Savee order. Later additions go to the top, oldest first, so the newest
        // ends up first, as on Savee.
        if (!wasEmpty) {
          const byItem = new Map(added.map((s) => [s.itemId, s.id]));
          for (const id of [...missing].reverse()) {
            const first = store.listSaves(boardId)[0]!;
            const saveId = byItem.get(id)!;
            if (first.id !== saveId) store.moveSave(saveId, null, first.id);
          }
        }
      }
      const counted = whole().filter((s) => wantSet.has(s.itemId) || (isOwn(s) && !keptIds.has(s.id)));
      const personHeld = counted.filter((s) => !isOwn(s)).length;
      report.placementsKept += keptIds.size;
      return { savee: sb.id, title: sb.name, boardId, saveeCount: sb.saves_count - heldPrivate.length - collapsed, storeCount: counted.length, collapsed, personHeld, placementsKept: keptIds.size };
    });
    report.boards.push(row);
  }

  for (const skip of plan.skippedBoards) {
    store.transaction(() => {
      const board = mirrorsOf(store).get(skip.id);
      if (!board) return;
      const off = store.listSaves(board.id).filter((s) => s.part === null && isOwn(s));
      if (hold) {
        if (off.length === 0) return;
        report.placementsKept += off.length;
        report.retired.push({ savee: skip.id, title: board.title, boardId: board.id, reason: skip.reason, savesRemoved: 0, placementsKept: off.length });
        log(`kept ${off.length} Savee saves on ${board.title} (hold private saves: the mirror only adds): ${skip.reason}`);
        return;
      }
      const n = store.removeSaves(off.map((s) => s.id));
      if (n === 0) return;
      report.savesRemoved += n;
      report.retired.push({ savee: skip.id, title: board.title, boardId: board.id, reason: skip.reason, savesRemoved: n, placementsKept: 0 });
      log(`took ${n} Savee saves off ${board.title}: ${skip.reason}`);
    });
  }
  return report;
}
