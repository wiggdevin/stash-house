/**
 * Makers review W15: placeOnCanvas writes the card, then the connection closes (or the confirmation times out) before
 * the server's acknowledgement reaches the tab, though the server has the card. Pressing Place again used to add a
 * second card. The retry now finds the first card on the canvas and adds none. (Copied from the makers audit's
 * reproducer; no real server: the provider is mocked and the URL never opens.)
 */
import { beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { listItemNodes } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { placeOnCanvas } from "@/canvas/place-on-canvas";

let server: Y.Doc;
let attempt: number;
/** How the first attempt loses its acknowledgement: the socket closes, or nothing ever answers. */
let firstLoss: "close" | "silence";
vi.mock("@hocuspocus/provider", () => ({
  HocuspocusProvider: class {
    hasUnsyncedChanges: boolean;
    constructor({ document, onSynced }: { document: Y.Doc; onSynced: (event: { state: boolean }) => void }) {
      this.hasUnsyncedChanges = ++attempt === 1;
      Y.applyUpdate(document, Y.encodeStateAsUpdate(server));
      document.on("update", (update: Uint8Array) => Y.applyUpdate(server, update));
      queueMicrotask(() => onSynced({ state: true }));
    }
    on(event: string, listener: () => void) {
      if (event === "close" && this.hasUnsyncedChanges && firstLoss === "close") queueMicrotask(listener);
    }
    off() {}
    destroy() {}
  },
}));
vi.mock("@/canvas/CanvasNode", () => ({ fetchItem: async () => FIXTURES.image }));

const URL = { syncUrl: "ws://127.0.0.1:9/unused" };

beforeEach(() => {
  server = new Y.Doc();
  attempt = 0;
});

it("retry after a lost placement acknowledgement keeps one card", async () => {
  firstLoss = "close";
  await expect(placeOnCanvas(FIXTURES.image.id, "place", URL)).rejects.toThrow("before acknowledgement");
  expect(listItemNodes(server)).toHaveLength(1);
  await expect(placeOnCanvas(FIXTURES.image.id, "place", URL)).resolves.toBe("/canvas/place");
  expect(listItemNodes(server)).toHaveLength(1);
});

it("retry after a confirmation timeout keeps one card", async () => {
  firstLoss = "silence";
  await expect(placeOnCanvas(FIXTURES.image.id, "place-2", { ...URL, timeoutMs: 200 })).rejects.toThrow("did not confirm");
  expect(listItemNodes(server)).toHaveLength(1);
  await expect(placeOnCanvas(FIXTURES.image.id, "place-2", URL)).resolves.toBe("/canvas/place-2");
  expect(listItemNodes(server)).toHaveLength(1);
});

it("a confirmed placement does not stop a later deliberate one", async () => {
  firstLoss = "close";
  attempt = 1; // every attempt is acknowledged
  await placeOnCanvas(FIXTURES.image.id, "place-3", URL);
  await placeOnCanvas(FIXTURES.image.id, "place-3", URL);
  expect(listItemNodes(server)).toHaveLength(2);
});
