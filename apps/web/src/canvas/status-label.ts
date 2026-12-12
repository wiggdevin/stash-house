/** The canvas sync pill: the sync state, then what is on the canvas, counted with plain plurals. */
export type SyncState = "synced" | "local" | "connected" | "syncing" | "connecting" | "offline";

const SYNC: Record<SyncState, string> = { synced: "Synced", local: "Local", connected: "Syncing", syncing: "Syncing", connecting: "Connecting", offline: "Offline" };

export const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function statusLabel(status: string, items: number, frames: number): string {
  return `${SYNC[status as SyncState] ?? "Offline"} · ${count(items, "item")}${frames ? ` · ${count(frames, "frame")}` : ""}`;
}

/** The empty-canvas hint shows only when nothing at all is on the canvas: no items, no frames, no pinned panels. */
export const canvasEmpty = (items: number, frames: number, panels: number) => items + frames + panels === 0;
