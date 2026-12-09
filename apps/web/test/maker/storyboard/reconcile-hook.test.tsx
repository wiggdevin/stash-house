/**
 * 3z W3 call site: `useBoard` (store.ts) puts a merged board back in order after the doc changes, and only while the
 * board is shown.
 */
import { act, renderHook } from "@testing-library/react";
import { createCanvasDoc, createFrame, joinMake, LOCAL, makeFrames, setFrameMake } from "@stash/doc";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addShot } from "@/maker/storyboard/model";
import { useBoard } from "@/maker/storyboard/store";

const MAKE = "m_" + "e".repeat(32);

function twoPeers() {
  const doc = createCanvasDoc();
  doc.clientID = 1;
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2000, y: 0, name: `Shot ${i + 1}` }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    ids.push(id);
  }
  const peer = (c: number) => {
    const d = new Y.Doc();
    d.clientID = c;
    Y.applyUpdate(d, Y.encodeStateAsUpdate(doc));
    return d;
  };
  const a = peer(11),
    b = peer(22);
  addShot(a, MAKE, ids[0]!, "blank");
  addShot(b, MAKE, ids[0]!, "blank");
  return { a, b };
}
const pages = (d: Y.Doc) => makeFrames(d, MAKE).map((f) => f.page);

describe("3z W3: useBoard reconciles the shown board", () => {
  it("a remote update that ties two pages is put back in order after the update (3z W3)", async () => {
    const { a, b } = twoPeers();
    const { result, unmount } = renderHook(() => useBoard(a, MAKE));
    await act(async () => {
      Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
      await Promise.resolve();
    });
    expect(pages(a)).toEqual([0, 1, 2, 3, 4]);
    expect(result.current.shots.map((s) => s.frame.page)).toEqual([0, 1, 2, 3, 4]);
    unmount();
  });

  it("a board that is not shown is left as it is", async () => {
    const { a, b } = twoPeers();
    const { unmount } = renderHook(() => useBoard(a, MAKE));
    unmount();
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
    await Promise.resolve();
    expect(pages(a)).toEqual([0, 1, 1, 2, 3]);
  });
});
