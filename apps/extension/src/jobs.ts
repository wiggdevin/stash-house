/**
 * Thumbnail downloads by scan (review fix 2: a newer scan did not cancel the old one's downloads). Each panel scan has
 * a number; the worker gives every thumbnail download of that scan one AbortSignal, and a newer scan aborts all older
 * ones. A signal asked for an older scan than the newest one is already aborted. No chrome.* here (node --test).
 */
export class ScanJobs {
  private newest = 0;
  private readonly live = new Map<number, AbortController>();

  /** The newest scan number seen. */
  get current(): number {
    return this.newest;
  }

  /** The cancel signal for downloads of `scanId`; aborted already when a newer scan exists. */
  signal(scanId: number): AbortSignal {
    if (scanId < this.newest) return AbortSignal.abort();
    this.cancelBefore(scanId);
    let ctl = this.live.get(scanId);
    if (!ctl) this.live.set(scanId, (ctl = new AbortController()));
    return ctl.signal;
  }

  /** A newer scan started: abort every download of an older scan. */
  cancelBefore(scanId: number): void {
    if (scanId > this.newest) this.newest = scanId;
    for (const [id, ctl] of this.live) {
      if (id < this.newest) {
        ctl.abort();
        this.live.delete(id);
      }
    }
  }
}

/**
 * Scan numbers per panel (review 2z W3): every open side panel (one per window) counts its scans from 1, so one shared
 * ScanJobs let a scan in one window cancel another window's thumbnails. Each panel instance sends a random id; its
 * scans only cancel its own. At most PANELS_MAX panels are tracked; the oldest is dropped (and its downloads aborted).
 */
export const PANELS_MAX = 16;
export const PANEL_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
export class PanelScanJobs {
  private readonly byPanel = new Map<string, ScanJobs>();

  /** The ScanJobs of one panel instance. */
  of(panel: string): ScanJobs {
    if (!PANEL_ID_RE.test(panel)) throw new Error("Unknown panel");
    let jobs = this.byPanel.get(panel);
    if (jobs) {
      this.byPanel.delete(panel); // re-insert: most recently used last
    } else {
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
