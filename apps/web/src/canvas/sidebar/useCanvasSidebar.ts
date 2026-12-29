"use client";
import { TRAY_WIDTH } from "@stash/schema";
import { useCallback, useEffect, useRef, useState } from "react";
import { readTrayWidth, writeTrayWidth } from "@/tray/width";
import { composing, on } from "../utils";
import { SIDEBAR_DEFAULT, isMac, isSidebarShortcut, patchSidebar, readSidebar, type SidebarState, type SidebarTab } from "./state";

const SIDEBAR = '[data-testid="canvas-sidebar"]';
const MODAL = '[role="dialog"], [role="alertdialog"], [aria-modal="true"]';
const DOCK = '[data-testid="agent-dock"]';
/** The dock in every state. Its test id is only there while it is open, and a press on the closed dock must not move it either. */
const DOCK_ANY = "[data-dock-view]";
const OWN = `${DOCK}, ${SIDEBAR}`;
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
  useEffect(() => { if (!initialAssets) setS(readSidebar()); setWidth(readTrayWidth()); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const refs = useRef({ opener: null as HTMLElement | null, focusBack: false, focusIn: false, latest: s, pending: null as Partial<SidebarState> | null });
  refs.current.latest = s;

  const change = useCallback((f: (p: SidebarState) => SidebarState) => {
    const p = refs.current.latest, n = f(p);
    if (n === p) return;
    const patch: Partial<SidebarState> = { ...refs.current.pending };
    for (const k of ["open", "tab", "pinned"] as const) if (n[k] !== p[k]) Object.assign(patch, { [k]: n[k] });
    refs.current.pending = patch; refs.current.latest = n;
    setS(n);
  }, []);

  useEffect(() => { if (refs.current.pending) { patchSidebar(refs.current.pending); refs.current.pending = null; } }, [s]);

  const show = useCallback((tab?: SidebarTab) => {
    const a = typeof document === "undefined" ? null : document.activeElement;
    if (a instanceof HTMLElement && !a.closest(SIDEBAR)) refs.current.opener = a === document.body ? null : a;
    refs.current.focusIn = true;
    change((p) => (p.open && (!tab || p.tab === tab) ? p : { ...p, open: true, tab: tab ?? p.tab }));
  }, [change]);
  const hide = useCallback((back = true) => { refs.current.focusBack = back; change((p) => (p.open ? { ...p, open: false } : p)); }, [change]);

  useEffect(() => {
    if (s.open && refs.current.focusIn) { refs.current.focusIn = false; document.querySelector<HTMLElement>(`${SIDEBAR} [role="tab"][aria-selected="true"]`)?.focus(); }
    else if (!s.open && refs.current.focusBack) { refs.current.focusBack = false; (refs.current.opener?.isConnected ? refs.current.opener : toggleRef.current)?.focus(); }
  }, [s.open, s.tab]);

  const { open, tab } = s, pinned = s.pinned && !narrow;
  const toggle = useCallback(() => (open ? hide() : show()), [open, hide, show]);
  const library = useCallback(() => (open && tab === "assets" ? hide(false) : show("assets")), [open, tab, hide, show]);
  const setTab = useCallback((t: SidebarTab) => change((p) => (p.tab === t ? p : { ...p, tab: t })), [change]);
  const setPinned = useCallback((p: boolean) => change((prev) => (prev.pinned === p ? prev : { ...prev, pinned: p })), [change]);

  const toggleNow = useRef(toggle);
  toggleNow.current = toggle;
  useEffect(() => {
    const mac = isMac();
    return on([window, "keydown", ((e: KeyboardEvent) => {
      if (e.repeat || e.defaultPrevented || composing(e) || !isSidebarShortcut(e, mac)) return;
      const modal = e.target instanceof Element ? e.target.closest(MODAL) : null;
      if (!modal || modal.matches(OWN)) { e.preventDefault(); toggleNow.current(); }
    }) as EventListener, true]);
  }, []);

  // Closing the sidebar moves the chat dock, so a press in the dock closes it only after the release: closing on the press took the button away before its click.
  useEffect(() => {
    if (!open || pinned || narrow) return;
    let inDock = false, timer = 0;
    const released = (() => { if (inDock) { inDock = false; timer = window.setTimeout(() => hide(false)); } }) as EventListener;
    const off = on(
      [document, "pointerdown", ((e: PointerEvent) => {
        if (!(e.target instanceof Element)) return hide(false);
        if (e.target.closest(INSIDE)) return;
        if (e.target.closest(DOCK_ANY)) inDock = true; else hide(false);
      }) as EventListener, true],
      [window, "pointerup", released, true], [window, "pointercancel", released, true],
    );
    return () => { window.clearTimeout(timer); off(); };
  }, [open, pinned, narrow, hide]);

  return { open, tab, pinned, width, toggleRef, show, hide, toggle, setTab, setPinned, library, setWidth, commitWidth: writeTrayWidth };
}
