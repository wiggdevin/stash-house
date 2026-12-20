import { HttpUrlSchema, ReferenceTypeSchema, UPLOAD_MAX_BYTES, unreviewedRights, type StashItem, type StoreScope } from "@stash/schema";
import { buildUserItem, credentialBytesToday, deleteUploads, getStore, releaseCredentialBytes, reserveCredentialBytes, saveUpload, sniffUpload, touchCredential, UploadError, type Credential } from "@stash/data";
import { z } from "zod";

/** Removes uploads during cleanup; a failure is logged, never thrown over the error or result being returned. */
function discardUploads(paths: string[], store: Parameters<typeof deleteUploads>[1]): void {
  try { deleteUploads(paths, store); } catch (e) { console.warn(`stash: could not remove uploads ${paths.join(", ")}:`, e); }
}

const EXT_SOURCE = "extension", IDEMPOTENT_MS = 24 * 60 * 60_000, SAVES_PER_MIN = 60, RATE_KEY = Symbol.for("stash.ext.save-rate");
export const REPLAY_HEADER = "x-stash-client-save-id", FORM_OVERHEAD = 64 * 1024;
export const EXT_LIMITS = { bodyMax: UPLOAD_MAX_BYTES + FORM_OVERHEAD, imageMax: 25 * 1024 * 1024, videoMax: UPLOAD_MAX_BYTES, dailyBytes: 2 * 1024 * 1024 * 1024 };
export const SAVE_METHODS = ["menu", "panel", "hover", "capture-visible", "capture-full", "capture-region"] as const;
export const quotaLeft = (scope: StoreScope, tokenId: string, now = Date.now()) => EXT_LIMITS.dailyBytes - credentialBytesToday(getStore(scope), tokenId, new Date(now));

const dim = z.number().int().positive().max(100_000).optional();
export const SaveMetaSchema = z.strictObject({
  kind: z.enum(["image", "video", "link"]), referenceType: ReferenceTypeSchema.optional(), pageUrl: HttpUrlSchema, pageTitle: z.string().max(200),
  assetUrl: HttpUrlSchema.optional(), alt: z.string().max(500).optional(), width: dim, height: dim, boardId: z.string().min(1).max(200).optional(),
  method: z.enum(SAVE_METHODS), clientSaveId: z.uuid(), extVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
});
export type SaveMeta = z.infer<typeof SaveMetaSchema>;
export class ExtSaveError extends Error { constructor(readonly status: number, message: string, readonly detail?: unknown) { super(message); } }

export const fromToken = (item: StashItem, tokenId: string) => item.provenance.source === EXT_SOURCE && item.provenance.sourceMeta.tokenId === tokenId;
export const findBySaveId = (scope: StoreScope, tokenId: string, clientSaveId: string, now = Date.now()): StashItem | null =>
  getStore(scope).listItems().find((i) => fromToken(i, tokenId) && i.provenance.sourceMeta.clientSaveId === clientSaveId && now - Date.parse(i.createdAt ?? "") < IDEMPOTENT_MS) ?? null;

export function takeSaveSlot(tokenId: string, now = Date.now()): boolean {
  const map: Map<string, number[]> = ((globalThis as typeof globalThis & { [RATE_KEY]?: Map<string, number[]> })[RATE_KEY] ??= new Map());
  const recent = (map.get(tokenId) ?? []).filter((t) => t > now - 60_000);
  if (recent.length >= SAVES_PER_MIN) return false;
  recent.push(now); map.set(tokenId, recent);
  return true;
}

export function saveFromExtension(scope: StoreScope, cred: Credential, meta: SaveMeta, file: Uint8Array | null, now = Date.now()): { item: StashItem; saves: { id: string; boardId: string }[]; already: boolean } {
  const store = getStore(scope), seen = findBySaveId(scope, cred.id, meta.clientSaveId, now);
  if (seen) return { item: seen, saves: [], already: true };
  if (meta.boardId !== undefined && !store.getBoard(meta.boardId)) throw new ExtSaveError(404, "unknown user board");
  const iso = new Date(now).toISOString(), title = meta.pageTitle.replace(/\s+/g, " ").trim().slice(0, 48).trim() || new URL(meta.pageUrl).hostname;
  const origin = { source: EXT_SOURCE, sourceUrl: meta.assetUrl ?? meta.pageUrl, sourceMeta: { pageUrl: meta.pageUrl, pageTitle: meta.pageTitle, method: meta.method, alt: meta.alt ?? null, extVersion: meta.extVersion, tokenId: cred.id, clientSaveId: meta.clientSaveId }, rights: unreviewedRights(iso.slice(0, 10)) };
  const stillLive = () => { if (!touchCredential(store, cred.id, new Date(now))) throw new ExtSaveError(401, "unauthorized"); };
  const write = (item: StashItem) => store.transaction(() => { store.putItem(item); return meta.boardId ? store.addSaves(meta.boardId, [item.id]).map((s) => ({ id: s.id, boardId: s.boardId })) : []; });
  if (meta.kind === "link") {
    if (file) throw new ExtSaveError(400, "a link save takes no file");
    stillLive();
    const item = buildUserItem({ kind: "link", title, referenceType: meta.referenceType, payload: { url: meta.assetUrl ?? meta.pageUrl } }, { now: iso, origin });
    return { item, saves: write(item), already: false };
  }
  if (!file || file.byteLength === 0) throw new ExtSaveError(400, `an ${meta.kind} save needs the file`);
  if (file.byteLength > (meta.kind === "image" ? EXT_LIMITS.imageMax : EXT_LIMITS.videoMax)) throw new ExtSaveError(413, "file too large");
  const sniffed = sniffUpload(file);
  if (!sniffed) throw new ExtSaveError(415, "only jpg, png, webp, gif, avif, mp4, webm and mov files");
  if (sniffed.kind !== meta.kind) throw new ExtSaveError(400, `the file is ${sniffed.kind === "image" ? "an image" : "a video"}, not ${meta.kind === "image" ? "an image" : "a video"}`);
  stillLive();
  if (!reserveCredentialBytes(store, cred.id, file.byteLength, EXT_LIMITS.dailyBytes, new Date(now))) throw new ExtSaveError(429, "daily upload quota used; try again tomorrow");
  let written: string | null = null;
  try {
    const saved = saveUpload(file, store); written = saved.path;
    const payload = { media: { root: "store" as const, path: saved.path }, width: meta.width ?? null, height: meta.height ?? null };
    const item = buildUserItem(meta.kind === "image" ? { kind: "image", title, referenceType: meta.referenceType, payload } : { kind: "video", title, referenceType: meta.referenceType, payload }, { now: iso, origin });
    return { item, saves: write(item), already: false };
  } catch (e) {
    if (written) discardUploads([written], store);
    releaseCredentialBytes(store, cred.id, file.byteLength, new Date(now));
    if (e instanceof UploadError) throw new ExtSaveError(e.status, e.message);
    throw e;
  }
}

export const recentSaves = (scope: StoreScope, tokenId: string, limit: number): StashItem[] =>
  getStore(scope).listItems().filter((i) => fromToken(i, tokenId)).sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "")).slice(0, limit);
