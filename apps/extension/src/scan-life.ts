import type { TabEvents } from "./tab-guard.ts";

export const SCAN_STALE = "This page changed since the scan. Scan again to stash from it.";
export const SCAN_NO_ACCESS = "Saver lost access to this page. Click the Saver icon and scan again.";

export type ScanVerdict = "ok" | "stale" | "noAccess";
export type ScanDrop = Exclude<ScanVerdict, "ok">;
export const dropLine = (v: ScanDrop) => (v === "noAccess" ? SCAN_NO_ACCESS : SCAN_STALE);
const asVerdict = (v: unknown): ScanVerdict => (v === "ok" || v === "noAccess" ? v : "stale");

type Listener<A extends unknown[]> = { addListener(cb: (...args: A) => void): void; removeListener(cb: (...args: A) => void): void };
interface ScanEvents extends TabEvents { onReplaced: Listener<[addedTabId: number, removedTabId: number]>; }

export class ScanLife {
  private seq = 0;
  private w: { gen: number; check: (() => Promise<unknown>) | null; stop: () => void } | null = null;
  private readonly events: ScanEvents;
  private readonly onDrop: (gen: number, why: ScanDrop) => void;
  constructor(events: ScanEvents, onDrop: (gen: number, why: ScanDrop) => void) {
    this.events = events;
    this.onDrop = onDrop;
  }

  begin(tabId: number, windowId: number): number {
    this.end();
    const gen = ++this.seq;
    const activated = (info: { tabId: number; windowId: number }) => { if (info.windowId === windowId && info.tabId !== tabId) this.drop(gen, "stale"); };
    const updated = (id: number, change: { url?: string; status?: string }) => { if (id === tabId && (change.url !== undefined || change.status !== undefined)) void this.verify(gen); };
    const removed = (id: number) => { if (id === tabId) this.drop(gen, "stale"); };
    const replaced = (_added: number, gone: number) => { if (gone === tabId) this.drop(gen, "stale"); };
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

  ready(gen: number, check: () => Promise<unknown>): boolean {
    if (this.w?.gen !== gen) return false;
    this.w.check = check;
    return true;
  }

  live(gen: number): boolean { return this.w?.gen === gen; }

  async verify(gen: number): Promise<ScanVerdict> {
    const check = this.w?.gen === gen ? this.w.check : null;
    if (!check) return "stale";
    const v = asVerdict(await check().catch(() => "stale"));
    if (this.w?.gen !== gen) return "stale";
    if (v !== "ok") this.drop(gen, v);
    return v;
  }

  end(): void { this.w?.stop(); this.w = null; }

  private drop(gen: number, why: ScanDrop) {
    if (this.w?.gen !== gen) return;
    this.end();
    this.onDrop(gen, why);
  }
}
