import { createCanvasDoc, createFrame, joinMake, LOCAL, setFrameMake, setShot } from "@stash/doc";
import * as Y from "yjs";

export function makeBoard(
  n: number,
  make: string,
  opts: { step?: number; xs?: number[]; y?: number; background?: string; durations?: number[]; dur?: number; beats?: boolean } = {},
) {
  const doc = createCanvasDoc(), step = opts.step ?? 2000;
  doc.clientID = 1;
  const ids = Array.from({ length: n }, (_, i) => {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: opts.xs ? opts.xs[i]! : i * step, y: opts.y ?? 0, name: `Shot ${i + 1}`, ...(opts.background ? { background: opts.background } : {}) }, LOCAL);
    if (i === 0) setFrameMake(doc, id, make, LOCAL); else joinMake(doc, id, make, i, LOCAL);
    const dur = opts.durations?.[i] ?? opts.dur;
    if (opts.beats || dur) setShot(doc, id, { ...(opts.beats ? { shotCaption: `Beat ${i + 1}`, shotType: i === 0 ? "wide" : "medium", shotCamera: i === 0 ? "pan" : "static" } : {}), ...(dur ? { shotDurationS: dur } : {}) }, LOCAL);
    return id;
  });
  return { doc, ids };
}

export const peerDoc = (from: Y.Doc, clientID: number) => { const d = new Y.Doc(); d.clientID = clientID; Y.applyUpdate(d, Y.encodeStateAsUpdate(from)); return d; };
export const syncDocs = (a: Y.Doc, b: Y.Doc) => { Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b))); Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a))); };
