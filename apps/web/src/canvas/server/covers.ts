import { readStoredCanvasRows, storedCanvasRevisions, type Store } from "@stash/data";
import { canvasDocName, createCanvasDoc, layerSourceFor, listItemNodes } from "@stash/doc";
import { mediaUrl, previewableMediaUrl, type CanvasItemNode, type LayerNode } from "@stash/schema";
import * as Y from "yjs";
import { findItem, findSummary } from "@/library/server/catalog";

type Picture = CanvasItemNode | LayerNode;
type Picked = Pick<Picture, "itemId" | "part">;
type Revision = { count: number; lastSeq: number };

// Keep the ranking, including alternatives for items that disappear or share a cover.
// Only the latest revision per workspace-qualified document occupies a slot.
const cache = new Map<string, Revision & { picks: Picked[] }>();
const MAX_CANVASES = 128;
const MAX_KEY_CHARS_PER_CANVAS = 64 * 1024;

const area = (n: Picture) => Math.abs(n.width * n.scaleX * n.height * n.scaleY);
const visible = (n: Picture) => n.visible !== false && area(n) > 0;
const byArea = (a: Picture, b: Picture) =>
  area(b) - area(a) || a.top - b.top || a.left - b.left || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function ranked(doc: Y.Doc): Picked[] {
  const items = listItemNodes(doc).filter(visible).sort(byArea);
  // One pass instead of scanning every node once per frame.
  const nodes = doc.getMap<Y.Map<unknown>>("artboards");
  const layers: LayerNode[] = [];
  for (const node of nodes.values()) {
    if (node.get("type") !== "layer") continue;
    const layer = node.toJSON() as LayerNode;
    const frame = nodes.get(layer.parentId);
    if (frame?.get("type") !== "frame" || frame.get("visible") === false) continue;
    if (visible(layer) && layer.opacity !== 0 && (layer.mediaKind === "image" || layer.mediaKind === "video")) layers.push(layer);
  }
  const unique = new Map<string, Picked>();
  for (const { itemId, part } of [...items, ...layers.sort(byArea)]) {
    if (typeof itemId === "string" && !unique.has(itemId)) {
      unique.set(itemId, { itemId, part: typeof part === "string" && /^assets\[\d+\]$/.test(part) ? part : null });
    }
  }
  return [...unique.values()];
}

function candidates(workspaceId: string, canvasId: string, revision: Revision): Picked[] {
  const name = canvasDocName(workspaceId, canvasId);
  const hit = cache.get(name);
  if (hit && hit.count === revision.count && hit.lastSeq === revision.lastSeq) return hit.picks;

  const { rows } = readStoredCanvasRows(name, workspaceId, canvasId);
  if (!rows.length) return [];
  const doc = createCanvasDoc();
  try {
    Y.applyUpdate(doc, Y.mergeUpdates(rows.map((row) => row.data)));
    if (doc.store.pendingStructs || doc.store.pendingDs) return [];
    const picks = ranked(doc);
    // A sync write can land after the revision query. Label the result with the rows actually decoded.
    cache.delete(name);
    // Never truncate the fallback list to make an unusually large entry fit.
    if (picks.reduce((n, p) => n + p.itemId.length + (p.part?.length ?? 0), 0) <= MAX_KEY_CHARS_PER_CANVAS) {
      const oldest = cache.keys().next().value;
      if (cache.size >= MAX_CANVASES && oldest) cache.delete(oldest);
      cache.set(name, { count: rows.length, lastSeq: rows.at(-1)?.seq ?? 0, picks });
    }
    return picks;
  } finally {
    doc.destroy();
  }
}

function resolveCovers(store: Store, picks: Picked[]): string[] {
  const urls = new Set<string>();
  for (const { itemId, part } of picks) {
    const summary = findSummary(itemId, store);
    if (!summary) continue;
    let url = summary.cover && mediaUrl(summary.cover.media, store.scope);
    if (part) {
      const item = findItem(itemId, store);
      const source = item && layerSourceFor(item, part);
      if (source && typeof source !== "string" && source.mediaKind === "image") {
        const asset = mediaUrl(source.media, store.scope);
        if (previewableMediaUrl(asset, true)) url = asset;
      }
    }
    if (url && previewableMediaUrl(url, true)) urls.add(url);
    if (urls.size === 6) break;
  }
  return [...urls];
}

/** Only the canvas index needs pictures. A failed read must leave the links usable. */
export function canvasCards(store: Store) {
  const canvases = store.listCanvasSummaries();
  const { workspaceId } = store.scope;
  let revisions: ReturnType<typeof storedCanvasRevisions>;
  try {
    revisions = storedCanvasRevisions(workspaceId);
  } catch {
    return canvases.map((canvas) => ({ ...canvas, covers: [] }));
  }
  return canvases.map((canvas) => {
    const revision = revisions.get(canvas.id);
    try {
      const covers = revision ? resolveCovers(store, candidates(workspaceId, canvas.id, revision)) : [];
      return { ...canvas, covers };
    } catch {
      return { ...canvas, covers: [] };
    }
  });
}
