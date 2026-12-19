import type * as Y from "yjs";

const edits = new WeakMap<Y.Doc, Map<string, symbol>>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export const onKitEdits = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const kitEdit = (doc: Y.Doc, frameId: string) => edits.get(doc)?.get(frameId);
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
