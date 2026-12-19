import { createHash, randomBytes } from "node:crypto";

export class ConnectError extends Error {
  constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}) { super(message); }
}

export const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const newId = () => randomBytes(16).toString("hex");
export const makeToken = () => randomBytes(32).toString("base64url");
export const unref = <T>(t: T): T => { (t as { unref?: () => void }).unref?.(); return t; };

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

export type GrantQueue = { requests: number; calls: number; queued: number; tail?: Promise<void> };

export async function enterGrantQueue(req: Request, g: GrantQueue, isCall: boolean, isLive: () => boolean): Promise<() => void> {
  if (g.queued >= 4) throw new ConnectError(429, "Too many concurrent requests");
  if (g.requests >= 40 || (isCall && g.calls >= 10)) throw new ConnectError(429, "Request limit reached");
  g.requests++;
  if (isCall) g.calls++;
  const prior = g.tail ?? Promise.resolve();
  let unlock!: () => void;
  const gate = new Promise<void>((resolve) => { unlock = resolve; });
  g.tail = prior.then(() => gate);
  g.queued++;
  let released = false;
  const release = () => { if (released) return; released = true; g.queued--; unlock(); };
  await prior;
  if (req.signal.aborted) { release(); throw new ConnectError(409, "Request cancelled"); }
  if (!isLive()) { release(); throw new ConnectError(401, "Connection is expired or revoked"); }
  return release;
}

export function pruneKept<T extends { ownerHash: string }>(
  map: Map<string, T>, owner: string, ownerMax: number, allMax: number, keep: (x: T) => boolean, drop: (x: T) => void,
) {
  const mine = [...map.values()].filter((x) => x.ownerHash === owner);
  let excess = mine.length - ownerMax;
  for (const x of mine) {
    if (excess <= 0) break;
    if (!keep(x)) { drop(x); excess--; }
  }
  for (const x of map.values()) {
    if (map.size <= allMax) break;
    if (!keep(x)) drop(x);
  }
}
