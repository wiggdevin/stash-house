/**
 * C2 review WARN 5: a detached part's copy (`embedded`) was any record. The sync check let a wrong-typed swatch, an
 * extra key or a prompt of any length through, bounded only by the 4 MiB message cap. It now parses with the bounded
 * PartSnapshotSchema when an update adds or changes it; a node saved before with another shape still moves.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { PART_SNAPSHOT_SWATCHES_MAX, PART_SNAPSHOT_TEXT_MAX } from "@stash/schema";
import { createCanvasDoc, LOCAL, ops, updateProblem } from "../src/index.ts";

const kit = { itemId: "sample-kit", itemKind: "design-kit" as const, x: 0, y: 0, parts: ["palette", "prompt"] };
const swatch = { name: "Ink", hex: "#111111", role: null, usage: null };
const resolveItem = (id: string) => ({ id, kind: "design-kit" as const });
const pull = (to: Y.Doc, from: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

/** A server doc with an exploded kit, and a peer that detached its palette (or prompt) and then wrote `embedded` raw. */
function detachedWith(part: "palette" | "prompt", embedded: unknown) {
  const server = createCanvasDoc();
  const parent = ops.placeItem(server, kit, LOCAL);
  const [palette, prompt] = ops.explode(server, parent, LOCAL);
  const peer = new Y.Doc();
  pull(peer, server);
  const copy = ops.detach(peer, part === "palette" ? palette! : prompt!, LOCAL, part === "palette" ? { palette: [swatch] } : { prompt: "ok" });
  peer.transact(() => (peer.getMap("artboards").get(copy) as Y.Map<unknown>).set("embedded", embedded), LOCAL);
  return { server, peer, copy };
}
const check = (server: Y.Doc, peer: Y.Doc) => updateProblem(server, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(server)), { resolveItem });

describe("a detached part's snapshot at the sync check", () => {
  it.each([
    ["a wrong-typed swatch", "palette", { palette: [{ hex: 42 }] }],
    ["an extra key", "palette", { palette: [swatch], script: "x" }],
    ["too many swatches", "palette", { palette: Array.from({ length: PART_SNAPSHOT_SWATCHES_MAX + 1 }, () => swatch) }],
    ["a prompt past the cap", "prompt", { prompt: "x".repeat(PART_SNAPSHOT_TEXT_MAX + 1) }],
    ["an empty prompt", "prompt", { prompt: "  " }],
  ] as const)("refuses %s", (_, part, embedded) => {
    const { server, peer } = detachedWith(part, embedded);
    expect(check(server, peer)).toMatch(/embedded is not a valid part snapshot/);
  });

  it.each([
    ["palette", { palette: [swatch] }],
    ["prompt", { prompt: "A short design prompt" }],
  ] as const)("accepts a valid %s snapshot", (part, embedded) => {
    const { server, peer } = detachedWith(part, embedded);
    expect(check(server, peer)).toBeNull();
  });

  it("the detach op refuses a malformed snapshot before it writes", () => {
    const doc = createCanvasDoc();
    const parent = ops.placeItem(doc, kit, LOCAL);
    const [palette] = ops.explode(doc, parent, LOCAL);
    expect(() => ops.detach(doc, palette!, LOCAL, { palette: [{ hex: 42 }] })).toThrow();
    expect(ops.listItemNodes(doc).some((n) => n.detachedFrom)).toBe(false);
  });

  it("a node already saved with another snapshot shape still moves (an older doc is not locked out)", () => {
    const { peer, copy } = detachedWith("palette", { palette: [{ hex: 42 }], legacy: true });
    const server = new Y.Doc();
    pull(server, peer);
    const mover = new Y.Doc();
    pull(mover, server);
    ops.moveNodes(mover, [copy], 40, 0, LOCAL);
    expect(check(server, mover)).toBeNull();
  });
});
