/**
 * "Scan more" (capture 2): lazy pages load their images as you scroll, so the panel scrolls the page one screen at a
 * time and collects what appears. Only after the person clicks Scan more; never on its own. Pure: the panel passes the
 * page steps (sw.ts runs them in the tab), so the bounds, the idle rule, Stop and the restore are tested here.
 *
 * Review W6: one run takes at most SCAN_MORE_WALL_MS, each step at most SCAN_MORE_STEP_MS; Stop is checked after every
 * step; a failed or slow step ends the run and keeps what was collected; the page counts as "back" only when the real
 * scroll position after the restore is within SCAN_MORE_BACK_PX of where it was.
 */

/** At most this many screens per Scan more. */
export const SCAN_MORE_SCREENS = 20;
/** Stop after this many screens in a row that add nothing. */
export const SCAN_MORE_IDLE = 2;
/** The whole run, and one step. */
export const SCAN_MORE_WALL_MS = 60_000;
export const SCAN_MORE_STEP_MS = 5_000;
/** How close the restored scroll position must be to count as back. */
export const SCAN_MORE_BACK_PX = 2;

export interface ScanMoreSteps {
  /** Remember the scroll position; returns it. */
  begin(): Promise<number>;
  /** Scroll one screen down. At the bottom it does nothing: an infinite page may still grow, so the idle rule ends it. */
  step(): Promise<unknown>;
  /** Let the page load what came into view. */
  wait(): Promise<void>;
  /**
   * Scan again and merge; returns how many new candidates this screen added. `isLive` turns false once the step ran
   * out of time, so a late answer is not merged.
   */
  collect(isLive: () => boolean): Promise<number>;
  /** Scroll back to where the page was; returns the real scroll position after it. Always runs. */
  restore(to: number): Promise<number | void>;
  /** The person pressed Stop. */
  stopped(): boolean;
}
export interface ScanMoreClock {
  now?: () => number;
  /** Resolves after `ms` (tests pass one that resolves at once). */
  timer?: (ms: number) => Promise<void>;
}
export type ScanMoreEnd = "bound" | "idle" | "stopped" | "time" | "failed";
export interface ScanMoreResult {
  screens: number;
  added: number;
  reason: ScanMoreEnd;
  /** Why a "failed" run ended. */
  error?: string;
  /** True only when the restore reported a scroll position within SCAN_MORE_BACK_PX of the start. */
  back: boolean;
}

class StepTimeout extends Error {}

export async function scanMore(s: ScanMoreSteps, clock: ScanMoreClock = {}): Promise<ScanMoreResult> {
  const now = clock.now ?? Date.now;
  const timer = clock.timer ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const t0 = now();
  /** One step, bounded by its own limit and (except the restore) by what is left of the run. */
  const bounded = async <T>(f: (isLive: () => boolean) => Promise<T>, own = false): Promise<T> => {
    let live = true;
    // `own`: the restore has its full step bound, even when the run used up its time.
    const ms = own ? SCAN_MORE_STEP_MS : Math.max(0, Math.min(SCAN_MORE_STEP_MS, SCAN_MORE_WALL_MS - (now() - t0)));
    const late = timer(ms).then(() => {
      throw new StepTimeout(`A step took longer than ${SCAN_MORE_STEP_MS / 1000} s`);
    });
    try {
      return await Promise.race([f(() => live), late]);
    } finally {
      live = false;
      late.catch(() => undefined);
    }
  };
  let screens = 0;
  let added = 0;
  let idle = 0;
  let reason: ScanMoreEnd = "bound";
  let error: string | undefined;
  let start: number | null = null;
  try {
    const at0 = await bounded(() => s.begin());
    if (typeof at0 !== "number" || !Number.isFinite(at0)) throw new Error("The page gave no scroll position");
    start = at0;
    while (screens < SCAN_MORE_SCREENS) {
      if (s.stopped()) {
        reason = "stopped";
        break;
      }
      if (now() - t0 >= SCAN_MORE_WALL_MS) {
        reason = "time";
        break;
      }
      await bounded(() => s.step());
      screens++;
      if (s.stopped()) {
        reason = "stopped";
        break;
      }
      await bounded(() => s.wait());
      if (s.stopped()) {
        reason = "stopped";
        break;
      }
      const n = await bounded((isLive) => s.collect(isLive));
      added += n;
      idle = n > 0 ? 0 : idle + 1;
      if (idle >= SCAN_MORE_IDLE) {
        reason = "idle";
        break;
      }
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

/** The panel's one-line note for a finished run (`total`: candidates in the list now). */
export function scanMoreNote(end: ScanMoreResult, total: number, cap: number): string {
  const where = end.back ? "The page is back where it was." : "Could not return the page to where it was.";
  if (end.reason === "failed") return `Scan more stopped: ${(end.error ?? "the page changed").replace(/\.$/, "")}. Kept ${end.added} (${total} in all). ${where}`;
  const why =
    end.reason === "idle" ? "nothing new in two screens"
    : end.reason === "time" ? `the ${SCAN_MORE_WALL_MS / 1000} s limit`
    : end.reason === "stopped" ? (total >= cap ? `the ${cap} limit` : "Stop")
    : `${end.screens} screens`;
  return `Scan more added ${end.added} (${total} in all), ended at ${why}. ${where}`;
}
