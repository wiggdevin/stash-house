import { startTestSync,fixtureGrant,reserveTestPort } from "../../../sync/test/fixture";
// @vitest-environment node
/** placeOnCanvas against a real sync server (apps/sync, port 0, temp SQLite file). */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, LOCAL, listItemNodes, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startSyncServer, type SyncServerHandle } from "../../../sync/src/server";
import { placeOnCanvas } from "@/canvas";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllGlobals();
});

async function server(): Promise<SyncServerHandle> {
  const dir = mkdtempSync(join(tmpdir(), "stash-place-"));
  const s = await startTestSync({dbPath:join(dir,"canvas.db"),resolveItem:id=>id===kit.id?kit as never:id==="existing"?{id,kind:"image"}:null});
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => s.stop());
  return s;
}

async function read(port: number, canvasId: string) {
  const doc = createCanvasDoc();
  const p = new HocuspocusProvider({ url: `ws://127.0.0.1:${port}`, name: canvasDocName("personal",canvasId),token:fixtureGrant(canvasId).token, document: doc });
  cleanups.push(() => p.destroy());
  const t0 = Date.now();
  while (!p.isSynced) {
    if (Date.now() - t0 > 5000) throw new Error("no sync");
    await new Promise((r) => setTimeout(r, 20));
  }
  return { doc, p };
}

const kit = FIXTURES["design-kit"];
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url:string)=>{
      if(url===`/api/items/${kit.id}`)return Response.json({item:kit});
      if(/^\/api\/canvases\/[^/]+\/sync-grant$/.test(url)){const g=fixtureGrant(url.split("/")[3]!);return Response.json({token:g.token,documentName:g.name,expiresAt:g.expiresAt});}
      return new Response("{}",{status:404});
    }),
  );
});

describe("placeOnCanvas", {timeout:40000}, () => {
  it("adds the item to the given canvas without overlapping what is there, and returns the canvas URL", async () => {
    const s = await server();
    const { doc: seed, p } = await read(s.port, "lib-place");
    ops.placeItem(seed, { itemId: "existing", itemKind: "image", x: 0, y: 0, width: 300, height: 300, cache: { title: "existing" } }, LOCAL);
    while (p.hasUnsyncedChanges) await new Promise((r) => setTimeout(r, 20));

    const url = await placeOnCanvas(kit.id, "lib-place", { syncUrl: `ws://127.0.0.1:${s.port}` });
    expect(url).toBe("/canvas/lib-place");

    const { doc } = await read(s.port, "lib-place");
    const nodes = listItemNodes(doc);
    expect(nodes.map((n) => n.itemId).sort()).toEqual(["existing", kit.id].sort());
    const [a, b] = nodes.map((n) => ({ l: n.left - n.width / 2, r: n.left + n.width / 2, t: n.top - n.height / 2, btm: n.top + n.height / 2 }));
    expect(a!.l < b!.r && a!.r > b!.l && a!.t < b!.btm && a!.btm > b!.t).toBe(false);
  });

  it("rejects an unknown item and a sync server that does not answer", async () => {
    const lease=await reserveTestPort();cleanups.push(lease.release);
    const url=`ws://127.0.0.1:${lease.port}`;
    await expect(placeOnCanvas("nope","x",{syncUrl:url})).rejects.toThrow(/not found/);
    await expect(placeOnCanvas(kit.id,"x",{syncUrl:url,timeoutMs:300})).rejects.toThrow(/did not answer/);
  });

  it("keeps one deadline across the item fetch and the sync", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))),
    );
    const s = await server();
    const t0 = Date.now();
    await expect(placeOnCanvas(kit.id, "slow", { syncUrl: `ws://127.0.0.1:${s.port}`, timeoutMs: 300 })).rejects.toThrow(/did not load in time/);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("rejects at once when the sync server refuses the connection", async () => {
    const s = await server();
    s.hocuspocus.configuration.extensions.push({
      async onConnect() {
        throw new Error("refused for the test");
      },
    });
    const t0 = Date.now();
    await expect(placeOnCanvas(kit.id, "refused", { syncUrl: `ws://127.0.0.1:${s.port}`, timeoutMs: 8000 })).rejects.toThrow(/refused the canvas/);
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  it("does not create a default canvas when no canvas was opened", async () => {
    await expect(placeOnCanvas(kit.id)).rejects.toThrow(/Choose a canvas first/);
  });
});
