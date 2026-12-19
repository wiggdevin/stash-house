import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { canvasDocName, ops } from "@stash/doc";
import type { SyncServerHandle } from "../src/server";
import { updateCount } from "../src/store";
import { fixtureGrant } from "./fixture";
import { createHarness, pause, readStoredDoc, setDefaultOrigins, settled, until } from "./harness";

setDefaultOrigins();
const h = createHarness();
afterEach(h.cleanup);
const observe = (port: number, canvasId: string) => h.connect(port, canvasId, { query: "?stash_access=observe" });

async function settledBaseline(s: SyncServerHandle, name: string) {
  await until(() => !s.hocuspocus.documents.has(name), "unloaded");
  return readStoredDoc(s.db, name, (d) => ({
    count: updateCount(s.db, name),
    state: JSON.stringify({ nodes: ops.listItemNodes(d), meta: d.getMap("meta").toJSON() }),
    revision: createHash("sha256").update(Y.encodeSnapshot(Y.snapshot(d))).digest("hex"),
  }));
}

async function startSeeded(canvasId: string) {
  const s = await h.start(), name = canvasDocName("personal", canvasId), w = await h.synced(s.port, canvasId);
  ops.placeItem(w.doc, { itemId: "syn-seed", itemKind: "image", x: 0, y: 0 }, "local-user");
  await until(() => settled(w.provider), "writer ack");
  w.provider.destroy();
  return { s, name, before: await settledBaseline(s, name) };
}

describe("observe connections", { timeout: 60_000 }, () => {
  it("reads an initialized canvas with readonly scope and changes nothing stored", async () => {
    const { s, name, before } = await startSeeded("obs-read"), o = observe(s.port, "obs-read");
    expect(before.count).toBeGreaterThan(0);
    await until(() => o.provider.isSynced, "observer sync");
    expect([o.provider.authorizedScope, ops.listItemNodes(o.doc).map((n) => n.itemId)]).toEqual(["readonly", ["syn-seed"]]);
    o.provider.destroy();
    expect(await settledBaseline(s, name)).toEqual(before);
  });

  it("never stores or broadcasts an observer's own update, and receives normal peer writes", async () => {
    const { s, name, before } = await startSeeded("obs-write");
    const browser = await h.synced(s.port, "obs-write"), o = observe(s.port, "obs-write");
    await until(() => o.provider.isSynced, "observer synced");
    ops.placeItem(o.doc, { itemId: "syn-observer", itemKind: "image", x: 10, y: 10 }, "local-user");
    await pause(800);
    expect([ops.listItemNodes(browser.doc).map((n) => n.itemId), updateCount(s.db, name)]).toEqual([["syn-seed"], before.count]);
    o.provider.destroy(); browser.provider.destroy();
    expect(await settledBaseline(s, name)).toEqual(before);

    const o2 = observe(s.port, "obs-write"), b2 = await h.synced(s.port, "obs-write");
    await until(() => o2.provider.isSynced, "observer synced");
    ops.placeItem(b2.doc, { itemId: "syn-live", itemKind: "image", x: 40, y: 0 }, "local-user");
    await until(() => settled(b2.provider) && ops.listItemNodes(o2.doc).some((n) => n.itemId === "syn-live"), "observer received write");
    expect(updateCount(s.db, name)).toBeGreaterThan(before.count);
  });

  it("fails load and appends nothing if stored rows vanish after auth precheck", async () => {
    const { s, name } = await startSeeded("obs-race-init");
    s.hocuspocus.configuration.extensions.push({
      async onAuthenticate({ documentName, requestParameters }: { documentName: string; requestParameters: URLSearchParams }) {
        if (documentName === name && requestParameters.get("stash_access") === "observe") s.db.prepare("DELETE FROM doc_updates WHERE name=?").run(name);
      },
    });
    const o = observe(s.port, "obs-race-init");
    await until(() => o.closes.length > 0 || o.failed(), "observer load refused");
    await pause(300);
    expect([o.provider.isSynced, updateCount(s.db, name), s.hocuspocus.documents.has(name)]).toEqual([false, 0, false]);
  });

  it("refuses observer on blank canvas (sequential and concurrent) while browser initializes normally", async () => {
    const s = await h.start(), blank = canvasDocName("personal", "obs-blank"), o1 = observe(s.port, "obs-blank");
    await until(o1.failed, "observer refused");
    expect([updateCount(s.db, blank), s.hocuspocus.documents.has(blank)]).toEqual([0, false]);
    const b1 = await h.synced(s.port, "obs-blank");
    expect(b1.doc.getMap("meta").get("schemaVersion")).toBe(1);
    expect(updateCount(s.db, blank)).toBeGreaterThan(0);

    const race = canvasDocName("personal", "obs-race"); fixtureGrant("obs-race");
    const o2 = observe(s.port, "obs-race"), b2 = h.connect(s.port, "obs-race");
    await until(() => settled(b2.provider) && o2.failed(), "browser synced and observer refused");
    expect(b2.doc.getMap("meta").get("schemaVersion")).toBe(1);
    b2.provider.destroy();
    await until(() => !s.hocuspocus.documents.has(race), "unloaded");
    expect((await h.synced(s.port, "obs-race")).doc.getMap("meta").get("schemaVersion")).toBe(1);
  });

  it("hides observer awareness and refuses invalid access parameters", async () => {
    const { s } = await startSeeded("obs-aware");
    const browser = await h.synced(s.port, "obs-aware"), self = browser.provider.awareness!.clientID, foreign: number[] = [];
    browser.provider.awareness!.on("change", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
      for (const id of [...added, ...updated, ...removed]) if (id !== self) foreign.push(id);
    });
    const o = observe(s.port, "obs-aware");
    o.provider.setAwarenessField("user", { name: "synthetic observer", kind: "agent" });
    await until(() => o.provider.isSynced, "observer sync");
    await pause(400); o.provider.destroy(); await pause(400);
    expect([foreign, [...browser.provider.awareness!.getStates().keys()].filter((id) => id !== self)]).toEqual([[], []]);
    const bad = ["?stash_access=edit", "?stash_access=", "?stash_access=OBSERVE", "?stash_access=observe&stash_access=observe"].map((q) => h.connect(s.port, "obs-aware", { query: q }));
    await until(() => bad.every((p) => p.failed()), "all bad params refused");
    expect((await h.synced(s.port, "obs-aware")).provider.authorizedScope).toBe("read-write");
  });
});
