export class ScanJobs {
  private newest = 0;
  private readonly live = new Map<number, AbortController>();
  get current() { return this.newest; }
  signal(scanId: number): AbortSignal {
    if (scanId < this.newest) return AbortSignal.abort();
    this.cancelBefore(scanId);
    let ctl = this.live.get(scanId);
    if (!ctl) this.live.set(scanId, (ctl = new AbortController()));
    return ctl.signal;
  }
  cancelBefore(scanId: number) {
    if (scanId > this.newest) this.newest = scanId;
    for (const [id, ctl] of this.live) if (id < this.newest) { ctl.abort(); this.live.delete(id); }
  }
}

export const PANELS_MAX = 16;
export class PanelScanJobs {
  private readonly byPanel = new Map<string, ScanJobs>();
  of(panel: string): ScanJobs {
    if (!/^[A-Za-z0-9-]{8,64}$/.test(panel)) throw new Error("Unknown panel");
    const jobs = this.byPanel.get(panel) ?? new ScanJobs();
    this.byPanel.delete(panel);
    if (this.byPanel.size >= PANELS_MAX) {
      const [oldest, old] = this.byPanel.entries().next().value as [string, ScanJobs];
      old.cancelBefore(Number.MAX_SAFE_INTEGER);
      this.byPanel.delete(oldest);
    }
    this.byPanel.set(panel, jobs);
    return jobs;
  }
}
