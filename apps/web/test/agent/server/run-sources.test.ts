// @vitest-environment node
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ChatRequest, StashItem } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { tempStore } from "./helpers";

const dir = tempStore("run-sources");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// An empty library: the canvas digest looks up each card's item, and CI has no stash-library-data.
const library = join(dir, "library");
mkdirSync(library);
writeFileSync(join(library, "library.json"), JSON.stringify({ version: 1, generated: "", boards: [], items: [] }));
process.env.STASH_DATA_HOME = library;

const { buildUserItem, getStore, saveUpload } = await import("@stash/data");
const { StashItemSchema } = await import("@stash/schema");
const { buildInspiration } = await import("@/agent-server/inspiration");
const { checkLocalUse, checkRunSources } = await import("@/agent-server/jobs");
const { agentGlobals } = await import("@/agent-server/state");
const { realSourceSet } = await import("@/agent-server/placeholders");
const { checkSiteRunItems } = await import("@/maker/site/route-kit");
const { DELETE, PATCH } = await import("@/app/api/items/[id]/route");
const { POST } = await import("@/app/api/items/route");

const scope = fixtureScope(), store = getStore(scope);
let n = 0;
function item(provenance: Partial<StashItem["provenance"]> = {}): string {
  const base = buildUserItem({ kind: "image", title: `item ${++n}`, payload: { media: { root: "store", path: `uploads/${n}.png` }, width: 10, height: 10 } } as never);
  return store.putItem(StashItemSchema.parse({ ...base, provenance: { ...base.provenance, ...provenance } })).id;
}
const crop = (of: string) => item({ origin: "derived", derivedFrom: { itemId: of, part: null } });
const generated = (sources: string[], canvasId: string, provider = "kie") => item({ generation: {
  jobId: `g_${n}`, mode: sources.length ? "remix" : "generate", provider, model: "m", prompt: "p", sourceItemIds: sources,
  canvasId, width: 10, height: 10, quotedCredits: 1, chargedCredits: 1,
} as never });
const saved = (canvasId: string, from: string[]) => item({ madeFrom: from.map((itemId) => ({ itemId, part: null, role: "media" })), sourceMeta: { makeId: "m_1", canvasId } });

/** A run as the runner sets it up: the message's context, then the canvas as read when a check first misses. */
async function run(entries: { itemId: string; createdBy: string | null; frameId?: string }[], itemIds: string[] = [], selectedNodeIds: string[] = []) {
  const req = { scope: { type: "canvas", canvasId: "c" }, message: "m", context: { surface: "canvas", selectedNodeIds, itemIds } } as ChatRequest;
  const nodes = () => entries.map((e, i) => ({ nodeId: `n${i}`, ...e }));
  const ins = await buildInspiration(scope, req, { agentOrigin: "agent:chat.now", readCanvas: async () => nodes() });
  const live = {
    runId: `r_${(++n).toString(16).padStart(32, "0")}`, scope: "canvas:c", storeScope: scope, sourceItemIds: realSourceSet(scope, ins.allowed),
    siteSourceItemIds: new Set<string>(), localItemIds: ins.onCanvas,
    refreshSources: () => ins.refresh!(live.sourceItemIds, live.localItemIds!),
  };
  agentGlobals().runs.set(live.runId, live as never);
  return live as unknown as import("@/agent-server/state").LiveRun;
}
/** add_layer reads its item with GET /api/items/:id?use=make, and this is that read's check. */
const addLayer = (live: { runId: string }, id: string) =>
  checkSiteRunItems(new Request(`http://127.0.0.1:5351/api/items/${id}?use=make`, { headers: { "x-stash-agent-run": live.runId } }), [id]).then(() => 200, (e: { status?: number }) => e.status);
const generate = (live: Parameters<typeof checkRunSources>[0], id: string) => checkRunSources(live, [{ itemId: id }]).then(() => true, () => false);

describe("what a run may use", () => {
  it("takes a crop of an allowed item, as a layer and as a generation source", async () => {
    const picked = item(), child = crop(picked), grandchild = crop(child), live = await run([], [picked]);
    for (const id of [child, grandchild]) expect([await addLayer(live, id), await generate(live, id)]).toEqual([200, true]);
  });

  it("refuses a crop of an item the run may not use, however deep", async () => {
    const hidden = item(), child = crop(hidden), live = await run([], [item()]);
    for (const id of [hidden, child, crop(child)]) expect([await addLayer(live, id), await generate(live, id)]).toEqual([403, false]);
  });

  it("uses an earlier agent run's cards as layers, never as generation sources", async () => {
    const placed = item(), other = item(), cropped = crop(placed);
    const live = await run([{ itemId: placed, createdBy: "agent:chat.now" }, { itemId: other, createdBy: "agent:chat.before" }]);
    for (const id of [placed, other, cropped]) expect([await addLayer(live, id), await generate(live, id)]).toEqual([200, false]);
  });

  it("does not launder an agent-placed crop into a generation source", async () => {
    const hidden = item(), child = crop(hidden), live = await run([{ itemId: child, createdBy: "agent:chat.now" }]);
    expect(await generate(live, child)).toBe(false);
  });

  it("generates from a person's card, and from an agent's only when the user had it selected", async () => {
    const mine = item(), theirs = generated([mine], "c"), picked = item();
    const entries = [{ itemId: mine, createdBy: "local-user" }, { itemId: theirs, createdBy: "agent:chat.before" }, { itemId: picked, createdBy: "agent:chat.now" }];
    const live = await run(entries, [], ["n2"]);
    expect(await Promise.all([mine, theirs, picked].map((id) => generate(live, id)))).toEqual([true, false, true]);
  });

  it("does not take a selection from a later read: the run may have changed the selected node", async () => {
    const swapped = item(), entries = [{ itemId: item(), createdBy: "agent:chat.now" }], live = await run(entries, [], ["n0"]);
    entries[0] = { itemId: swapped, createdBy: "agent:chat.now" };
    expect([await addLayer(live, swapped), await generate(live, swapped)]).toEqual([200, false]);
  });

  it("selecting one layer of a frame does not select the others; selecting the frame does", async () => {
    const image = item(), entries = [{ itemId: image, createdBy: "agent:chat.now", frameId: "f1" }];
    expect(await generate(await run(entries, [], ["text-layer"]), image)).toBe(false);
    expect(await generate(await run(entries, [], ["f1"]), image)).toBe(true);
  });

  it("refuses a placeholder however many crops away", async () => {
    let id = generated([], "c", "mock");
    for (let i = 0; i < 25; i++) id = crop(id);
    const live = await run([{ itemId: id, createdBy: "local-user" }]);
    expect([await addLayer(live, id), await generate(live, id)]).toEqual([403, false]);
  });

  it("reads a card placed after the run started", async () => {
    const entries: { itemId: string; createdBy: string | null }[] = [], live = await run(entries), late = item();
    await live.refreshSources!();
    entries.push({ itemId: late, createdBy: "agent:chat.now" });
    const layer = await addLayer(live, late);
    expect([layer, await generate(live, late)]).toEqual([200, false]);
  });

  describe("a run may not move another item's media behind an id it may use", () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWmMIQAAAABJRU5ErkJggg==", "base64");
    const holding = (path: string, provenance: Partial<StashItem["provenance"]> = {}): string => {
      const id = item(provenance);
      store.putItem({ ...store.getItem(id)!, payload: { media: { root: "store", path }, width: 10, height: 10 } } as StashItem);
      return id;
    };
    const upload = () => saveUpload(png, store).path;
    const send = async (method: "PATCH" | "DELETE", live: { runId: string }, id: string, body?: unknown) => (await (method === "PATCH" ? PATCH : DELETE)(new Request(`http://127.0.0.1:5351/api/items/${id}`, {
      method, headers: { host: "127.0.0.1:5351", "content-type": "application/json", "x-stash-agent-run": live.runId }, ...(body ? { body: JSON.stringify(body) } : {}),
    }), { params: Promise.resolve({ id }) })).status;
    const point = (live: { runId: string }, id: string, media: unknown) => send("PATCH", live, id, { payload: { media, width: 10, height: 10 } });
    const stored = (path: string) => ({ root: "store", path }), remote = (name: string) => ({ root: "remote", url: `https://example.com/${name}.png` });

    it("while the other item still holds it", async () => {
      const mine = item(), live = await run([], [mine]), path = upload();
      holding(path);
      expect(await point(live, mine, stored(path))).toBe(403);
    });

    it("after pointing the other item somewhere else", async () => {
      const mine = item(), live = await run([], [mine]), path = upload(), other = holding(path);
      expect(await point(live, other, remote("elsewhere"))).toBe(200);
      expect(await point(live, mine, stored(path))).toBe(403);
    });

    it("after deleting the other item", async () => {
      const mine = item(), live = await run([], [mine]), path = upload(), other = holding(path);
      expect(await send("DELETE", live, other)).toBe(200);
      expect(await point(live, mine, stored(path))).toBe(403);
    });

    it("after deleting a crop of an item it may not use", async () => {
      const mine = item(), live = await run([], [mine]), path = upload();
      const cropped = holding(path, { origin: "derived", derivedFrom: { itemId: item(), part: null } });
      expect(await send("DELETE", live, cropped)).toBe(200);
      expect(await point(live, mine, stored(path))).toBe(403);
    });

    it("but keeps the item's own upload and takes a link no other item holds", async () => {
      const path = upload(), mine = holding(path), live = await run([], [mine]), mention = item(), held = item();
      store.putItem({ ...store.getItem(mention)!, summary: remote("mentioned").url });
      store.putItem({ ...store.getItem(held)!, payload: { media: remote("held"), width: 10, height: 10 } } as StashItem);
      expect(await point(live, mine, stored(path))).toBe(200);
      expect(await point(live, mine, remote("held"))).toBe(403);
      expect(await point(live, mine, remote("mentioned"))).toBe(200);
    });

    it("nor generate from it through a new item it makes, which is a layer at most", async () => {
      const mine = item(), entries: { itemId: string; createdBy: string | null }[] = [], live = await run(entries, [], []), path = upload(), other = holding(path);
      live.sourceItemIds.add(mine);
      const res = await POST(new Request("http://127.0.0.1:5351/api/items", {
        method: "POST", headers: { host: "127.0.0.1:5351", "content-type": "application/json", "x-stash-agent-run": live.runId },
        body: JSON.stringify({ kind: "image", title: "copy", payload: { media: stored(path), width: 10, height: 10 } }),
      }));
      const made = ((await res.json()) as { item: { id: string } }).item.id;
      for (const id of [other, made]) expect([res.status, await addLayer(live, id), await generate(live, id)]).toEqual([201, 403, false]);
      // the runner lets the makers draw from what create_item made, on this machine only
      live.siteSourceItemIds!.add(made);
      for (const [id, layer] of [[other, 403], [made, 200]] as const) expect([await addLayer(live, id), await generate(live, id)]).toEqual([layer, false]);
      // placed by the run, it is a layer at most, exactly as the item it was copied from would be
      entries.push(...[other, made].map((itemId) => ({ itemId, createdBy: "agent:chat.now" })));
      await live.refreshSources!();
      for (const id of [other, made]) expect([await addLayer(live, id), await generate(live, id)]).toEqual([200, false]);
    });
  });

  it("uses a make saved from this canvas as a layer only", async () => {
    const live = await run([]), here = saved("c", [item()]), there = saved("d", []);
    expect([await addLayer(live, here), await generate(live, here), await addLayer(live, there)]).toEqual([200, false, 403]);
  });

  it("refuses placeholders and their crops", async () => {
    const mock = generated([], "c", "mock"), child = crop(mock), live = await run([mock, child].map((itemId) => ({ itemId, createdBy: "agent:chat.now" })));
    for (const id of [mock, child]) expect([await addLayer(live, id), await generate(live, id)]).toEqual([403, false]);
    await expect(checkLocalUse(live, [{ itemId: mock }])).rejects.toThrow(/placeholder/);
  });
});
