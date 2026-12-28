import { LOCAL, getFrame, ops, placedSize } from "@stash/doc";
import { UPLOAD_MAX_BYTES, WORLD_LIMIT, appPath, type StashItem } from "@stash/schema";
import type * as Y from "yjs";
import { readLocalMedia, releasePreview, saveDraft, type RequestScope } from "@/app/(library)/(browse)/new/_lib/client";
import { emptyDraft } from "@/app/(library)/(browse)/new/_lib/draft";
import { CONVERT_MAX_BYTES, needsConvert } from "@/library/convert-picture";
import { dropIntoFrame } from "@/maker-canvas/drop";
import { cacheFromItem } from "./summary";
import { errMsg, on } from "./utils";

const DROP_TYPES = /^(image\/(jpeg|png|webp|gif|avif)|video\/(mp4|webm|quicktime))$/;
const mb = (bytes: number) => `${bytes / 1024 / 1024} MB`;
const DROP_HINT = `only jpg, png, webp, gif, avif, mp4, webm and mov files up to ${mb(UPLOAD_MAX_BYTES)}, and heic, tiff and bmp files up to ${mb(CONVERT_MAX_BYTES)}`;
export const DROP_GAP = 40, READ_BACK_MS = 10_000;
const READ_BACK_AT_ONCE = 6;
const EXT_TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", avif: "image/avif", heic: "image/heic", heif: "image/heif", tif: "image/tiff", tiff: "image/tiff", bmp: "image/bmp", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" };
const realDeps = { read: readLocalMedia, save: saveDraft };

interface DroppedFile { file: File; directory: boolean }
export type DropFailure = { name: string; reason: string };
export interface CreatedBatch { created: StashItem[]; names: string[] }
export interface DropTarget { at: { x: number; y: number }; frameId: string | null }

export function droppedFiles(dt: DataTransfer): DroppedFile[] {
  const items = Array.from(dt.items ?? []).filter((i) => i.kind === "file");
  return items.length
    ? items.flatMap((i) => { const file = i.getAsFile(); return file ? [{ file, directory: !!i.webkitGetAsEntry?.()?.isDirectory }] : []; })
    : Array.from(dt.files ?? []).map((file) => ({ file, directory: false }));
}

const dropTypeOf = (file: File) =>
  file.type && file.type !== "application/octet-stream" ? file.type : EXT_TYPES[/\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase() ?? ""] ?? file.type;

export function splitDroppedFiles(files: readonly DroppedFile[]): { ok: File[]; refused: string[] } {
  const ok: File[] = [], refused: string[] = [];
  for (const { file, directory } of files) (directory || !file.size || file.size > (needsConvert(file) ? CONVERT_MAX_BYTES : UPLOAD_MAX_BYTES) || !(DROP_TYPES.test(dropTypeOf(file)) || needsConvert(file)) ? refused.push(file.name || "a file") : ok.push(file));
  return { ok, refused };
}

export const titleOf = (file: File) => (file.name.replace(/\.[^.]*$/, "").trim() || file.name.trim() || "Dropped file").slice(0, 200);
export const currentRequestScope = (): RequestScope => ({ workspaceId: /^\/api\/w\/([^/]+)\//.exec(appPath("/api/"))?.[1] ?? "" });

export async function ingestFiles(files: readonly File[], deps: typeof realDeps = realDeps, scope?: RequestScope): Promise<CreatedBatch & { failed: DropFailure[] }> {
  const created: StashItem[] = [], names: string[] = [], failed: DropFailure[] = [];
  for (const dropped of files) {
    const name = dropped.name || "a file", type = dropTypeOf(dropped);
    const file = type === dropped.type ? dropped : new File([dropped], dropped.name, { type, lastModified: dropped.lastModified });
    let media: Awaited<ReturnType<typeof readLocalMedia>> | null = null;
    try {
      media = await deps.read(file);
      const draft = { ...emptyDraft(), title: titleOf(file), media };
      created.push(await (scope === undefined ? deps.save(media.kind, draft, null) : deps.save(media.kind, draft, null, scope)));
      names.push(name);
    } catch (e) { failed.push({ name, reason: errMsg(e) }); }
    finally { releasePreview(media); }
  }
  return { created, names, failed };
}

export async function recheckCreated(batch: CreatedBatch, read: (id: string, signal: AbortSignal) => Promise<StashItem | null>, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<CreatedBatch & { failed: DropFailure[] }> {
  const results: ({ item: StashItem | null } | { reason: string })[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(READ_BACK_AT_ONCE, batch.created.length) }, async () => {
    while (next < batch.created.length) { const i = next++; results[i] = await readOne(batch.created[i]!.id, read, opts.signal, opts.timeoutMs ?? READ_BACK_MS); }
  }));
  const out: CreatedBatch & { failed: DropFailure[] } = { created: [], names: [], failed: [] };
  batch.created.forEach((item, i) => {
    const name = batch.names[i] ?? item.title, r = results[i]!;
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
  const timer = setTimeout(() => (ctl.abort(), quit("timed out reading it back")), ms), onStop = () => (ctl.abort(), quit("the drop was discarded"));
  if (stop?.aborted) onStop(); else stop?.addEventListener("abort", onStop);
  try { return { item: await Promise.race([read(id, ctl.signal), ended]) }; }
  catch (e) { return { reason: errMsg(e) }; }
  finally { clearTimeout(timer); stop?.removeEventListener("abort", onStop); }
}

export function planRow(at: { x: number; y: number }, sizes: readonly { width: number; height?: number }[], limit = WORLD_LIMIT, gap = DROP_GAP): ({ x: number; y: number } | null)[] {
  if (!sizes.length) return [];
  const span = sizes.reduce((sum, s, i) => sum + s.width + (i ? gap : 0), 0), half = Math.max(0, ...sizes.map((s) => s.height ?? 0)) / 2;
  const y = Math.max(-limit + half, Math.min(at.y, limit - half));
  let edge = Math.max(-limit, Math.min(at.x - sizes[0]!.width / 2, limit - span));
  return sizes.map((s) => { const left = edge; edge += s.width + gap; return span <= 2 * limit || left + s.width <= limit ? { x: left + s.width / 2, y } : null; });
}

export function placeDropped(doc: Y.Doc, items: readonly StashItem[], target: DropTarget): { ids: string[]; skipped: string[]; intoFrame: boolean } {
  const frame = target.frameId ? getFrame(doc, target.frameId) : null;
  if (frame && !frame.locked) {
    const r = dropIntoFrame(doc, frame.id, items, target.at);
    return { ids: r.ids, skipped: r.skipped.map((s) => `${s.title}: ${s.reason}`), intoFrame: true };
  }
  const caches = items.map(cacheFromItem), spots = planRow(target.at, caches.map((cache) => placedSize({ cache })));
  const ids: string[] = [], skipped = items.flatMap((item, i) => (spots[i] ? [] : [`${item.title}: outside the canvas`]));
  if (skipped.length < items.length)
    doc.transact(() => { items.forEach((item, i) => { if (spots[i]) ids.push(ops.placeItem(doc, { itemId: item.id, itemKind: item.kind, x: spots[i]!.x, y: spots[i]!.y, cache: caches[i]! }, LOCAL)); }); }, LOCAL);
  return { ids, skipped, intoFrame: false };
}

export function dropNotice(refused: readonly string[], failed: readonly { name: string; reason: string }[], skipped: readonly string[] = []): string | null {
  const parts = [refused.length && `not added ${refused.join(", ")} (${DROP_HINT})`, failed.length && `failed ${failed.map((f) => `${f.name} (${f.reason})`).join(", ")}`, skipped.length && `not placed ${skipped.join("; ")}`].filter(Boolean);
  return parts.length ? `Drop: ${parts.join("; ")}` : null;
}

export const hasFiles = (dt: DataTransfer | null) => !!dt && Array.from(dt.types ?? []).includes("Files");

export function installFileDropGuard(target: Window = window): () => void {
  const guard = (e: Event) => {
    const de = e as DragEvent;
    if (!hasFiles(de.dataTransfer) || (de.target as Element | null)?.closest?.("input[type=file]")) return;
    de.preventDefault();
    if (de.type === "dragover" && de.dataTransfer) de.dataTransfer.dropEffect = "copy";
  };
  return on([target, "dragover", guard, true], [target, "drop", guard, true]);
}
