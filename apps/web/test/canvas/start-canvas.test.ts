/**
 * startCanvasWithPicks / addPicksToCanvas (chat canvas core, spec A). No real server: the provider is mocked (as in
 * place-retry-c2.test.ts) and writes go straight into a server Y.Doc; fetch is stubbed for POST canvases. Item ids and
 * titles are synthetic.
 */
import { beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { LOCAL, listItemNodes, placeItem } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { addPicksToCanvas, START_CANVAS_PICKS_MAX, StartCanvasError, startCanvasWithPicks } from "@/canvas";

let server: Y.Doc;
let providers: number;
/**
 * How the next room behaves: acknowledged, the connection closes before the acknowledgement, the room refuses, or the
 * page moves to another workspace as soon as the first write goes out.
 */
let mode: "ok" | "lose-ack" | "refuse" | "move" | "silent" | "stall-ack";
vi.mock("@hocuspocus/provider", () => ({
  HocuspocusProvider: class {
    hasUnsyncedChanges: boolean;
    private lose: boolean;
    private stall: boolean;
    constructor({ document, onSynced, onAuthenticationFailed }: { document: Y.Doc; onSynced: (e: { state: boolean }) => void; onAuthenticationFailed: () => void }) {
      providers++;
      const now = mode;
      this.lose = now === "lose-ack";
      // stall-ack: the server never confirms and the connection stays open (only the deadline ends the wait).
      this.stall = now === "stall-ack";
      this.hasUnsyncedChanges = false;
      if (now === "refuse") {
        queueMicrotask(onAuthenticationFailed);
        return;
      }
      // silent: the sync server never answers.
      if (now === "silent") return;
      Y.applyUpdate(document, Y.encodeStateAsUpdate(server));
      document.on("update", (update: Uint8Array) => {
        // The server gets every write; on a lost acknowledgement the tab never hears back.
        Y.applyUpdate(server, update);
        if (this.lose || this.stall) this.hasUnsyncedChanges = true;
        if (now === "move") window.history.pushState(null, "", "/w/syn-ws-other/");
      });
      queueMicrotask(() => onSynced({ state: true }));
    }
    on(event: string, listener: () => void) {
      if (event === "close" && this.hasUnsyncedChanges && !this.stall) queueMicrotask(listener);
    }
    off() {}
    destroy() {}
  },
}));

const MISSING = "syn-missing";
const item = (id: string) => ({ ...FIXTURES.image, id, title: `Synthetic ${id}` });
vi.mock("@/canvas/CanvasNode", () => ({ fetchItem: vi.fn(async (id: string) => (id === "syn-missing" ? null : item(id))) }));

let posts: { url: string; body: { id: string; title: string } }[];
/** The next registration reaches the server but its response is lost. */
let loseRegistration = false;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (init?.method === "POST" && /^\/api\/(w\/[^/]+\/)?canvases$/.test(url)) {
    posts.push({ url, body: JSON.parse(String(init.body)) });
    if (loseRegistration) {
      loseRegistration = false;
      throw new TypeError("network error");
    }
    return Response.json({ id: "x" }, { status: 201 });
  }
  return new Response("{}", { status: 404 });
});

const URL = { syncUrl: "ws://127.0.0.1:9/unused" };
const picks = (n: number, from = 1) => Array.from({ length: n }, (_, i) => ({ itemId: `syn-${from + i}` }));

beforeEach(async () => {
  server = new Y.Doc();
  providers = 0;
  mode = "ok";
  posts = [];
  loseRegistration = false;
  window.history.pushState(null, "", "/");
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  const { fetchItem } = await import("@/canvas/CanvasNode");
  vi.mocked(fetchItem).mockClear();
  vi.mocked(fetchItem).mockImplementation(async (id: string) => (id === MISSING ? null : (item(id) as never)));
});

/** Nodes sorted row-major by their centres (rows first, then columns). */
const rowMajor = () =>
  [...listItemNodes(server)].sort((a, b) => (Math.abs(a.top - b.top) > 1 ? a.top - b.top : a.left - b.left));
const overlaps = () => {
  const n = listItemNodes(server);
  for (let i = 0; i < n.length; i++)
    for (let j = i + 1; j < n.length; j++) {
      const a = n[i]!,
        b = n[j]!;
      if (Math.abs(a.left - b.left) < (a.width + b.width) / 2 && Math.abs(a.top - b.top) < (a.height + b.height) / 2) return true;
    }
  return false;
};

it("(1) 8 picks land once each, in order, on one new canvas", async () => {
  const r = await startCanvasWithPicks({ title: "Synthetic moodboard", picks: picks(8) }, URL);
  expect(posts).toHaveLength(1);
  expect(posts[0]!.body).toEqual({ id: r.canvasId, title: "Synthetic moodboard" });
  expect(r.url).toBe(`/canvas/${r.canvasId}`);
  expect(r.failed).toEqual([]);
  expect(r.placed).toEqual(picks(8).map((p) => p.itemId));
  expect(rowMajor().map((n) => n.itemId)).toEqual(picks(8).map((p) => p.itemId));
  expect(overlaps()).toBe(false);
  expect(providers).toBe(1);
  // The receipt is plain JSON and records every node.
  expect(JSON.parse(JSON.stringify(r.receipt))).toEqual(r.receipt);
  expect(r.receipt.picks.every((p) => p.state === "placed" && p.nodeId)).toBe(true);
});

it("(2) a lost acknowledgement, then a retry with the receipt, leaves one canvas and one copy of each pick", async () => {
  mode = "lose-ack";
  const first = await startCanvasWithPicks({ title: "Synthetic board", picks: picks(8) }, URL);
  expect(first.placed).toEqual([]);
  expect(first.failed).toHaveLength(8);
  expect(first.failed[0]!.reason).toMatch(/closed before/);
  expect(listItemNodes(server)).toHaveLength(8); // the server had the writes

  mode = "ok";
  const retry = await startCanvasWithPicks({ title: "Synthetic board", picks: picks(8), receipt: JSON.parse(JSON.stringify(first.receipt)) }, URL);
  expect(posts).toHaveLength(1);
  expect(retry.canvasId).toBe(first.canvasId);
  expect(retry.placed).toEqual(picks(8).map((p) => p.itemId));
  expect(retry.failed).toEqual([]);
  expect(listItemNodes(server)).toHaveLength(8);
  expect(new Set(listItemNodes(server).map((n) => n.itemId)).size).toBe(8);
});

it("(2b) a refused room rejects with the receipt; the retry registers nothing new", async () => {
  mode = "refuse";
  const err = await startCanvasWithPicks({ title: "Synthetic refused", picks: picks(3) }, URL).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(StartCanvasError);
  const receipt = (err as StartCanvasError).receipt;
  expect(receipt.registered).toBe(true);
  expect(listItemNodes(server)).toHaveLength(0);

  mode = "ok";
  const retry = await startCanvasWithPicks({ title: "Synthetic refused", picks: picks(3), receipt }, URL);
  expect(posts).toHaveLength(1);
  expect(retry.canvasId).toBe(receipt.canvasId);
  expect(rowMajor().map((n) => n.itemId)).toEqual(picks(3).map((p) => p.itemId));
});

it("(3) a missing item is reported in failed and the others are placed", async () => {
  const list = [...picks(2), { itemId: MISSING }, ...picks(2, 3)];
  const r = await startCanvasWithPicks({ title: "Synthetic partial", picks: list }, URL);
  expect(r.failed).toEqual([{ itemId: MISSING, reason: "the item was not found" }]);
  expect(r.placed).toEqual(["syn-1", "syn-2", "syn-3", "syn-4"]);
  expect(rowMajor().map((n) => n.itemId)).toEqual(["syn-1", "syn-2", "syn-3", "syn-4"]);
  expect(overlaps()).toBe(false);
});

it("(4) 41 picks are refused before any write or fetch", async () => {
  const { fetchItem } = await import("@/canvas/CanvasNode");
  await expect(startCanvasWithPicks({ title: "Synthetic too many", picks: picks(START_CANVAS_PICKS_MAX + 1) }, URL)).rejects.toThrow(/At most 40 picks/);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(fetchItem).not.toHaveBeenCalled();
  expect(providers).toBe(0);
  expect(listItemNodes(server)).toHaveLength(0);
});

it("addPicksToCanvas continues the receipt's grid with no overlap and no second copy", async () => {
  const first = await startCanvasWithPicks({ title: "Synthetic grow", picks: picks(4) }, URL);
  const more = await addPicksToCanvas(first.canvasId, [...picks(2), ...picks(2, 5)], first.receipt, URL);
  expect(posts).toHaveLength(1);
  expect(more.placed).toEqual(["syn-1", "syn-2", "syn-5", "syn-6"]);
  expect(listItemNodes(server)).toHaveLength(6);
  expect(rowMajor().map((n) => n.itemId)).toEqual(["syn-1", "syn-2", "syn-3", "syn-4", "syn-5", "syn-6"]);
  expect(overlaps()).toBe(false);
});

it("addPicksToCanvas without a receipt puts its block below what is there", async () => {
  await startCanvasWithPicks({ title: "Synthetic existing", picks: picks(3) }, URL);
  const bottom = Math.max(...listItemNodes(server).map((n) => n.top + n.height / 2));
  const r = await addPicksToCanvas("syn-canvas", picks(2, 20), undefined, URL);
  expect(posts).toHaveLength(1); // only the first canvas was registered
  const added = listItemNodes(server).filter((n) => n.itemId === "syn-20" || n.itemId === "syn-21");
  expect(added).toHaveLength(2);
  expect(added.every((n) => n.top - n.height / 2 > bottom)).toBe(true);
  expect(r.receipt.registered).toBe(true);
  expect(overlaps()).toBe(false);
});

// ---------------------------------------------------------------- review fix batch (B1, B2, W3, W4)

const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const centres = () => new Set(listItemNodes(server).map((n) => `${n.left},${n.top}`)).size;

it("B1: two retries of a refused room's receipt leave one node per pick", async () => {
  mode = "refuse";
  const err = (await startCanvasWithPicks({ title: "Synthetic refused twice", picks: picks(3) }, URL).catch((e: unknown) => e)) as StartCanvasError;
  const receipt = copy(err.receipt);
  mode = "ok";
  await startCanvasWithPicks({ title: "Synthetic refused twice", picks: picks(3), receipt: copy(receipt) }, URL);
  const again = await startCanvasWithPicks({ title: "Synthetic refused twice", picks: picks(3), receipt: copy(receipt) }, URL);
  expect(listItemNodes(server)).toHaveLength(3);
  expect(centres()).toBe(3);
  expect(again.placed).toEqual(picks(3).map((p) => p.itemId));
});

it("B1: two tabs retrying one receipt at once converge on one node per pick", async () => {
  mode = "refuse";
  const err = (await startCanvasWithPicks({ title: "Synthetic two tabs", picks: picks(3) }, URL).catch((e: unknown) => e)) as StartCanvasError;
  mode = "ok";
  const [a, b] = await Promise.all([
    startCanvasWithPicks({ title: "Synthetic two tabs", picks: picks(3), receipt: copy(err.receipt) }, URL),
    startCanvasWithPicks({ title: "Synthetic two tabs", picks: picks(3), receipt: copy(err.receipt) }, URL),
  ]);
  expect(providers).toBe(3);
  expect(a.placed).toHaveLength(3);
  expect(b.placed).toHaveLength(3);
  expect(listItemNodes(server)).toHaveLength(3);
  expect(overlaps()).toBe(false);
});

it("B1: a receipt that says placed is checked against the synced canvas and placed again when absent", async () => {
  const first = await startCanvasWithPicks({ title: "Synthetic gone", picks: picks(3) }, URL);
  expect(first.receipt.picks.every((p) => p.state === "placed")).toBe(true);
  server = new Y.Doc(); // the room is empty now
  const retry = await startCanvasWithPicks({ title: "Synthetic gone", picks: picks(3), receipt: copy(first.receipt) }, URL);
  expect(retry.placed).toEqual(picks(3).map((p) => p.itemId));
  expect(listItemNodes(server).map((n) => n.id).sort()).toEqual(first.receipt.picks.map((p) => p.nodeId).sort());
});

it("B2: a lost registration and a workspace change refuse the retry before any request", async () => {
  window.history.pushState(null, "", "/w/syn-ws-a/");
  loseRegistration = true;
  const err = (await startCanvasWithPicks({ title: "Synthetic lost", picks: picks(2) }, URL).catch((e: unknown) => e)) as StartCanvasError;
  expect(err).toBeInstanceOf(StartCanvasError);
  expect(err.receipt).toMatchObject({ version: 2, workspaceId: "syn-ws-a", mode: "google", registered: false });
  expect(posts.map((p) => p.url)).toEqual(["/api/w/syn-ws-a/canvases"]);

  window.history.pushState(null, "", "/w/syn-ws-b/");
  const { fetchItem } = await import("@/canvas/CanvasNode");
  vi.mocked(fetchItem).mockClear();
  await expect(startCanvasWithPicks({ title: "Synthetic lost", picks: picks(2), receipt: copy(err.receipt) }, URL)).rejects.toThrow(/another workspace/);
  expect(posts).toHaveLength(1);
  expect(fetchItem).not.toHaveBeenCalled();
  expect(providers).toBe(0);
  // Back in its own workspace the retry registers the same id there.
  window.history.pushState(null, "", "/w/syn-ws-a/");
  const ok = await startCanvasWithPicks({ title: "Synthetic lost", picks: picks(2), receipt: copy(err.receipt) }, URL);
  expect(posts.map((p) => [p.url, p.body.id])).toEqual([
    ["/api/w/syn-ws-a/canvases", ok.canvasId],
    ["/api/w/syn-ws-a/canvases", ok.canvasId],
  ]);
});

it("B2: a workspace change during the acknowledgement gives no link", async () => {
  mode = "move";
  const err = await startCanvasWithPicks({ title: "Synthetic moved", picks: picks(2) }, URL).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(StartCanvasError);
  expect((err as Error).message).toMatch(/workspace changed/);
});

it("W3: a pick whose fetch failed keeps its slot, so the retry puts it back in order", async () => {
  const { fetchItem } = await import("@/canvas/CanvasNode");
  let failed = false;
  vi.mocked(fetchItem).mockImplementation(async (id: string) => {
    if (id === "syn-flaky" && !failed) {
      failed = true;
      throw new Error("network error");
    }
    return item(id) as never;
  });
  const list = [{ itemId: "syn-1" }, { itemId: "syn-flaky" }, { itemId: "syn-3" }];
  const first = await startCanvasWithPicks({ title: "Synthetic flaky", picks: list }, URL);
  expect(first.failed).toEqual([{ itemId: "syn-flaky", reason: "the item could not be loaded" }]);
  await startCanvasWithPicks({ title: "Synthetic flaky", picks: list, receipt: copy(first.receipt) }, URL);
  expect(rowMajor().map((n) => n.itemId)).toEqual(["syn-1", "syn-flaky", "syn-3"]);
});

it("W4: the grid starts below a rotated node's rotated bounds", async () => {
  const id = placeItem(server, { itemId: "syn-bar", itemKind: "image", x: 0, y: 0, width: 600, height: 40 }, LOCAL);
  (server.getMap("artboards").get(id) as Y.Map<unknown>).set("angle", 45);
  const reach = (300 + 20) * Math.SQRT1_2; // half extent of a 600 x 40 box turned 45 degrees
  await addPicksToCanvas("syn-canvas", picks(3), undefined, URL);
  const added = listItemNodes(server).filter((n) => n.id !== id);
  expect(added).toHaveLength(3);
  expect(added.every((n) => n.top - n.height / 2 > reach)).toBe(true);
});

it("audit2: a sync server that does not answer in time returns the picks as failed, not 'workspace changed'", async () => {
  mode = "silent";
  const r = await startCanvasWithPicks({ title: "Synthetic slow", picks: picks(2) }, { ...URL, timeoutMs: 50 });
  expect(r.placed).toEqual([]);
  expect(r.failed.map((f) => f.reason)).toEqual(["the canvas sync server did not answer", "the canvas sync server did not answer"]);
  expect(r.receipt.registered).toBe(true);
});

it("audit2: a write the server does not confirm in time returns the picks as unconfirmed, not 'workspace changed'", async () => {
  mode = "stall-ack";
  const r = await addPicksToCanvas("syn-canvas-stall", picks(2), undefined, { ...URL, timeoutMs: 50 });
  expect(r.placed).toEqual([]);
  expect(r.failed).toHaveLength(2);
  expect(r.failed[0]!.reason).toMatch(/did not confirm it in time/);
  expect(r.receipt.picks.every((p) => p.state === "unconfirmed")).toBe(true);
  expect(listItemNodes(server)).toHaveLength(2);
});
