import { appPath, PICKS_MAX, PickSchema, type Pick, type PickRecord, type PickRole } from "@stash/schema";
import { useSyncExternalStore } from "react";

const EMPTY: readonly Pick[] = [];
const byCanvas = new Map<string, readonly Pick[]>();
const revByCanvas = new Map<string, number>();
const subs = new Set<() => void>();
const same = (a: Pick, b: Pick) => a.itemId === b.itemId && (a.part ?? null) === (b.part ?? null);
const put = (canvasId: string, next: readonly Pick[]) => { byCanvas.set(canvasId, next); subs.forEach((s) => s()); };
const bump = (canvasId: string): number => {
  const next = (revByCanvas.get(canvasId) ?? 0) + 1;
  revByCanvas.set(canvasId, next);
  return next;
};

function parseServerPicks(raw: unknown): readonly Pick[] | null {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { picks?: unknown }).picks)) return null;
  const out: Pick[] = [];
  for (const entry of (raw as { picks: Partial<PickRecord>[] }).picks) {
    if (!entry || typeof entry.itemId !== "string") continue;
    const candidate = {
      itemId: entry.itemId,
      ...(entry.part != null ? { part: entry.part } : {}),
      role: entry.role ?? "component",
    };
    const parsed = PickSchema.safeParse(candidate);
    if (parsed.success && !out.some((x) => same(x, parsed.data))) out.push(parsed.data);
  }
  return out.slice(-PICKS_MAX);
}

function syncWrite(canvasId: string, method: "POST" | "PATCH" | "DELETE", body: Record<string, unknown>, rev: number): void {
  if (typeof window === "undefined" || typeof fetch !== "function" || !canvasId) return;
  try {
    const req = fetch(appPath("/api/picks"), {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!req || typeof req.then !== "function") return;
    void req
      .then((res) => (res?.ok ? res.json().catch(() => null) : null))
      .then((data) => {
        if ((revByCanvas.get(canvasId) ?? 0) !== rev) return;
        const parsed = parseServerPicks(data);
        if (parsed) put(canvasId, parsed);
      })
      .catch(() => undefined);
  } catch {
    // Ignore sync failures in offline/test environments without a server.
  }
}

export async function hydratePicks(canvasId: string): Promise<readonly Pick[]> {
  ensurePicksListener();
  if (!canvasId || typeof fetch !== "function") return getPicks(canvasId);
  const rev = revByCanvas.get(canvasId) ?? 0;
  try {
    const res = await fetch(appPath(`/api/picks?canvasId=${encodeURIComponent(canvasId)}`), { cache: "no-store" });
    if (!res?.ok) return getPicks(canvasId);
    const parsed = parseServerPicks(await res.json().catch(() => null));
    if (parsed && (revByCanvas.get(canvasId) ?? 0) === rev) {
      put(canvasId, parsed);
    }
  } catch {
    // Keep current local picks on network error.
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

export function addPick(canvasId: string, pick: Pick): void {
  ensurePicksListener();
  const p = PickSchema.parse(pick);
  const rev = bump(canvasId);
  put(canvasId, [...getPicks(canvasId).filter((x) => !same(x, p)), p].slice(-PICKS_MAX));
  syncWrite(canvasId, "POST", { canvasId, itemId: p.itemId, ...(p.part != null ? { part: p.part } : {}), role: p.role }, rev);
}

export function removePick(canvasId: string, pick: Pick): void {
  ensurePicksListener();
  const rev = bump(canvasId);
  put(canvasId, getPicks(canvasId).filter((x) => !same(x, pick)));
  syncWrite(canvasId, "DELETE", { canvasId, itemId: pick.itemId, ...(pick.part != null ? { part: pick.part } : {}) }, rev);
}

export function setPickRole(canvasId: string, pick: Pick, role: PickRole): void {
  ensurePicksListener();
  const rev = bump(canvasId);
  put(canvasId, getPicks(canvasId).map((x) => (same(x, pick) ? { ...x, role } : x)));
  syncWrite(canvasId, "PATCH", { canvasId, itemId: pick.itemId, ...(pick.part != null ? { part: pick.part } : {}), role }, rev);
}

export function clearPicks(canvasId: string): void {
  ensurePicksListener();
  const hadPicks = getPicks(canvasId).length > 0;
  const rev = bump(canvasId);
  put(canvasId, EMPTY);
  if (hadPicks) syncWrite(canvasId, "DELETE", { canvasId, clear: true }, rev);
}

export function usePicks(canvasId: string): readonly Pick[] {
  ensurePicksListener();
  return useSyncExternalStore((fn) => (subs.add(fn), () => void subs.delete(fn)), () => getPicks(canvasId), () => EMPTY);
}

if (typeof window !== "undefined") ensurePicksListener();
