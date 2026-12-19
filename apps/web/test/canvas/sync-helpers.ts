import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc } from "@stash/doc";
import { fixtureGrant, startTestSync } from "../../../sync/test/fixture";
import type { SyncServerHandle } from "../../../sync/src/server";

export type CleanupList = (() => unknown)[];

export async function drainCleanups(cleanups: CleanupList) {
  while (cleanups.length) await cleanups.pop()!();
}

export async function until(cond: () => boolean, what: string, ms = 8000, tick?: () => Promise<void>) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await (tick ? tick() : new Promise((r) => setTimeout(r, 20)));
  }
}

export async function startTempSync(
  cleanups: CleanupList,
  prefix: string,
  opts: Partial<Parameters<typeof startTestSync>[0]> = {},
): Promise<SyncServerHandle> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const s = await startTestSync({ dbPath: join(dir, "canvas.db"), ...opts });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => s.stop());
  return s;
}

export function connectPeer(cleanups: CleanupList, port: number, canvasId: string, workspace = "personal", doc = createCanvasDoc()) {
  const closed: string[] = [];
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${port}`,
    name: canvasDocName(workspace, canvasId),
    token: fixtureGrant(canvasId).token,
    document: doc,
  });
  provider.on("close", ({ event }: { event: { code?: number; reason: string } }) => closed.push(`${event.code ?? ""} ${event.reason}`.trim()));
  cleanups.push(() => provider.destroy());
  return { doc, provider, closed };
}

export const settled = (p: HocuspocusProvider) => p.isSynced && p.unsyncedChanges === 0;

export function grantResponse(url: string) {
  const m = /^\/api\/(?:w\/([^/]+)\/)?canvases\/([^/]+)\/sync-grant$/.exec(url);
  if (!m) return null;
  const g = fixtureGrant(decodeURIComponent(m[2]!));
  return Response.json({ token: g.token, documentName: g.name, expiresAt: g.expiresAt });
}
