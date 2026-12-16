"use client";
import { appPath } from "@stash/schema";
/**
 * Browser side of /new: read a picked file (size, duration, a poster frame for video), upload files and post the
 * item. Uses its own fetch calls so the library api-client stays untouched.
 */
import {
  ItemMutationResponseSchema,
  UploadResponseSchema,
  mediaUrl,
  type CreatableKind,
  type MediaRef,
  type StashItem,
} from "@stash/schema";
import { toCreateInput, uploadsOf, type Draft, type LocalMedia, type Resolve } from "./draft";

const IMAGE_TYPES = /^image\/(jpeg|png|webp|gif|avif)$/;
const VIDEO_TYPES = /^video\/(mp4|webm|quicktime)$/;
/** A video that never seeks (bad codec, stalled decode) gives up on the poster after this long. */
export const GRAB_FRAME_TIMEOUT_MS = 10_000;

/** Revoke the blob: URLs of a picked file that is no longer used. */
export function releasePreview(m: LocalMedia | null | undefined): void {
  if (!m) return;
  URL.revokeObjectURL(m.previewUrl);
  if (m.poster) URL.revokeObjectURL(m.poster.previewUrl);
}

export async function readLocalMedia(file: File): Promise<LocalMedia> {
  const previewUrl = URL.createObjectURL(file);
  if (IMAGE_TYPES.test(file.type)) {
    const img = new Image();
    img.src = previewUrl;
    await img.decode().catch(() => undefined);
    return { file, previewUrl, kind: "image", width: img.naturalWidth || null, height: img.naturalHeight || null, durationS: null, poster: null };
  }
  if (VIDEO_TYPES.test(file.type)) {
    const { width, height, durationS, poster } = await grabFrame(previewUrl);
    return { file, previewUrl, kind: "video", width, height, durationS, poster };
  }
  URL.revokeObjectURL(previewUrl);
  throw new Error("Use a jpg, png, webp, gif, avif, mp4, webm or mov file.");
}

/** Size, duration and a JPEG of an early frame, for the poster. */
function grabFrame(src: string): Promise<{ width: number | null; height: number | null; durationS: number | null; poster: LocalMedia["poster"] }> {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    let done = false;
    const timer = setTimeout(() => finish(null), GRAB_FRAME_TIMEOUT_MS);
    const finish = (poster: LocalMedia["poster"]) => {
      if (done) {
        if (poster) URL.revokeObjectURL(poster.previewUrl);
        return;
      }
      done = true;
      clearTimeout(timer);
      v.onerror = v.onloadedmetadata = v.onseeked = null;
      resolve({
        width: v.videoWidth || null,
        height: v.videoHeight || null,
        durationS: Number.isFinite(v.duration) ? v.duration : null,
        poster,
      });
    };
    v.onerror = () => finish(null);
    v.onloadedmetadata = () => {
      v.currentTime = Math.min(0.5, (v.duration || 1) / 2);
    };
    v.onseeked = () => {
      const c = document.createElement("canvas");
      c.width = v.videoWidth;
      c.height = v.videoHeight;
      const ctx = c.getContext("2d");
      if (!ctx || !c.width) return finish(null);
      ctx.drawImage(v, 0, 0);
      c.toBlob(
        (blob) => {
          if (!blob) return finish(null);
          const file = new File([blob], "poster.jpg", { type: "image/jpeg" });
          finish({ file, previewUrl: URL.createObjectURL(blob) });
        },
        "image/jpeg",
        0.86,
      );
    };
    v.src = src;
  });
}

async function errorOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: string; detail?: unknown } | null;
  if (body?.detail && Array.isArray(body.detail)) {
    return (body.detail as { path?: unknown[]; message?: string }[]).map((i) => `${(i.path ?? []).join(".")}: ${i.message}`).join("; ");
  }
  return body?.error ?? `${res.status} ${res.statusText}`;
}

/**
 * The workspace a request goes to. Left out (as /new does), the address at the time of each request decides. Given,
 * it is fixed for the whole job: `""` is the unscoped (personal) API, whatever the address says by then.
 */
export type RequestScope = { readonly workspaceId: string };

async function upload(file: File, scope?: RequestScope): Promise<MediaRef> {
  const form = new FormData();
  form.set("file", file);
  const res = await fetch(appPath("/api/uploads", scope), { method: "POST", body: form });
  if (!res.ok) throw new Error(`Upload failed: ${await errorOf(res)}`);
  return UploadResponseSchema.parse(await res.json()).media;
}

/**
 * Files already uploaded in this page, so a retry after a failed create does not upload them again.
 * A draft abandoned after its uploads leaves those files in the store (no server-side sweep yet).
 */
const uploaded = new WeakMap<File, MediaRef>();
/** The same, for an explicit scope: an upload is reused only in the workspace it went to. */
const uploadedIn = new WeakMap<File, Map<string, MediaRef>>();

/** A file name for a fetched image: the address's last segment when it looks like a file, else the stored name. */
function fetchedName(address: string, storedPath: string): string {
  let last = "";
  try {
    last = decodeURIComponent(new URL(address).pathname.split("/").filter(Boolean).at(-1) ?? "");
  } catch {
    // A bad escape: use the stored name.
  }
  return /^[^/\\]{1,120}\.(?:png|jpe?g|webp|gif|avif)$/i.test(last) ? last : (storedPath.split("/").at(-1) ?? "image");
}

/**
 * Save by web address (Spec 3E): the server fetches the image and stores it as an upload (POST /api/uploads/from-url),
 * then the browser reads the stored copy like a picked file. The upload is recorded, so saving does not upload it again.
 */
export async function fetchImageFromUrl(address: string, signal?: AbortSignal): Promise<LocalMedia> {
  const res = await fetch(appPath("/api/uploads/from-url"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: address }),
    signal,
  });
  if (!res.ok) throw new Error(`Could not fetch that image: ${await errorOf(res)}.`);
  const stored = UploadResponseSchema.parse(await res.json());
  if (stored.kind !== "image") throw new Error("That address is not an image.");
  const copy = await fetch(mediaUrl(stored.media), { signal });
  if (!copy.ok) throw new Error("Could not read the fetched image.");
  const file = new File([await copy.blob()], fetchedName(address, stored.media.path), { type: stored.mime });
  uploaded.set(file, stored.media);
  return readLocalMedia(file);
}

/** Upload the files the item references (each once per page), then create the item (and its save) in one request. */
export async function saveDraft(kind: CreatableKind, draft: Draft, boardId: string | null, scope?: RequestScope): Promise<StashItem> {
  const refs = new Map<File, MediaRef>();
  for (const f of uploadsOf(kind, draft)) {
    const inScope = scope === undefined ? null : (uploadedIn.get(f) ?? uploadedIn.set(f, new Map()).get(f)!);
    const key = scope?.workspaceId ?? "";
    let ref = inScope ? inScope.get(key) : uploaded.get(f);
    if (!ref) {
      ref = await upload(f, scope);
      if (inScope) inScope.set(key, ref);
      else uploaded.set(f, ref);
    }
    refs.set(f, ref);
  }
  const resolve: Resolve = (m, which) => {
    const f = which === "poster" ? m.poster?.file : m.file;
    const ref = f ? refs.get(f) : undefined;
    if (!ref) throw new Error("file was not uploaded");
    return ref;
  };
  const res = await fetch(appPath("/api/items", scope), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(toCreateInput(kind, draft, resolve, boardId)),
  });
  if (!res.ok) throw new Error(await errorOf(res));
  return ItemMutationResponseSchema.parse(await res.json()).item;
}
