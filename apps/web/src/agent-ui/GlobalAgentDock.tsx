"use client";
import { appPath, type AgentContext } from "@stash/schema";
import { QueryClientContext } from "@tanstack/react-query";
import { IconButton } from "@/ui";
import { X } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useHotkey } from "@/library/hotkeys";
import { placeItemOrThrow } from "@/library/PlaceOnCanvas";
import { invalidateLibrary } from "@/library/queries";
import { useSelection } from "@/library/stores";
import { hydratePicks } from "@/maker/picks";
import { useAgentCapabilities } from "./capabilities";
import { ClientCommandBridge } from "./client-bridge-ui";
import { DockShell } from "./dock/DockShell";
import { GenerationStatus } from "./GenerationStatus";
import { LIBRARY_CHANGED } from "./keep-placed";
import { plural } from "./shared";
import { clearPinnedContext, closeLibraryDock, libraryDock, openLibraryDock, toggleAgentAutonomy, useAgentAutonomy, useChatSession, useLibraryDock, useOpenItem } from "./store";
import { ResultCardActionsContext, type ResultCardActions } from "./thread/actions";
import { useGeneration } from "./useGeneration";
import { parseRouteIds, useWorkspaceContext } from "./workspace-context";

const SCOPE = { type: "library" } as const;
const SUGGESTIONS = [
  "Sort recent saves",
  "Find fonts that pair with my saved type",
  "What palettes do I have for a warm brand?",
  "Show me motion references for a product launch",
];

function MountedWorkspaceAgentEffects() {
  const router = useRouter();
  const pathname = usePathname();
  const queryClient = useContext(QueryClientContext);
  const { activeCanvasId } = useMemo(() => parseRouteIds(pathname), [pathname]);

  useEffect(() => {
    if (activeCanvasId) void hydratePicks(activeCanvasId);
  }, [activeCanvasId]);

  useEffect(() => {
    const refresh = () => {
      if (queryClient) void queryClient.invalidateQueries();
      router.refresh();
    };
    window.addEventListener("stash:undo-completed", refresh);
    window.addEventListener("stash:workspace-mutated", refresh);
    return () => {
      window.removeEventListener("stash:undo-completed", refresh);
      window.removeEventListener("stash:workspace-mutated", refresh);
    };
  }, [queryClient, router]);

  // A placed picture is in the library now: the lists that show it, not the whole page.
  useEffect(() => {
    const refresh = () => { if (queryClient) invalidateLibrary(queryClient); };
    window.addEventListener(LIBRARY_CHANGED, refresh);
    return () => window.removeEventListener(LIBRARY_CHANGED, refresh);
  }, [queryClient]);

  return <ClientCommandBridge />;
}

export function WorkspaceAgentProvider({ children }: { children: ReactNode }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return (
    <>
      {mounted && <MountedWorkspaceAgentEffects />}
      {children}
    </>
  );
}

export function GlobalAgentDock() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;
  return <MountedGlobalAgentDock />;
}

function MountedGlobalAgentDock() {
  const ws = useWorkspaceContext();
  const { agent } = useAgentCapabilities();
  const browse = /^\/(?:$|canvas$|(?:search|boards|inbox|new|b|inspiration)(?:\/|$))/.test(ws.route);
  // Canvas temporarily owns the dock. Keep the unsent library draft above that boundary.
  const draft = useRef<{ text: string; files: File[] } | null>(null);
  const librarySession = useChatSession(SCOPE), libraryOpen = useLibraryDock().open;
  const yieldToCanvas = ws.activeCanvasId !== null && !ws.itemModalOpen && !ws.openItemId && !librarySession.busy;
  // Settings, log and specimen pages have nothing to search. An open or running chat stays.
  const plain = /^\/(?:agent-log|connect-[a-z]+|design)(?:\/|$)/.test(ws.route) && !libraryOpen && !librarySession.busy;
  if (/^\/(?:motion|makes\/site)\/[^/]+\/?$/.test(ws.route) || yieldToCanvas || plain || (!agent && !browse)) return null;
  return <WorkspaceDock draft={draft} browse={browse} />;
}

function WorkspaceDock({ draft, browse }: { browse: boolean; draft: React.RefObject<{ text: string; files: File[] } | null> }) {
  const dock = useLibraryDock();
  const selection = useSelection();
  const item = useOpenItem();
  const ws = useWorkspaceContext();
  const { agent, generation, authorityKey } = useAgentCapabilities();
  const autonomous = useAgentAutonomy(authorityKey);

  const gen = useGeneration({ scope: generation ? "library" : undefined });
  const boardId = ws.activeBoardId;
  const [board, setBoard] = useState<{ id: string; title: string; itemCount: number } | null>(null);
  useEffect(() => {
    if (!dock.open || !boardId) return;
    const c = new AbortController();
    fetch(appPath(`/api/boards/${encodeURIComponent(boardId)}`), { signal: c.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((b: { board?: { title?: unknown; itemCount?: unknown } } | null) => {
        if (!c.signal.aborted && typeof b?.board?.title === "string") {
          setBoard({ id: boardId, title: b.board.title.slice(0, 80), itemCount: Number(b.board.itemCount) || 0 });
        }
      })
      .catch(() => undefined);
    return () => c.abort();
  }, [dock.open, boardId]);

  const boardLabel = board?.id === boardId ? board : null;
  const [removed, setRemoved] = useState<readonly string[]>();
  const ctx = useMemo((): { surface: "library" | "item"; itemIds: readonly string[]; pinned: boolean } =>
    dock.pinned
      ? { ...dock.pinned, pinned: true }
      : selection.ids.length && selection.ids !== removed
        ? { surface: "library", itemIds: selection.ids, pinned: false }
        : item
          ? { surface: "item", itemIds: [item], pinned: false }
          : { surface: "library", itemIds: [], pinned: false },
  [dock.pinned, selection.ids, item, removed]);
  useEffect(() => { if (!dock.open) setRemoved(undefined); }, [dock.open]);

  const live = useRef({ ctx, build: ws.buildAgentContext });
  live.current = { ctx, build: ws.buildAgentContext };

  const getContext = useCallback((excluded: ReadonlySet<string>): AgentContext => {
    const { ctx: c, build } = live.current;
    return build({ surface: c.surface, itemIds: c.itemIds, excluded });
  }, []);

  const [request, setRequest] = useState(0);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (agent && dock.open && !wasOpen.current) setRequest((n) => n + 1);
    wasOpen.current = dock.open;
  }, [agent, dock.open]);

  const onOpenChange = useCallback((open: boolean) => {
    wasOpen.current = open;
    const stored = libraryDock.get().open;
    if (open && !stored) openLibraryDock(null);
    if (!open && stored) closeLibraryDock();
  }, []);

  useHotkey("a", () => {
    if (!libraryDock.get().open) openLibraryDock(null);
  }, "global", agent);

  const cardActions = useMemo((): ResultCardActions => ({ place: (card) => placeItemOrThrow(card.itemId) }), []);

  const title =
    ctx.surface === "item"
      ? "Library · this item"
      : ws.activeMakeId
        ? "Site workspace"
        : boardId
          ? "Library · board"
          : ws.route === "/canvas"
            ? "Canvases"
            : "Library";

  const contextLabel = ctx.itemIds.length
    ? ctx.surface === "item"
      ? "Asking about the open item"
      : `${plural(ctx.itemIds.length, "selected item", "selected items")}`
    : ws.activeMakeId
      ? "Using this site workspace"
      : boardId
        ? `Using board ${boardLabel ? `${boardLabel.title} (${boardLabel.itemCount})` : ""}`.trim()
        : ws.query?.q
          ? `Using search “${ws.query.q}”`
          : null;

  return (
    <ResultCardActionsContext.Provider value={cardActions}>
      <DockShell
        libraryDraft={draft}
        librarySearch={browse}
        agentEnabled={agent}
        scope={SCOPE}
        title={title}
        getContext={getContext}
        suggestions={SUGGESTIONS}
        placeholder="Ask the agent"
        bottom={{ wide: 24, narrow: 16 }}
        canPin={agent}
        hidden={(selection.active || item !== null) && !dock.open}
        trapOver='[data-testid="item-modal"]'
        openRequest={request}
        onOpenChange={onOpenChange}
        autonomy={authorityKey === null ? { on: autonomous, toggle: toggleAgentAutonomy } : undefined}
        status={generation && !item && !selection.ids.length ? <GenerationStatus flow={gen.flow} where="library" onDismiss={gen.reset} onRetry={gen.retry} /> : null}
        contextLine={contextLabel &&
          <div data-testid="agent-context" className="flex min-w-0 items-center gap-1 rounded-control bg-raised pl-3 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">{contextLabel}</span>
            {ctx.pinned || (ctx.itemIds.length > 0 && ctx.surface === "library") ? (
              <IconButton icon={X} data-testid="agent-context-clear" label="Stop using these items as context"
                onClick={() => { setRemoved(selection.ids); clearPinnedContext(); }} />
            ) : <span className="w-2 py-4" />}
          </div>
        }
      />
    </ResultCardActionsContext.Provider>
  );
}
