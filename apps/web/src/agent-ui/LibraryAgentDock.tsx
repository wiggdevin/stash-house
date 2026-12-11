"use client";
import { unscopedPath } from "@stash/schema";
import { appPath } from "@stash/schema";
/**
 * Library chat dock (owner: Agent-B). Mounted once by the (library) layout. Dock v2 (agent-ui/dock/DockShell) over the
 * viewport, with scope {type:"library"} and context {surface:"library"|"item", itemIds, boardId}: the items an "Ask"
 * button pinned, else the grid selection, else the open item; on a board page (/b/<id>) the board goes along, so with
 * nothing selected the agent takes that board's items as inspiration. Opened by "Ask" (ItemAgentActions,
 * SelectionAgentActions), the `A` key or its capsule. The rest capsule hides while the grid's selection bar is up
 * (it has its own Ask) and while an item is open (the item view has Ask; review design/2y BLOCK 3). Over the item
 * modal, and as the 390 sheet, it holds Tab inside itself.
 */
import type { AgentContext } from "@stash/schema";
import { X } from "lucide-react";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHotkey } from "@/library/hotkeys";
import { placeItemOrThrow } from "@/library/PlaceOnCanvas";
import { useSelection } from "@/library/stores";
import {useAgentCapabilities} from "./capabilities";
import { DockShell } from "./dock/DockShell";
import { GenerationStatus } from "./GenerationStatus";
import { useGeneration } from "./useGeneration";
import { ResultCardActionsContext, type ResultCardActions } from "./thread/actions";
import { clearPinnedContext, closeLibraryDock, libraryDock, openLibraryDock, useLibraryDock, useOpenItem } from "./store";

const SCOPE = { type: "library" } as const;
const SUGGESTIONS = ["Sort recent saves", "Find fonts that pair with my saved type", "What palettes do I have for a warm brand?", "Show me motion references for a product launch"];

export function LibraryAgentDock(){return useAgentCapabilities().agent?<EnabledLibraryAgentDock/>:null;}
function EnabledLibraryAgentDock() {
  const dock = useLibraryDock();
  const selection = useSelection();
  const item = useOpenItem();
  const generation = useAgentCapabilities().generation;
  const gen = useGeneration({ scope: generation ? "library" : undefined });
  const boardId = boardIdOf(unscopedPath(usePathname() ?? "/"));
  const board = useBoardLabel(dock.open ? boardId : null);

  const ctx = useMemo((): { surface: "library" | "item"; itemIds: readonly string[]; pinned: boolean } => {
    if (dock.pinned) return { ...dock.pinned, pinned: true };
    if (selection.ids.length) return { surface: "library", itemIds: selection.ids, pinned: false };
    if (item) return { surface: "item", itemIds: [item], pinned: false };
    return { surface: "library", itemIds: [], pinned: false };
  }, [dock.pinned, selection.ids, item]);
  const live = useRef({ ctx, boardId });
  live.current = { ctx, boardId };
  const getContext = useCallback((excluded: ReadonlySet<string>): AgentContext => {
    const { ctx: c, boardId: b } = live.current;
    const ids = c.itemIds.filter((id) => !excluded.has(id));
    return { surface: c.surface, selectedNodeIds: [], itemIds: ids.slice(0, 200), ...(b ? { boardId: b } : {}) };
  }, []);

  // The store opens the dock (Ask buttons); the dock reports its own opens and closes back to the store.
  const [request, setRequest] = useState(0);
  const wasOpen = useRef(dock.open);
  useEffect(() => {
    if (dock.open && !wasOpen.current) setRequest((n) => n + 1);
    wasOpen.current = dock.open;
  }, [dock.open]);
  const onOpenChange = useCallback((open: boolean) => {
    wasOpen.current = open;
    const stored = libraryDock.get().open;
    if (open && !stored) openLibraryDock(null);
    if (!open && stored) closeLibraryDock();
  }, []);
  useHotkey("a", () => {
    if (!libraryDock.get().open) openLibraryDock(null);
  });

  // Result cards (slice 1Y): Place goes to the canvas this browser opened last, like the grid's Place on canvas.
  const cardActions = useMemo((): ResultCardActions => ({ place: (card) => placeItemOrThrow(card.itemId) }), []);

  return (
    <ResultCardActionsContext.Provider value={cardActions}>
    <DockShell
      scope={SCOPE}
      title={ctx.surface === "item" ? "Library · this item" : "Library"}
      getContext={getContext}
      suggestions={SUGGESTIONS}
      placeholder="Ask about your library"
      bottom={{ wide: 24, narrow: 16 }}
      hidden={(selection.active || item !== null) && !dock.open}
      trapOver='[data-testid="item-modal"]'
      openRequest={request}
      onOpenChange={onOpenChange}
      status={generation && !item && !selection.ids.length ? (
        <GenerationStatus flow={gen.flow} where="library" onDismiss={gen.reset} onRetry={gen.retry} />
      ) : null}
      contextLine={
        <div data-testid="agent-context" className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">
            {ctx.itemIds.length
              ? ctx.surface === "item"
                ? "Asking about the open item"
                : `Asking about ${ctx.itemIds.length} selected ${ctx.itemIds.length === 1 ? "item" : "items"}`
              : boardId
                ? `Using board ${board ? `${board.title} (${board.itemCount})` : ""}`.trim()
                : "Sees your whole library"}
          </span>
          {ctx.pinned ? (
            <button
              type="button"
              data-testid="agent-context-clear"
              aria-label="Stop using these items as context"
              onClick={clearPinnedContext}
              className="grid size-6 shrink-0 place-items-center rounded-full hover:bg-gray-800 hover:text-white max-sm:size-11"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          ) : null}
        </div>
      }
    />
    </ResultCardActionsContext.Provider>
  );
}

/** The board id of a /b/<id> path, else null. */
function boardIdOf(pathname: string | null): string | null {
  const m = /^\/b\/([^/]+)/.exec(pathname ?? "");
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!).slice(0, 200);
  } catch {
    return null;
  }
}

/** Title and size of the board for the chip (GET /api/boards/:id); null while loading or when it fails. */
function useBoardLabel(boardId: string | null): { title: string; itemCount: number } | null {
  const [label, setLabel] = useState<{ id: string; title: string; itemCount: number } | null>(null);
  useEffect(() => {
    if (!boardId) return;
    const c = new AbortController();
    fetch(appPath(`/api/boards/${encodeURIComponent(boardId)}`), { signal: c.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((b: { board?: { title?: unknown; itemCount?: unknown } } | null) => {
        if (c.signal.aborted || typeof b?.board?.title !== "string") return;
        setLabel({ id: boardId, title: b.board.title.slice(0, 80), itemCount: Number(b.board.itemCount) || 0 });
      })
      .catch(() => undefined);
    return () => c.abort();
  }, [boardId]);
  return label && label.id === boardId ? label : null;
}
