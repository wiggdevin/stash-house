/**
 * The canvas sidebar's stored state and its shortcut (W2-4a; pure). Open, tab and pinned persist per browser in
 * localStorage, like the tray width. Cmd+\ (Ctrl+\ off macOS) toggles the sidebar, never while typing.
 */
export const SIDEBAR_TABS = ["layers", "chats", "assets"] as const;
export type SidebarTab = (typeof SIDEBAR_TABS)[number];

export interface SidebarState {
  open: boolean;
  tab: SidebarTab;
  pinned: boolean;
}

export const SIDEBAR_KEY = "stash.canvas.sidebar";
export const SIDEBAR_DEFAULT: SidebarState = { open: false, tab: "layers", pinned: false };

export function readSidebar(): SidebarState {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(SIDEBAR_KEY);
    if (!raw) return SIDEBAR_DEFAULT;
    const v = JSON.parse(raw) as Partial<Record<keyof SidebarState, unknown>>;
    if (typeof v.open !== "boolean" || typeof v.pinned !== "boolean" || !SIDEBAR_TABS.includes(v.tab as SidebarTab)) return SIDEBAR_DEFAULT;
    return { open: v.open, tab: v.tab as SidebarTab, pinned: v.pinned };
  } catch {
    return SIDEBAR_DEFAULT;
  }
}

export function writeSidebar(s: SidebarState): void {
  try {
    localStorage.setItem(SIDEBAR_KEY, JSON.stringify({ open: s.open, tab: s.tab, pinned: s.pinned }));
  } catch {
    // Storage full or blocked: the sidebar still works for this page.
  }
}

/** Store only these fields, merged into the stored value read now (another tab may have changed the others). */
export function patchSidebar(patch: Partial<SidebarState>): void {
  writeSidebar({ ...readSidebar(), ...patch });
}

/** An input, a textarea (the chat box), a select or editable text (a text layer being edited). */
export function typingTarget(t: EventTarget | null): boolean {
  if (!t || typeof (t as Element).closest !== "function") return false;
  const el = t as HTMLElement;
  if (el.isContentEditable) return true;
  return !!el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');
}

export interface ShortcutKey {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
}

export const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** Cmd+\ on macOS, Ctrl+\ elsewhere (the Backslash key on any layout), and not while typing. */
export function isSidebarShortcut(e: ShortcutKey, mac: boolean): boolean {
  if (e.key !== "\\" && e.code !== "Backslash") return false;
  if (e.altKey || (mac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey)) return false;
  return !typingTarget(e.target);
}

export type RailPosition = "left" | "bottom" | "collapsed";
const RAIL_KEY = "stash.canvas.rail";

export function readRailPosition(): RailPosition {
  try {
    const position = localStorage.getItem(RAIL_KEY);
    return position === "bottom" || position === "collapsed" ? position : "left";
  } catch {
    return "left";
  }
}

export function writeRailPosition(position: RailPosition) {
  try {
    localStorage.setItem(RAIL_KEY, position);
  } catch {
    // Storage blocked: keep the preference for this page.
  }
}
