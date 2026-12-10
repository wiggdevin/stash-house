/**
 * Files dropped from the desktop onto the canvas (N1a). Each file goes through the /new page's own client path
 * (`readLocalMedia`, then `saveDraft`: upload, then POST /api/items), one file at a time, and only an item the server
 * created is placed: the sync server refuses a node whose item is missing (create before place). The server decides
 * what it takes (it sniffs the bytes); this side only turns away what /new would turn away before any request.
 * Placement is one write per drop (one undo step): loose cards in a row from the drop point (kept inside the world bound), or layers of the frame
 * that was under the drop point when that frame is still there and unlocked.
 */
import { LOCAL, getFrame, ops, placedSize } from "@stash/doc";
import { UPLOAD_MAX_BYTES, WORLD_LIMIT, appPath, type StashItem } from "@stash/schema";
import type * as Y from "yjs";
import { readLocalMedia, releasePreview, saveDraft, type RequestScope } from "@/app/(library)/(browse)/new/_lib/client";
import { emptyDraft } from "@/app/(library)/(browse)/new/_lib/draft";
import { dropIntoFrame } from "@/maker-canvas/drop";
import { cacheFromSummary, summaryFromItem } from "./summary";

/** What the canvas takes, as /new does: these browser types, one byte up to the upload cap. The server sniffs again. */
export const DROP_TYPES = /^(image\/(jpeg|png|webp|gif|avif)|video\/(mp4|webm|quicktime))$/;
export const DROP_HINT = "only jpg, png, webp, gif, avif, mp4, webm and mov files up to 200 MB";
/** World px between two cards of one drop. */
export const DROP_GAP = 40;

export interface DroppedFile {
  file: File;
  /** From `webkitGetAsEntry()` at drop time (the DataTransfer is empty after the event). */
  directory: boolean;
}

/** The files of a drop event, in drop order, with folders marked. Read inside the event. */
export function droppedFiles(dt: DataTransfer): DroppedFile[] {
  const items = Array.from(dt.items ?? []).filter((i) => i.kind === "file");
  if (!items.length) return Array.from(dt.files ?? []).map((file) => ({ file, directory: false }));
  return items.flatMap((i) => {
    const file = i.getAsFile();
    return file ? [{ file, directory: !!i.webkitGetAsEntry?.()?.isDirectory }] : [];
  });
}

/** Browser type for a supported file name, used only when the browser gave no type or a generic one. */
const EXT_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
};
/** The type /new's reader should see: the browser's own, or, when it is missing or generic, the one the name implies. */
export function dropTypeOf(file: File): string {
  if (file.type && file.type !== "application/octet-stream") return file.type;
  return EXT_TYPES[/\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase() ?? ""] ?? file.type;
}

/** Turn away folders, empty files, files over the cap and types /new does not take, before any request. */
export function splitDroppedFiles(files: readonly DroppedFile[]): { ok: File[]; refused: string[] } {
  const ok: File[] = [];
  const refused: string[] = [];
  for (const { file, directory } of files) {
    if (directory || file.size === 0 || file.size > UPLOAD_MAX_BYTES || !DROP_TYPES.test(dropTypeOf(file))) refused.push(file.name || "a file");
    else ok.push(file);
  }
  return { ok, refused };
}

/** Item title from the file name: no extension, at most 200 characters. */
export function titleOf(file: File): string {
  const base = file.name.replace(/\.[^.]*$/, "").trim();
  return (base || file.name.trim() || "Dropped file").slice(0, 200);
}

export interface IngestDeps {
  read: typeof readLocalMedia;
  save: typeof saveDraft;
}
const realDeps: IngestDeps = { read: readLocalMedia, save: saveDraft };

export type DropFailure = { name: string; reason: string };
/** Items created for a drop, in drop order, with the file name each came from (`names[i]` made `created[i]`). */
export interface CreatedBatch {
  created: StashItem[];
  names: string[];
}

/** The workspace requests go to right now (from the address), fixed by a drop for all of its requests. */
export function currentRequestScope(): RequestScope {
  return { workspaceId: /^\/api\/w\/([^/]+)\//.exec(appPath("/api/"))?.[1] ?? "" };
}

/**
 * Upload and create one item per file, in drop order, one file at a time (an upload is never left waiting for its
 * item behind other uploads). `created` keeps drop order; a failure names its file and the rest go on. With a
 * `scope`, every request goes to that workspace whatever the address says by then.
 */
export async function ingestFiles(files: readonly File[], deps: IngestDeps = realDeps, scope?: RequestScope): Promise<CreatedBatch & { failed: DropFailure[] }> {
  const created: StashItem[] = [];
  const names: string[] = [];
  const failed: DropFailure[] = [];
  for (const dropped of files) {
    const name = dropped.name || "a file";
    const type = dropTypeOf(dropped);
    // /new's reader goes by the browser type: give it the one the name implies (the server still sniffs the bytes).
    const file = type === dropped.type ? dropped : new File([dropped], dropped.name, { type, lastModified: dropped.lastModified });
    let media: Awaited<ReturnType<typeof readLocalMedia>> | null = null;
    try {
      media = await deps.read(file);
      const draft = { ...emptyDraft(), title: titleOf(file), media };
      created.push(await (scope === undefined ? deps.save(media.kind, draft, null) : deps.save(media.kind, draft, null, scope)));
      names.push(name);
    } catch (e) {
      failed.push({ name, reason: e instanceof Error ? e.message : String(e) });
    } finally {
      releasePreview(media);
    }
  }
  return { created, names, failed };
}

/** How long one read-back of a created item may take before its file is named as failed. */
export const READ_BACK_MS = 10_000;
/** Read-backs in flight at once for one drop. */
const READ_BACK_AT_ONCE = 6;

/**
 * Read the created items again just before placing them: one deleted since its create (404) is named and left out,
 * and the rest are placed from what the server holds now. A read that fails for another reason, or takes longer than
 * `timeoutMs`, also names its file (not placed: the sync server could refuse it). Up to six reads run at once; the
 * result keeps drop order. `signal` stops every read (the drop was discarded). A delete after this read is still
 * possible; the host's refusal recovery takes that card back.
 */
export async function recheckCreated(
  batch: CreatedBatch,
  read: (id: string, signal: AbortSignal) => Promise<StashItem | null>,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<CreatedBatch & { failed: DropFailure[] }> {
  const results: ({ item: StashItem | null } | { reason: string })[] = [];
  let next = 0;
  const worker = async () => {
    while (next < batch.created.length) {
      const i = next++;
      results[i] = await readOne(batch.created[i]!.id, read, opts.signal, opts.timeoutMs ?? READ_BACK_MS);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_BACK_AT_ONCE, batch.created.length) }, worker));
  const out: CreatedBatch & { failed: DropFailure[] } = { created: [], names: [], failed: [] };
  batch.created.forEach((item, i) => {
    const name = batch.names[i] ?? item.title;
    const r = results[i]!;
    if ("reason" in r) out.failed.push({ name, reason: r.reason });
    else if (r.item) {
      out.created.push(r.item);
      out.names.push(name);
    } else out.failed.push({ name, reason: "removed from the library before it was placed" });
  });
  return out;
}

/** One read, ended by its deadline or by `stop`, even when the request itself ignores its signal. */
async function readOne(id: string, read: (id: string, signal: AbortSignal) => Promise<StashItem | null>, stop: AbortSignal | undefined, ms: number) {
  const ctl = new AbortController();
  let quit!: (reason: string) => void;
  const ended = new Promise<never>((_, reject) => (quit = (reason) => reject(new Error(reason))));
  const timer = setTimeout(() => (ctl.abort(), quit("timed out reading it back")), ms);
  const onStop = () => (ctl.abort(), quit("the drop was discarded"));
  if (stop?.aborted) onStop();
  else stop?.addEventListener("abort", onStop);
  try {
    return { item: await Promise.race([read(id, ctl.signal), ended]) };
  } catch (e) {
    return { reason: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener("abort", onStop);
  }
}

/**
 * Card centres (node `left`/`top` are centres) for `sizes` in one row from `at`: the first card is centred on `at`,
 * and each next card starts `gap` after the previous one's right edge. The whole row (its edges, its tallest card)
 * moves as far as needed to stay inside ±`limit`; a card that still does not fit (the row is wider than the world)
 * is null.
 */
export function planRow(at: { x: number; y: number }, sizes: readonly { width: number; height?: number }[], limit = WORLD_LIMIT, gap = DROP_GAP): ({ x: number; y: number } | null)[] {
  if (!sizes.length) return [];
  const span = sizes.reduce((sum, s, i) => sum + s.width + (i ? gap : 0), 0);
  const half = Math.max(0, ...sizes.map((s) => s.height ?? 0)) / 2;
  const y = Math.max(-limit + half, Math.min(at.y, limit - half));
  let edge = Math.max(-limit, Math.min(at.x - sizes[0]!.width / 2, limit - span));
  return sizes.map((s) => {
    const left = edge;
    edge += s.width + gap;
    return span <= 2 * limit || left + s.width <= limit ? { x: left + s.width / 2, y } : null;
  });
}

/** Where a drop lands, fixed at drop time: the world point, and the frame that was under it (if any). */
export interface DropTarget {
  at: { x: number; y: number };
  frameId: string | null;
}

/**
 * Write one drop's items (caller wraps it in one undo step). The frame is looked up again now: gone or locked since
 * the drop, the items land as loose cards at the drop point instead.
 */
export function placeDropped(doc: Y.Doc, items: readonly StashItem[], target: DropTarget): { ids: string[]; skipped: string[]; intoFrame: boolean } {
  const frame = target.frameId ? getFrame(doc, target.frameId) : null;
  if (frame && !frame.locked) {
    const r = dropIntoFrame(doc, frame.id, items, target.at);
    return { ids: r.ids, skipped: r.skipped.map((s) => `${s.title}: ${s.reason}`), intoFrame: true };
  }
  const caches = items.map((item) => cacheFromSummary(summaryFromItem(item)));
  const spots = planRow(target.at, caches.map((cache) => placedSize({ cache })));
  const ids: string[] = [];
  const skipped = items.flatMap((item, i) => (spots[i] ? [] : [`${item.title}: outside the canvas`]));
  if (skipped.length === items.length) return { ids, skipped, intoFrame: false };
  doc.transact(() => {
    items.forEach((item, i) => {
      const at = spots[i];
      if (at) ids.push(ops.placeItem(doc, { itemId: item.id, itemKind: item.kind, x: at.x, y: at.y, cache: caches[i]! }, LOCAL));
    });
  }, LOCAL);
  return { ids, skipped, intoFrame: false };
}

/** The one line a drop leaves: files turned away, files that failed, items a frame could not take. Null when all went in. */
export function dropNotice(refused: readonly string[], failed: readonly { name: string; reason: string }[], skipped: readonly string[] = []): string | null {
  const parts: string[] = [];
  if (refused.length) parts.push(`not added ${refused.join(", ")} (${DROP_HINT})`);
  if (failed.length) parts.push(`failed ${failed.map((f) => `${f.name} (${f.reason})`).join(", ")}`);
  if (skipped.length) parts.push(`not placed ${skipped.join("; ")}`);
  return parts.length ? `Drop: ${parts.join("; ")}` : null;
}

export const hasFiles = (dt: DataTransfer | null) => !!dt && Array.from(dt.types ?? []).includes("Files");

/**
 * Page-wide guard while the canvas is open: a file dragged anywhere on the page (canvas, tray, inspector, chat,
 * toolbar) is never opened by the browser. Only file drags: text drags and the tray's own type keep their defaults,
 * and a real file input still takes its file. Nothing stops propagation, so the canvas's own drop still runs.
 */
export function installFileDropGuard(target: Window = window): () => void {
  const guard = (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer)) return;
    if ((e.target as Element | null)?.closest?.("input[type=file]")) return;
    e.preventDefault();
    if (e.type === "dragover" && e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  };
  target.addEventListener("dragover", guard, true);
  target.addEventListener("drop", guard, true);
  return () => {
    target.removeEventListener("dragover", guard, true);
    target.removeEventListener("drop", guard, true);
  };
}
