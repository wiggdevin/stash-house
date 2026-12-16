"use client";

import { mediaUrl, type StashItem } from "@stash/schema";
import { Copy, Download } from "lucide-react";
import type { DragEvent } from "react";
import { useScopedPath } from "@/lib/auth/scoped-tags";
import { showToast } from "./Toast";

type MediaFile = { url: string; name: string; imageType: string | null };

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
  const ext = /\.(png|jpe?g|webp|gif|avif|mp4|webm|mov)$/i.exec(ref.path)?.[1]?.toLowerCase();
  if (!ext) return null;
  // Control, path, and bidi/format characters never reach the filename.
  const title = item.title.replace(/[\x00-\x1f<>:"/\\|?*\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/\.(svg\.png|svg|png|jpe?g|webp|gif|avif|mp4|webm|mov)$/i, "").replace(/^\.+|[. ]+$/g, "");
  const stem = Array.from(title).slice(0, 60).join("").replace(/[. ]+$/, "");
  return {
    url: scoped(mediaUrl(ref)),
    name: `${stem || "Stash"}.${ext}`,
    imageType: item.kind === "video" ? null : `image/${ext === "jpg" ? "jpeg" : ext}`,
  };
}

export function dragMedia(event: DragEvent, file: MediaFile) {
  if (!file.imageType || !(event.target instanceof HTMLImageElement)) return;
  const url = new URL(file.url, window.location.origin).href;
  event.dataTransfer.setData("DownloadURL", `${file.imageType}:${file.name}:${url}`);
  event.dataTransfer.setData("text/uri-list", url);
}

async function png(url: string): Promise<Blob> {
  const response = await fetch(url, { mode: "same-origin" });
  if (!response.ok) throw new Error("Media unavailable");
  const blob = await response.blob();
  if (blob.type === "image/png") return blob;
  // Decoding the file as a bitmap takes the first frame, independent of GIF playback.
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas unavailable");
    context.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((result) => result ? resolve(result) : reject(new Error("PNG encoding failed")), "image/png"));
  } finally {
    bitmap.close();
  }
}

async function copyImage(url: string) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    showToast({ tone: "error", message: "Image copying is unavailable in this browser. Use Download instead." });
    return;
  }
  // A browser reports a rejected PNG promise as a refused write, so record our own failure first.
  let failed = false;
  const data = png(url).catch((error: unknown) => { failed = true; throw error; });
  try {
    // Start the write during the click, while the browser still grants user activation.
    await navigator.clipboard.write([new ClipboardItem({ "image/png": data })]);
    showToast({ message: "Copied", durationMs: 1800 });
  } catch (error) {
    // A refused write can leave the browser without a consumer for the PNG promise.
    void data.catch(() => {});
    const refused = !failed && error instanceof DOMException && error.name === "NotAllowedError";
    showToast({ tone: "error", message: refused
      ? "Clipboard access denied. Allow clipboard access or use Download."
      : "Couldn’t copy the image. Try Download instead." });
  }
}

const action = "inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-full bg-gray-900 px-3 text-sm font-medium text-white hover:bg-gray-800 sm:px-4";

export function MediaActions({ file }: { file: MediaFile }) {
  return (
    <>
      {file.imageType && (
        <button type="button" aria-label="Copy image" title="Copy image" className={action} onClick={() => copyImage(file.url)}>
          <Copy aria-hidden size={18} strokeWidth={2.15} /><span className="hidden sm:inline">Copy image</span>
        </button>
      )}
      <a href={file.url} download={file.name} aria-label="Download" title="Download" className={action}>
        <Download aria-hidden size={18} strokeWidth={2.15} /><span className="hidden sm:inline">Download</span>
      </a>
    </>
  );
}
