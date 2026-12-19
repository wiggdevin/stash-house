const SCAN_MORE_SCREENS = 20;
const SCAN_MORE_IDLE = 2;
export const SCAN_MORE_WALL_MS = 60_000;
export const SCAN_MORE_STEP_MS = 5_000;
const SCAN_MORE_BACK_PX = 2;

interface ScanMoreSteps {
  begin(): Promise<number>;
  step(): Promise<unknown>;
  wait(): Promise<void>;
  collect(isLive: () => boolean): Promise<number>;
  restore(to: number): Promise<number | void>;
  stopped(): boolean;
}
interface ScanMoreClock { now?: () => number; timer?: (ms: number) => Promise<void>; }
type ScanMoreEnd = "bound" | "idle" | "stopped" | "time" | "failed";
interface ScanMoreResult { screens: number; added: number; reason: ScanMoreEnd; error?: string; back: boolean; }

export async function scanMore(s: ScanMoreSteps, clock: ScanMoreClock = {}): Promise<ScanMoreResult> {
  const now = clock.now ?? Date.now;
  const timer = clock.timer ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const t0 = now();
  const bounded = async <T>(f: (isLive: () => boolean) => Promise<T>, own = false): Promise<T> => {
    let live = true;
    const ms = own ? SCAN_MORE_STEP_MS : Math.max(0, Math.min(SCAN_MORE_STEP_MS, SCAN_MORE_WALL_MS - (now() - t0)));
    const late = timer(ms).then(() => { throw new Error(`A step took longer than ${SCAN_MORE_STEP_MS / 1000} s`); });
    try { return await Promise.race([f(() => live), late]); } finally { live = false; late.catch(() => undefined); }
  };
  let screens = 0, added = 0, idle = 0, reason: ScanMoreEnd = "bound", error: string | undefined, start: number | null = null;
  try {
    const at0 = await bounded(() => s.begin());
    if (typeof at0 !== "number" || !Number.isFinite(at0)) throw new Error("The page gave no scroll position");
    start = at0;
    while (screens < SCAN_MORE_SCREENS) {
      if (s.stopped()) { reason = "stopped"; break; }
      if (now() - t0 >= SCAN_MORE_WALL_MS) { reason = "time"; break; }
      await bounded(() => s.step());
      screens++;
      if (s.stopped()) { reason = "stopped"; break; }
      await bounded(() => s.wait());
      if (s.stopped()) { reason = "stopped"; break; }
      const n = await bounded((isLive) => s.collect(isLive));
      added += n;
      idle = n > 0 ? 0 : idle + 1;
      if (idle >= SCAN_MORE_IDLE) { reason = "idle"; break; }
    }
  } catch (e) {
    reason = "failed";
    error = e instanceof Error ? e.message : "Scan more failed";
  }
  let back = false;
  if (start !== null) {
    const to = start;
    const at = await bounded(() => Promise.resolve(s.restore(to)), true).catch(() => undefined);
    back = typeof at === "number" && Number.isFinite(at) && Math.abs(at - to) <= SCAN_MORE_BACK_PX;
  }
  return { screens, added, reason, ...(error ? { error } : {}), back };
}

export function scanMoreNote(end: ScanMoreResult, total: number, cap: number): string {
  const where = end.back ? "The page is back where it was." : "Could not return the page to where it was.";
  if (end.reason === "failed") return `Scan more stopped: ${(end.error ?? "the page changed").replace(/\.$/, "")}. Kept ${end.added} (${total} in all). ${where}`;
  const why = end.reason === "idle" ? "nothing new in two screens" : end.reason === "time" ? `the ${SCAN_MORE_WALL_MS / 1000} s limit` : end.reason === "stopped" ? (total >= cap ? `the ${cap} limit` : "Stop") : `${end.screens} screens`;
  return `Scan more added ${end.added} (${total} in all), ended at ${why}. ${where}`;
}
