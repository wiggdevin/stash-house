// @vitest-environment node
/**
 * Canvas batch C1 (lead check): detach now moves the copy to a fresh id (a delete and a create in one step). This
 * proves the real apps/sync server accepts that step: the other tab gets the detached copy, and no tab is closed.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, LOCAL, ops } from "@stash/doc";
import * as Y from "yjs";
import { afterEach, expect, it } from "vitest";
import { fixtureGrant, startTestSync } from "../../../sync/test/fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function until(cond: () => boolean, what: string, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function peer(port: number, canvasId: string, closes: string[]) {
  const doc = createCanvasDoc();
  const p = new HocuspocusProvider({
    url: `ws://127.0.0.1:${port}`,
    name: canvasDocName("personal", canvasId),
    token: fixtureGrant(canvasId).token,
    document: doc,
    onClose: ({ event }) => void closes.push(`${event.code} ${event.reason}`),
  });
  cleanups.push(() => p.destroy());
  await until(() => p.isSynced, "initial sync");
  return { doc, p };
}
const nodes = (d: Y.Doc) => ops.listItemNodes(d).map((n) => ({ id: n.id, part: n.part ?? null, parentId: n.parentId ?? null, detachedFrom: n.detachedFrom ?? null }));

it("a detach (fresh id) passes the sync server and reaches the other tab", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stash-detach-sync-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startTestSync({
    dbPath: join(dir, "canvas.db"),
    resolveItem: (id: string) => (id === "kit" ? ({ id, kind: "design-kit" } as never) : null),
  });
  cleanups.push(() => server.stop());
  const closes: string[] = [];
  const a = await peer(server.port, "detach1", closes);
  const b = await peer(server.port, "detach1", closes);

  const kit = ops.placeItem(a.doc, { itemId: "kit", itemKind: "design-kit", x: 0, y: 0, width: 320, height: 240, parts: ["palette", "prompt"] }, LOCAL);
  ops.explode(a.doc, kit, LOCAL);
  await until(() => nodes(b.doc).length === 3, "exploded parts on tab B");
  const palette = nodes(a.doc).find((n) => n.part === "palette")!;

  const copy = ops.detach(a.doc, palette.id, LOCAL);
  expect(copy).not.toBe(palette.id);
  await until(() => nodes(b.doc).some((n) => n.id === copy), "detached copy on tab B");
  await until(() => a.p.isSynced && !a.p.hasUnsyncedChanges, "server ack");

  expect(nodes(b.doc)).toEqual(nodes(a.doc));
  expect(nodes(b.doc).find((n) => n.id === copy)).toMatchObject({ part: "palette", parentId: null, detachedFrom: kit });
  expect(nodes(b.doc).some((n) => n.id === palette.id)).toBe(false);
  expect(closes).toEqual([]);
  // The shared test port pool can make startTestSync wait up to 30 s under a full check.
}, 40_000);
