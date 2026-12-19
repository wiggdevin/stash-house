import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MediaRef } from "@stash/schema";

export const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
export const BASE = "http://127.0.0.1:5342";
export const unsnap = (url: string) => url.replace(/[?&]snap=[0-9a-f]+$/, "");
export const mctx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
export const pctx = (canvasId: string, nodeId: string) => ({ params: Promise.resolve({ canvasId, nodeId }) });
export const send = (path: string, method: string, body?: unknown) =>
  new Request(BASE + path, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
export const post = (path: string, body: unknown) => send(path, "POST", body);

export function initTempStore(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  process.env.STASH_DB = join(dir, "stash.db");
  process.env.STASH_STORE_MEDIA = join(dir, "store");
  return dir;
}

export function cleanupTempStore(close: () => void, dir: string) {
  close();
  rmSync(dir, { recursive: true, force: true });
}

export function firstLibraryImage(summaries: readonly { id: string; kind: string; cover?: { media: MediaRef } | null }[]): { id: string; media: MediaRef; path: string } {
  const img = summaries.find((s) => s.kind === "image" && s.cover?.media.root === "library");
  if (!img || img.cover?.media.root !== "library") throw new Error("the data home has no local image item");
  return { id: img.id, media: img.cover.media, path: img.cover.media.path };
}
