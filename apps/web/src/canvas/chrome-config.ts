"use client";
import { appPath, CanvasChromeConfigSchema, type CanvasChromeConfig, type CanvasToolDef, type ClientCommand } from "@stash/schema";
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

export const DEFAULT_CANVAS_TOOLS: readonly CanvasToolDef[] = [
  { id: "zoom-out", name: "Zoom out", icon: "minus", placement: "rail", order: 0, builtIn: true, action: { kind: "builtin", ref: "zoom-out" } },
  { id: "zoom", name: "Zoom", icon: "percent", placement: "rail", order: 1, builtIn: true, action: { kind: "builtin", ref: "zoom" } },
  { id: "zoom-in", name: "Zoom in", icon: "plus", placement: "rail", order: 2, builtIn: true, action: { kind: "builtin", ref: "zoom-in" } },
  { id: "fit", name: "Fit to content", icon: "maximize-2", placement: "rail", order: 3, builtIn: true, action: { kind: "builtin", ref: "fit" } },
  { id: "snap", name: "Snap", icon: "magnet", placement: "rail", order: 4, shortcut: "S", builtIn: true, action: { kind: "builtin", ref: "snap" } },
  { id: "new-frame", name: "New frame", icon: "plus-square", placement: "rail", order: 5, builtIn: true, action: { kind: "builtin", ref: "new-frame" } },
  { id: "recipe", name: "Recipes", icon: "sparkles", placement: "rail", order: 6, builtIn: true, action: { kind: "builtin", ref: "recipe" } },
  { id: "delete", name: "Delete selection", icon: "trash-2", placement: "rail", order: 7, shortcut: "Delete", builtIn: true, action: { kind: "builtin", ref: "delete" } },
  { id: "tray", name: "Library", icon: "library", placement: "more", order: 8, builtIn: true, action: { kind: "builtin", ref: "tray" } },
  { id: "display", name: "Display", icon: "layers", placement: "more", order: 9, builtIn: true, action: { kind: "builtin", ref: "display" } },
  { id: "explode", name: "Explode into parts", icon: "scissors", placement: "more", order: 10, builtIn: true, action: { kind: "builtin", ref: "explode" } },
  { id: "detach", name: "Detach part", icon: "unlink", placement: "more", order: 11, builtIn: true, action: { kind: "builtin", ref: "detach" } },
  { id: "motion", name: "Make motion", icon: "film", placement: "more", order: 12, builtIn: true, action: { kind: "builtin", ref: "motion" } },
  { id: "lock", name: "Lock in place", icon: "lock", placement: "more", order: 13, shortcut: "⇧⌘L", builtIn: true, action: { kind: "builtin", ref: "lock" } },
  { id: "front", name: "Bring to front", icon: "arrow-up-to-line", placement: "more", order: 14, shortcut: "⌘]", builtIn: true, action: { kind: "builtin", ref: "front" } },
  { id: "forward", name: "Bring forward", icon: "arrow-up", placement: "more", order: 15, shortcut: "]", builtIn: true, action: { kind: "builtin", ref: "forward" } },
  { id: "backward", name: "Send backward", icon: "arrow-down", placement: "more", order: 16, shortcut: "[", builtIn: true, action: { kind: "builtin", ref: "backward" } },
  { id: "back", name: "Send to back", icon: "arrow-down-to-line", placement: "more", order: 17, shortcut: "⌘[", builtIn: true, action: { kind: "builtin", ref: "back" } },
];

export const DEFAULT_CHROME_CONFIG: CanvasChromeConfig = {
  version: 1,
  tools: [...DEFAULT_CANVAS_TOOLS],
};

const DEFAULT_TOOL_IDS = new Set(DEFAULT_CANVAS_TOOLS.map((t) => t.id));

export function normalizeBuiltInRef(ref: string): string {
  const key = ref.trim().toLowerCase().replace(/_/g, "-");
  switch (key) {
    case "arrange-front":
    case "bring-to-front":
      return "front";
    case "arrange-forward":
    case "bring-forward":
      return "forward";
    case "arrange-backward":
    case "send-backward":
      return "backward";
    case "arrange-back":
    case "send-to-back":
      return "back";
    case "open-tray":
    case "toggle-tray":
    case "library":
      return "tray";
    case "create-frame":
      return "new-frame";
    case "delete-selection":
      return "delete";
    case "toggle-snap":
      return "snap";
    case "toggle-lock":
      return "lock";
    case "fit-to-content":
      return "fit";
    case "make-motion":
      return "motion";
    case "toggle-display":
      return "display";
    default:
      return key;
  }
}

export function isBuiltInToolDef(tool: CanvasToolDef): boolean {
  return tool.action.kind === "builtin" || tool.builtIn === true || DEFAULT_TOOL_IDS.has(normalizeBuiltInRef(tool.id));
}

function sortTools(tools: readonly CanvasToolDef[]): CanvasToolDef[] {
  return tools
    .map((tool, index) => ({ tool, index }))
    .sort((a, b) => a.tool.order - b.tool.order || a.index - b.index)
    .map((entry) => entry.tool);
}

/**
 * Resolves a persisted CanvasChromeConfig against DEFAULT_CANVAS_TOOLS:
 * - null -> default tools
 * - custom-only partial config (no built-in entries) -> keeps default tools + appends custom tools sorted by order
 * - hidden-only override entries -> applies overrides onto defaults without wiping visible tools
 * - full/authoritative config -> respects exact order, hidden flags, removals, and custom tools
 */
export function resolveChromeConfig(persisted: CanvasChromeConfig | null): CanvasChromeConfig {
  if (!persisted) return DEFAULT_CHROME_CONFIG;
  const hasBuiltIn = persisted.tools.some((t) => isBuiltInToolDef(t));
  if (persisted.tools.length > 0 && !hasBuiltIn) {
    return { ...persisted, tools: sortTools([...DEFAULT_CANVAS_TOOLS, ...persisted.tools]) };
  }
  if (persisted.tools.length > 0 && persisted.tools.every((t) => t.hidden === true)) {
    const byId = new Map(persisted.tools.map((t) => [normalizeBuiltInRef(t.id), t]));
    const merged = DEFAULT_CANVAS_TOOLS.map((t) => byId.get(t.id) ?? t);
    for (const t of persisted.tools) {
      if (!DEFAULT_TOOL_IDS.has(normalizeBuiltInRef(t.id))) merged.push(t);
    }
    return { ...persisted, tools: sortTools(merged) };
  }
  return { ...persisted, tools: sortTools(persisted.tools) };
}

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

export interface UseCanvasChromeResult {
  config: CanvasChromeConfig;
  tools: readonly CanvasToolDef[];
  railTools: readonly CanvasToolDef[];
  moreTools: readonly CanvasToolDef[];
  isCustomized: boolean;
  resetChrome: () => Promise<void>;
  refresh: () => void;
}

export function useCanvasChrome(canvasId: string): UseCanvasChromeResult {
  const [state, setState] = useState<{ config: CanvasChromeConfig; customized: boolean }>(() => ({
    config: DEFAULT_CHROME_CONFIG,
    customized: false,
  }));
  const loadedScopeRef = useRef<"none" | "canvas" | "default">("none");
  const serialRef = useRef<string>(JSON.stringify(DEFAULT_CHROME_CONFIG.tools));
  const [nonce, setNonce] = useState(0);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (typeof fetch !== "function") return;
    const ctl = new AbortController();
    let alive = true;

    const apply = (next: CanvasChromeConfig, customized: boolean, scope: "none" | "canvas" | "default") => {
      if (!alive || ctl.signal.aborted) return;
      loadedScopeRef.current = scope;
      const serial = JSON.stringify(next.tools);
      if (serial === serialRef.current) {
        setState((prev) => (prev.customized === customized ? prev : { config: next, customized }));
        return;
      }
      serialRef.current = serial;
      setState({ config: next, customized });
    };

    void (async () => {
      const canvasResult = await fetchChromeScope(appPath(`/api/chrome?scope=canvas:${encodeURIComponent(canvasId)}`), ctl.signal);
      if (!alive || ctl.signal.aborted) return;
      if (canvasResult.config) {
        apply(resolveChromeConfig(canvasResult.config), true, "canvas");
        return;
      }
      const defaultResult = await fetchChromeScope(appPath("/api/chrome?scope=default"), ctl.signal);
      if (!alive || ctl.signal.aborted) return;
      if (defaultResult.config) {
        apply(resolveChromeConfig(defaultResult.config), true, "default");
        return;
      }
      apply(DEFAULT_CHROME_CONFIG, false, "none");
    })();

    return () => {
      alive = false;
      ctl.abort();
    };
  }, [canvasId, nonce]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onUpdated = () => setNonce((n) => n + 1);
    window.addEventListener(CHROME_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(CHROME_UPDATED_EVENT, onUpdated);
  }, []);

  const resetChrome = useCallback(async () => {
    const previousScope = loadedScopeRef.current;
    loadedScopeRef.current = "none";
    serialRef.current = JSON.stringify(DEFAULT_CHROME_CONFIG.tools);
    setState({ config: DEFAULT_CHROME_CONFIG, customized: false });
    if (typeof fetch !== "function") return;
    try {
      await fetch(appPath(`/api/chrome?scope=canvas:${encodeURIComponent(canvasId)}`), { method: "DELETE" });
      if (previousScope === "default") {
        await fetch(appPath("/api/chrome?scope=default"), { method: "DELETE" });
      }
    } catch {
      // Keep local reset even if offline or route unavailable.
    }
  }, [canvasId]);

  const railTools = useMemo(
    () => state.config.tools.filter((t) => !t.hidden && t.placement === "rail"),
    [state.config.tools],
  );
  const moreTools = useMemo(
    () => state.config.tools.filter((t) => !t.hidden && t.placement === "more"),
    [state.config.tools],
  );

  return {
    config: state.config,
    tools: state.config.tools,
    railTools,
    moreTools,
    isCustomized: state.customized,
    resetChrome,
    refresh,
  };
}
