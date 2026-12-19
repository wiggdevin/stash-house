import { appPath, PICKS_MAX, PickSchema, type Pick, type PickRecord, type PickRole } from "@stash/schema";
import { useSyncExternalStore } from "react";

const EMPTY: readonly Pick[] = [];
const byCanvas = new Map<string, readonly Pick[]>();
const revByCanvas = new Map<string, number>();
const syncErrors = new Map<string, string | null>();
const subs = new Set<() => void>();
const errorSubs = new Set<() => void>();
const same = (a: Pick, b: Pick) => a.itemId === b.itemId && (a.part ?? null) === (b.part ?? null);
const put = (canvasId: string, next: readonly Pick[]) => { byCanvas.set(canvasId, next); subs.forEach((s) => s()); };
const bump = (canvasId: string): number => {
  const next = (revByCanvas.get(canvasId) ?? 0) + 1;
  revByCanvas.set(canvasId, next);
  return next;
};
const setSyncError = (canvasId: string, error: string | null) => {
  if ((syncErrors.get(canvasId) ?? null) === error) return;
  syncErrors.set(canvasId, error);
  errorSubs.forEach((s) => s());
};
const reportSyncError = (canvasId: string, operation: string, error: unknown) => {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : `Picks ${operation} failed`;
  setSyncError(canvasId, message);
  console.warn(`[picks] ${operation} sync failed for canvas "${canvasId}": ${message}`);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("stash:picks-sync-error", { detail: { canvasId, operation, message } }));
  }
};

export function parseServerPicks(raw: unknown): readonly Pick[] | null {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { picks?: unknown }).picks)) return null;
  const out: Pick[] = [];
  for (const entry of (raw as { picks: Partial<PickRecord>[] }).picks) {
    if (!entry || typeof entry.itemId !== "string") continue;
    const role: PickRole = entry.role === "background" ? "background" : "component";
    const candidate = {
      itemId: entry.itemId,
      ...(entry.part != null ? { part: entry.part } : {}),
      role,
    };
    const parsed = PickSchema.safeParse(candidate);
    if (parsed.success && !out.some((x) => same(x, parsed.data))) out.push(parsed.data);
  }
  return out.slice(-PICKS_MAX);
}

function syncWrite(
  canvasId: string,
  method: "POST" | "PATCH" | "DELETE",
  body: Record<string, unknown>,
  expectedRev: number,
  prev: readonly Pick[],
): void {
  if (typeof window === "undefined" || typeof fetch !== "function" || !canvasId) return;
  const rollback = () => {
    if ((revByCanvas.get(canvasId) ?? 0) === expectedRev) {
      put(canvasId, prev);
    }
  };
  try {
    const req = fetch(appPath("/api/picks"), {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!req || typeof req.then !== "function") return;
    void req
      .then(async (res) => {
        if (!res?.ok) {
          reportSyncError(canvasId, method, `HTTP ${res?.status ?? "unknown"}`);
          const isUnmountedRoute = res?.status === 404 && !res.headers?.get("x-stash-picks");
          if (!isUnmountedRoute) rollback();
          return null;
        }
        setSyncError(canvasId, null);
        return res.json().catch((err) => {
          reportSyncError(canvasId, method, err);
          return null;
        });
      })
      .then((data) => {
        if ((revByCanvas.get(canvasId) ?? 0) !== expectedRev) return;
        const parsed = parseServerPicks(data);
        if (parsed) put(canvasId, parsed);
      })
      .catch((err) => {
        reportSyncError(canvasId, method, err);
        const isRelativeUrlTestArtifact = err instanceof TypeError && /Failed to parse URL/i.test(err.message);
        if (!isRelativeUrlTestArtifact) rollback();
      });
  } catch (err) {
    reportSyncError(canvasId, method, err);
    const isRelativeUrlTestArtifact = err instanceof TypeError && /Failed to parse URL/i.test(err.message);
    if (!isRelativeUrlTestArtifact) rollback();
  }
}

export async function hydratePicks(canvasId: string): Promise<readonly Pick[]> {
  ensurePicksListener();
  if (!canvasId || typeof fetch !== "function") return getPicks(canvasId);
  const rev = revByCanvas.get(canvasId) ?? 0;
  try {
    const res = await fetch(appPath(`/api/picks?canvasId=${encodeURIComponent(canvasId)}`), { cache: "no-store" });
    if (!res?.ok) {
      reportSyncError(canvasId, "GET", `HTTP ${res?.status ?? "unknown"}`);
      return getPicks(canvasId);
    }
    setSyncError(canvasId, null);
    const parsed = parseServerPicks(
      await res.json().catch((err) => {
        reportSyncError(canvasId, "GET", err);
        return null;
      }),
    );
    if (parsed && (revByCanvas.get(canvasId) ?? 0) === rev) {
      put(canvasId, parsed);
    }
  } catch (err) {
    reportSyncError(canvasId, "GET", err);
  }
  return getPicks(canvasId);
}

let listenerInstalled = false;
function ensurePicksListener(): void {
  if (listenerInstalled || typeof window === "undefined") return;
  listenerInstalled = true;
  window.addEventListener("stash:picks-updated", (event) => {
    const canvasId = (event as CustomEvent<{ canvasId?: string }>).detail?.canvasId;
    if (canvasId) {
      void hydratePicks(canvasId);
    } else {
      for (const id of byCanvas.keys()) void hydratePicks(id);
    }
  });
}

export const getPicks = (canvasId: string): readonly Pick[] => byCanvas.get(canvasId) ?? EMPTY;
export const getPicksSyncError = (canvasId: string): string | null => syncErrors.get(canvasId) ?? null;
export function usePicksSyncError(canvasId: string): string | null {
  return useSyncExternalStore((fn) => (errorSubs.add(fn), () => void errorSubs.delete(fn)), () => getPicksSyncError(canvasId), () => null);
}

export function addPick(canvasId: string, pick: Pick): void {
  ensurePicksListener();
  const p = PickSchema.parse(pick);
  const prev = [...getPicks(canvasId)];
  const expectedRev = bump(canvasId);
  put(canvasId, [...prev.filter((x) => !same(x, p)), p].slice(-PICKS_MAX));
  syncWrite(canvasId, "POST", { canvasId, itemId: p.itemId, ...(p.part != null ? { part: p.part } : {}), role: p.role }, expectedRev, prev);
}

export function removePick(canvasId: string, pick: Pick): void {
  ensurePicksListener();
  const prev = [...getPicks(canvasId)];
  const expectedRev = bump(canvasId);
  put(canvasId, prev.filter((x) => !same(x, pick)));
  syncWrite(canvasId, "DELETE", { canvasId, itemId: pick.itemId, ...(pick.part != null ? { part: pick.part } : {}) }, expectedRev, prev);
}

export function setPickRole(canvasId: string, pick: Pick, role: PickRole): void {
  ensurePicksListener();
  const prev = [...getPicks(canvasId)];
  const expectedRev = bump(canvasId);
  put(canvasId, prev.map((x) => (same(x, pick) ? { ...x, role } : x)));
  syncWrite(canvasId, "PATCH", { canvasId, itemId: pick.itemId, ...(pick.part != null ? { part: pick.part } : {}), role }, expectedRev, prev);
}

export function clearPicks(canvasId: string): void {
  ensurePicksListener();
  const prev = [...getPicks(canvasId)];
  const hadPicks = prev.length > 0;
  const expectedRev = bump(canvasId);
  put(canvasId, EMPTY);
  if (hadPicks) syncWrite(canvasId, "DELETE", { canvasId, clear: true }, expectedRev, prev);
}

export function usePicks(canvasId: string): readonly Pick[] {
  ensurePicksListener();
  return useSyncExternalStore((fn) => (subs.add(fn), () => void subs.delete(fn)), () => getPicks(canvasId), () => EMPTY);
}

if (typeof window !== "undefined") ensurePicksListener();
