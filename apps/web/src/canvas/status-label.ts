type SyncState = "synced" | "local" | "connected" | "syncing" | "connecting" | "offline";
const SYNC: Record<SyncState, string> = { synced: "Synced", local: "Local", connected: "Syncing", syncing: "Syncing", connecting: "Connecting", offline: "Offline" };

export const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
export const statusLabel = (status: string, items: number, frames: number) =>
  `${SYNC[status as SyncState] ?? "Offline"} · ${count(items, "item")}${frames ? ` · ${count(frames, "frame")}` : ""}`;
export const canvasEmpty = (items: number, frames: number, panels: number) => items + frames + panels === 0;
