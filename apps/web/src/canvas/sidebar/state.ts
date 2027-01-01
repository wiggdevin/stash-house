export const SIDEBAR_TABS = ["layers", "chats", "assets"] as const;
export type SidebarTab = (typeof SIDEBAR_TABS)[number];
export interface SidebarState { open: boolean; tab: SidebarTab; pinned: boolean }
export type RailEdge = "left" | "right" | "top" | "bottom";
export type RailPosition = RailEdge | "collapsed";

export const SIDEBAR_KEY = "stash.canvas.sidebar";
export const SIDEBAR_DEFAULT: SidebarState = { open: false, tab: "layers", pinned: false };
const RAIL_KEY = "stash.canvas.rail";
const RAIL_OFFSET_KEY = "stash.canvas.rail.offset";

export function readSidebar(): SidebarState {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(SIDEBAR_KEY);
    const v = raw ? (JSON.parse(raw) as Partial<Record<keyof SidebarState, unknown>>) : null;
    return v && typeof v.open === "boolean" && typeof v.pinned === "boolean" && SIDEBAR_TABS.includes(v.tab as SidebarTab)
      ? { open: v.open, tab: v.tab as SidebarTab, pinned: v.pinned } : SIDEBAR_DEFAULT;
  } catch { return SIDEBAR_DEFAULT; }
}

export const writeSidebar = ({ open, tab, pinned }: SidebarState) => { try { localStorage.setItem(SIDEBAR_KEY, JSON.stringify({ open, tab, pinned })); } catch {} };
export const patchSidebar = (patch: Partial<SidebarState>) => writeSidebar({ ...readSidebar(), ...patch });

export function typingTarget(t: EventTarget | null): boolean {
  if (!t || typeof (t as Element).closest !== "function") return false;
  const el = t as HTMLElement;
  return el.isContentEditable || !!el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');
}

export const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const isSidebarShortcut = (e: { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; target: EventTarget | null }, mac: boolean) =>
  (e.key === "\\" || e.code === "Backslash") && !e.altKey && (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !typingTarget(e.target);

export function readRailPosition(): RailPosition {
  try {
    const pos = localStorage.getItem(RAIL_KEY);
    return pos === "bottom" || pos === "top" || pos === "right" || pos === "collapsed" ? pos : "left";
  } catch { return "left"; }
}
export const writeRailPosition = (position: RailPosition) => { try { localStorage.setItem(RAIL_KEY, position); } catch {} };

export function readRailOffset(): number | null {
  try {
    const raw = localStorage.getItem(RAIL_OFFSET_KEY);
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null;
  } catch { return null; }
}
export function writeRailOffset(offset: number | null) {
  try {
    if (offset === null) localStorage.removeItem(RAIL_OFFSET_KEY);
    else localStorage.setItem(RAIL_OFFSET_KEY, String(Math.max(0, Math.min(1, offset))));
  } catch {}
}
