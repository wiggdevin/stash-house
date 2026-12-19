import { on, type Listener, type TabEvents } from "./tab-guard.ts";

export const SCAN_STALE = "This page changed since the scan. Scan again to stash from it.";
export const SCAN_NO_ACCESS = "Saver lost access to this page. Click the Saver icon and scan again.";

export type ScanVerdict = "ok" | "stale" | "noAccess";
export type ScanDrop = Exclude<ScanVerdict, "ok">;
export const dropLine = (v: ScanDrop) => (v === "noAccess" ? SCAN_NO_ACCESS : SCAN_STALE);

interface ScanEvents extends TabEvents { onReplaced: Listener<[number, number]> }

export class ScanLife {
  private seq = 0;
  private w: { gen: number; check: (() => Promise<unknown>) | null; stop: () => void } | null = null;
  private readonly events: ScanEvents;
  private readonly onDrop: (gen: number, why: ScanDrop) => void;
  constructor(events: ScanEvents, onDrop: (gen: number, why: ScanDrop) => void) { this.events = events; this.onDrop = onDrop; }

  begin(tabId: number, windowId: number): number {
    this.end();
    const gen = ++this.seq;
    const offs = [
      on(this.events.onActivated, (i) => { if (i.windowId === windowId && i.tabId !== tabId) this.drop(gen, "stale"); }),
      on(this.events.onUpdated, (id, c) => { if (id === tabId && (c.url !== undefined || c.status !== undefined)) void this.verify(gen); }),
      on(this.events.onRemoved, (id) => { if (id === tabId) this.drop(gen, "stale"); }),
      on(this.events.onReplaced, (_a, gone) => { if (gone === tabId) this.drop(gen, "stale"); }),
    ];
    this.w = { gen, check: null, stop: () => offs.forEach((f) => f()) };
    return gen;
  }

  ready(gen: number, check: () => Promise<unknown>) { return this.w?.gen === gen ? ((this.w.check = check), true) : false; }
  live(gen: number) { return this.w?.gen === gen; }

  async verify(gen: number): Promise<ScanVerdict> {
    const check = this.w?.gen === gen ? this.w.check : null;
    if (!check) return "stale";
    const raw = await check().catch(() => "stale");
    const v: ScanVerdict = raw === "ok" || raw === "noAccess" ? raw : "stale";
    if (this.w?.gen !== gen) return "stale";
    if (v !== "ok") this.drop(gen, v);
    return v;
  }

  end() { this.w?.stop(); this.w = null; }
  private drop(gen: number, why: ScanDrop) { if (this.w?.gen === gen) { this.end(); this.onDrop(gen, why); } }
}
