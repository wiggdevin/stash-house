import { createHash, randomBytes } from "node:crypto";

export type Timer = ReturnType<typeof setTimeout>;
export class ConnectError extends Error {
  constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}) { super(message); }
}

export const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const newId = () => randomBytes(16).toString("hex");
export const makeToken = () => randomBytes(32).toString("base64url");
export const unref = <T>(t: T): T => { (t as { unref?: () => void }).unref?.(); return t; };
export const sameLiveKey = (a: { workspaceId: string; owner: string; canvasId: string }, b: { workspaceId: string; owner: string; canvasId: string }) =>
  a.workspaceId === b.workspaceId && a.owner === b.owner && a.canvasId === b.canvasId;

export function globalState<T>(sym: string, init: () => T) {
  const key = Symbol.for(sym), g = globalThis as Record<symbol, T | undefined>;
  return { get: () => (g[key] ??= init()), reset: (clean?: (s: T) => void) => { if (g[key]) clean?.(g[key]!); delete g[key]; } };
}

export function bearerHash(req: Request): string | null {
  const token = req.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  return token ? sha256(token) : null;
}

export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new ConnectError(409, "Request cancelled"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export function chainGate(prior: Promise<void> = Promise.resolve()) {
  let unlock!: () => void;
  const gate = new Promise<void>((r) => { unlock = r; });
  return { prior, tail: prior.then(() => gate), unlock };
}

export const trimTimes = (times: number[], cutoff: number) => { while (times.length && times[0]! <= cutoff) times.shift(); };
export type GrantQueue = { requests: number; calls: number; queued: number; tail?: Promise<void> };

export async function enterGrantQueue(req: Request, g: GrantQueue, isCall: boolean, isLive: () => boolean): Promise<() => void> {
  if (g.queued >= 4) throw new ConnectError(429, "Too many concurrent requests");
  if (g.requests >= 40 || (isCall && g.calls >= 10)) throw new ConnectError(429, "Request limit reached");
  g.requests++;
  if (isCall) g.calls++;
  const { prior, tail, unlock } = chainGate(g.tail);
  g.tail = tail; g.queued++;
  let released = false;
  const release = () => { if (!released) { released = true; g.queued--; unlock(); } };
  await prior;
  if (req.signal.aborted) { release(); throw new ConnectError(409, "Request cancelled"); }
  if (!isLive()) { release(); throw new ConnectError(401, "Connection is expired or revoked"); }
  return release;
}

export const dropFrom = <T extends { timer?: Timer }>(map: Map<string, T>, id: string, item: T) => {
  if (item.timer) clearTimeout(item.timer);
  if (map.get(id) === item) map.delete(id);
};
export const scheduleRetained = <T extends { timer?: Timer }>(item: T, ttl: number, keepMs: number, onExpire: () => void, onForget: () => void) => {
  item.timer = unref(setTimeout(() => { onExpire(); item.timer = unref(setTimeout(onForget, keepMs)); }, ttl));
};
export const listOwned = <T extends { ownerHash: string; created: number }, R>(map: Map<string, T>, owner: string, view: (x: T) => R): R[] =>
  [...map.values()].filter((x) => x.ownerHash === owner).sort((a, b) => b.created - a.created).map(view);
export const clearTimers = (...groups: Iterable<{ timer?: Timer }>[]) => { for (const group of groups) for (const x of group) if (x.timer) clearTimeout(x.timer); };
export function ownEntry<T extends { ownerHash: string }>(map: Map<string, T>, owner: string, id: string, notFound: string): T {
  const x = map.get(id);
  if (!x || x.ownerHash !== owner) throw new ConnectError(404, notFound);
  return x;
}
export function sweepRetained<T extends { expires: number }>(map: Map<string, T>, keepMs: number, onExpire: (x: T) => void, onForget: (x: T) => void, onLive?: (x: T) => void) {
  const now = Date.now();
  for (const x of map.values()) {
    if (x.expires + keepMs <= now) onForget(x);
    else if (x.expires <= now) onExpire(x);
    else onLive?.(x);
  }
}
export function pruneKept<T extends { ownerHash: string }>(map: Map<string, T>, owner: string, ownerMax: number, allMax: number, keep: (x: T) => boolean, drop: (x: T) => void) {
  const mine = [...map.values()].filter((x) => x.ownerHash === owner);
  let excess = mine.length - ownerMax;
  for (const x of mine) { if (excess <= 0) break; if (!keep(x)) { drop(x); excess--; } }
  for (const x of map.values()) { if (map.size <= allMax) break; if (!keep(x)) drop(x); }
}
