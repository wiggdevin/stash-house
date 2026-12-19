export class ScanJobs {
  private newest = 0;
  private readonly live = new Map<number, AbortController>();
  get current(): number { return this.newest; }
  signal(scanId: number): AbortSignal {
    if (scanId < this.newest) return AbortSignal.abort();
    this.cancelBefore(scanId);
    let ctl = this.live.get(scanId);
    if (!ctl) this.live.set(scanId, (ctl = new AbortController()));
    return ctl.signal;
  }
  cancelBefore(scanId: number): void {
    if (scanId > this.newest) this.newest = scanId;
    for (const [id, ctl] of this.live) if (id < this.newest) { ctl.abort(); this.live.delete(id); }
  }
}

export const PANELS_MAX = 16;
const PANEL_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
export class PanelScanJobs {
  private readonly byPanel = new Map<string, ScanJobs>();
  of(panel: string): ScanJobs {
    if (!PANEL_ID_RE.test(panel)) throw new Error("Unknown panel");
    let jobs = this.byPanel.get(panel);
    if (jobs) this.byPanel.delete(panel);
    else {
      jobs = new ScanJobs();
      if (this.byPanel.size >= PANELS_MAX) {
        const [oldest, old] = this.byPanel.entries().next().value as [string, ScanJobs];
        old.cancelBefore(Number.MAX_SAFE_INTEGER);
        this.byPanel.delete(oldest);
      }
    }
    this.byPanel.set(panel, jobs);
    return jobs;
  }
}
