import { fixtureStore } from "./fixture-store";
/**
 * S4a-1 review W1 and B3: the upload reference scan reads a stored event of a later release's tool without throwing,
 * whatever its shape, and keeps every upload whose id occurs anywhere in that event's text (a false keep is fine, a
 * false delete never is). A known event is scanned through its validated shape and fails closed when malformed.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "stash-uploads-future-"));
process.env.STASH_STORE_MEDIA = join(dir, "store");
const { AgentStore, deleteUploads, saveUpload, sweepWorkspaceUploads, uploadExists } = await import("../src/index");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4,
  0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/** Three uploads: one only in a future tool's call input, one only in its result items, one used nowhere. */
function seed(name: string) {
  mkdirSync(join(dir, name), { recursive: true });
  const store = fixtureStore(join(dir, name, "stash.db"));
  const inInput = saveUpload(PNG, store).path;
  const inItems = saveUpload(PNG, store).path;
  const orphan = saveUpload(PNG, store).path;
  const agent = new AgentStore(store);
  const c = agent.createConversation("canvas:p1", "t");
  const m = agent.appendMessage({ conversationId: c.id, role: "assistant", text: "done" });
  const events = [
    { type: "tool_call", callId: "k1", name: "check_site_future", input: { media: { root: "store", path: inInput } } },
    { type: "tool_result", callId: "k1", name: "check_site_future", ok: true, summary: "done", error: null, items: [{ shot: `/media/store/${inItems}` }] },
  ];
  store.db.prepare("UPDATE agent_messages SET events = ? WHERE id = ?").run(JSON.stringify(events), m.id);
  return { store, inInput, inItems, orphan };
}

describe("upload references in a later release's tool events", () => {
  it("deleteUploads does not throw and keeps both referenced uploads", () => {
    const { store, inInput, inItems, orphan } = seed("a");
    expect(deleteUploads([inInput, inItems, orphan], store)).toBe(1);
    expect(uploadExists(inInput, store)).toBe(true);
    expect(uploadExists(inItems, store)).toBe(true);
    expect(uploadExists(orphan, store)).toBe(false);
    store.close();
  });

  it("the sweep removes only the orphan", () => {
    const { store, inInput, inItems, orphan } = seed("b");
    expect(sweepWorkspaceUploads({ db: store.db }, Date.now() + 24 * 60 * 60 * 1000 + 1000)).toEqual(["personal/" + orphan]);
    expect(uploadExists(inInput, store)).toBe(true);
    expect(uploadExists(inItems, store)).toBe(true);
    store.close();
  });

  it("B3 fix 1: a malformed future tool event does not throw, and an upload it names is kept", () => {
    const { store, inInput, orphan } = seed("c");
    store.db.prepare("UPDATE agent_messages SET events = ?").run(JSON.stringify([{ type: "tool_result", callId: "k1", name: "check_site_future", ok: "yes", summary: 7, error: { see: inInput } }]));
    expect(deleteUploads([inInput, orphan], store)).toBe(1);
    expect(uploadExists(inInput, store)).toBe(true);
    expect(uploadExists(orphan, store)).toBe(false);
    store.close();
  });

  /** Every way a later tool may name an upload; each one must keep it (the verify's cases). */
  const FORMS: Record<string, (p: string) => unknown> = {
    nested: (p) => ({ type: "tool_call", callId: "t", name: "future_tool", input: { deep: [{ refs: [{ root: "store", path: p }] }] } }),
    barePath: (p) => ({ type: "tool_call", callId: "t", name: "future_tool", input: { media: [p] } }),
    embedded: (p) => ({ type: "tool_result", callId: "t", name: "future_tool", ok: true, summary: "done", error: null, items: [{ description: `Use /media/store/${p} in the figure` }] }),
    embeddedBare: (p) => ({ type: "tool_call", callId: "t", name: "future_tool", input: { files: [`Use ${p} in the figure`] } }),
    query: (p) => ({ type: "tool_result", callId: "t", name: "future_tool", ok: true, summary: "done", error: null, items: [{ src: `/w/personal/media/store/${p}?v=1` }] }),
    fileId: (p) => ({ type: "tool_call", callId: "t", name: "future_tool", input: { assetId: p.split("/")[1]!.split(".")[0] } }),
    mapKey: (p) => ({ type: "tool_result", callId: "t", name: "future_tool", ok: true, summary: "done", error: null, items: { [p]: { width: 100 } } }),
    ordinaryRoot: (p) => ({ type: "tool_call", callId: "t", name: "future_tool", input: { root: "store", data: [1, 2], also: p } }),
  };
  for (const sweep of [false, true]) {
    it(`B3 fix 1: every form of reference in an unknown tool event keeps its upload (${sweep ? "sweep" : "delete"})`, () => {
      const name = sweep ? "forms-sweep" : "forms-delete";
      mkdirSync(join(dir, name), { recursive: true });
      const store = fixtureStore(join(dir, name, "stash.db"));
      const agent = new AgentStore(store);
      const m = agent.appendMessage({ conversationId: agent.createConversation("canvas:p1", "t").id, role: "assistant", text: "done" });
      const paths = Object.fromEntries(Object.keys(FORMS).map((k) => [k, saveUpload(PNG, store).path]));
      const orphan = saveUpload(PNG, store).path;
      store.db.prepare("UPDATE agent_messages SET events = ? WHERE id = ?").run(JSON.stringify(Object.entries(FORMS).map(([k, f]) => f(paths[k]!))), m.id);
      if (sweep) expect(sweepWorkspaceUploads({ db: store.db }, Date.now() + 24 * 60 * 60 * 1000 + 1000)).toEqual(["personal/" + orphan]);
      else expect(deleteUploads([...Object.values(paths), orphan], store)).toBe(1);
      expect(Object.fromEntries(Object.entries(paths).map(([k, p]) => [k, uploadExists(p, store)]))).toEqual(Object.fromEntries(Object.keys(FORMS).map((k) => [k, true])));
      expect(uploadExists(orphan, store)).toBe(false);
      store.close();
    });
  }

  it("B3 fix 2: a valid known event is scanned through its validated shape, so a stripped extra field does not throw", () => {
    const { store, orphan } = seed("d");
    store.db.prepare("UPDATE agent_messages SET events = ?").run(JSON.stringify([{ type: "tool_result", callId: "t", name: "build_site", ok: true, summary: "done", error: null, extra: { root: "store", data: [1, 2] } }]));
    expect(deleteUploads([orphan], store)).toBe(1);
    store.close();
  });

  it("B3 fix 2: a malformed known event still fails closed: nothing is deleted", () => {
    const { store, orphan } = seed("e");
    store.db.prepare("UPDATE agent_messages SET events = ?").run(JSON.stringify([{ type: "tool_result", callId: "t", name: "build_site", ok: "yes", summary: "done", error: null }]));
    expect(() => deleteUploads([orphan], store)).toThrow();
    expect(uploadExists(orphan, store)).toBe(true);
    store.close();
  });
});
