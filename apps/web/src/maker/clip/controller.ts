/**
 * Clip panel state (Maker-E), kept out of React so its rules are testable:
 * - edits go into a panel-local undo history and save after AUTOSAVE_MS of quiet (PUT with the last known rev);
 * - a 409 stops autosave and shows a reload notice; local edits are never written over the newer clip;
 * - render and recipe flush the pending save first and use the rev it returned;
 * - an active render job is polled every POLL_MS until it ends, also when the panel opens on a running job.
 */
import { isRenderActive, type ApplyRecipeResponse, type ClipSource, type ClipStateResponse, type ClipTimeline, type RenderJob } from "@stash/schema";
import { ClipHttpError, type ClipApi } from "./client";
import { canRedo, canUndo, historyOf, push, redo, undo, type History } from "./history";
import type { Edit } from "./timeline-edit";

export const AUTOSAVE_MS = 600;
export const POLL_MS = 1000;
/** Failed render polls in a row before the panel stops asking. */
export const POLL_RETRIES = 30;
export const MERGE_MS = 800;

export type SaveState = "saved" | "pending" | "saving" | "conflict" | "error";

export interface ClipView {
  phase: "loading" | "ready" | "error";
  loadError: string | null;
  /** The make route is not built in this build (501) or the app is not reachable. */
  unavailable: boolean;
  make: ClipStateResponse["make"] | null;
  history: History<ClipTimeline | null>;
  rev: number;
  sources: Record<string, ClipSource>;
  problems: ClipStateResponse["problems"];
  save: SaveState;
  saveError: string | null;
  job: RenderJob | null;
  output: ClipStateResponse["output"];
  renderError: string | null;
  renderStatus: "unknown" | "checking" | null;
  /** Short message for an edit that could not be made (limits). */
  notice: string | null;
  recipe: { itemId: string | null; plan: ApplyRecipeResponse | null; busy: boolean; error: string | null };
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };

const message = (e: unknown) => (e instanceof ClipHttpError ? e.message : "Something went wrong. Try again.");

const initial = (): ClipView => ({
  phase: "loading",
  loadError: null,
  unavailable: false,
  make: null,
  history: historyOf<ClipTimeline | null>(null),
  rev: 0,
  sources: {},
  problems: [],
  save: "saved",
  saveError: null,
  job: null,
  output: null,
  renderError: null,
  renderStatus: null,
  notice: null,
  recipe: { itemId: null, plan: null, busy: false, error: null },
});

export class ClipController {
  private view: ClipView = initial();
  private subs = new Set<() => void>();
  private saveTimer: unknown = null;
  private pollTimer: unknown = null;
  private saving: Promise<number | null> | null = null;
  private stopped = false;
  private startingRender = false;
  private recipePreview = 0;
  private lastMerge: { key: string; at: number } | null = null;

  constructor(
    readonly makeId: string,
    private readonly api: ClipApi,
    private readonly timers: Timers = realTimers,
  ) {}

  // ---------- store ----------
  get = (): ClipView => this.view;
  subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  };
  private set(patch: Partial<ClipView>) {
    this.view = { ...this.view, ...patch };
    this.subs.forEach((s) => s());
  }
  /** Stop polling and the autosave timer (the panel closed). load() starts polling again when a job is running. */
  stop() {
    this.stopped = true;
    this.timers.clear(this.saveTimer);
    this.timers.clear(this.pollTimer);
  }

  get timeline(): ClipTimeline | null {
    return this.view.history.present;
  }
  /** False at the first timeline: undo never goes back to "no timeline". */
  get canUndo() {
    return canUndo(this.view.history) && this.view.history.past.at(-1) != null;
  }
  get canRedo() {
    return canRedo(this.view.history);
  }

  // ---------- load ----------
  async load(): Promise<void> {
    this.stopped = false;
    this.set({ phase: "loading", loadError: null });
    try {
      this.accept(await this.api.get(this.makeId), true);
    } catch (e) {
      this.set({ phase: "error", loadError: message(e), unavailable: e instanceof ClipHttpError && e.unavailable });
    }
  }

  /** Throw away local edits and load the newest clip (after a 409). */
  reload(): Promise<void> {
    this.timers.clear(this.saveTimer);
    this.set({ save: "saved", saveError: null, notice: null });
    return this.load();
  }

  private accept(s: ClipStateResponse, resetHistory: boolean) {
    this.set({
      phase: "ready",
      make: s.make,
      rev: s.make.rev,
      sources: s.sources,
      problems: s.problems,
      job: s.job,
      output: s.output,
      renderStatus: null,
      ...(resetHistory ? { history: historyOf<ClipTimeline | null>(s.timeline) } : {}),
    });
    if (isRenderActive(s.job)) this.poll();
  }

  // ---------- edits ----------
  /** Apply an edit to the current timeline (or start one when there is none). A refused edit only sets the notice. */
  edit(fn: (t: ClipTimeline | null) => Edit | ClipTimeline | null, opts: { merge?: string } = {}): boolean {
    if (this.view.save === "conflict") return false;
    const r = fn(this.timeline);
    if (!r) return false;
    if ("refused" in r) {
      this.set({ notice: r.refused });
      return false;
    }
    const next = "timeline" in r ? r.timeline : r;
    if (next === this.timeline) return false;
    // Repeated edits of one control (dragging a colour) within MERGE_MS are one undo step.
    const now = Date.now();
    const merge = !!opts.merge && this.lastMerge?.key === opts.merge && now - this.lastMerge.at < MERGE_MS && this.view.history.past.length > 0;
    this.lastMerge = opts.merge ? { key: opts.merge, at: now } : null;
    const h = this.view.history;
    this.set({ history: merge ? { ...h, present: next, future: [] } : push(h, next), notice: null });
    this.schedule();
    return true;
  }
  undo() {
    if (!this.canUndo || this.view.save === "conflict") return;
    this.set({ history: undo(this.view.history), notice: null });
    this.schedule();
  }
  redo() {
    if (!this.canRedo || this.view.save === "conflict") return;
    this.set({ history: redo(this.view.history), notice: null });
    this.schedule();
  }
  clearNotice() {
    this.set({ notice: null });
  }

  private schedule() {
    this.timers.clear(this.saveTimer);
    this.set({ save: "pending", saveError: null });
    this.saveTimer = this.timers.set(() => void this.flush(), AUTOSAVE_MS);
  }

  /** Save now when there are unsaved edits. Resolves to the rev after the save, or null when it failed. */
  async flush(): Promise<number | null> {
    this.timers.clear(this.saveTimer);
    while (this.saving) await this.saving;
    if (this.view.save === "conflict") return null;
    if (this.view.save !== "pending" && this.view.save !== "error") return this.view.rev;
    const t = this.timeline;
    if (!t) return this.view.rev;
    this.set({ save: "saving" });
    this.saving = (async () => {
      try {
        const s = await this.api.save(this.makeId, this.view.rev, t);
        const changedSince = this.timeline !== t;
        this.set({ rev: s.make.rev, sources: s.sources, problems: s.problems, save: changedSince ? "pending" : "saved" });
        if (changedSince) this.schedule();
        return s.make.rev;
      } catch (e) {
        const conflict = e instanceof ClipHttpError && e.status === 409;
        this.set({ save: conflict ? "conflict" : "error", saveError: message(e) });
        return null;
      } finally {
        this.saving = null;
      }
    })();
    return this.saving;
  }

  // ---------- render ----------
  async render(): Promise<void> {
    // A second click while the first is still saving or starting would only get the server's 429 (audit wave 3).
    if (this.startingRender || isRenderActive(this.view.job)) return;
    this.startingRender = true;
    try {
      this.set({ renderError: null });
      const rev = await this.flush();
      if (rev === null) {
        this.set({ renderError: this.view.save === "conflict" ? "Reload the clip before you render." : "Save the clip before you render." });
        return;
      }
      try {
        const r = await this.api.startRender(this.makeId, rev);
        this.set({ job: r.job, output: r.output ?? this.view.output });
        this.poll();
      } catch (e) {
        this.set({ renderError: message(e) });
      }
    } finally {
      this.startingRender = false;
    }
  }

  async cancel(): Promise<void> {
    try {
      const r = await this.api.cancelRender(this.makeId);
      this.set({ job: r.job, output: r.output ?? this.view.output });
    } catch (e) {
      // 409: it ended on its own meanwhile; the next poll shows how.
      if (!(e instanceof ClipHttpError && e.status === 409)) this.set({ renderError: message(e) });
    }
  }

  private poll(failures = 0) {
    this.timers.clear(this.pollTimer);
    if (this.stopped) return;
    this.pollTimer = this.timers.set(() => this.readRenderStatus(failures), POLL_MS);
  }

  async checkRenderStatus(): Promise<void> {
    if (this.view.renderStatus !== "unknown") return;
    this.set({ renderStatus: "checking" });
    await this.readRenderStatus(POLL_RETRIES);
  }

  private async readRenderStatus(failures: number) {
    try {
      const r = await this.api.renderState(this.makeId);
      if (this.stopped) return;
      this.set({ job: r.job, output: r.output ?? this.view.output, renderStatus: null });
      if (isRenderActive(r.job)) this.poll();
    } catch {
      if (this.stopped) return;
      if (failures < POLL_RETRIES) this.poll(failures + 1);
      else this.set({ renderStatus: "unknown" });
    }
  }

  // ---------- recipes ----------
  /** Dry run: what this recipe or tactic would change. Writes nothing. */
  async previewRecipe(itemId: string): Promise<void> {
    const preview = ++this.recipePreview;
    this.set({ recipe: { itemId, plan: null, busy: true, error: null } });
    const rev = await this.flush();
    if (preview !== this.recipePreview) return;
    if (rev === null) return this.set({ recipe: { itemId, plan: null, busy: false, error: "Save the clip first." } });
    try {
      const plan = await this.api.applyRecipe(this.makeId, { itemId, rev, dryRun: true });
      if (preview === this.recipePreview) this.set({ recipe: { itemId, plan, busy: false, error: null } });
    } catch (e) {
      if (preview === this.recipePreview) this.set({ recipe: { itemId, plan: null, busy: false, error: message(e) } });
    }
  }

  /** Apply the previewed recipe. The result goes into the undo history, so Undo takes it back (and saves that). */
  async applyRecipe(): Promise<void> {
    const itemId = this.view.recipe.itemId;
    if (!itemId) return;
    this.set({ recipe: { ...this.view.recipe, busy: true, error: null } });
    let rev = await this.flush();
    // An edit made while that save ran is not on the server yet, and the recipe applies to the stored clip: save it
    // too first, or the recipe result would replace it unseen (audit wave 3). At most three saves in all, then refuse
    // while edits keep coming. Edits during the POST are checked below.
    for (let n = 1; n < 3 && rev !== null && this.view.save === "pending"; n++) rev = await this.flush();
    if (rev === null || this.view.save !== "saved") return this.set({ recipe: { ...this.view.recipe, busy: false, error: "Save the clip first." } });
    const sent = this.view.history.present;
    try {
      const r = await this.api.applyRecipe(this.makeId, { itemId, rev, dryRun: false });
      if (!r.dryRun && this.view.history.present !== sent) {
        // The user edited while the recipe ran: the server's clip does not hold that edit. Keep the local one and make
        // the choice visible instead of overwriting it (audit #93).
        this.timers.clear(this.saveTimer);
        this.set({
          recipe: { itemId: null, plan: null, busy: false, error: null },
          save: "conflict",
          saveError: "The recipe was applied while you were editing. Reload the clip to see it; your latest edit is not saved.",
        });
        return;
      }
      this.set({
        rev: r.rev,
        history: r.dryRun ? this.view.history : push(this.view.history, r.timeline),
        recipe: { itemId: null, plan: null, busy: false, error: null },
        notice: r.dryRun ? "Nothing in that recipe changes this clip." : null,
      });
    } catch (e) {
      const conflict = e instanceof ClipHttpError && e.status === 409;
      this.set({ recipe: { ...this.view.recipe, busy: false, error: message(e) }, ...(conflict ? { save: "conflict" as const, saveError: message(e) } : {}) });
    }
  }
  closeRecipe() {
    this.recipePreview++;
    this.set({ recipe: { itemId: null, plan: null, busy: false, error: null } });
  }
}
