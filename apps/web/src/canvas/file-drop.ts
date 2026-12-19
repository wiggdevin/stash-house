import { LOCAL, getFrame, ops, placedSize } from "@stash/doc";
import { UPLOAD_MAX_BYTES, WORLD_LIMIT, appPath, type StashItem } from "@stash/schema";
import type * as Y from "yjs";
import { readLocalMedia, releasePreview, saveDraft, type RequestScope } from "@/app/(library)/(browse)/new/_lib/client";
import { emptyDraft } from "@/app/(library)/(browse)/new/_lib/draft";
import { dropIntoFrame } from "@/maker-canvas/drop";
import { cacheFromSummary, summaryFromItem } from "./summary";

const DROP_TYPES = /^(image\/(jpeg|png|webp|gif|avif)|video\/(mp4|webm|quicktime))$/;
const DROP_HINT = "only jpg, png, webp, gif, avif, mp4, webm and mov files up to 200 MB";
export const DROP_GAP = 40;
export const READ_BACK_MS = 10_000;
const READ_BACK_AT_ONCE = 6;

interface DroppedFile { file: File; directory: boolean }
interface IngestDeps { read: typeof readLocalMedia; save: typeof saveDraft }
export type DropFailure = { name: string; reason: string };
export interface CreatedBatch { created: StashItem[]; names: string[] }
export interface DropTarget { at: { x: number; y: number }; frameId: string | null }

const realDeps: IngestDeps = { read: readLocalMedia, save: saveDraft };
const EXT_TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
  gif: "image/gif", avif: "image/avif", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
};

export function droppedFiles(dt: DataTransfer): DroppedFile[] {
  const items = Array.from(dt.items ?? []).filter((i) => i.kind === "file");
  if (!items.length) return Array.from(dt.files ?? []).map((file) => ({ file, directory: false }));
  return items.flatMap((i) => {
    const file = i.getAsFile();
    return file ? [{ file, directory: !!i.webkitGetAsEntry?.()?.isDirectory }] : [];
  });
}

function dropTypeOf(file: File): string {
  if (file.type && file.type !== "application/octet-stream") return file.type;
  return EXT_TYPES[/\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase() ?? ""] ?? file.type;
}

export function splitDroppedFiles(files: readonly DroppedFile[]): { ok: File[]; refused: string[] } {
  const ok: File[] = [], refused: string[] = [];
  for (const { file, directory } of files) {
    if (directory || file.size === 0 || file.size > UPLOAD_MAX_BYTES || !DROP_TYPES.test(dropTypeOf(file))) refused.push(file.name || "a file");
    else ok.push(file);
  }
  return { ok, refused };
}

export function titleOf(file: File): string {
  return (file.name.replace(/\.[^.]*$/, "").trim() || file.name.trim() || "Dropped file").slice(0, 200);
}

export function currentRequestScope(): RequestScope {
  return { workspaceId: /^\/api\/w\/([^/]+)\//.exec(appPath("/api/"))?.[1] ?? "" };
}

export async function ingestFiles(files: readonly File[], deps: IngestDeps = realDeps, scope?: RequestScope): Promise<CreatedBatch & { failed: DropFailure[] }> {
  const created: StashItem[] = [], names: string[] = [], failed: DropFailure[] = [];
  for (const dropped of files) {
    const name = dropped.name || "a file";
    const type = dropTypeOf(dropped);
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
    else if (r.item) (out.created.push(r.item), out.names.push(name));
    else out.failed.push({ name, reason: "removed from the library before it was placed" });
  });
  return out;
}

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

export function dropNotice(refused: readonly string[], failed: readonly { name: string; reason: string }[], skipped: readonly string[] = []): string | null {
  const parts: string[] = [];
  if (refused.length) parts.push(`not added ${refused.join(", ")} (${DROP_HINT})`);
  if (failed.length) parts.push(`failed ${failed.map((f) => `${f.name} (${f.reason})`).join(", ")}`);
  if (skipped.length) parts.push(`not placed ${skipped.join("; ")}`);
  return parts.length ? `Drop: ${parts.join("; ")}` : null;
}

export const hasFiles = (dt: DataTransfer | null) => !!dt && Array.from(dt.types ?? []).includes("Files");

export function installFileDropGuard(target: Window = window): () => void {
  const guard = (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer) || (e.target as Element | null)?.closest?.("input[type=file]")) return;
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
