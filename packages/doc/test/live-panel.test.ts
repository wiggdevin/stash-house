/** Wave 0 (roadmap 2026-12-08): the sync check accepts a pinned generated panel, at the root or in a section only. */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { agentCreateSection, createCanvasDoc, entityProblem, updateProblem } from "../src/index.ts";

const panel = (id: string, parentId: string | null) => ({
  id, type: "live-panel", name: "Campaign brief", orderIndex: "a0", parentId,
  left: 0, top: 0, width: 320, height: 240, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false,
  libraryId: "ad", version: 1, source: 'root = Brief("Spring")', targetIds: ["f1"], state: { headline: "Spring", formats: ["1080x1080"] },
});

function addFromPeer(server: Y.Doc, value: Record<string, unknown>): Uint8Array {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
  const sv = Y.encodeStateVector(peer);
  const m = new Y.Map<unknown>();
  for (const [k, v] of Object.entries(value)) m.set(k, v);
  peer.getMap("artboards").set(value.id as string, m);
  return Y.encodeStateAsUpdate(peer, sv);
}

describe("live-panel node in validate.ts", () => {
  it("passes a valid live panel at the root and refuses a bad one", () => {
    expect(entityProblem("artboards", "lp1", panel("lp1", null))).toBeNull();
    expect(entityProblem("artboards", "lp1", { ...panel("lp1", null), source: "" })).toMatch(/source/);
    expect(entityProblem("artboards", "lp1", { ...panel("lp1", null), state: { a: { nested: true } } })).toMatch(/state/);
    expect(entityProblem("artboards", "lp1", { ...panel("lp1", null), orderIndex: "!!" })).toMatch(/orderIndex/);
    expect(entityProblem("artboards", "lp1", { ...panel("lp1", null), extra: "x".repeat(10) })).not.toBeNull();
  });

  it("refuses a peer update that changes a pinned panel's source, library, version or targets; state may change", () => {
    const server = createCanvasDoc();
    Y.applyUpdate(server, addFromPeer(server, panel("lp1", null)));
    const change = (key: string, value: unknown) => {
      const peer = new Y.Doc();
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
      const sv = Y.encodeStateVector(peer);
      (peer.getMap("artboards").get("lp1") as Y.Map<unknown>).set(key, value);
      return Y.encodeStateAsUpdate(peer, sv);
    };
    expect(updateProblem(server, change("source", 'root = Brief("Other")'))).toMatch(/source of a pinned panel/);
    expect(updateProblem(server, change("libraryId", "board"))).toMatch(/libraryId of a pinned panel/);
    expect(updateProblem(server, change("version", 2))).toMatch(/version of a pinned panel/);
    expect(updateProblem(server, change("targetIds", ["f2"]))).toMatch(/targetIds of a pinned panel/);
    expect(updateProblem(server, change("state", { headline: "Summer" }))).toBeNull();
    expect(updateProblem(server, change("left", 40))).toBeNull();
  });

  it("accepts a live panel from a peer at the root or in a section, not inside a frame or a missing parent", () => {
    const server = createCanvasDoc();
    expect(updateProblem(server, addFromPeer(server, panel("lp1", null)))).toBeNull();
    const sec = agentCreateSection(server, { name: "S", x: 0, y: 0 }, "agent:chat");
    expect(updateProblem(server, addFromPeer(server, panel("lp2", sec)))).toBeNull();
    expect(updateProblem(server, addFromPeer(server, panel("lp3", "missing")))).toMatch(/live panel's parent must be a section/);
  });
});
