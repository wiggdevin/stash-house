/**
 * C2 review WARN 6: a Place that started while another Place of the same item on the same canvas still waited for its
 * acknowledgement reused that card and reported success: two deliberate Places, one card. And a failed acknowledgement's
 * record never expired, so a much later deliberate Place was swallowed too. The record is now made only on a failed
 * acknowledgement, used by one retry, and forgotten after a minute. (Mock provider from the review probe; no server.)
 */
import * as Y from "yjs";
import { listItemNodes } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { placeOnCanvas } from "@/canvas/place-on-canvas";

const connections: {name: string; ack: () => void; close: () => void}[] = [];
const servers = new Map<string, Y.Doc>();
const discard = new Set<number>();
const URL = {syncUrl:"ws://127.0.0.1:9/unused"};
const serverFor = (name: string) => {
  if (!servers.has(name)) servers.set(name, new Y.Doc());
  return servers.get(name)!;
};
vi.mock("@hocuspocus/provider", () => ({
  HocuspocusProvider: class {
    hasUnsyncedChanges = true;
    listeners = new Map<string, () => void>();
    constructor({name,document,onSynced}: {name:string;document:Y.Doc;onSynced:(event:{state:boolean})=>void}) {
      const server = serverFor(name);
      const n = connections.length;
      connections.push({
        name,
        ack: () => { this.hasUnsyncedChanges=false; this.listeners.get("unsyncedChanges")?.(); },
        close: () => this.listeners.get("close")?.(),
      });
      Y.applyUpdate(document,Y.encodeStateAsUpdate(server));
      document.on("update",(update:Uint8Array)=>{if(!discard.has(n))Y.applyUpdate(server,update);});
      queueMicrotask(()=>onSynced({state:true}));
    }
    on(name: string, cb: () => void) { this.listeners.set(name,cb); }
    off(name: string) { this.listeners.delete(name); }
    destroy() {}
  },
}));
vi.mock("@/canvas/CanvasNode",()=>({fetchItem:async()=>FIXTURES.image}));
const count = (i: number) => listItemNodes(serverFor(connections[i]!.name)).length;

beforeEach(() => {
  window.history.replaceState(null,"","/");
  servers.clear();
  connections.length=0;
  discard.clear();
});

afterEach(() => vi.restoreAllMocks());

it("two deliberate Places that overlap while the first waits for its acknowledgement give two cards", async () => {
  const a = placeOnCanvas(FIXTURES.image.id,"two-clicks",URL);
  await vi.waitFor(()=>expect(count(0)).toBe(1));
  const b = placeOnCanvas(FIXTURES.image.id,"two-clicks",URL);
  await vi.waitFor(()=>expect(connections).toHaveLength(2));
  connections[1]!.ack();
  connections[0]!.ack();
  expect(await Promise.all([a,b])).toEqual(["/canvas/two-clicks","/canvas/two-clicks"]);
  expect(count(0)).toBe(2);
});

it("a failed acknowledgement covers one retry within a minute, not a later deliberate Place", async () => {
  const lost = expect(placeOnCanvas(FIXTURES.image.id,"late",URL)).rejects.toThrow("before acknowledgement");
  await vi.waitFor(()=>expect(connections).toHaveLength(1));
  connections[0]!.close();
  await lost;
  expect(count(0)).toBe(1);
  const now = Date.now();
  vi.spyOn(Date,"now").mockReturnValue(now + 61_000);
  const later = placeOnCanvas(FIXTURES.image.id,"late",URL);
  await vi.waitFor(()=>expect(connections).toHaveLength(2));
  connections[1]!.ack();
  await later;
  expect(count(0)).toBe(2);
});

it("a retry soon after a failed acknowledgement keeps one card, and only that one retry is absorbed", async () => {
  const lost = expect(placeOnCanvas(FIXTURES.image.id,"once",URL)).rejects.toThrow("before acknowledgement");
  await vi.waitFor(()=>expect(connections).toHaveLength(1));
  connections[0]!.close();
  await lost;
  await expect(placeOnCanvas(FIXTURES.image.id,"once",URL)).resolves.toBe("/canvas/once");
  expect(count(0)).toBe(1);
  const again = placeOnCanvas(FIXTURES.image.id,"once",URL);
  await vi.waitFor(()=>expect(connections).toHaveLength(3));
  connections[2]!.ack();
  await again;
  expect(count(0)).toBe(2);
});
