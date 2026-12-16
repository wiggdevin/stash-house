"use client";
/**
 * The canvas sidebar's state (W2-4a): open, tab and pinned (kept per browser), its width (the tray's stored width),
 * Cmd/Ctrl+\, the outside click that closes an unpinned sidebar, and focus back to the opener on close.
 */
import { TRAY_WIDTH } from "@stash/schema";
import { useCallback, useEffect, useRef, useState } from "react";
import { readTrayWidth, writeTrayWidth } from "@/tray/width";
import { SIDEBAR_DEFAULT, isMac, isSidebarShortcut, patchSidebar, readSidebar, type SidebarState, type SidebarTab } from "./state";

const SIDEBAR = '[data-testid="canvas-sidebar"]';
/** A modal or popover boundary; the shortcut works inside one only when it is the dock or the sidebar (fix 2, R3). */
const MODAL = '[role="dialog"], [role="alertdialog"], [aria-modal="true"]';
const OWN = `[data-testid="agent-dock"], ${SIDEBAR}`;
/**
 * Presses here never count as outside: the sidebar and the left rail (its toggle, switches and tools sit beside it),
 * and the rail's More menu, whose rows are rail tools (round 2).
 */
const INSIDE = `${SIDEBAR}, [data-testid="canvas-rail"], [data-testid="canvas-sidebar-toggle"], [data-testid="canvas-tool-tray"], [data-testid="canvas-more-menu"], [data-testid="canvas-settings-menu"], [data-testid="maker-new-frame-menu"], [data-testid="recipe-menu"]`;

export interface CanvasSidebar {
  open: boolean;
  tab: SidebarTab;
  /** Pinned and wide: a column the canvas area starts right of. Under 640px the sidebar is a sheet and never pinned. */
  pinned: boolean;
  width: number;
  toggleRef: React.RefObject<HTMLButtonElement | null>;
  show: (tab?: SidebarTab) => void;
  /** `focusBack`: focus returns to the opener (or the toggle); an outside click leaves focus where it went. */
  hide: (focusBack?: boolean) => void;
  toggle: () => void;
  setTab: (tab: SidebarTab) => void;
  setPinned: (pinned: boolean) => void;
  /** The toolbar's library tool: opens on Assets, or closes when Assets already shows. */
  library: () => void;
  setWidth: (w: number) => void;
  commitWidth: (w: number) => void;
}

/** @param initialAssets the host's `trayOpen` (tests, deep links): start open on Assets without reading storage. */
export function useCanvasSidebar({ initialAssets, narrow }: { initialAssets: boolean; narrow: boolean }): CanvasSidebar {
  const [s, setS] = useState<SidebarState>(() => (initialAssets ? { open: true, tab: "assets", pinned: false } : SIDEBAR_DEFAULT));
  useEffect(() => {
    if (!initialAssets) setS(readSidebar());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the stored state is read once, after hydration
  }, []);
  const [width, setWidth] = useState<number>(TRAY_WIDTH.default);
  useEffect(() => setWidth(readTrayWidth()), []);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const focusBack = useRef(false);
  const focusIn = useRef(false);

  // Only a person's change is stored: the `trayOpen` start is not. The fields that changed are stored after the commit,
  // merged into what storage holds now, so another tab's change to another field is kept (review N1).
  const latest = useRef(s);
  latest.current = s;
  const pending = useRef<Partial<SidebarState> | null>(null);
  const change = useCallback((f: (p: SidebarState) => SidebarState) => {
    const p = latest.current;
    const n = f(p);
    if (n === p) return;
    const patch: Partial<SidebarState> = { ...pending.current };
    for (const k of ["open", "tab", "pinned"] as const) if (n[k] !== p[k]) Object.assign(patch, { [k]: n[k] });
    pending.current = patch;
    latest.current = n;
    setS(n);
  }, []);
  useEffect(() => {
    if (!pending.current) return;
    patchSidebar(pending.current);
    pending.current = null;
  }, [s]);
  const show = useCallback(
    (tab?: SidebarTab) => {
      const a = typeof document === "undefined" ? null : document.activeElement;
      // The page itself is no opener: closing then lands on the toggle chip.
      if (a instanceof HTMLElement && !a.closest(SIDEBAR)) opener.current = a === document.body ? null : a;
      focusIn.current = true;
      change((p) => (p.open && (!tab || p.tab === tab) ? p : { ...p, open: true, tab: tab ?? p.tab }));
    },
    [change],
  );
  const hide = useCallback(
    (back = true) => {
      focusBack.current = back;
      change((p) => (p.open ? { ...p, open: false } : p));
    },
    [change],
  );
  // Opened by a person (button, shortcut, library tool), focus goes to the selected tab; restored from storage, it stays.
  useEffect(() => {
    if (!s.open || !focusIn.current) return;
    focusIn.current = false;
    document.querySelector<HTMLElement>(`${SIDEBAR} [role="tab"][aria-selected="true"]`)?.focus();
  }, [s.open, s.tab]);
  useEffect(() => {
    if (s.open || !focusBack.current) return;
    focusBack.current = false;
    const o = opener.current;
    (o?.isConnected ? o : toggleRef.current)?.focus();
  }, [s.open]);
  const open = s.open;
  const tab = s.tab;
  const toggle = useCallback(() => (open ? hide() : show()), [open, hide, show]);
  // A rail tool: pressing it again keeps focus on it.
  const library = useCallback(() => (open && tab === "assets" ? hide(false) : show("assets")), [open, tab, hide, show]);
  const setTab = useCallback((t: SidebarTab) => change((p) => (p.tab === t ? p : { ...p, tab: t })), [change]);
  const setPinned = useCallback((pinned: boolean) => change((p) => (p.pinned === pinned ? p : { ...p, pinned })), [change]);

  // Cmd+\ (Ctrl+\ off macOS) toggles it anywhere on the page, but not while typing. Capture phase (review W5): a control
  // that stops the key in bubble (the dock's buttons) still lets it through; a key already handled or mid-composition
  // (an IME, keyCode 229) does not toggle, nor a key inside another modal or popover (the flow player, an estimate
  // confirm, a confirm dialog): only the dock and the sidebar itself (fix 2, R3).
  const toggleNow = useRef(toggle);
  toggleNow.current = toggle;
  useEffect(() => {
    const mac = isMac();
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.defaultPrevented || e.isComposing || e.keyCode === 229 || !isSidebarShortcut(e, mac)) return;
      const modal = e.target instanceof Element ? e.target.closest(MODAL) : null;
      if (modal && !modal.matches(OWN)) return;
      e.preventDefault();
      toggleNow.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const pinned = s.pinned && !narrow;
  // Unpinned, it floats over the canvas: a press anywhere outside it closes it (a phone sheet closes with its X).
  useEffect(() => {
    if (!open || pinned || narrow) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target;
      if (t instanceof Element && t.closest(INSIDE)) return;
      hide(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open, pinned, narrow, hide]);

  return {
    open,
    tab,
    pinned,
    width,
    toggleRef,
    show,
    hide,
    toggle,
    setTab,
    setPinned,
    library,
    setWidth,
    commitWidth: writeTrayWidth,
  };
}
