"use client";
import { appPath, unscopedPath, type AgentContext } from "@stash/schema";
import { X } from "lucide-react";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHotkey } from "@/library/hotkeys";
import { placeItemOrThrow } from "@/library/PlaceOnCanvas";
import { useSelection } from "@/library/stores";
import { useAgentCapabilities } from "./capabilities";
import { DockShell } from "./dock/DockShell";
import { GenerationStatus } from "./GenerationStatus";
import { clearPinnedContext, closeLibraryDock, libraryDock, openLibraryDock, useLibraryDock, useOpenItem } from "./store";
import { ResultCardActionsContext, type ResultCardActions } from "./thread/actions";
import { useGeneration } from "./useGeneration";

const SCOPE = { type: "library" } as const;
const SUGGESTIONS = ["Sort recent saves", "Find fonts that pair with my saved type", "What palettes do I have for a warm brand?", "Show me motion references for a product launch"];
const boardIdOf = (pathname: string | null) => { const m = /^\/b\/([^/]+)/.exec(pathname ?? ""); try { return m ? decodeURIComponent(m[1]!).slice(0, 200) : null; } catch { return null; } };

export function LibraryAgentDock() { return useAgentCapabilities().agent ? <EnabledLibraryAgentDock /> : null; }

function EnabledLibraryAgentDock() {
  const dock = useLibraryDock(), selection = useSelection(), item = useOpenItem(), { generation } = useAgentCapabilities();
  const gen = useGeneration({ scope: generation ? "library" : undefined }), boardId = boardIdOf(unscopedPath(usePathname() ?? "/"));
  const [board, setBoard] = useState<{ id: string; title: string; itemCount: number } | null>(null);
  useEffect(() => {
    if (!dock.open || !boardId) return;
    const c = new AbortController();
    fetch(appPath(`/api/boards/${encodeURIComponent(boardId)}`), { signal: c.signal }).then((r) => (r.ok ? r.json() : null))
      .then((b: { board?: { title?: unknown; itemCount?: unknown } } | null) => { if (!c.signal.aborted && typeof b?.board?.title === "string") setBoard({ id: boardId, title: b.board.title.slice(0, 80), itemCount: Number(b.board.itemCount) || 0 }); }).catch(() => undefined);
    return () => c.abort();
  }, [dock.open, boardId]);
  const boardLabel = board?.id === boardId ? board : null;

  const ctx = useMemo((): { surface: "library" | "item"; itemIds: readonly string[]; pinned: boolean } =>
    dock.pinned ? { ...dock.pinned, pinned: true } : selection.ids.length ? { surface: "library", itemIds: selection.ids, pinned: false } : item ? { surface: "item", itemIds: [item], pinned: false } : { surface: "library", itemIds: [], pinned: false },
  [dock.pinned, selection.ids, item]);
  const live = useRef({ ctx, boardId }); live.current = { ctx, boardId };
  const getContext = useCallback((excluded: ReadonlySet<string>): AgentContext => {
    const { ctx: c, boardId: b } = live.current;
    return { surface: c.surface, selectedNodeIds: [], itemIds: c.itemIds.filter((id) => !excluded.has(id)).slice(0, 200), ...(b ? { boardId: b } : {}) };
  }, []);

  const [request, setRequest] = useState(0), wasOpen = useRef(dock.open);
  useEffect(() => { if (dock.open && !wasOpen.current) setRequest((n) => n + 1); wasOpen.current = dock.open; }, [dock.open]);
  const onOpenChange = useCallback((open: boolean) => { wasOpen.current = open; const stored = libraryDock.get().open; if (open && !stored) openLibraryDock(null); if (!open && stored) closeLibraryDock(); }, []);
  useHotkey("a", () => { if (!libraryDock.get().open) openLibraryDock(null); });
  const cardActions = useMemo((): ResultCardActions => ({ place: (card) => placeItemOrThrow(card.itemId) }), []);

  return (
    <ResultCardActionsContext.Provider value={cardActions}>
      <DockShell scope={SCOPE} title={ctx.surface === "item" ? "Library · this item" : "Library"} getContext={getContext} suggestions={SUGGESTIONS}
        placeholder="Ask about your library" bottom={{ wide: 24, narrow: 16 }} hidden={(selection.active || item !== null) && !dock.open}
        trapOver='[data-testid="item-modal"]' openRequest={request} onOpenChange={onOpenChange}
        status={generation && !item && !selection.ids.length ? <GenerationStatus flow={gen.flow} where="library" onDismiss={gen.reset} onRetry={gen.retry} /> : null}
        contextLine={
          <div data-testid="agent-context" className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">
              {ctx.itemIds.length ? (ctx.surface === "item" ? "Asking about the open item" : `Asking about ${ctx.itemIds.length} selected ${ctx.itemIds.length === 1 ? "item" : "items"}`)
                : boardId ? `Using board ${boardLabel ? `${boardLabel.title} (${boardLabel.itemCount})` : ""}`.trim() : "Sees your whole library"}
            </span>
            {ctx.pinned && <button type="button" data-testid="agent-context-clear" aria-label="Stop using these items as context" onClick={clearPinnedContext} className="grid size-6 shrink-0 place-items-center rounded-full hover:bg-gray-800 hover:text-white max-sm:size-11"><X className="size-3.5" aria-hidden /></button>}
          </div>
        } />
    </ResultCardActionsContext.Provider>
  );
}
