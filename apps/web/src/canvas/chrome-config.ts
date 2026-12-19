"use client";
import {
  appPath,
  CanvasChromeConfigSchema,
  DEFAULT_CANVAS_TOOLS,
  DEFAULT_CHROME_CONFIG,
  isBuiltInToolDef,
  normalizeBuiltInRef,
  resolveChromeConfig,
  type CanvasChromeConfig,
  type CanvasToolDef,
  type ClientCommand,
} from "@stash/schema";
import {
  Activity, ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, Blocks, Bookmark, Bot, Box, Brush, Check, Circle,
  Clipboard, Code, Code2, Command, Compass, Copy, Crop, Download, Eye, File, Film, Filter, Folder, Frame, Gauge,
  Grid2x2, Hammer, Heart, Image, Layers, LayoutGrid, Library, Link, ListChecks, Lock, LockOpen, Magnet, Maximize2,
  MessageSquare, Minimize2, Minus, Moon, Paintbrush, Palette, Percent, Pin, Pipette, Play, Plus, PlusSquare, Puzzle,
  RefreshCw, RotateCcw, Scissors, Search, Share2, Slash, SlidersHorizontal, Sparkles, Square, Star, StickyNote, Sun,
  Terminal, Trash2, Type, Unlink, Upload, Video, Wand2, Wrench, Zap, ZoomIn, ZoomOut, type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export const CHROME_UPDATED_EVENT = "stash:chrome-updated";
export const CLIENT_COMMAND_EVENT = "stash:client-command";

export interface ClientCommandResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
  revision?: number;
}

export interface ClientCommandEventDetail {
  commandId: string;
  command: ClientCommand;
  respond: (res: ClientCommandResponse) => void;
}

export {
  DEFAULT_CANVAS_TOOLS,
  DEFAULT_CHROME_CONFIG,
  isBuiltInToolDef,
  normalizeBuiltInRef,
  resolveChromeConfig,
};

const ICON_MAP: Record<string, LucideIcon> = {
  activity: Activity,
  "arrow-down": ArrowDown,
  "arrow-down-to-line": ArrowDownToLine,
  "arrow-up": ArrowUp,
  "arrow-up-to-line": ArrowUpToLine,
  blocks: Blocks,
  bolt: Zap,
  bookmark: Bookmark,
  bot: Bot,
  box: Box,
  brush: Brush,
  check: Check,
  circle: Circle,
  clipboard: Clipboard,
  code: Code,
  "code-2": Code2,
  command: Command,
  compass: Compass,
  component: Blocks,
  copy: Copy,
  crop: Crop,
  download: Download,
  eye: Eye,
  file: File,
  film: Film,
  filter: Filter,
  folder: Folder,
  frame: Frame,
  gauge: Gauge,
  grid: Grid2x2,
  "grid-2x2": Grid2x2,
  hammer: Hammer,
  heart: Heart,
  image: Image,
  layers: Layers,
  layout: LayoutGrid,
  "layout-grid": LayoutGrid,
  library: Library,
  link: Link,
  "list-checks": ListChecks,
  lock: Lock,
  "lock-open": LockOpen,
  magnet: Magnet,
  maximize: Maximize2,
  "maximize-2": Maximize2,
  "message-square": MessageSquare,
  minimize: Minimize2,
  "minimize-2": Minimize2,
  minus: Minus,
  moon: Moon,
  paintbrush: Paintbrush,
  palette: Palette,
  percent: Percent,
  pin: Pin,
  pipette: Pipette,
  play: Play,
  plus: Plus,
  "plus-square": PlusSquare,
  puzzle: Puzzle,
  "refresh-cw": RefreshCw,
  "rotate-ccw": RotateCcw,
  scissors: Scissors,
  search: Search,
  share: Share2,
  "share-2": Share2,
  slash: Slash,
  sliders: SlidersHorizontal,
  "sliders-horizontal": SlidersHorizontal,
  sparkles: Sparkles,
  square: Square,
  star: Star,
  "sticky-note": StickyNote,
  sun: Sun,
  terminal: Terminal,
  trash: Trash2,
  "trash-2": Trash2,
  type: Type,
  unlink: Unlink,
  unlock: LockOpen,
  upload: Upload,
  video: Video,
  wand: Wand2,
  "wand-2": Wand2,
  widget: Blocks,
  wrench: Wrench,
  zap: Zap,
  "zoom-in": ZoomIn,
  "zoom-out": ZoomOut,
};

export function resolveChromeIcon(name: string): LucideIcon {
  const normalized = name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .toLowerCase();
  return ICON_MAP[normalized] ?? Sparkles;
}

async function fetchChromeScope(url: string, signal?: AbortSignal): Promise<{ ok: boolean; config: CanvasChromeConfig | null }> {
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) return { ok: false, config: null };
    const data = (await res.json().catch(() => null)) as { config?: unknown } | null;
    if (!data || data.config == null) return { ok: true, config: null };
    const parsed = CanvasChromeConfigSchema.safeParse(data.config);
    return { ok: true, config: parsed.success ? parsed.data : null };
  } catch {
    return { ok: false, config: null };
  }
}

export function matchesToolShortcut(
  shortcut: string | undefined,
  e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
): boolean {
  if (!shortcut) return false;
  const raw = shortcut.trim();
  if (!raw) return false;

  let wantMetaOrCtrl = false;
  let wantAlt = false;
  let wantShift = false;
  let keyToken = "";

  if (raw.includes("+") && raw !== "+") {
    const parts = raw.split("+").map((p) => p.trim()).filter(Boolean);
    for (let i = 0; i < parts.length - 1; i++) {
      const mod = parts[i]!.toLowerCase();
      if (mod === "cmd" || mod === "command" || mod === "meta" || mod === "ctrl" || mod === "control" || mod === "mod" || mod === "⌘" || mod === "⌃") {
        wantMetaOrCtrl = true;
      } else if (mod === "alt" || mod === "opt" || mod === "option" || mod === "⌥") {
        wantAlt = true;
      } else if (mod === "shift" || mod === "⇧") {
        wantShift = true;
      }
    }
    keyToken = parts[parts.length - 1] ?? "";
  } else {
    let rest = raw;
    while (rest.length > 1) {
      const ch = rest[0]!;
      if (ch === "⌘" || ch === "⌃") {
        wantMetaOrCtrl = true;
        rest = rest.slice(1);
      } else if (ch === "⌥") {
        wantAlt = true;
        rest = rest.slice(1);
      } else if (ch === "⇧") {
        wantShift = true;
        rest = rest.slice(1);
      } else {
        break;
      }
    }
    keyToken = rest.trim();
  }

  if (!keyToken) return false;
  const normalizedToken = keyToken.toLowerCase() === "space" ? " " : keyToken.toLowerCase();
  if (e.key.toLowerCase() !== normalizedToken) return false;

  const hasMetaOrCtrl = e.metaKey || e.ctrlKey;
  if (hasMetaOrCtrl !== wantMetaOrCtrl) return false;
  if (e.altKey !== wantAlt) return false;
  const isLetter = normalizedToken.length === 1 && normalizedToken >= "a" && normalizedToken <= "z";
  if (wantShift) {
    if (!e.shiftKey) return false;
  } else if (e.shiftKey && isLetter) {
    return false;
  }
  return true;
}

export interface UseCanvasChromeResult {
  config: CanvasChromeConfig;
  tools: readonly CanvasToolDef[];
  railTools: readonly CanvasToolDef[];
  moreTools: readonly CanvasToolDef[];
  trayTools: readonly CanvasToolDef[];
  sidebarTools: readonly CanvasToolDef[];
  isCustomized: boolean;
  resetChrome: (scope?: "canvas" | "default") => Promise<void>;
  refresh: () => Promise<void>;
}

export function useCanvasChrome(canvasId: string): UseCanvasChromeResult {
  const [state, setState] = useState<{ config: CanvasChromeConfig; customized: boolean }>(() => ({
    config: DEFAULT_CHROME_CONFIG,
    customized: false,
  }));
  const mountedRef = useRef(true);
  const ctlRef = useRef<AbortController | null>(null);
  const serialRef = useRef<string>(JSON.stringify(DEFAULT_CHROME_CONFIG.tools));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      ctlRef.current?.abort();
    };
  }, []);

  const refresh = useCallback(async () => {
    if (typeof fetch !== "function") return;
    ctlRef.current?.abort();
    const ctl = new AbortController();
    ctlRef.current = ctl;

    const apply = (next: CanvasChromeConfig, customized: boolean) => {
      if (!mountedRef.current || ctl.signal.aborted) return;
      const serial = JSON.stringify(next.tools);
      if (serial === serialRef.current) {
        setState((prev) => (prev.customized === customized ? prev : { config: next, customized }));
        return;
      }
      serialRef.current = serial;
      setState({ config: next, customized });
    };

    if (canvasId && canvasId !== "default") {
      const canvasResult = await fetchChromeScope(appPath(`/api/chrome?scope=canvas:${encodeURIComponent(canvasId)}`), ctl.signal);
      if (!mountedRef.current || ctl.signal.aborted) return;
      if (canvasResult.config) {
        apply(resolveChromeConfig(canvasResult.config), true);
        return;
      }
    }
    const defaultResult = await fetchChromeScope(appPath("/api/chrome?scope=default"), ctl.signal);
    if (!mountedRef.current || ctl.signal.aborted) return;
    if (defaultResult.config) {
      apply(resolveChromeConfig(defaultResult.config), true);
      return;
    }
    apply(DEFAULT_CHROME_CONFIG, false);
  }, [canvasId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onUpdated = () => { void refresh(); };
    window.addEventListener(CHROME_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(CHROME_UPDATED_EVENT, onUpdated);
  }, [refresh]);

  const resetChrome = useCallback(async (scope?: "canvas" | "default") => {
    const deleteDefault = scope === "default" || !canvasId || canvasId === "default";
    if (typeof fetch !== "function") {
      serialRef.current = JSON.stringify(DEFAULT_CHROME_CONFIG.tools);
      setState({ config: DEFAULT_CHROME_CONFIG, customized: false });
      return;
    }
    const res = deleteDefault
      ? await fetch(appPath("/api/chrome?scope=default"), { method: "DELETE" })
      : await fetch(appPath(`/api/chrome?scope=canvas:${encodeURIComponent(canvasId)}`), { method: "DELETE" });
    if (!res.ok) {
      throw new Error(`Failed to reset canvas chrome (${res.status})`);
    }
    await refresh();
  }, [canvasId, refresh]);

  const railTools = useMemo(
    () => state.config.tools.filter((t) => !t.hidden && t.placement === "rail"),
    [state.config.tools],
  );
  const moreTools = useMemo(
    () => state.config.tools.filter((t) => !t.hidden && t.placement === "more"),
    [state.config.tools],
  );
  const trayTools = useMemo(
    () => state.config.tools.filter((t) => !t.hidden && t.placement === "tray"),
    [state.config.tools],
  );
  const sidebarTools = useMemo(
    () => state.config.tools.filter((t) => !t.hidden && t.placement === "sidebar"),
    [state.config.tools],
  );

  return {
    config: state.config,
    tools: state.config.tools,
    railTools,
    moreTools,
    trayTools,
    sidebarTools,
    isCustomized: state.customized,
    resetChrome,
    refresh,
  };
}
