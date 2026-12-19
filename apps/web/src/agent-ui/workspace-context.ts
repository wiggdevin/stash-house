"use client";
import { unscopedPath, type AgentContext } from "@stash/schema";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { gridOrder, useSelection } from "@/library/stores";
import { useOpenItem } from "./store";

type QueryContext = NonNullable<AgentContext["query"]>;

const safeDecode = (raw: string, max: number): string | null => {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded ? decoded.slice(0, max) : null;
  } catch {
    return raw.trim() ? raw.trim().slice(0, max) : null;
  }
};

export interface RouteIds {
  route: string;
  activeBoardId: string | null;
  activeCanvasId: string | null;
  activeMakeId: string | null;
  routeItemId: string | null;
}

export function parseRouteIds(rawPathname: string | null | undefined): RouteIds {
  const route = (unscopedPath(rawPathname ?? "/") ?? "/").slice(0, 300) || "/";
  const boardMatch = /^\/b\/([^/]+)/.exec(route);
  const canvasMatch = /^\/canvas\/([^/]+)/.exec(route);
  const makeMatch = /^\/makes\/site\/([^/]+)/.exec(route);
  const itemMatch = /^\/i\/([^/]+)/.exec(route);
  return {
    route,
    activeBoardId: boardMatch ? safeDecode(boardMatch[1]!, 200) : null,
    activeCanvasId: canvasMatch ? safeDecode(canvasMatch[1]!, 120) : null,
    activeMakeId: makeMatch ? safeDecode(makeMatch[1]!, 120) : null,
    routeItemId: itemMatch ? safeDecode(itemMatch[1]!, 200) : null,
  };
}

const splitParam = (sp: URLSearchParams, keys: readonly string[], maxItems: number, maxLen: number): string[] | undefined => {
  const out: string[] = [];
  for (const key of keys) {
    for (const raw of sp.getAll(key)) {
      for (const piece of raw.split(",")) {
        const trimmed = piece.trim();
        if (trimmed && !out.includes(trimmed)) out.push(trimmed.slice(0, maxLen));
        if (out.length >= maxItems) return out;
      }
    }
  }
  return out.length ? out : undefined;
};

export function parseSearchQuery(search: string): QueryContext | undefined {
  if (!search) return undefined;
  const sp = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const out: QueryContext = {};
  const q = sp.get("q")?.trim();
  if (q) out.q = q.slice(0, 300);
  const tab = sp.get("tab")?.trim();
  if (tab) out.tab = tab.slice(0, 80);
  const type = sp.get("type")?.trim();
  if (type) out.type = type.slice(0, 80);
  const kinds = splitParam(sp, ["kinds", "kind"], 20, 40);
  if (kinds) out.kinds = kinds;
  const sources = splitParam(sp, ["sources", "source"], 20, 80);
  if (sources) out.sources = sources;
  const colors = splitParam(sp, ["colors", "color"], 20, 40);
  if (colors) out.colors = colors;
  const sort = sp.get("sort")?.trim();
  if (sort) out.sort = sort.slice(0, 40);
  const match = sp.get("match")?.trim();
  if (match) out.match = match.slice(0, 40);
  const fav = sp.get("favorite");
  if (fav === "1" || fav === "true") out.favorite = true;
  return Object.keys(out).length ? out : undefined;
}

const EMPTY_IDS: readonly string[] = [];
const LOCATION_CHANGE_EVENT = "stash:location-change";
let historyPatched = false;
let globalRevision = 0;
export const getWorkspaceRevision = () => globalRevision;

function ensureHistoryPatched(): void {
  if (historyPatched || typeof window === "undefined" || typeof window.history === "undefined") return;
  historyPatched = true;
  const origPush = window.history.pushState.bind(window.history);
  const origReplace = window.history.replaceState.bind(window.history);
  let queued = false;
  const notify = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      window.dispatchEvent(new Event(LOCATION_CHANGE_EVENT));
    });
  };
  window.history.pushState = function pushState(...args: Parameters<History["pushState"]>) {
    const out = origPush(...args);
    notify();
    return out;
  };
  window.history.replaceState = function replaceState(...args: Parameters<History["replaceState"]>) {
    const out = origReplace(...args);
    notify();
    return out;
  };
}

export interface WorkspaceContextSnapshot {
  route: string;
  activeBoardId: string | null;
  activeCanvasId: string | null;
  activeMakeId: string | null;
  query: QueryContext | undefined;
  selectedItemIds: readonly string[];
  selectedSaveIds: readonly string[];
  openItemId: string | null;
  itemModalOpen: boolean;
  activeModal: AgentContext["activeModal"];
  visibleItemIds: readonly string[];
  revision: number;
  buildAgentContext: (opts?: {
    surface?: "canvas" | "library" | "item";
    itemIds?: readonly string[];
    selectedNodeIds?: readonly string[];
    excluded?: ReadonlySet<string>;
  }) => AgentContext;
}

export function useWorkspaceContext(): WorkspaceContextSnapshot {
  const rawPathname = usePathname();
  const selection = useSelection();
  const openItemId = useOpenItem();
  const visibleItemIds = useSyncExternalStore(gridOrder.subscribe, gridOrder.get, () => EMPTY_IDS);

  const [search, setSearch] = useState<string>(() => (typeof window !== "undefined" ? window.location.search : ""));
  const [domModalOpen, setDomModalOpen] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    ensureHistoryPatched();
    const syncSearch = () => setSearch(window.location.search);
    syncSearch();
    window.addEventListener("popstate", syncSearch);
    window.addEventListener(LOCATION_CHANGE_EVENT, syncSearch);
    return () => {
      window.removeEventListener("popstate", syncSearch);
      window.removeEventListener(LOCATION_CHANGE_EVENT, syncSearch);
    };
  }, [rawPathname]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const check = () => setDomModalOpen(!!document.querySelector('[data-testid="item-modal"]'));
    check();
    if (typeof MutationObserver === "undefined") return;
    const mo = new MutationObserver(check);
    mo.observe(document.body, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [rawPathname, openItemId]);

  const routeIds = useMemo(
    () => parseRouteIds(rawPathname ?? (typeof window !== "undefined" ? window.location.pathname : "/")),
    [rawPathname],
  );
  const query = useMemo(() => parseSearchQuery(search), [search]);
  const selectedSaveIds = useMemo(
    () => (selection.saves?.length ? [...new Set(selection.saves.map((s) => s.id).filter(Boolean))].slice(0, 200) : EMPTY_IDS),
    [selection.saves],
  );
  const modalItemId = openItemId ?? routeIds.routeItemId;
  const itemModalOpen = domModalOpen || (openItemId !== null && routeIds.routeItemId !== null);
  const activeModal = useMemo<AgentContext["activeModal"]>(
    () => (itemModalOpen || openItemId ? { kind: "item", ...(modalItemId ? { id: modalItemId.slice(0, 120) } : {}) } : undefined),
    [itemModalOpen, openItemId, modalItemId],
  );

  const sig = `${routeIds.route}|${search}|${selection.ids.join(",")}|${selectedSaveIds.join(",")}|${openItemId ?? ""}|${itemModalOpen ? 1 : 0}`;
  const revRef = useRef<{ sig: string; rev: number }>({ sig, rev: globalRevision });
  if (revRef.current.sig !== sig) {
    globalRevision += 1;
    revRef.current = { sig, rev: globalRevision };
  }
  const revision = revRef.current.rev;

  const live = useRef({ routeIds, query, selection, openItemId, activeModal, visibleItemIds, revision });
  live.current = { routeIds, query, selection, openItemId, activeModal, visibleItemIds, revision };

  const buildAgentContext = useCallback(
    (opts?: {
      surface?: "canvas" | "library" | "item";
      itemIds?: readonly string[];
      selectedNodeIds?: readonly string[];
      excluded?: ReadonlySet<string>;
    }): AgentContext => {
      const cur = live.current;
      const surface = opts?.surface ?? (cur.openItemId ? "item" : cur.routeIds.activeCanvasId ? "canvas" : "library");
      const rawItems = opts?.itemIds ?? (cur.selection.ids.length ? cur.selection.ids : cur.openItemId ? [cur.openItemId] : []);
      const excluded = opts?.excluded;
      const itemIds = (excluded ? rawItems.filter((id) => !excluded.has(id)) : [...rawItems]).slice(0, 200);
      const selectedNodeIds = (opts?.selectedNodeIds ? [...opts.selectedNodeIds] : []).slice(0, 200);
      const rawSaves = cur.selection.saves ?? [];
      const allowedItems = opts?.itemIds ? new Set(itemIds) : null;
      const saveIds = [
        ...new Set(
          rawSaves
            .filter((s) => Boolean(s.id) && (!excluded || !excluded.has(s.itemId)) && (!allowedItems || allowedItems.has(s.itemId)))
            .map((s) => s.id),
        ),
      ].slice(0, 200);
      const liveQuery = typeof window !== "undefined" ? parseSearchQuery(window.location.search) : cur.query;
      const visible = cur.visibleItemIds.slice(0, 200);
      return {
        surface,
        selectedNodeIds,
        ...(saveIds.length ? { selectedSaveIds: saveIds } : {}),
        itemIds,
        route: cur.routeIds.route,
        ...(cur.routeIds.activeBoardId ? { boardId: cur.routeIds.activeBoardId } : {}),
        ...(cur.routeIds.activeCanvasId ? { activeCanvasId: cur.routeIds.activeCanvasId } : {}),
        ...(cur.routeIds.activeMakeId ? { activeMakeId: cur.routeIds.activeMakeId } : {}),
        ...(liveQuery ? { query: liveQuery } : {}),
        ...(visible.length ? { visibleItemIds: visible } : {}),
        ...(cur.activeModal ? { activeModal: cur.activeModal } : {}),
        revision: cur.revision,
      };
    },
    [],
  );

  return {
    route: routeIds.route,
    activeBoardId: routeIds.activeBoardId,
    activeCanvasId: routeIds.activeCanvasId,
    activeMakeId: routeIds.activeMakeId,
    query,
    selectedItemIds: selection.ids,
    selectedSaveIds,
    openItemId,
    itemModalOpen,
    activeModal,
    visibleItemIds,
    revision,
    buildAgentContext,
  };
}
