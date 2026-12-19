"use client";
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
export type SiteBuildChoice = "again" | "replace";

export interface SiteCommandState {
  pending: SitePending | null; busy: boolean; error: string | null; failed: SitePending | null;
  confirm: number; confirmRev: number | null; confirmFor: SiteBuildChoice | null;
  needsRebuild: boolean; lastExport: SiteExportResponse | null;
}

export interface SiteStartState { pending: boolean; error: string | null; }

const IDLE: SiteCommandState = { pending: null, busy: false, error: null, failed: null, confirm: 0, confirmRev: null, confirmFor: null, needsRebuild: false, lastExport: null };
const START_IDLE: SiteStartState = { pending: false, error: null };
const CONFIRM_MS = 5_000;
export const CONFIRM_ARM_MS = 400;
export const REFRESHING = "The site changed. Refreshing its version…";

interface Entry {
  write: SiteAction["kind"] | null; exporting: boolean; error: string | null; failed: SitePending | null;
  confirm: number; confirmRev: number | null; confirmFor: SiteBuildChoice | null; confirmAt: number;
  confirmTimer: ReturnType<typeof setTimeout> | null; lastExport: SiteExportResponse | null;
  errorSeq: number; errorCode: string | null; view: SiteCommandState;
}

export type SiteRunOutcome =
  | { kind: "done"; res: SiteWriteResponse }
  | { kind: "reserved" }
  | { kind: "conflict"; refreshed: Promise<void> }
  | { kind: "refused"; message: string };

export interface SiteController {
  get(makeId: string): SiteCommandState;
  getStart(canvasId: string, frameId: string): SiteStartState;
  subscribe(listener: () => void): () => void;
  run(makeId: string, action: SiteAction): Promise<SiteWriteResponse | null>;
  attempt(makeId: string, action: SiteAction): Promise<SiteRunOutcome>;
  build(makeId: string, beforeRun?: () => void, choice?: SiteBuildChoice): Promise<SiteWriteResponse | "confirm" | null>;
  confirmBuild(makeId: string, rev: number, beforeRun?: () => void, choice?: SiteBuildChoice): Promise<SiteWriteResponse | "confirm" | null>;
  rebuildStored(makeId: string, beforeRun?: () => void): Promise<SiteWriteResponse | null>;
  exportSite(makeId: string, rev?: number): Promise<SiteExportResponse | null>;
  cancelConfirm(makeId: string): void;
  clearError(makeId: string): void;
  start(input: { canvasId: string; frameId: string; title: string }, link: (makeId: string) => void): Promise<string | null>;
  clearStartError(canvasId: string, frameId: string): void;
}

const controllers = new WeakMap<QueryClient, SiteController>();
export function siteController(qc: QueryClient): SiteController {
  let ctl = controllers.get(qc);
  if (!ctl) controllers.set(qc, (ctl = createController(qc)));
  return ctl;
}

function createController(qc: QueryClient): SiteController {
  const entries = new Map<string, Entry>();
  const starts = new Map<string, { state: SiteStartState; job: Promise<string | null> | null }>();
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());
  const entry = (makeId: string): Entry => {
    let e = entries.get(makeId);
    if (!e) entries.set(makeId, (e = { write: null, exporting: false, error: null, failed: null, confirm: 0, confirmRev: null, confirmFor: null, confirmAt: 0, confirmTimer: null, lastExport: null, errorSeq: 0, errorCode: null, view: IDLE }));
    return e;
  };
  const cached = (makeId: string) => qc.getQueryData<SiteState>(siteKey(makeId)) ?? null;
  const reserved = (makeId: string) => {
    const e = entries.get(makeId);
    if (e && (e.write || e.exporting)) return true;
    const s = cached(makeId);
    return !!s?.canvasId && !!s.frameId && chatStartRunning(s.canvasId, s.frameId);
  };
  const patch = (makeId: string, fn: (e: Entry) => void) => {
    const e = entry(makeId);
    fn(e);
    e.view = {
      pending: e.write ?? (e.exporting ? "export" : null), busy: e.write !== null || e.exporting,
      error: e.error, failed: e.error ? e.failed : null, confirm: e.confirm,
      confirmRev: e.confirm ? e.confirmRev : null, confirmFor: e.confirm ? e.confirmFor : null,
      needsRebuild: !!e.error && e.errorCode === "needs_rebuild", lastExport: e.lastExport,
    };
    emit();
  };
  const closeConfirm = (e: Entry) => {
    if (e.confirmTimer) clearTimeout(e.confirmTimer);
    e.confirmTimer = null; e.confirm = 0; e.confirmRev = null; e.confirmFor = null;
  };
  const refreshAfterConflict = async (makeId: string, failed: SitePending) => {
    let seq = 0, next: string;
    patch(makeId, (e) => ((e.failed = failed), (e.error = REFRESHING), (e.errorCode = null), (seq = ++e.errorSeq)));
    try {
      const fresh = await qc.fetchQuery({ ...siteQuery(makeId), staleTime: 0, retry: false });
      next = `The site changed. The newest version (rev ${fresh.rev}) is loaded now; check it, then try again.`;
    } catch (caught) {
      next = `The site changed, and refreshing it failed: ${caught instanceof Error && caught.message ? caught.message : "no answer"}. Reload the page.`;
    }
    if (entries.get(makeId)?.errorSeq === seq) patch(makeId, (e) => (e.error = next));
  };

  qc.getQueryCache().subscribe((ev) => {
    const k = ev.query.queryKey;
    if (k[0] !== "site" || typeof k[1] !== "string") return;
    const e = entries.get(k[1]);
    if (!e) return;
    if (ev.type === "removed") {
      if (e.write || e.exporting) return;
      closeConfirm(e); entries.delete(k[1]); emit(); return;
    }
    const rev = (ev.query.state.data as SiteState | undefined)?.rev;
    if (e.confirm && rev !== undefined && rev !== e.confirmRev) patch(k[1], closeConfirm);
  });

  const write = async (makeId: string, action: SiteAction): Promise<SiteWriteResponse> => {
    const state = cached(makeId), rev = state?.rev ?? 0;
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
      entry(makeId).write = null;
      notifyManager.schedule(() => patch(makeId, () => {}));
      return { kind: "done", res };
    } catch (caught) {
      const err = caught instanceof SiteApiError ? caught : new SiteApiError(500, "Something went wrong.");
      if (err.conflict) { entry(makeId).write = null; return { kind: "conflict", refreshed: refreshAfterConflict(makeId, action.kind) }; }
      patch(makeId, (e) => ((e.write = null), (e.failed = action.kind), (e.error = err.message), (e.errorCode = err.code), e.errorSeq++));
      return { kind: "refused", message: err.message };
    }
  };
  const run: SiteController["run"] = async (makeId, action) => {
    const out = await attempt(makeId, action);
    return out.kind === "done" ? out.res : null;
  };
  const plan = (state: SiteState | null, choice: SiteBuildChoice): { kind: "build-canvas" | "rebuild"; replaces: number } => {
    const edits = state ? (editsSinceBuild(state) ?? EDITS_UNKNOWN) : 0;
    return choice === "again" && state && state.rev > 0 && state.spec
      ? { kind: "rebuild", replaces: specHoldsEdits(state) ? 0 : edits }
      : { kind: "build-canvas", replaces: edits };
  };
  const doBuild = async (makeId: string, kind: "build-canvas" | "rebuild", beforeRun?: () => void) => {
    beforeRun?.();
    const res = await run(makeId, { kind });
    if (res) showToast({ message: `${res.version.note}. Version ${res.version.rev} is live in the preview.` });
    return res;
  };

  return {
    get: (makeId) => entries.get(makeId)?.view ?? IDLE,
    getStart: (canvasId, frameId) => starts.get(`${canvasId}\u0000${frameId}`)?.state ?? START_IDLE,
    subscribe: (listener) => (listeners.add(listener), () => void listeners.delete(listener)),
    run, attempt,
    async build(makeId, beforeRun, choice = "again") {
      if (reserved(makeId)) return null;
      const state = cached(makeId), open = entries.get(makeId);
      if (open?.confirm && open.confirmFor !== choice) patch(makeId, closeConfirm);
      const { kind, replaces } = plan(state, choice);
      if (replaces > 0) {
        if (!entry(makeId).confirm)
          patch(makeId, (x) => {
            x.confirm = replaces; x.confirmRev = state!.rev; x.confirmFor = choice; x.confirmAt = Date.now();
            x.confirmTimer = setTimeout(() => patch(makeId, closeConfirm), CONFIRM_MS);
          });
        return "confirm";
      }
      return doBuild(makeId, kind, beforeRun);
    },
    async confirmBuild(makeId, rev, beforeRun, choice = "again") {
      const e = entries.get(makeId), state = cached(makeId);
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
        if (err?.conflict) { entry(makeId).exporting = false; void refreshAfterConflict(makeId, "export"); }
        else patch(makeId, (e) => ((e.exporting = false), (e.failed = "export"), (e.error = err ? err.message : "The export failed."), (e.errorCode = err?.code ?? null), e.errorSeq++));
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
          link(make.id); starts.delete(key); emit();
          return make.id;
        } catch (caught) {
          const err = caught instanceof SiteApiError ? caught : null;
          set({ pending: false, error: err?.unavailable ? "Starting a site is not available in this build yet (the make service answers 501)." : (err?.message ?? "The site could not be started.") }, null);
          return null;
        }
      })();
      set({ pending: true, error: null }, job);
      return job;
    },
    clearStartError(canvasId, frameId) {
      const key = `${canvasId}\u0000${frameId}`, s = starts.get(key);
      if (s?.state.error) (starts.set(key, { state: START_IDLE, job: s.job }), emit());
    },
  };
}

export function useSiteCommands(makeId: string) {
  const ctl = siteController(useQueryClient());
  const read = useCallback(() => ctl.get(makeId), [ctl, makeId]);
  const state = useSyncExternalStore(ctl.subscribe, read, read);
  const actions = useMemo(() => ({
    run: (action: SiteAction) => ctl.run(makeId, action),
    build: (beforeRun?: () => void, choice?: SiteBuildChoice) => ctl.build(makeId, beforeRun, choice),
    confirmBuild: (rev: number, beforeRun?: () => void, choice?: SiteBuildChoice) => ctl.confirmBuild(makeId, rev, beforeRun, choice),
    press: (rev: number, beforeRun?: () => void, choice: SiteBuildChoice = "again") =>
      ctl.get(makeId).confirmFor === choice ? ctl.confirmBuild(makeId, rev, beforeRun, choice) : ctl.build(makeId, beforeRun, choice),
    rebuildStored: (beforeRun?: () => void) => ctl.rebuildStored(makeId, beforeRun),
    exportSite: (rev?: number) => ctl.exportSite(makeId, rev),
    cancelConfirm: () => ctl.cancelConfirm(makeId),
    clearError: () => ctl.clearError(makeId),
  }), [ctl, makeId]);
  return { ...state, ...actions };
}

export function useSiteStart(canvasId: string, frameId: string) {
  const ctl = siteController(useQueryClient());
  const read = useCallback(() => ctl.getStart(canvasId, frameId), [ctl, canvasId, frameId]);
  const state = useSyncExternalStore(ctl.subscribe, read, read);
  const start = useCallback((title: string, link: (makeId: string) => void) => ctl.start({ canvasId, frameId, title }, link), [ctl, canvasId, frameId]);
  const clearError = useCallback(() => ctl.clearStartError(canvasId, frameId), [ctl, canvasId, frameId]);
  return { ...state, start, clearError };
}
