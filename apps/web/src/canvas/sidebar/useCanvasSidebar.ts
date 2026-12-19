"use client";
import { TRAY_WIDTH } from "@stash/schema";
import { useCallback, useEffect, useRef, useState } from "react";
import { readTrayWidth, writeTrayWidth } from "@/tray/width";
import { SIDEBAR_DEFAULT, isMac, isSidebarShortcut, patchSidebar, readSidebar, type SidebarState, type SidebarTab } from "./state";

const SIDEBAR = '[data-testid="canvas-sidebar"]';
const MODAL = '[role="dialog"], [role="alertdialog"], [aria-modal="true"]';
const OWN = `[data-testid="agent-dock"], ${SIDEBAR}`;
const INSIDE = `${SIDEBAR}, [data-testid="canvas-rail"], [data-testid="canvas-sidebar-toggle"], [data-testid="canvas-tool-tray"], [data-testid="canvas-more-menu"], [data-testid="canvas-settings-menu"], [data-testid="maker-new-frame-menu"], [data-testid="recipe-menu"]`;

export interface CanvasSidebar {
  open: boolean; tab: SidebarTab; pinned: boolean; width: number;
  toggleRef: React.RefObject<HTMLButtonElement | null>;
  show: (tab?: SidebarTab) => void; hide: (focusBack?: boolean) => void;
  toggle: () => void; setTab: (tab: SidebarTab) => void; setPinned: (pinned: boolean) => void;
  library: () => void; setWidth: (w: number) => void; commitWidth: (w: number) => void;
}

export function useCanvasSidebar({ initialAssets, narrow }: { initialAssets: boolean; narrow: boolean }): CanvasSidebar {
  const [s, setS] = useState<SidebarState>(() => (initialAssets ? { open: true, tab: "assets", pinned: false } : SIDEBAR_DEFAULT));
  const [width, setWidth] = useState<number>(TRAY_WIDTH.default);
  useEffect(() => {
    if (!initialAssets) setS(readSidebar());
    setWidth(readTrayWidth());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restore once after hydration
  }, []);

  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const focusBack = useRef(false);
  const focusIn = useRef(false);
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
    if (pending.current) { patchSidebar(pending.current); pending.current = null; }
  }, [s]);

  const show = useCallback((tab?: SidebarTab) => {
    const a = typeof document === "undefined" ? null : document.activeElement;
    if (a instanceof HTMLElement && !a.closest(SIDEBAR)) opener.current = a === document.body ? null : a;
    focusIn.current = true;
    change((p) => (p.open && (!tab || p.tab === tab) ? p : { ...p, open: true, tab: tab ?? p.tab }));
  }, [change]);
  const hide = useCallback((back = true) => {
    focusBack.current = back;
    change((p) => (p.open ? { ...p, open: false } : p));
  }, [change]);

  useEffect(() => {
    if (s.open && focusIn.current) {
      focusIn.current = false;
      document.querySelector<HTMLElement>(`${SIDEBAR} [role="tab"][aria-selected="true"]`)?.focus();
    } else if (!s.open && focusBack.current) {
      focusBack.current = false;
      (opener.current?.isConnected ? opener.current : toggleRef.current)?.focus();
    }
  }, [s.open, s.tab]);

  const { open, tab } = s;
  const pinned = s.pinned && !narrow;
  const toggle = useCallback(() => (open ? hide() : show()), [open, hide, show]);
  const library = useCallback(() => (open && tab === "assets" ? hide(false) : show("assets")), [open, tab, hide, show]);
  const setTab = useCallback((t: SidebarTab) => change((p) => (p.tab === t ? p : { ...p, tab: t })), [change]);
  const setPinned = useCallback((p: boolean) => change((prev) => (prev.pinned === p ? prev : { ...prev, pinned: p })), [change]);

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

  useEffect(() => {
    if (!open || pinned || narrow) return;
    const onDown = (e: PointerEvent) => { if (!(e.target instanceof Element && e.target.closest(INSIDE))) hide(false); };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open, pinned, narrow, hide]);

  return { open, tab, pinned, width, toggleRef, show, hide, toggle, setTab, setPinned, library, setWidth, commitWidth: writeTrayWidth };
}
