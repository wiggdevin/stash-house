/**
 * Is the panel's scan still the page in front of the person? (Live-test fix 2, live-fix review.) A scan belongs to one
 * tab, in one window, and one document. A reload, a navigation, closing or replacing the tab, or another tab becoming
 * active in that window makes it stale: the panel drops it, shows one line and never sends a stash from it.
 *
 * - Every watch has a generation. A watch starts BEFORE the scan is asked for (a switch during the scan is seen), and
 *   every event, probe and invalidation is bound to its generation: a late answer for an older scan never drops a
 *   newer one (review BLOCK 1, WARN 1).
 * - Another tab becoming active in the scanned window drops the scan at once, from the event itself (no query that a
 *   quick switch away and back could outrun).
 * - A tab update is only a hint. Chrome sends status "loading" then "complete" for a reload and a navigation, and also
 *   for pushState and hash changes inside the same document, and leaves `url` out without host access
 *   (probe-events.mjs, Chrome for Testing 1255). So an update asks the worker for a verdict on the scanned document,
 *   and only an explicit "ok" keeps the scan.
 * - `verify` asks the same verdict before a scan is shown and before every stash; the worker asks it again itself.
 * No chrome.* here (node --test); the events and the verdict reader are injected.
 */
import type { TabEvents } from "./tab-guard.ts";

export const SCAN_STALE = "This page changed since the scan. Scan again to stash from it.";
/** The scanned document may be fine, but the Saver can no longer check it (hover turned off, access removed). */
export const SCAN_NO_ACCESS = "Saver lost access to this page. Click the Saver icon and scan again.";

/** The worker's answer about a scanned document: still the window's active tab and its main document, or not. */
export type ScanVerdict = "ok" | "stale" | "noAccess";
export type ScanDrop = Exclude<ScanVerdict, "ok">;
export const dropLine = (v: ScanDrop) => (v === "noAccess" ? SCAN_NO_ACCESS : SCAN_STALE);
/** Anything but an explicit "ok" or "noAccess" counts as stale (fail closed). */
export const asVerdict = (v: unknown): ScanVerdict => (v === "ok" || v === "noAccess" ? v : "stale");

type Listener<A extends unknown[]> = { addListener(cb: (...args: A) => void): void; removeListener(cb: (...args: A) => void): void };
export interface ScanEvents extends TabEvents {
  /** Chrome swapped the tab for another (prerender activation and similar): the removed tab id is gone. */
  onReplaced: Listener<[addedTabId: number, removedTabId: number]>;
}

interface Watch {
  gen: number;
  check: (() => Promise<unknown>) | null;
  stop: () => void;
}

export class ScanLife {
  private seq = 0;
  private w: Watch | null = null;
  private readonly events: ScanEvents;
  /** Called once when the watch of `gen` goes stale (not for `end`). */
  private readonly onDrop: (gen: number, why: ScanDrop) => void;

  constructor(events: ScanEvents, onDrop: (gen: number, why: ScanDrop) => void) {
    this.events = events;
    this.onDrop = onDrop;
  }

  /** Start watching a scan of `tabId` in `windowId`, before it is asked for; ends any older watch. Returns its generation. */
  begin(tabId: number, windowId: number): number {
    this.end();
    const gen = ++this.seq;
    const activated = (info: { tabId: number; windowId: number }) => {
      if (info.windowId === windowId && info.tabId !== tabId) this.drop(gen, "stale");
    };
    const updated = (id: number, change: { url?: string; status?: string }) => {
      if (id === tabId && (change.url !== undefined || change.status !== undefined)) this.probe(gen);
    };
    const removed = (id: number) => {
      if (id === tabId) this.drop(gen, "stale");
    };
    const replaced = (_added: number, gone: number) => {
      if (gone === tabId) this.drop(gen, "stale");
    };
    this.events.onActivated.addListener(activated);
    this.events.onUpdated.addListener(updated);
    this.events.onRemoved.addListener(removed);
    this.events.onReplaced.addListener(replaced);
    this.w = {
      gen,
      check: null,
      stop: () => {
        this.events.onActivated.removeListener(activated);
        this.events.onUpdated.removeListener(updated);
        this.events.onRemoved.removeListener(removed);
        this.events.onReplaced.removeListener(replaced);
      },
    };
    return gen;
  }

  /** The scan of `gen` answered: `check` asks the worker's verdict on its document. False when `gen` is no longer watched. */
  ready(gen: number, check: () => Promise<unknown>): boolean {
    if (this.w?.gen !== gen) return false;
    this.w.check = check;
    return true;
  }

  /** True while `gen` is the watched scan and nothing dropped it. */
  live(gen: number): boolean {
    return this.w?.gen === gen;
  }

  /** Ask the verdict now (before a scan is shown, before a stash). Anything but "ok" drops `gen`. */
  async verify(gen: number): Promise<ScanVerdict> {
    const check = this.w?.gen === gen ? this.w.check : null;
    if (!check) return "stale";
    const v = asVerdict(await check().catch(() => "stale"));
    if (this.w?.gen !== gen) return "stale";
    if (v !== "ok") this.drop(gen, v);
    return v;
  }

  /** Stop watching (a new scan, unpair). Does not call onDrop. */
  end(): void {
    this.w?.stop();
    this.w = null;
  }

  private probe(gen: number) {
    void this.verify(gen);
  }

  private drop(gen: number, why: ScanDrop) {
    if (this.w?.gen !== gen) return;
    this.end();
    this.onDrop(gen, why);
  }
}
