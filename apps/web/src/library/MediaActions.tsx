"use client";
import { mediaUrl, type StashItem } from "@stash/schema";
import { Copy, Download } from "lucide-react";
import type { DragEvent } from "react";
import { useScopedPath } from "@/lib/auth/scoped-tags";
import { showToast } from "./Toast";

type MediaFile = { url: string; name: string; imageType: string | null };
const EXT_RE = /\.(png|jpe?g|webp|gif|avif|mp4|webm|mov)$/i;

export function useMediaFile(item: StashItem): MediaFile | null {
  const scoped = useScopedPath();
  if (item.kind !== "image" && item.kind !== "gif" && item.kind !== "video") return null;
  let ref = item.payload.media;
  if (ref.root === "remote") return null;
  if (/\.svg$/i.test(ref.path)) {
    const render = item.cover?.media;
    if (!render || render.root === "remote" || !/\.svg\.png$/i.test(render.path)) return null;
    ref = render;
  }
  const ext = EXT_RE.exec(ref.path)?.[1]?.toLowerCase();
  if (!ext) return null;
  const title = item.title.replace(/[\x00-\x1f<>:"/\\|?*\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/\.(svg\.png|svg|png|jpe?g|webp|gif|avif|mp4|webm|mov)$/i, "").replace(/^\.+|[. ]+$/g, "");
  const stem = Array.from(title).slice(0, 60).join("").replace(/[. ]+$/, "");
  return { url: scoped(mediaUrl(ref)), name: `${stem || "Stash"}.${ext}`, imageType: item.kind === "video" ? null : `image/${ext === "jpg" ? "jpeg" : ext}` };
}

export function dragMedia(event: DragEvent, file: MediaFile) {
  if (!file.imageType || !(event.target instanceof HTMLImageElement)) return;
  const url = new URL(file.url, window.location.origin).href;
  event.dataTransfer.setData("DownloadURL", `${file.imageType}:${file.name}:${url}`);
  event.dataTransfer.setData("text/uri-list", url);
}

async function png(url: string): Promise<Blob> {
  const res = await fetch(url, { mode: "same-origin" });
  if (!res.ok) throw new Error("Media unavailable");
  const blob = await res.blob();
  if (blob.type === "image/png") return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = Object.assign(document.createElement("canvas"), { width: bitmap.width, height: bitmap.height });
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((r) => (r ? resolve(r) : reject(new Error("PNG encoding failed"))), "image/png"));
  } finally { bitmap.close(); }
}

async function copyImage(url: string) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    return showToast({ tone: "error", message: "Image copying is unavailable in this browser. Use Download instead." });
  }
  let failed = false;
  const data = png(url).catch((e: unknown) => { failed = true; throw e; });
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": data })]);
    showToast({ message: "Copied", durationMs: 1800 });
  } catch (e) {
    void data.catch(() => {});
    const refused = !failed && e instanceof DOMException && e.name === "NotAllowedError";
    showToast({ tone: "error", message: refused ? "Clipboard access denied. Allow clipboard access or use Download." : "Couldn’t copy the image. Try Download instead." });
  }
}

const action = "inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-full bg-gray-900 px-3 text-sm font-medium text-white hover:bg-gray-800 sm:px-4";
export function MediaActions({ file }: { file: MediaFile }) {
  return (
    <>
      {file.imageType && <button type="button" aria-label="Copy image" title="Copy image" className={action} onClick={() => copyImage(file.url)}><Copy aria-hidden size={18} strokeWidth={2.15} /><span className="hidden sm:inline">Copy image</span></button>}
      <a href={file.url} download={file.name} aria-label="Download" title="Download" className={action}><Download aria-hidden size={18} strokeWidth={2.15} /><span className="hidden sm:inline">Download</span></a>
    </>
  );
}
