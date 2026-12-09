// Ported from morphic-studio-clone/packages/doc/src/ids.ts (study clone). Strict-mode fixes only.
// UUIDv7, the id format Morphic uses for new entities (e.g. 01a24782-d45a-7544-...).
export function uuidv7(now: number = Date.now()): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  const ts = BigInt(now);
  for (let i = 0; i < 6; i++) b[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * A stable id for the node a maker plan puts in `slot` on `frameId` (`n` counts repeats of one slot). Two peers that
 * lay out the same frame at the same time write the same keys, so the doc converges on one node per slot instead of
 * two copies. UUID-shaped (version 8, "custom") from four FNV-1a passes; not a secret, only a stable key.
 */
export function slotNodeId(frameId: string, slot: string, n = 0): string {
  const text = `${frameId}\u0000${slot}\u0000${n}`;
  let h = "";
  for (const seed of [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b]) {
    let x = seed >>> 0;
    for (let i = 0; i < text.length; i++) x = Math.imul(x ^ text.charCodeAt(i), 0x01000193) >>> 0;
    h += x.toString(16).padStart(8, "0");
  }
  const v = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${v}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
