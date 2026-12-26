// @vitest-environment node
// A deleted canvas comes back with its content: written, deleted, restored and read again through a real, isolated sync
// server, each time with a grant from the app's own route.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { canvasDocName, createFrame, ops } from "@stash/doc";
import { getStore, MakeStore } from "@stash/data";
import { tempStore } from "../agent/server/helpers";
import { fixtureScope } from "../fixture-store";

const dir = tempStore("canvas-restore");
const { createHarness, readStoredDoc, setDefaultOrigins, settled, until } = await import("../../../sync/test/harness");
const [one, grants, restores, deleted] = await Promise.all([
  import("@/app/api/canvases/[canvasId]/route"), import("@/app/api/canvases/[canvasId]/sync-grant/route"),
  import("@/app/api/canvases/[canvasId]/restore/route"), import("@/app/api/deleted-canvases/route"),
]);
setDefaultOrigins();
const h = createHarness(), HOST = "127.0.0.1:5540", ID = "plan", ctx = { params: Promise.resolve({ canvasId: ID }) };
let sync: Awaited<ReturnType<typeof h.start>>;
beforeAll(async () => { sync = await h.start({ dbPath: join(dir, "canvas.db") }); });
afterAll(async () => { await h.cleanup(); rmSync(dir, { recursive: true, force: true }); });

const req = (path: string, method: string) => new Request(`http://${HOST}${path}`, { method, headers: { host: HOST, origin: `http://${HOST}` } });
async function open() {
  const res = await grants.POST(req(`/api/canvases/${ID}/sync-grant`, "POST"), ctx);
  expect(res.status).toBe(200);
  const { token, documentName } = (await res.json()) as { token: string; documentName: string };
  return { token, ...(await h.synced(sync.port, ID, { docName: documentName, token })) };
}

it("restores the canvas's id, title and content, and a new grant opens it for more work", { timeout: 40_000 }, async () => {
  const scope = fixtureScope(), store = getStore(scope), name = canvasDocName(scope.workspaceId, ID);
  store.registerCanvas(ID, "Spring plan");
  const first = await open();
  createFrame(first.doc, { makeType: "clip", x: 40, y: 60, width: 300, height: 200, name: "Cover" }, "local-user");
  ops.placeItem(first.doc, { itemId: "item-1", itemKind: "image", x: 10, y: 20 }, "local-user");
  new MakeStore(store).ensure({ canvasId: ID, frameId: "f1", makeType: "clip", title: "Teaser" });
  await until(() => settled(first.provider), "the content stored");
  const content = first.doc.toJSON(), summary = store.listCanvasSummaries();
  expect([Object.keys(content.artboards).length, summary]).toEqual([2, [expect.objectContaining({ id: ID, title: "Spring plan", makes: 1 })]]);

  expect((await one.DELETE(req(`/api/canvases/${ID}`, "DELETE"), ctx)).status).toBe(200);
  await until(() => first.closes.includes("Canvas authority ended"), "the open tab to be closed");
  first.provider.destroy();
  const listed = await deleted.GET(req("/api/deleted-canvases", "GET"));
  expect(await listed.json()).toEqual({ canvases: [{ ...summary[0], deletedAt: expect.any(String) }] });

  const back = await restores.POST(req(`/api/canvases/${ID}/restore`, "POST"), ctx);
  expect([back.status, await back.json()]).toEqual([200, { canvas: summary[0] }]);
  expect(readStoredDoc(join(dir, "canvas.db"), name, (doc) => doc.toJSON())).toEqual(content);

  const second = await open();
  expect([second.token === first.token, second.doc.toJSON()]).toEqual([false, content]);
  const added = createFrame(second.doc, { makeType: "clip", x: 500, y: 60, width: 100, height: 100, name: "After" }, "local-user");
  await until(() => settled(second.provider), "the new work stored");
  expect(added && readStoredDoc(join(dir, "canvas.db"), name, (doc) => Object.keys(doc.toJSON().artboards))).toHaveLength(3);
  // The delete ended the first grant for good.
  const stale = h.connect(sync.port, ID, { docName: name, token: first.token });
  await until(() => stale.failed(), "the old grant refused");
});
