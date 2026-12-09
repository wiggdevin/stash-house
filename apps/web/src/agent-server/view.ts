import type { StoreScope } from "@stash/schema";
import { getStore as scopedStore,getIdentityStore,liveAgentRun } from "@stash/data";
/**
 * view_items on the server (owner: Agent-A): an item (or part) to a small JPEG the model can look at.
 * The file comes from resolveItemImage, the same rule as generation sources (library or store media only, no
 * traversal, remote refs refused). It is downscaled to VIEW_MAX_SIDE px with macOS `sips` (execFile, fixed argv, no
 * shell, temp folder, timeout). sharp is not a dependency of apps/web, so it is not used. Caps: VIEW_MAX_ITEMS per
 * call, VIEW_MAX_BYTES per call, VIEW_MAX_CALLS per run.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findItem } from "@/library/server/catalog";
import {RequestScopeError} from "@/lib/auth/errors";
import { AgentHttpError } from "./errors";
import { inspectImage } from "./providers/types";
import { resolveItemImage } from "./sources";
import type { LiveRun } from "./state";

export const VIEW_MAX_ITEMS = 6;
export const VIEW_MAX_SIDE = 1024;
export const VIEW_MAX_BYTES = 1_500_000;
export const VIEW_MAX_CALLS = 8;
const SIPS = "/usr/bin/sips";
const SIPS_TIMEOUT_MS = 15_000;
/** Source files larger than this are skipped before sips decodes them. */
export const VIEW_MAX_INPUT_BYTES = 60 * 1024 * 1024;

export interface ViewedImage {
  itemId: string;
  part: string | null;
  title: string;
  width: number;
  height: number;
  mimeType: "image/jpeg";
  data: string;
}

export interface ViewResult {
  images: ViewedImage[];
  skipped: { itemId: string; part: string | null; reason: string }[];
}

/** Downscale one local image to a JPEG of at most VIEW_MAX_SIDE px on the long side. */
export async function downscale(file: string, signal?: AbortSignal): Promise<Uint8Array> {
  if (process.platform !== "darwin") throw new AgentHttpError(501, "no image downscaler on this machine (sips is macOS only)");
  if ((await stat(file)).size > VIEW_MAX_INPUT_BYTES) throw new AgentHttpError(413, "the image file is too large to view");
  signal?.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "stash-view-"));
  const out = join(dir, "view.jpg");
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        SIPS,
        ["-Z", String(VIEW_MAX_SIDE), "-s", "format", "jpeg", "-s", "formatOptions", "75", file, "--out", out],
        { timeout: SIPS_TIMEOUT_MS, killSignal: "SIGKILL", signal, env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv, maxBuffer: 64 * 1024 },
        (err) => (err ? reject(err) : resolve()),
      );
    });
    // Checked before it is read into memory: a result past the per-call cap is never buffered.
    if ((await stat(out)).size > VIEW_MAX_BYTES) throw new AgentHttpError(413, "the downscaled image is over the byte cap");
    return new Uint8Array(await readFile(out));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

const reasonOf = (e: unknown) => (e instanceof AgentHttpError ? e.message : "the image could not be read");

/** Count the call against the run, then resolve and downscale each item in order, inside the byte cap. */
export async function viewItems(storeScope: StoreScope,
  run: LiveRun,
  items: readonly { itemId: string; part?: string | null }[],
  shrink: (file: string, signal?: AbortSignal) => Promise<Uint8Array> = downscale,
  signal?: AbortSignal,
): Promise<ViewResult> {
  const authority=()=>process.env.STASH_AUTH_MODE!=="google"||!!liveAgentRun(getIdentityStore(),run.runId);
  if(!authority())throw new RequestScopeError(403);
  // A run whose model has no vision never gets view_items; this is checked here too, not only by the CLI.
  if (run.tools && !run.tools.has("view_items")) throw new AgentHttpError(403, "this run has no view_items tool");
  if ((run.views ?? 0) >= VIEW_MAX_CALLS) throw new AgentHttpError(429, `this run may call view_items at most ${VIEW_MAX_CALLS} times`);
  run.views = (run.views ?? 0) + 1;
  const out: ViewResult = { images: [], skipped: [] };
  let bytes = 0;
  for (const it of items.slice(0, VIEW_MAX_ITEMS)) {
    if(!authority())throw new RequestScopeError(403);
    if (signal?.aborted || run.closed) throw new AgentHttpError(409, "the run has ended");
    const part = it.part ?? null;
    const skip = (reason: string) => out.skipped.push({ itemId: it.itemId, part, reason });
    const item = findItem(it.itemId, scopedStore(storeScope));
    if (!item) {
      skip("item not found");
      continue;
    }
    try {
      const src = resolveItemImage(item, part,scopedStore(storeScope));
      const jpeg = await shrink(src.file, signal);
      if(!authority())throw new RequestScopeError(403);
      const info = inspectImage(jpeg);
      // The label says JPEG, so it must be one, inside the side cap.
      if (!info || info.mime !== "image/jpeg" || Math.max(info.width, info.height) > VIEW_MAX_SIDE) {
        skip("the downscaled image is not valid");
        continue;
      }
      if (bytes + jpeg.byteLength > VIEW_MAX_BYTES) {
        skip("the byte cap for one call is reached; view it in another call");
        continue;
      }
      bytes += jpeg.byteLength;
      out.images.push({ itemId: item.id, part, title: item.title, width: info.width, height: info.height, mimeType: "image/jpeg", data: Buffer.from(jpeg).toString("base64") });
    } catch (e) {
      if (e instanceof RequestScopeError || e instanceof AgentHttpError && e.status === 501) throw e;
      if (signal?.aborted) throw new AgentHttpError(409, "the run has ended");
      skip(reasonOf(e));
    }
  }
  return out;
}
