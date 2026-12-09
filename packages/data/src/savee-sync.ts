/**
 * One-way Savee -> store sync (2026-12-07). Savee is read only: nothing here calls Savee or writes to it.
 *
 * The export is the stream-json transcript of a headless `claude -p` run that called only the savee read tools
 * (`tools/savee-sync/run.sh`). Tool results are read verbatim from that stream, so no model ever retypes data.
 * The import goes through the store's own write path (saveUpload, buildUserItem, putItem, createBoard, addSaves,
 * removeSaves). Items are keyed on the Savee save id, boards on the Savee board id, so a second run adds nothing.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { CreateItemInputSchema, UPLOAD_MAX_BYTES, type Board, type Rights, type StashItem } from "@stash/schema";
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
  const seen = new Set<string>();
  let key = "";
  for (let hops = 0; ; hops++) {
    const page = pages.get(key);
    if (!page) throw new SaveeExportError(`${label}: page ${key ? `at cursor ${key}` : "1"} is missing from the export`);
    for (const s of page.saves) if (!seen.has(s.id)) (seen.add(s.id), out.push(s));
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
  return { boards, boardSaves, saves };
}

// ---------------------------------------------------------------------------
// Plan: what the team may see
// ---------------------------------------------------------------------------

export interface SyncPlan {
  /** Allowlisted boards that are public on Savee now, with their saves in Savee order. */
  boards: { board: SaveeBoard; saves: SaveeSave[] }[];
  /** Allowlisted boards left out this run (private on Savee now, or gone). Their mirrors lose their Savee saves. */
  skippedBoards: { id: string; reason: string }[];
  /** Every save to import, oldest first (so the newest gets the latest createdAt). */
  saves: SaveeSave[];
  /** Public saves held back because they sit on a private board and on no synced board. */
  heldBack: SaveeSave[];
}

/**
 * Synced = the allowlisted public boards (whatever each save's own flag says: Devin chose those boards by name) plus
 * every public save that is not on a private board. A save on a private board reaches the team only through a
 * synced board.
 */
export function planSync(exp: SaveeExport, allow: readonly string[]): SyncPlan {
  const byId = new Map(exp.boards.map((b) => [b.id, b]));
  const ids = [...new Set(allow)];
  if (ids.length === 0) throw new SaveeExportError("the board allowlist is empty");
  // A wrong Savee account has none of Devin's boards; its loose public saves must not come in.
  if (!ids.some((id) => byId.has(id))) throw new SaveeExportError("none of the allowlisted boards is in this export (wrong Savee account?)");
  const boards: SyncPlan["boards"] = [];
  const skippedBoards: SyncPlan["skippedBoards"] = [];
  for (const id of ids) {
    const b = byId.get(id);
    if (!b) skippedBoards.push({ id, reason: "not on Savee any more" });
    else if (b.is_private) skippedBoards.push({ id, reason: `${b.name} is private on Savee now` });
    else boards.push({ board: b, saves: exp.boardSaves.get(id) ?? [] });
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
  // Savee order is newest first, so this sorts oldest first; a save on a board but not in list_saves goes last.
  const order = new Map(exp.saves.map((s, i) => [s.id, i]));
  const saves = [...pick.values()].sort((a, b) => (order.get(b.id) ?? -1) - (order.get(a.id) ?? -1));
  return { boards, skippedBoards, saves, heldBack };
}

// ---------------------------------------------------------------------------
// Apply: write through the store
// ---------------------------------------------------------------------------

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
  itemsKept: number;
  boardsCreated: number;
  savesAdded: number;
  savesRemoved: number;
  failed: { saveId: string; url: string; reason: string }[];
  boards: { savee: string; title: string; boardId: string; saveeCount: number; storeCount: number }[];
  /** Mirrors of skipped boards (private on Savee now, or gone) that had their Savee saves taken off this run. */
  retired: { savee: string; title: string; boardId: string; reason: string; savesRemoved: number }[];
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
 * left the Savee board or the board left the sync. Never deletes an item, and never touches a save of a non-Savee item.
 * Items are imported once: a later change to a save on Savee does not update its item.
 */
export async function applySync(store: Store, plan: SyncPlan, opts: { fetcher?: Fetcher; now?: () => Date; log?: (s: string) => void } = {}): Promise<SyncReport> {
  const fetcher = opts.fetcher ?? cdnFetch;
  const log = opts.log ?? (() => {});
  const report: SyncReport = { itemsAdded: 0, itemsKept: 0, boardsCreated: 0, savesAdded: 0, savesRemoved: 0, failed: [], boards: [], retired: [] };
  // Oldest first, each a little later than the last, so the library (newest createdAt first) shows Savee's order.
  let lastStamp = 0;
  const stamp = () => {
    lastStamp = Math.max((opts.now?.() ?? new Date()).getTime(), lastStamp + 1);
    return new Date(lastStamp).toISOString();
  };

  for (const save of plan.saves) {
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

  for (const { board: sb, saves } of plan.boards) {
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
      const want = saves.map((s) => itemIdFor(s.id)).filter((id) => store.getItem(id));
      const wantSet = new Set(want);
      const whole = () => store.listSaves(boardId).filter((s) => s.part === null);
      const stale = whole().filter((s) => !wantSet.has(s.itemId) && isSaveeItem(store.getItem(s.itemId)));
      report.savesRemoved += store.removeSaves(stale.map((s) => s.id));
      const have = new Set(whole().map((s) => s.itemId));
      const missing = want.filter((id) => !have.has(id));
      if (missing.length > 0) {
        const wasEmpty = store.listSaves(boardId).length === 0;
        const added = store.addSaves(boardId, missing);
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
      const storeCount = whole().filter((s) => isSaveeItem(store.getItem(s.itemId))).length;
      return { savee: sb.id, title: sb.name, boardId, saveeCount: sb.saves_count, storeCount };
    });
    report.boards.push(row);
  }

  for (const skip of plan.skippedBoards) {
    store.transaction(() => {
      const board = mirrorsOf(store).get(skip.id);
      if (!board) return;
      const off = store.listSaves(board.id).filter((s) => s.part === null && isSaveeItem(store.getItem(s.itemId)));
      const n = store.removeSaves(off.map((s) => s.id));
      if (n === 0) return;
      report.savesRemoved += n;
      report.retired.push({ savee: skip.id, title: board.title, boardId: board.id, reason: skip.reason, savesRemoved: n });
      log(`took ${n} Savee saves off ${board.title}: ${skip.reason}`);
    });
  }
  return report;
}
