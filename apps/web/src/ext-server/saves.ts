import type { StoreScope } from "@stash/schema";
/**
 * Extension saves (extension.md section 4.1). The client sends a strict `meta` and, for image and video, the bytes.
 * It cannot send rights, ownership, provenance or tags: those keys fail the strict parse (400). The server sets
 * provenance `source: "extension"` and rights `unreviewed` (reference only). Page titles and URLs from websites are
 * stored as data, never rendered as HTML and never read as instructions.
 */
import { HttpUrlSchema, ReferenceTypeSchema, UPLOAD_MAX_BYTES, unreviewedRights, type StashItem } from "@stash/schema";
import { buildUserItem, credentialBytesToday, deleteUploads, getStore, releaseCredentialBytes, reserveCredentialBytes, saveUpload, sniffUpload, touchCredential, UploadError, type Credential, type Store } from "@stash/data";
import { z } from "zod";

export const EXT_SOURCE = "extension";
/** Header that carries `meta.clientSaveId`, so a replay is answered before the quota check and the body read. */
export const REPLAY_HEADER = "x-stash-client-save-id";
const IDEMPOTENT_MS = 24 * 60 * 60_000;
const SAVES_PER_MIN = 60;

/**
 * Size limits (extension.md "Caps" and 4.2): the body is cut at the video cap plus the form's overhead (the kind is
 * known only after the parse), an image may be 25 MB, and one token may upload 2 GB a UTC day. Mutable for tests.
 */
export const EXT_LIMITS = {
  bodyMax: UPLOAD_MAX_BYTES + 64 * 1024,
  imageMax: 25 * 1024 * 1024,
  videoMax: UPLOAD_MAX_BYTES,
  dailyBytes: 2 * 1024 * 1024 * 1024,
};
/** Room for the multipart framing and `meta` beside the file. */
export const FORM_OVERHEAD = 64 * 1024;

/** Bytes this token may still upload today. */
export const quotaLeft = (storeScope: StoreScope, tokenId: string, now = Date.now()) => EXT_LIMITS.dailyBytes - credentialBytesToday(getStore(storeScope), tokenId, new Date(now));

const dim = z.number().int().positive().max(100_000).optional();
/**
 * How a save was made. `hover` is the in-page button (slice 2F); the three captures are page screenshots, sent as
 * `kind: "image"` (a PNG or JPEG the server sniffs like any image).
 */
export const SAVE_METHODS = ["menu", "panel", "hover", "capture-visible", "capture-full", "capture-region"] as const;
/** `meta` of POST /api/ext/saves. */
export const SaveMetaSchema = z.strictObject({
  kind: z.enum(["image", "video", "link"]),
  referenceType: ReferenceTypeSchema.optional(),
  pageUrl: HttpUrlSchema,
  pageTitle: z.string().max(200),
  assetUrl: HttpUrlSchema.optional(),
  alt: z.string().max(500).optional(),
  width: dim,
  height: dim,
  boardId: z.string().min(1).max(200).optional(),
  method: z.enum(SAVE_METHODS),
  clientSaveId: z.uuid(),
  extVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
});
export type SaveMeta = z.infer<typeof SaveMetaSchema>;

export class ExtSaveError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

/** Item title: the page title cut to 48 characters, or the page's host name. */
export function titleFor(meta: SaveMeta): string {
  const t = meta.pageTitle.replace(/\s+/g, " ").trim().slice(0, 48).trim();
  return t || new URL(meta.pageUrl).hostname;
}

export const fromToken = (item: StashItem, tokenId: string) => item.provenance.source === EXT_SOURCE && item.provenance.sourceMeta.tokenId === tokenId;

/** The item this token already made for `clientSaveId` in the last 24 hours, or null (the replay of a save). */
export function findBySaveId(storeScope: StoreScope, tokenId: string, clientSaveId: string, now = Date.now()): StashItem | null {
  return (
    getStore(storeScope)
      .listItems()
      .find((i) => fromToken(i, tokenId) && i.provenance.sourceMeta.clientSaveId === clientSaveId && now - Date.parse(i.createdAt ?? "") < IDEMPOTENT_MS) ?? null
  );
}

type RateGlobals = Map<string, number[]>;
const RATE_KEY = Symbol.for("stash.ext.save-rate");
/** Take one of the token's 60 saves a minute; false when the minute is used up. Checked before the body is read. */
export function takeSaveSlot(tokenId: string, now = Date.now()): boolean {
  const g = globalThis as typeof globalThis & { [RATE_KEY]?: RateGlobals };
  const map: RateGlobals = (g[RATE_KEY] ??= new Map());
  const recent = (map.get(tokenId) ?? []).filter((t: number) => t > now - 60_000);
  if (recent.length >= SAVES_PER_MIN) return false;
  recent.push(now);
  map.set(tokenId, recent);
  return true;
}

/** Make the item (and save it to a board when asked). `already` is true when `clientSaveId` was seen before. */
export function saveFromExtension(storeScope: StoreScope, cred: Credential, meta: SaveMeta, file: Uint8Array | null, now = Date.now()): { item: StashItem; saves: { id: string; boardId: string }[]; already: boolean } {
  const store = getStore(storeScope);
  const seen = findBySaveId(storeScope, cred.id, meta.clientSaveId, now);
  if (seen) return { item: seen, saves: [], already: true };
  if (meta.boardId !== undefined && !store.getBoard(meta.boardId)) throw new ExtSaveError(404, "unknown user board");

  const iso = new Date(now).toISOString();
  const origin = {
    source: EXT_SOURCE,
    sourceUrl: meta.assetUrl ?? meta.pageUrl,
    sourceMeta: {
      pageUrl: meta.pageUrl,
      pageTitle: meta.pageTitle,
      method: meta.method,
      alt: meta.alt ?? null,
      extVersion: meta.extVersion,
      tokenId: cred.id,
      clientSaveId: meta.clientSaveId,
    },
    rights: unreviewedRights(iso.slice(0, 10)),
  };
  const title = titleFor(meta);

  // The token is checked again right before the write: a revoke or expiry during the upload refuses the save.
  const stillLive = () => {
    if (!touchCredential(store, cred.id, new Date(now))) throw new ExtSaveError(401, "unauthorized");
  };

  // The item and its board save are one write: a failed board save leaves no item behind.
  const write = (item: StashItem) =>
    store.transaction(() => {
      store.putItem(item);
      return meta.boardId ? store.addSaves(meta.boardId, [item.id]).map((s) => ({ id: s.id, boardId: s.boardId })) : [];
    });

  if (meta.kind === "link") {
    if (file) throw new ExtSaveError(400, "a link save takes no file");
    stillLive();
    const item = buildUserItem({ kind: "link", title, referenceType: meta.referenceType, payload: { url: meta.assetUrl ?? meta.pageUrl } }, { now: iso, origin });
    return { item, saves: write(item), already: false };
  }
  if (!file || file.byteLength === 0) throw new ExtSaveError(400, `an ${meta.kind} save needs the file`);
  if (file.byteLength > (meta.kind === "image" ? EXT_LIMITS.imageMax : EXT_LIMITS.videoMax)) throw new ExtSaveError(413, "file too large");
  // The type is sniffed before anything is written, so a refused file leaves no upload behind.
  const sniffed = sniffUpload(file);
  if (!sniffed) throw new ExtSaveError(415, "only jpg, png, webp, gif, avif, mp4, webm and mov files");
  if (sniffed.kind !== meta.kind) throw new ExtSaveError(400, `the file is ${sniffed.kind === "image" ? "an image" : "a video"}, not ${meta.kind === "image" ? "an image" : "a video"}`);
  stillLive();
  if (!reserveCredentialBytes(store, cred.id, file.byteLength, EXT_LIMITS.dailyBytes, new Date(now))) throw new ExtSaveError(429, "daily upload quota used; try again tomorrow");
  // From here a failure gives the bytes back and removes the file this call wrote (no orphan upload, no lost quota).
  let written: string | null = null;
  try {
    const saved = saveUpload(file, store);
    written = saved.path;
    const media = { root: "store" as const, path: saved.path };
    const size = { width: meta.width ?? null, height: meta.height ?? null };
    const item =
      meta.kind === "image"
        ? buildUserItem({ kind: "image", title, referenceType: meta.referenceType, payload: { media, ...size } }, { now: iso, origin })
        : buildUserItem({ kind: "video", title, referenceType: meta.referenceType, payload: { media, ...size } }, { now: iso, origin });
    return { item, saves: write(item), already: false };
  } catch (e) {
    if (written) deleteUploads([written], store);
    releaseCredentialBytes(store, cred.id, file.byteLength, new Date(now));
    if (e instanceof UploadError) throw new ExtSaveError(e.status, e.message);
    throw e;
  }
}

/** This token's saves, newest first. */
export function recentSaves(storeScope: StoreScope, tokenId: string, limit: number): StashItem[] {
  return getStore(storeScope)
    .listItems()
    .filter((i) => fromToken(i, tokenId))
    .sort((a, b) => ((b.createdAt ?? "") > (a.createdAt ?? "") ? 1 : (b.createdAt ?? "") < (a.createdAt ?? "") ? -1 : 0))
    .slice(0, limit);
}
