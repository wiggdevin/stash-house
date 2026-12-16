// Only the mounted canvas dock can take a draft. Opening never sends a message.
const docks = new Map<string, (text: string) => void>();

export function registerDraft(canvasId: string, open: (text: string) => void) {
  docks.set(canvasId, open);
  return () => { if (docks.get(canvasId) === open) docks.delete(canvasId); };
}

export function openCanvasChat(canvasId: string, text: string) {
  const open = docks.get(canvasId);
  if (!open) throw new Error("Canvas chat is unavailable.");
  open(text);
}
