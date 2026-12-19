import { isRenderActive, type ApplyRecipeResponse, type ClipSource, type ClipStateResponse, type ClipTimeline, type RenderJob } from "@stash/schema";
import { ClipHttpError, type ClipApi } from "./client";
import { canRedo, canUndo, historyOf, push, redo, undo, type History } from "./history";
import type { Edit } from "./timeline-edit";

const AUTOSAVE_MS = 600;
const MERGE_MS = 800;
export const POLL_MS = 1000;
export const POLL_RETRIES = 30;
export type SaveState = "saved" | "pending" | "saving" | "conflict" | "error";
export interface Timers { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
export interface ClipView {
  phase: "loading" | "ready" | "error"; loadError: string | null; unavailable: boolean;
  make: ClipStateResponse["make"] | null; history: History<ClipTimeline | null>; rev: number;
  sources: Record<string, ClipSource>; problems: ClipStateResponse["problems"];
  save: SaveState; saveError: string | null; job: RenderJob | null; output: ClipStateResponse["output"];
  renderError: string | null; renderStatus: "unknown" | "checking" | null; notice: string | null;
  recipe: { itemId: string | null; plan: ApplyRecipeResponse | null; busy: boolean; error: string | null };
}

const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
const msg = (e: unknown) => (e instanceof ClipHttpError ? e.message : "Something went wrong. Try again.");
const emptyRecipe = { itemId: null, plan: null, busy: false, error: null };

export class ClipController {
  private view: ClipView = { phase: "loading", loadError: null, unavailable: false, make: null, history: historyOf<ClipTimeline | null>(null), rev: 0, sources: {}, problems: [], save: "saved", saveError: null, job: null, output: null, renderError: null, renderStatus: null, notice: null, recipe: emptyRecipe };
  private subs = new Set<() => void>();
  private saveTimer: unknown = null;
  private pollTimer: unknown = null;
  private saving: Promise<number | null> | null = null;
  private stopped = false;
  private startingRender = false;
  private recipePreview = 0;
  private lastMerge: { key: string; at: number } | null = null;

  constructor(readonly makeId: string, private readonly api: ClipApi, private readonly timers: Timers = realTimers) {}
  get = (): ClipView => this.view;
  subscribe = (fn: () => void): (() => void) => { this.subs.add(fn); return () => void this.subs.delete(fn); };
  private set(patch: Partial<ClipView>) { this.view = { ...this.view, ...patch }; this.subs.forEach((s) => s()); }
  stop() { this.stopped = true; this.timers.clear(this.saveTimer); this.timers.clear(this.pollTimer); }
  get timeline(): ClipTimeline | null { return this.view.history.present; }
  get canUndo() { return canUndo(this.view.history) && this.view.history.past.at(-1) != null; }
  get canRedo() { return canRedo(this.view.history); }

  async load(): Promise<void> {
    this.stopped = false; this.set({ phase: "loading", loadError: null });
    try {
      const s = await this.api.get(this.makeId);
      this.set({ phase: "ready", make: s.make, rev: s.make.rev, sources: s.sources, problems: s.problems, job: s.job, output: s.output, renderStatus: null, history: historyOf<ClipTimeline | null>(s.timeline) });
      if (isRenderActive(s.job)) this.poll();
    } catch (e) { this.set({ phase: "error", loadError: msg(e), unavailable: e instanceof ClipHttpError && e.unavailable }); }
  }
  reload(): Promise<void> { this.timers.clear(this.saveTimer); this.set({ save: "saved", saveError: null, notice: null }); return this.load(); }

  edit(fn: (t: ClipTimeline | null) => Edit | ClipTimeline | null, opts: { merge?: string } = {}): boolean {
    if (this.view.save === "conflict") return false;
    const r = fn(this.timeline);
    if (!r) return false;
    if ("refused" in r) { this.set({ notice: r.refused }); return false; }
    const next = "timeline" in r ? r.timeline : r;
    if (next === this.timeline) return false;
    const now = Date.now();
    const merge = !!opts.merge && this.lastMerge?.key === opts.merge && now - this.lastMerge.at < MERGE_MS && this.view.history.past.length > 0;
    this.lastMerge = opts.merge ? { key: opts.merge, at: now } : null;
    this.set({ history: merge ? { ...this.view.history, present: next, future: [] } : push(this.view.history, next), notice: null });
    this.schedule();
    return true;
  }
  undo() { if (this.canUndo && this.view.save !== "conflict") { this.set({ history: undo(this.view.history), notice: null }); this.schedule(); } }
  redo() { if (this.canRedo && this.view.save !== "conflict") { this.set({ history: redo(this.view.history), notice: null }); this.schedule(); } }
  clearNotice() { this.set({ notice: null }); }
  private schedule() { this.timers.clear(this.saveTimer); this.set({ save: "pending", saveError: null }); this.saveTimer = this.timers.set(() => void this.flush(), AUTOSAVE_MS); }

  async flush(): Promise<number | null> {
    this.timers.clear(this.saveTimer);
    while (this.saving) await this.saving;
    if (this.view.save === "conflict") return null;
    if ((this.view.save !== "pending" && this.view.save !== "error") || !this.timeline) return this.view.rev;
    const t = this.timeline;
    this.set({ save: "saving" });
    return (this.saving = (async () => {
      try {
        const s = await this.api.save(this.makeId, this.view.rev, t);
        const changedSince = this.timeline !== t;
        this.set({ rev: s.make.rev, sources: s.sources, problems: s.problems, save: changedSince ? "pending" : "saved" });
        if (changedSince) this.schedule();
        return s.make.rev;
      } catch (e) { this.set({ save: e instanceof ClipHttpError && e.status === 409 ? "conflict" : "error", saveError: msg(e) }); return null; }
      finally { this.saving = null; }
    })());
  }

  async render(): Promise<void> {
    if (this.startingRender || isRenderActive(this.view.job)) return;
    this.startingRender = true;
    try {
      this.set({ renderError: null });
      const rev = await this.flush();
      if (rev === null) return this.set({ renderError: this.view.save === "conflict" ? "Reload the clip before you render." : "Save the clip before you render." });
      try { const r = await this.api.startRender(this.makeId, rev); this.set({ job: r.job, output: r.output ?? this.view.output }); this.poll(); }
      catch (e) { this.set({ renderError: msg(e) }); }
    } finally { this.startingRender = false; }
  }
  async cancel(): Promise<void> {
    try { const r = await this.api.cancelRender(this.makeId); this.set({ job: r.job, output: r.output ?? this.view.output }); }
    catch (e) { if (!(e instanceof ClipHttpError && e.status === 409)) this.set({ renderError: msg(e) }); }
  }

  private poll(failures = 0) { this.timers.clear(this.pollTimer); if (!this.stopped) this.pollTimer = this.timers.set(() => this.readRenderStatus(failures), POLL_MS); }
  async checkRenderStatus(): Promise<void> { if (this.view.renderStatus === "unknown") { this.set({ renderStatus: "checking" }); await this.readRenderStatus(POLL_RETRIES); } }
  private async readRenderStatus(failures: number) {
    try {
      const r = await this.api.renderState(this.makeId);
      if (this.stopped) return;
      this.set({ job: r.job, output: r.output ?? this.view.output, renderStatus: null });
      if (isRenderActive(r.job)) this.poll();
    } catch {
      if (this.stopped) return;
      if (failures < POLL_RETRIES) this.poll(failures + 1); else this.set({ renderStatus: "unknown" });
    }
  }

  async previewRecipe(itemId: string): Promise<void> {
    const preview = ++this.recipePreview;
    this.set({ recipe: { itemId, plan: null, busy: true, error: null } });
    const rev = await this.flush();
    if (preview !== this.recipePreview) return;
    if (rev === null) return this.set({ recipe: { itemId, plan: null, busy: false, error: "Save the clip first." } });
    try { const plan = await this.api.applyRecipe(this.makeId, { itemId, rev, dryRun: true }); if (preview === this.recipePreview) this.set({ recipe: { itemId, plan, busy: false, error: null } }); }
    catch (e) { if (preview === this.recipePreview) this.set({ recipe: { itemId, plan: null, busy: false, error: msg(e) } }); }
  }

  async applyRecipe(): Promise<void> {
    const itemId = this.view.recipe.itemId;
    if (!itemId) return;
    this.set({ recipe: { ...this.view.recipe, busy: true, error: null } });
    let rev = await this.flush();
    for (let n = 1; n < 3 && rev !== null && this.view.save === "pending"; n++) rev = await this.flush();
    if (rev === null || this.view.save !== "saved") return this.set({ recipe: { ...this.view.recipe, busy: false, error: "Save the clip first." } });
    const sent = this.view.history.present;
    try {
      const r = await this.api.applyRecipe(this.makeId, { itemId, rev, dryRun: false });
      if (!r.dryRun && this.view.history.present !== sent) {
        this.timers.clear(this.saveTimer);
        return this.set({ recipe: emptyRecipe, save: "conflict", saveError: "The recipe was applied while you were editing. Reload the clip to see it; your latest edit is not saved." });
      }
      this.set({ rev: r.rev, history: r.dryRun ? this.view.history : push(this.view.history, r.timeline), recipe: emptyRecipe, notice: r.dryRun ? "Nothing in that recipe changes this clip." : null });
    } catch (e) {
      const conflict = e instanceof ClipHttpError && e.status === 409;
      this.set({ recipe: { ...this.view.recipe, busy: false, error: msg(e) }, ...(conflict ? { save: "conflict" as const, saveError: msg(e) } : {}) });
    }
  }
  closeRecipe() { this.recipePreview++; this.set({ recipe: emptyRecipe }); }
}
