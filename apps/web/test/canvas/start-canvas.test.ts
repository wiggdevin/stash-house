import { LOCAL, listItemNodes, placeItem } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { addPicksToCanvas, batchCanvasPicks, placeOnCanvas, START_CANVAS_PICKS_MAX, StartCanvasError, startCanvasWithPicks } from "@/canvas";

type Mode = "ok" | "lose-ack" | "refuse" | "move" | "silent" | "stall-ack" | "manual";
let server: Y.Doc;
const servers = new Map<string, Y.Doc>();
const connections: { name: string; ack: () => void; close: () => void }[] = [];
let providers = 0;
let mode: Mode = "ok";
let usePerRoom = false;

const roomDoc = (name: string) => {
  if (!usePerRoom) return server;
  let d = servers.get(name);
  if (!d) servers.set(name, (d = new Y.Doc()));
  return d;
};

vi.mock("@hocuspocus/provider", () => ({
  HocuspocusProvider: class {
    hasUnsyncedChanges: boolean;
    private listeners = new Map<string, () => void>();
    private now: Mode;
    constructor({ name, document, onSynced, onAuthenticationFailed }: { name: string; document: Y.Doc; onSynced: (e: { state: boolean }) => void; onAuthenticationFailed?: () => void }) {
      providers++;
      this.now = mode;
      this.hasUnsyncedChanges = this.now === "manual";
      if (this.now === "refuse") { queueMicrotask(() => onAuthenticationFailed?.()); return; }
      if (this.now === "silent") return;
      const target = roomDoc(name);
      connections.push({
        name,
        ack: () => { this.hasUnsyncedChanges = false; this.listeners.get("unsyncedChanges")?.(); },
        close: () => this.listeners.get("close")?.(),
      });
      Y.applyUpdate(document, Y.encodeStateAsUpdate(target));
      document.on("update", (u: Uint8Array) => {
        Y.applyUpdate(target, u);
        if (this.now === "lose-ack" || this.now === "stall-ack") this.hasUnsyncedChanges = true;
        if (this.now === "move") window.history.pushState(null, "", "/w/syn-ws-other/");
      });
      queueMicrotask(() => onSynced({ state: true }));
    }
    on(event: string, cb: () => void) {
      this.listeners.set(event, cb);
      if (event === "close" && this.hasUnsyncedChanges && this.now === "lose-ack") queueMicrotask(cb);
    }
    off(event: string) { this.listeners.delete(event); }
    destroy() {}
  },
}));

const MISSING = "syn-missing";
const item = (id: string) => ({ ...FIXTURES.image, id, title: `Synthetic ${id}` });
vi.mock("@/canvas/CanvasNode", () => ({ fetchItem: vi.fn(async (id: string) => (id === MISSING ? null : item(id))) }));

let posts: { url: string; body: { id: string; title: string } }[] = [];
let loseRegistration = false;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (init?.method === "POST" && /^\/api\/(w\/[^/]+\/)?canvases$/.test(url)) {
    posts.push({ url, body: JSON.parse(String(init.body)) });
    if (loseRegistration) { loseRegistration = false; throw new TypeError("network error"); }
    return Response.json({ id: "x" }, { status: 201 });
  }
  return new Response("{}", { status: 404 });
});

const URL = { syncUrl: "ws://127.0.0.1:9/unused" };
const picks = (n: number, from = 1) => Array.from({ length: n }, (_, i) => ({ itemId: `syn-${from + i}` }));
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const rowMajor = () => [...listItemNodes(server)].sort((a, b) => (Math.abs(a.top - b.top) > 1 ? a.top - b.top : a.left - b.left));
const overlaps = () => {
  const n = listItemNodes(server);
  return n.some((a, i) => n.slice(i + 1).some((b) => Math.abs(a.left - b.left) < (a.width + b.width) / 2 && Math.abs(a.top - b.top) < (a.height + b.height) / 2));
};

beforeEach(async () => {
  server = new Y.Doc();
  servers.clear();
  connections.length = 0;
  providers = 0;
  mode = "ok";
  usePerRoom = false;
  posts = [];
  loseRegistration = false;
  window.history.pushState(null, "", "/");
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  const { fetchItem } = await import("@/canvas/CanvasNode");
  vi.mocked(fetchItem).mockClear();
  vi.mocked(fetchItem).mockImplementation(async (id: string) => (id === MISSING ? null : (item(id) as never)));
});
afterEach(() => vi.restoreAllMocks());

describe("startCanvasWithPicks and addPicksToCanvas", () => {
  it("places 8 picks once in row-major order with JSON receipt, refuses > 40 picks, and handles missing items", async () => {
    const r = await startCanvasWithPicks({ title: "Synthetic moodboard", picks: picks(8) }, URL);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({ id: r.canvasId, title: "Synthetic moodboard" });
    expect(r.url).toBe(`/canvas/${r.canvasId}`);
    expect(r.failed).toEqual([]);
    expect(r.placed).toEqual(picks(8).map((p) => p.itemId));
    expect(rowMajor().map((n) => n.itemId)).toEqual(picks(8).map((p) => p.itemId));
    expect(overlaps()).toBe(false);
    expect(providers).toBe(1);
    expect(copy(r.receipt)).toEqual(r.receipt);
    expect(r.receipt.picks.every((p) => p.state === "placed" && p.nodeId)).toBe(true);

    server = new Y.Doc();
    const partial = await startCanvasWithPicks({ title: "Synthetic partial", picks: [...picks(2), { itemId: MISSING }, ...picks(2, 3)] }, URL);
    expect(partial.failed).toEqual([{ itemId: MISSING, reason: "the item was not found" }]);
    expect(partial.placed).toEqual(["syn-1", "syn-2", "syn-3", "syn-4"]);
    expect(overlaps()).toBe(false);

    const { fetchItem } = await import("@/canvas/CanvasNode");
    fetchMock.mockClear();
    vi.mocked(fetchItem).mockClear();
    const beforeProviders = providers;
    await expect(startCanvasWithPicks({ title: "Too many", picks: picks(START_CANVAS_PICKS_MAX + 1) }, URL)).rejects.toThrow(/At most 40 picks/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fetchItem).not.toHaveBeenCalled();
    expect(providers).toBe(beforeProviders);
  });

  it("retries lost ack, refused room, double/concurrent retries, and absent server nodes without duplicating", async () => {
    mode = "lose-ack";
    const first = await startCanvasWithPicks({ title: "Board", picks: picks(4) }, URL);
    expect(first.placed).toEqual([]);
    expect(first.failed).toHaveLength(4);
    expect(first.failed[0]!.reason).toMatch(/closed before/);
    expect(listItemNodes(server)).toHaveLength(4);

    mode = "ok";
    const retry = await startCanvasWithPicks({ title: "Board", picks: picks(4), receipt: copy(first.receipt) }, URL);
    expect(posts).toHaveLength(1);
    expect(retry.canvasId).toBe(first.canvasId);
    expect(retry.placed).toEqual(picks(4).map((p) => p.itemId));
    expect(listItemNodes(server)).toHaveLength(4);

    server = new Y.Doc();
    posts = [];
    mode = "refuse";
    const err = (await startCanvasWithPicks({ title: "Refused", picks: picks(3) }, URL).catch((e: unknown) => e)) as StartCanvasError;
    expect(err).toBeInstanceOf(StartCanvasError);
    expect(err.receipt.registered).toBe(true);
    mode = "ok";
    const [a, b] = await Promise.all([
      startCanvasWithPicks({ title: "Refused", picks: picks(3), receipt: copy(err.receipt) }, URL),
      startCanvasWithPicks({ title: "Refused", picks: picks(3), receipt: copy(err.receipt) }, URL),
    ]);
    const again = await startCanvasWithPicks({ title: "Refused", picks: picks(3), receipt: copy(err.receipt) }, URL);
    expect(posts).toHaveLength(1);
    expect([a.placed.length, b.placed.length, again.placed.length]).toEqual([3, 3, 3]);
    expect(listItemNodes(server)).toHaveLength(3);
    expect(overlaps()).toBe(false);

    server = new Y.Doc();
    const rePlaced = await startCanvasWithPicks({ title: "Refused", picks: picks(3), receipt: copy(again.receipt) }, URL);
    expect(rePlaced.placed).toEqual(picks(3).map((p) => p.itemId));
    expect(listItemNodes(server).map((n) => n.id).sort()).toEqual(again.receipt.picks.map((p) => p.nodeId).sort());
  });

  it("continues receipt grids, appends below existing/rotated nodes, and preserves slot order on flaky fetch retry", async () => {
    const first = await startCanvasWithPicks({ title: "Grow", picks: picks(4) }, URL);
    const more = await addPicksToCanvas(first.canvasId, [...picks(2), ...picks(2, 5)], first.receipt, URL);
    expect(posts).toHaveLength(1);
    expect(more.placed).toEqual(["syn-1", "syn-2", "syn-5", "syn-6"]);
    expect(rowMajor().map((n) => n.itemId)).toEqual(["syn-1", "syn-2", "syn-3", "syn-4", "syn-5", "syn-6"]);

    const bottom = Math.max(...listItemNodes(server).map((n) => n.top + n.height / 2));
    const below = await addPicksToCanvas("syn-canvas", picks(2, 20), undefined, URL);
    const added = listItemNodes(server).filter((n) => n.itemId === "syn-20" || n.itemId === "syn-21");
    expect(added.every((n) => n.top - n.height / 2 > bottom)).toBe(true);
    expect(below.receipt.registered).toBe(true);

    server = new Y.Doc();
    const bar = placeItem(server, { itemId: "syn-bar", itemKind: "image", x: 0, y: 0, width: 600, height: 40 }, LOCAL);
    (server.getMap("artboards").get(bar) as Y.Map<unknown>).set("angle", 45);
    const reach = (300 + 20) * Math.SQRT1_2;
    await addPicksToCanvas("syn-rot", picks(3), undefined, URL);
    expect(listItemNodes(server).filter((n) => n.id !== bar).every((n) => n.top - n.height / 2 > reach)).toBe(true);

    server = new Y.Doc();
    const { fetchItem } = await import("@/canvas/CanvasNode");
    let failed = false;
    vi.mocked(fetchItem).mockImplementation(async (id: string) => {
      if (id === "syn-flaky" && !failed) { failed = true; throw new Error("network error"); }
      return item(id) as never;
    });
    const list = [{ itemId: "syn-1" }, { itemId: "syn-flaky" }, { itemId: "syn-3" }];
    const flaky = await startCanvasWithPicks({ title: "Flaky", picks: list }, URL);
    expect(flaky.failed).toEqual([{ itemId: "syn-flaky", reason: "the item could not be loaded" }]);
    await startCanvasWithPicks({ title: "Flaky", picks: list, receipt: copy(flaky.receipt) }, URL);
    expect(rowMajor().map((n) => n.itemId)).toEqual(["syn-1", "syn-flaky", "syn-3"]);
  });

  it("handles lost registration, workspace mismatch/change, silent server, and stalled ack", async () => {
    window.history.pushState(null, "", "/w/syn-ws-a/");
    loseRegistration = true;
    const err = (await startCanvasWithPicks({ title: "Lost", picks: picks(2) }, URL).catch((e: unknown) => e)) as StartCanvasError;
    expect(err.receipt).toMatchObject({ version: 2, workspaceId: "syn-ws-a", mode: "google", registered: false });
    expect(posts.map((p) => p.url)).toEqual(["/api/w/syn-ws-a/canvases"]);

    window.history.pushState(null, "", "/w/syn-ws-b/");
    const { fetchItem } = await import("@/canvas/CanvasNode");
    vi.mocked(fetchItem).mockClear();
    await expect(startCanvasWithPicks({ title: "Lost", picks: picks(2), receipt: copy(err.receipt) }, URL)).rejects.toThrow(/another workspace/);
    expect(fetchItem).not.toHaveBeenCalled();

    window.history.pushState(null, "", "/w/syn-ws-a/");
    const ok = await startCanvasWithPicks({ title: "Lost", picks: picks(2), receipt: copy(err.receipt) }, URL);
    expect(posts.map((p) => p.body.id)).toEqual([ok.canvasId, ok.canvasId]);

    mode = "move";
    const moved = await startCanvasWithPicks({ title: "Moved", picks: picks(2) }, URL).catch((e: unknown) => e);
    expect(moved).toBeInstanceOf(StartCanvasError);
    expect((moved as Error).message).toMatch(/workspace changed/);

    window.history.pushState(null, "", "/");
    mode = "silent";
    const silent = await startCanvasWithPicks({ title: "Slow", picks: picks(2) }, { ...URL, timeoutMs: 50 });
    expect(silent.failed.map((f) => f.reason)).toEqual(["the canvas sync server did not answer", "the canvas sync server did not answer"]);

    server = new Y.Doc();
    mode = "stall-ack";
    const stalled = await addPicksToCanvas("syn-stall", picks(2), undefined, { ...URL, timeoutMs: 50 });
    expect(stalled.failed[0]!.reason).toMatch(/did not confirm it in time/);
    expect(stalled.receipt.picks.every((p) => p.state === "unconfirmed")).toBe(true);
    expect(listItemNodes(server)).toHaveLength(2);
  });
});

describe("placeOnCanvas overlap, retry, and expiry", () => {
  beforeEach(() => {
    usePerRoom = true;
    mode = "manual";
  });
  const count = (i: number) => listItemNodes(roomDoc(connections[i]!.name)).length;

  it("overlapping deliberate Places produce two cards; confirmed Places never block subsequent ones", async () => {
    const a = placeOnCanvas(FIXTURES.image.id, "two-clicks", URL);
    await vi.waitFor(() => expect(count(0)).toBe(1));
    const b = placeOnCanvas(FIXTURES.image.id, "two-clicks", URL);
    await vi.waitFor(() => expect(connections).toHaveLength(2));
    connections[1]!.ack();
    connections[0]!.ack();
    expect(await Promise.all([a, b])).toEqual(["/canvas/two-clicks", "/canvas/two-clicks"]);
    expect(count(0)).toBe(2);

    mode = "ok";
    await placeOnCanvas(FIXTURES.image.id, "place-3", URL);
    await placeOnCanvas(FIXTURES.image.id, "place-3", URL);
    expect(count(2)).toBe(2);
  });

  it("absorbs one retry after lost ack or confirmation timeout, then allows later Places or after 60s expiry", async () => {
    const lost = expect(placeOnCanvas(FIXTURES.image.id, "once", URL)).rejects.toThrow("before acknowledgement");
    await vi.waitFor(() => expect(connections).toHaveLength(1));
    connections[0]!.close();
    await lost;
    expect(count(0)).toBe(1);
    await expect(placeOnCanvas(FIXTURES.image.id, "once", URL)).resolves.toBe("/canvas/once");
    expect(count(0)).toBe(1);
    const again = placeOnCanvas(FIXTURES.image.id, "once", URL);
    await vi.waitFor(() => expect(connections).toHaveLength(3));
    connections[2]!.ack();
    await again;
    expect(count(0)).toBe(2);

    await expect(placeOnCanvas(FIXTURES.image.id, "timeout-place", { ...URL, timeoutMs: 80 })).rejects.toThrow("did not confirm");
    await expect(placeOnCanvas(FIXTURES.image.id, "timeout-place", URL)).resolves.toBe("/canvas/timeout-place");
    expect(count(3)).toBe(1);

    const lateLost = expect(placeOnCanvas(FIXTURES.image.id, "late", URL)).rejects.toThrow("before acknowledgement");
    await vi.waitFor(() => expect(connections).toHaveLength(6));
    connections[5]!.close();
    await lateLost;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    const later = placeOnCanvas(FIXTURES.image.id, "late", URL);
    await vi.waitFor(() => expect(connections).toHaveLength(7));
    connections[6]!.ack();
    await later;
    expect(count(5)).toBe(2);
  });
});

describe("batchCanvasPicks", () => {
  it("places one pick on an existing canvas without registering one", async () => {
    const result = await batchCanvasPicks(picks(1), { canvasId: "existing" }, vi.fn(), new AbortController().signal);
    expect(result.placed).toEqual(picks(1));
    expect(result.failed).toEqual([]);
    expect(result.receipt?.canvasId).toBe("existing");
    expect(posts).toHaveLength(0);
    expect(listItemNodes(server)).toHaveLength(1);
  });

  it("places 41 in order on one new canvas, carrying the same grid across batches", async () => {
    usePerRoom = true;
    const progress = vi.fn();
    const result = await batchCanvasPicks(picks(41), { title: "Selection" }, progress, new AbortController().signal);
    expect(progress.mock.calls).toEqual([[0, 41], [40, 41], [41, 41]]);
    expect(result.placed).toEqual(picks(41));
    expect(result.receipt?.picks.map((p) => p.slot)).toEqual(Array.from({ length: 41 }, (_, i) => i));
    expect([posts.length, providers, servers.size]).toEqual([1, 2, 1]);
    server = roomDoc(connections[0]!.name);
    expect(rowMajor().map((n) => n.itemId)).toEqual(picks(41).map((p) => p.itemId));
    expect(overlaps()).toBe(false);
  });

  it("keeps a whole item and its parts distinct, retrying only the missing part in its slot", async () => {
    const { fetchItem } = await import("@/canvas/CanvasNode");
    const kit = FIXTURES["design-kit"];
    vi.mocked(fetchItem).mockResolvedValueOnce({ ...kit, payload: { ...kit.payload, palette: [] } }).mockResolvedValueOnce(kit);
    const input = [null, "palette", "typefaces[0]"].map((part, index) => ({ itemId: kit.id, part, index }));
    const signal = new AbortController().signal;
    const first = await batchCanvasPicks(input, { title: "Parts" }, vi.fn(), signal);
    expect(first.placed).toEqual([input[0], input[2]]);
    expect(first.failed).toEqual([{ pick: input[1], reason: "the item has no part palette" }]);
    const next = await batchCanvasPicks(first.failed.map((f) => f.pick), { receipt: first.receipt! }, vi.fn(), signal);
    expect(next.placed).toEqual([input[1]]);
    expect(next.receipt?.operationId).toEqual(first.receipt?.operationId);
    expect(rowMajor().map((n) => n.part ?? null)).toEqual([null, "palette", "typefaces[0]"]);
    expect(posts.length).toBe(1);
  });

  it("reuses an unregistered receipt after a lost creation response, including unsent picks", async () => {
    loseRegistration = true;
    const signal = new AbortController().signal;
    const result = await batchCanvasPicks(picks(41), { title: "Retry" }, vi.fn(), signal);
    expect(result.receipt?.registered).toBe(false);
    expect(result.placed).toHaveLength(0);
    expect(result.failed.map(({ pick }) => pick)).toEqual(picks(41));
    const retry = await batchCanvasPicks(picks(41), { receipt: result.receipt! }, vi.fn(), signal);
    expect(posts[1]).toEqual(posts[0]);
    expect(retry.placed).toHaveLength(41);
    expect(listItemNodes(server)).toHaveLength(41);
  });

  it("does not register a canvas for an already aborted selection", async () => {
    const result = await batchCanvasPicks(picks(1), { title: "Stop" }, vi.fn(), AbortSignal.abort());
    expect(result.failed).toEqual([{ pick: picks(1)[0], reason: "Canceled" }]);
    expect(result.receipt).toBeUndefined();
    expect(posts).toEqual([]);
  });

  it("stops after the first batch on abort and accounts for every remaining pick", async () => {
    const ctrl = new AbortController();
    const result = await batchCanvasPicks(picks(41), { title: "Stop" }, (n) => { if (n === 40) ctrl.abort(); }, ctrl.signal);
    expect(result.placed).toHaveLength(40);
    expect(result.failed).toEqual([{ pick: picks(1, 41)[0], reason: "Canceled" }]);
    expect([providers, listItemNodes(server).length]).toEqual([1, 40]);
  });

  it("keeps unconfirmed writes retryable on in-flight abort without duplicating them", async () => {
    mode = "manual";
    const ctrl = new AbortController();
    const work = batchCanvasPicks(picks(2), { title: "Interrupted" }, vi.fn(), ctrl.signal);
    await vi.waitFor(() => expect(listItemNodes(server)).toHaveLength(2));
    ctrl.abort();
    const result = await work;
    expect(result.placed).toEqual([]);
    expect(result.failed).toHaveLength(2);
    mode = "ok";
    const retry = await batchCanvasPicks(picks(2), { receipt: result.receipt! }, vi.fn(), new AbortController().signal);
    expect(retry.placed).toEqual(picks(2));
    expect([posts.length, listItemNodes(server).length]).toEqual([1, 2]);
  });
});
