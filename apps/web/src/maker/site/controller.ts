"use client";
/**
 * Site action controller (S2a, audit B3): the one owner of site command state, shared by the canvas frame bar, the
 * panel and the workspace. It lives outside every component, one per QueryClient, so an action keeps running and
 * keeps its result when the panel closes or remounts.
 *
 * - One command reservation per make covers writes and exports (review W2): a second press while either runs gets
 *   null and sends nothing, so the bar and the panel pressed at once make one route call.
 * - A frame whose chat start is running (start.ts) takes no write, export or make start (review B5); the site
 *   state names the make's canvas and frame.
 * - The rev is read from the shared site query at call time (`expectRev`); an export sends the rev shown. A frame-bar
 *   change (S3b-2b) carries its own expectRev, the rev the person acted on, and is never rebased on the cache. A 409 says
 *   "The site changed. Refreshing its version…", refetches, then says whether that worked (review W4).
 * - Build actions (S3b-1 decision 13): "Build again" rebuilds the stored description, which holds every targeted
 *   change of a specSync version, so it asks only for a version without specSync. "Replace from canvas" builds from
 *   the frames and asks whenever targeted changes would go. A refusal with code needs_rebuild opens the named state;
 *   its one action rebuilds the stored description.
 * - Confirmation (review B4): a build that would replace changes only asks (it opens the shared confirmation, bound
 *   to the rev shown and to the action that asked, and never builds while one is open); `confirmBuild` builds only for
 *   that rev and action, and not in the first CONFIRM_ARM_MS, so two presses landing together never skip it. A rev
 *   change or 5 s closes it; a press on the other action closes it too. The build toast is shown once, here.
 * - Before a make exists, the start (create the make, link the frame) is keyed by canvas and frame.
 * - Entries live outside every component, so a running job survives an unmount; a make's idle entry is dropped when
 *   its site query leaves the cache, and a finished start is forgotten (review W3).
 */
import type { QueryClient } from "@tanstack/react-query";
import { notifyManager, useQueryClient } from "@tanstack/react-query";
import type { SiteExportResponse, SiteState, SiteWriteResponse } from "@stash/schema";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { showToast } from "@/library/Toast";
import { SiteApiError, siteApi } from "./client";
import { chatStartRunning } from "./start";
import type { SiteAction } from "./useSite";
import { siteKey, siteQuery } from "./useSite";
import { EDITS_UNKNOWN, editsSinceBuild, specHoldsEdits } from "./versions";

export type SitePending = SiteAction["kind"] | "export";
/** The two full builds a person can start: the stored description again, or a new one from the canvas frames. */
export type SiteBuildChoice = "again" | "replace";

export interface SiteCommandState {
  /** The write running for this make (its kind), else "export" while an export runs, else null. */
  pending: SitePending | null;
  busy: boolean;
  error: string | null;
  /** The action the error is about, so the frame can name the next step. */
  failed: SitePending | null;
  /** Edits a rebuild would replace, while the person is asked to confirm; 0 when no confirmation is open. */
  confirm: number;
  /** The rev the open confirmation is about (null when none is open). */
  confirmRev: number | null;
  /** The action that opened the confirmation (null when none is open). */
  confirmFor: SiteBuildChoice | null;
  /** The last write was refused with needs_rebuild: "This version cannot be edited in place" (S3b-1 decision 11). */
  needsRebuild: boolean;
  /** The newest export of this page session. */
  lastExport: SiteExportResponse | null;
}

export interface SiteStartState {
  pending: boolean;
  error: string | null;
}

const IDLE: SiteCommandState = { pending: null, busy: false, error: null, failed: null, confirm: 0, confirmRev: null, confirmFor: null, needsRebuild: false, lastExport: null };
const START_IDLE: SiteStartState = { pending: false, error: null };
const CONFIRM_MS = 5_000;
/** A confirm press this soon after the confirmation opened is the same gesture (two places pressed), not a yes. */
export const CONFIRM_ARM_MS = 400;
export const REFRESHING = "The site changed. Refreshing its version…";

interface Entry {
  write: SiteAction["kind"] | null;
  exporting: boolean;
  error: string | null;
  failed: SitePending | null;
  confirm: number;
  confirmRev: number | null;
  confirmFor: SiteBuildChoice | null;
  confirmAt: number;
  confirmTimer: ReturnType<typeof setTimeout> | null;
  lastExport: SiteExportResponse | null;
  /** Bumped by every new error, so a late refresh result never overwrites a newer error or a dismissal. */
  errorSeq: number;
  /** The refusal code of the current error (null for a plain one). */
  errorCode: string | null;
  view: SiteCommandState;
}

/**
 * How one write ended: done; not sent (another write for the make holds it); a stale rev (409) whose state refresh
 * settles with `refreshed`; or refused with the server's reason (in state as the error too).
 */
export type SiteRunOutcome =
  | { kind: "done"; res: SiteWriteResponse }
  | { kind: "reserved" }
  | { kind: "conflict"; refreshed: Promise<void> }
  | { kind: "refused"; message: string };

export interface SiteController {
  get(makeId: string): SiteCommandState;
  getStart(canvasId: string, frameId: string): SiteStartState;
  subscribe(listener: () => void): () => void;
  /** One write. Null when another write for this make is running or the write failed (the error is in state). */
  run(makeId: string, action: SiteAction): Promise<SiteWriteResponse | null>;
  /** The same write, saying how it ended (the frame-bar structure actions act on each case). */
  attempt(makeId: string, action: SiteAction): Promise<SiteRunOutcome>;
  /**
   * Build ("again" once built: the stored description; from frames when there is none) or Replace from canvas. When
   * the build would replace targeted changes it only asks: it opens the confirmation (or leaves it open) and returns
   * "confirm"; it never builds while one is open. `beforeRun` runs just before the request (the editor drops its
   * element selection there).
   */
  build(makeId: string, beforeRun?: () => void, choice?: SiteBuildChoice): Promise<SiteWriteResponse | "confirm" | null>;
  /** The yes of an open confirmation, for the rev and action the person was shown. Null when none is open for them. */
  confirmBuild(makeId: string, rev: number, beforeRun?: () => void, choice?: SiteBuildChoice): Promise<SiteWriteResponse | "confirm" | null>;
  /** The one action of the needs_rebuild state: rebuild the stored description. */
  rebuildStored(makeId: string, beforeRun?: () => void): Promise<SiteWriteResponse | null>;
  /** Export `rev` (the rev shown; the cached rev when absent). */
  exportSite(makeId: string, rev?: number): Promise<SiteExportResponse | null>;
  cancelConfirm(makeId: string): void;
  clearError(makeId: string): void;
  /** Create the frame's make and link it (`link` writes the doc). Two calls for one frame share one request. */
  start(input: { canvasId: string; frameId: string; title: string }, link: (makeId: string) => void): Promise<string | null>;
  clearStartError(canvasId: string, frameId: string): void;
}

const controllers = new WeakMap<QueryClient, SiteController>();

export function siteController(qc: QueryClient): SiteController {
  const known = controllers.get(qc);
  if (known) return known;
  const made = createController(qc);
  controllers.set(qc, made);
  return made;
}

function createController(qc: QueryClient): SiteController {
  const entries = new Map<string, Entry>();
  const starts = new Map<string, { state: SiteStartState; job: Promise<string | null> | null }>();
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());

  const entry = (makeId: string): Entry => {
    let e = entries.get(makeId);
    if (!e) {
      e = { write: null, exporting: false, error: null, failed: null, confirm: 0, confirmRev: null, confirmFor: null, confirmAt: 0, confirmTimer: null, lastExport: null, errorSeq: 0, errorCode: null, view: IDLE };
      entries.set(makeId, e);
    }
    return e;
  };
  const cached = (makeId: string) => qc.getQueryData<SiteState>(siteKey(makeId)) ?? null;
  /** The command reservation (W2) and the frame's chat start (B5). */
  const reserved = (makeId: string) => {
    const e = entries.get(makeId);
    if (e && (e.write || e.exporting)) return true;
    const s = cached(makeId);
    return !!s?.canvasId && !!s.frameId && chatStartRunning(s.canvasId, s.frameId);
  };
  /** Change an entry and publish a new snapshot object (useSyncExternalStore compares by identity). */
  const patch = (makeId: string, fn: (e: Entry) => void) => {
    const e = entry(makeId);
    fn(e);
    e.view = {
      pending: e.write ?? (e.exporting ? "export" : null),
      busy: e.write !== null || e.exporting,
      error: e.error,
      failed: e.error ? e.failed : null,
      confirm: e.confirm,
      confirmRev: e.confirm ? e.confirmRev : null,
      confirmFor: e.confirm ? e.confirmFor : null,
      needsRebuild: !!e.error && e.errorCode === "needs_rebuild",
      lastExport: e.lastExport,
    };
    emit();
  };
  const closeConfirm = (e: Entry) => {
    if (e.confirmTimer) clearTimeout(e.confirmTimer);
    e.confirmTimer = null;
    e.confirm = 0;
    e.confirmRev = null;
    e.confirmFor = null;
  };
  /** A 409: say so, refetch the state, then say whether the newest version is loaded (W4). */
  const refreshAfterConflict = async (makeId: string, failed: SitePending) => {
    let seq = 0;
    patch(makeId, (e) => ((e.failed = failed), (e.error = REFRESHING), (e.errorCode = null), (seq = ++e.errorSeq)));
    let next: string;
    try {
      const fresh = await qc.fetchQuery({ ...siteQuery(makeId), staleTime: 0, retry: false });
      next = `The site changed. The newest version (rev ${fresh.rev}) is loaded now; check it, then try again.`;
    } catch (caught) {
      next = `The site changed, and refreshing it failed: ${caught instanceof Error && caught.message ? caught.message : "no answer"}. Reload the page.`;
    }
    if (entries.get(makeId)?.errorSeq === seq) patch(makeId, (e) => (e.error = next));
  };
  // A rev change closes an open confirmation (it was about another rev); an idle entry leaves with its query.
  qc.getQueryCache().subscribe((ev) => {
    const k = ev.query.queryKey;
    if (k[0] !== "site" || typeof k[1] !== "string") return;
    const e = entries.get(k[1]);
    if (!e) return;
    if (ev.type === "removed") {
      if (e.write || e.exporting) return;
      closeConfirm(e);
      entries.delete(k[1]);
      emit();
      return;
    }
    const rev = (ev.query.state.data as SiteState | undefined)?.rev;
    if (e.confirm && rev !== undefined && rev !== e.confirmRev) patch(k[1], closeConfirm);
  });

  const write = async (makeId: string, action: SiteAction): Promise<SiteWriteResponse> => {
    const state = qc.getQueryData<SiteState>(siteKey(makeId));
    const rev = state?.rev ?? 0;
    if (action.kind === "build-canvas") return siteApi.build(makeId, { source: "canvas", expectRev: rev });
    if (action.kind === "rebuild") {
      if (!state?.spec) throw new SiteApiError(400, "There is no stored build to repeat. Build from frames instead.");
      return siteApi.build(makeId, { source: "spec", spec: state.spec, expectRev: rev });
    }
    if (action.kind === "edit") return siteApi.edit(makeId, { rev, edits: action.edits });
    if (action.kind === "change") return siteApi.change(makeId, { expectRev: action.expectRev, ops: action.ops });
    return siteApi.restore(makeId, { rev, restoreRev: action.restoreRev });
  };

  const attempt: SiteController["attempt"] = async (makeId, action) => {
    if (reserved(makeId)) return { kind: "reserved" };
    patch(makeId, (e) => ((e.write = action.kind), (e.error = null), (e.errorCode = null), e.errorSeq++));
    try {
      const res = await write(makeId, action);
      qc.setQueryData(siteKey(makeId), res.state);
      // Free the make now, but publish on the query's own notify tick: the caller's `await run(...)` continues
      // first, as it did with useMutation, so the editor can keep its selection on the rev its edit made.
      entry(makeId).write = null;
      notifyManager.schedule(() => patch(makeId, () => {}));
      return { kind: "done", res };
    } catch (caught) {
      const err = caught instanceof SiteApiError ? caught : new SiteApiError(500, "Something went wrong.");
      if (err.conflict) {
        entry(makeId).write = null;
        return { kind: "conflict", refreshed: refreshAfterConflict(makeId, action.kind) };
      }
      patch(makeId, (e) => ((e.write = null), (e.failed = action.kind), (e.error = err.message), (e.errorCode = err.code), e.errorSeq++));
      return { kind: "refused", message: err.message };
    }
  };
  const run: SiteController["run"] = async (makeId, action) => {
    const out = await attempt(makeId, action);
    return out.kind === "done" ? out.res : null;
  };

  /** What a build choice does on this state, and how many targeted changes it would replace (0: no question; EDITS_UNKNOWN asks). */
  const plan = (state: SiteState | null, choice: SiteBuildChoice): { kind: "build-canvas" | "rebuild"; replaces: number } => {
    const edits = state ? (editsSinceBuild(state) ?? EDITS_UNKNOWN) : 0;
    if (choice === "again" && state && state.rev > 0 && state.spec) return { kind: "rebuild", replaces: specHoldsEdits(state) ? 0 : edits };
    return { kind: "build-canvas", replaces: edits };
  };
  const doBuild = async (makeId: string, kind: "build-canvas" | "rebuild", beforeRun?: () => void) => {
    beforeRun?.();
    const res = await run(makeId, { kind });
    if (res) showToast({ message: `${res.version.note}. Version ${res.version.rev} is live in the preview.` });
    return res;
  };

  const ctl: SiteController = {
    get: (makeId) => entries.get(makeId)?.view ?? IDLE,
    getStart: (canvasId, frameId) => starts.get(`${canvasId}\u0000${frameId}`)?.state ?? START_IDLE,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    run,
    attempt,
    async build(makeId, beforeRun, choice = "again") {
      const state = cached(makeId);
      if (reserved(makeId)) return null;
      // A confirmation the other action opened is not this press's question: close it.
      const open = entries.get(makeId);
      if (open?.confirm && open.confirmFor !== choice) patch(makeId, closeConfirm);
      const { kind, replaces } = plan(state, choice);
      if (replaces > 0) {
        if (!entry(makeId).confirm)
          patch(makeId, (x) => {
            x.confirm = replaces;
            x.confirmRev = state!.rev;
            x.confirmFor = choice;
            x.confirmAt = Date.now();
            x.confirmTimer = setTimeout(() => patch(makeId, closeConfirm), CONFIRM_MS);
          });
        return "confirm";
      }
      return doBuild(makeId, kind, beforeRun);
    },
    async confirmBuild(makeId, rev, beforeRun, choice = "again") {
      const e = entries.get(makeId);
      const state = cached(makeId);
      if (!e?.confirm || e.confirmFor !== choice || e.confirmRev !== rev || state?.rev !== rev || reserved(makeId)) return null;
      if (Date.now() - e.confirmAt < CONFIRM_ARM_MS) return "confirm";
      patch(makeId, closeConfirm);
      return doBuild(makeId, plan(state, choice).kind, beforeRun);
    },
    async rebuildStored(makeId, beforeRun) {
      if (reserved(makeId)) return null;
      patch(makeId, closeConfirm);
      return doBuild(makeId, "rebuild", beforeRun);
    },
    async exportSite(makeId, rev) {
      if (reserved(makeId)) return null;
      const at = rev ?? cached(makeId)?.rev;
      patch(makeId, (e) => ((e.exporting = true), (e.error = null), e.errorSeq++));
      try {
        const res = await siteApi.export(makeId, at);
        patch(makeId, (e) => ((e.exporting = false), (e.lastExport = res)));
        void qc.invalidateQueries({ queryKey: siteKey(makeId) });
        return res;
      } catch (caught) {
        const err = caught instanceof SiteApiError ? caught : null;
        if (err?.conflict) {
          entry(makeId).exporting = false;
          void refreshAfterConflict(makeId, "export");
        } else patch(makeId, (e) => ((e.exporting = false), (e.failed = "export"), (e.error = err ? err.message : "The export failed."), (e.errorCode = err?.code ?? null), e.errorSeq++));
        return null;
      }
    },
    cancelConfirm: (makeId) => entries.get(makeId)?.confirm && patch(makeId, closeConfirm),
    clearError: (makeId) => void (entries.get(makeId)?.error && patch(makeId, (e) => ((e.error = null), e.errorSeq++))),
    start(input, link) {
      const key = `${input.canvasId}\u0000${input.frameId}`;
      const running = starts.get(key)?.job;
      if (running) return running;
      if (chatStartRunning(input.canvasId, input.frameId)) return Promise.resolve(null);
      const set = (state: SiteStartState, job: Promise<string | null> | null) => (starts.set(key, { state, job }), emit());
      const job = (async () => {
        try {
          const make = await siteApi.ensureMake(input);
          link(make.id);
          starts.delete(key);
          emit();
          return make.id;
        } catch (caught) {
          const err = caught instanceof SiteApiError ? caught : null;
          const error = err?.unavailable ? "Starting a site is not available in this build yet (the make service answers 501)." : (err?.message ?? "The site could not be started.");
          set({ pending: false, error }, null);
          return null;
        }
      })();
      set({ pending: true, error: null }, job);
      return job;
    },
    clearStartError(canvasId, frameId) {
      const key = `${canvasId}\u0000${frameId}`;
      const s = starts.get(key);
      if (s?.state.error) (starts.set(key, { state: START_IDLE, job: s.job }), emit());
    },
  };
  return ctl;
}

/** The controller's state for one make, with its actions bound to that make. */
export function useSiteCommands(makeId: string) {
  const ctl = siteController(useQueryClient());
  const read = useCallback(() => ctl.get(makeId), [ctl, makeId]);
  const state = useSyncExternalStore(ctl.subscribe, read, read);
  const actions = useMemo(
    () => ({
      run: (action: SiteAction) => ctl.run(makeId, action),
      build: (beforeRun?: () => void, choice?: SiteBuildChoice) => ctl.build(makeId, beforeRun, choice),
      confirmBuild: (rev: number, beforeRun?: () => void, choice?: SiteBuildChoice) => ctl.confirmBuild(makeId, rev, beforeRun, choice),
      /**
       * The press of a build button showing `rev` ("again": Build / Build again; "replace": Replace from canvas): the
       * yes when this action's confirmation is open, else the request.
       */
      press: (rev: number, beforeRun?: () => void, choice: SiteBuildChoice = "again") =>
        ctl.get(makeId).confirmFor === choice ? ctl.confirmBuild(makeId, rev, beforeRun, choice) : ctl.build(makeId, beforeRun, choice),
      rebuildStored: (beforeRun?: () => void) => ctl.rebuildStored(makeId, beforeRun),
      exportSite: (rev?: number) => ctl.exportSite(makeId, rev),
      cancelConfirm: () => ctl.cancelConfirm(makeId),
      clearError: () => ctl.clearError(makeId),
    }),
    [ctl, makeId],
  );
  return { ...state, ...actions };
}

/** The start state of one frame that has no make yet. */
export function useSiteStart(canvasId: string, frameId: string) {
  const ctl = siteController(useQueryClient());
  const read = useCallback(() => ctl.getStart(canvasId, frameId), [ctl, canvasId, frameId]);
  const state = useSyncExternalStore(ctl.subscribe, read, read);
  const start = useCallback((title: string, link: (makeId: string) => void) => ctl.start({ canvasId, frameId, title }, link), [ctl, canvasId, frameId]);
  const clearError = useCallback(() => ctl.clearStartError(canvasId, frameId), [ctl, canvasId, frameId]);
  return { ...state, start, clearError };
}
