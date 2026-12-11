import type * as Y from "yjs";

// The panel and the inspector action are siblings. Keep edits with the doc when the frame is deselected.
const edits = new WeakMap<Y.Doc, Map<string, symbol>>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

export function onKitEdits(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function kitEdit(doc: Y.Doc, frameId: string): symbol | undefined {
  return edits.get(doc)?.get(frameId);
}

export function markKitEdited(doc: Y.Doc, frameId: string): void {
  const frames = edits.get(doc) ?? new Map<string, symbol>();
  edits.set(doc, frames);
  frames.set(frameId, Symbol());
  emit();
}

export function markKitSaved(doc: Y.Doc, frameId: string, saved: symbol | undefined): void {
  if (!saved || kitEdit(doc, frameId) !== saved) return;
  edits.get(doc)?.delete(frameId);
  emit();
}
