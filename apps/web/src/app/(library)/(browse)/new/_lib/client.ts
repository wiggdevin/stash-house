"use client";
import { appPath, ItemMutationResponseSchema, mediaUrl, UploadResponseSchema, type CreatableKind, type MediaRef, type StashItem } from "@stash/schema";
import { readablePicture } from "@/library/convert-picture";
import { toCreateInput, uploadsOf, type Draft, type LocalMedia, type Resolve } from "./draft";

export const GRAB_FRAME_TIMEOUT_MS = 10_000;
export type RequestScope = { readonly workspaceId: string };
const uploaded = new WeakMap<File, MediaRef>(), uploadedIn = new WeakMap<File, Map<string, MediaRef>>();

export function releasePreview(m: LocalMedia | null | undefined): void {
  if (!m) return;
  URL.revokeObjectURL(m.previewUrl);
  if (m.poster) URL.revokeObjectURL(m.poster.previewUrl);
}

export async function readLocalMedia(picked: File): Promise<LocalMedia> {
  const file = await readablePicture(picked);
  const previewUrl = URL.createObjectURL(file);
  if (/^image\/(jpeg|png|webp|gif|avif)$/.test(file.type)) {
    const img = Object.assign(new Image(), { src: previewUrl });
    await img.decode().catch(() => undefined);
    return { file, previewUrl, kind: "image", width: img.naturalWidth || null, height: img.naturalHeight || null, durationS: null, poster: null };
  }
  if (/^video\/(mp4|webm|quicktime)$/.test(file.type)) return { file, previewUrl, kind: "video", ...(await grabFrame(previewUrl)) };
  URL.revokeObjectURL(previewUrl);
  throw new Error("Use a jpg, png, webp, gif, avif, heic, tiff, bmp, mp4, webm or mov file.");
}

function grabFrame(src: string): Promise<{ width: number | null; height: number | null; durationS: number | null; poster: LocalMedia["poster"] }> {
  return new Promise((resolve) => {
    const v = Object.assign(document.createElement("video"), { muted: true, playsInline: true, preload: "auto" });
    let done = false;
    const timer = setTimeout(() => finish(null), GRAB_FRAME_TIMEOUT_MS);
    const finish = (poster: LocalMedia["poster"]) => {
      if (done) { if (poster) URL.revokeObjectURL(poster.previewUrl); return; }
      done = true; clearTimeout(timer); v.onerror = v.onloadedmetadata = v.onseeked = null;
      resolve({ width: v.videoWidth || null, height: v.videoHeight || null, durationS: Number.isFinite(v.duration) ? v.duration : null, poster });
    };
    v.onerror = () => finish(null);
    v.onloadedmetadata = () => { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); };
    v.onseeked = () => {
      const c = Object.assign(document.createElement("canvas"), { width: v.videoWidth, height: v.videoHeight }), ctx = c.getContext("2d");
      if (!ctx || !c.width) return finish(null);
      ctx.drawImage(v, 0, 0);
      c.toBlob((b) => finish(b ? { file: new File([b], "poster.jpg", { type: "image/jpeg" }), previewUrl: URL.createObjectURL(b) } : null), "image/jpeg", 0.86);
    };
    v.src = src;
  });
}

async function errorOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: string; detail?: unknown; code?: string } | null;
  if (res.status === 409 && body?.code === "smart_board") return "Nothing was saved. Choose a regular board or save to the library.";
  if (Array.isArray(body?.detail)) return (body.detail as { path?: unknown[]; message?: string }[]).map((i) => `${(i.path ?? []).join(".")}: ${i.message}`).join("; ");
  return body?.error ?? `${res.status} ${res.statusText}`;
}

async function upload(file: File, scope?: RequestScope): Promise<MediaRef> {
  const form = new FormData(); form.set("file", file);
  const res = await fetch(appPath("/api/uploads", scope), { method: "POST", body: form });
  if (!res.ok) throw new Error(`Upload failed: ${await errorOf(res)}`);
  return UploadResponseSchema.parse(await res.json()).media;
}

function fetchedName(address: string, storedPath: string): string {
  let last = "";
  try { last = decodeURIComponent(new URL(address).pathname.split("/").filter(Boolean).at(-1) ?? ""); } catch { /* fallback */ }
  return /^[^/\\]{1,120}\.(?:png|jpe?g|webp|gif|avif)$/i.test(last) ? last : (storedPath.split("/").at(-1) ?? "image");
}

export async function fetchImageFromUrl(address: string, signal?: AbortSignal): Promise<LocalMedia> {
  const res = await fetch(appPath("/api/uploads/from-url"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: address }), signal });
  if (!res.ok) throw new Error(`Could not fetch that image: ${await errorOf(res)}.`);
  const stored = UploadResponseSchema.parse(await res.json());
  if (stored.kind !== "image") throw new Error("That address is not an image.");
  const copy = await fetch(mediaUrl(stored.media), { signal });
  if (!copy.ok) throw new Error("Could not read the fetched image.");
  const file = new File([await copy.blob()], fetchedName(address, stored.media.path), { type: stored.mime });
  uploaded.set(file, stored.media);
  return readLocalMedia(file);
}

export async function saveDraft(kind: CreatableKind, draft: Draft, boardId: string | null, scope?: RequestScope): Promise<StashItem> {
  const refs = new Map<File, MediaRef>();
  for (const f of uploadsOf(kind, draft)) {
    const inScope = scope === undefined ? null : (uploadedIn.get(f) ?? uploadedIn.set(f, new Map()).get(f)!);
    const k = scope?.workspaceId ?? "";
    let ref = inScope ? inScope.get(k) : uploaded.get(f);
    if (!ref) { ref = await upload(f, scope); if (inScope) inScope.set(k, ref); else uploaded.set(f, ref); }
    refs.set(f, ref);
  }
  const resolve: Resolve = (m, which) => { const f = which === "poster" ? m.poster?.file : m.file, ref = f ? refs.get(f) : undefined; if (!ref) throw new Error("file was not uploaded"); return ref; };
  const res = await fetch(appPath("/api/items", scope), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(toCreateInput(kind, draft, resolve, boardId)) });
  if (!res.ok) throw new Error(await errorOf(res));
  return ItemMutationResponseSchema.parse(await res.json()).item;
}
