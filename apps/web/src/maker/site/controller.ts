"use client";
import { notifyManager, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { SiteExportResponse, SiteState, SiteWriteResponse } from "@stash/schema";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { showToast } from "@/library/Toast";
import { SiteApiError, siteApi } from "./client";
import { chatStartRunning } from "./start";
import { siteKey, siteQuery, type SiteAction } from "./useSite";
import { EDITS_UNKNOWN, editsSinceBuild, specHoldsEdits } from "./versions";

export type SitePending = SiteAction["kind"] | "export";
type BuildChoice = "again" | "replace";
type CmdState = { pending: SitePending | null; busy: boolean; error: string | null; failed: SitePending | null; confirm: number; confirmRev: number | null; confirmFor: BuildChoice | null; needsRebuild: boolean; lastExport: SiteExportResponse | null };
type StartState = { pending: boolean; error: string | null };
type RunOutcome = { kind: "done"; res: SiteWriteResponse } | { kind: "reserved" } | { kind: "conflict"; refreshed: Promise<void> } | { kind: "refused"; message: string };
type Entry = { write: SiteAction["kind"] | null; exporting: boolean; error: string | null; failed: SitePending | null; confirm: number; confirmRev: number | null; confirmFor: BuildChoice | null; confirmAt: number; confirmTimer: ReturnType<typeof setTimeout> | null; lastExport: SiteExportResponse | null; errorSeq: number; errorCode: string | null; view: CmdState };

const IDLE: CmdState = { pending: null, busy: false, error: null, failed: null, confirm: 0, confirmRev: null, confirmFor: null, needsRebuild: false, lastExport: null };
const START_IDLE: StartState = { pending: false, error: null };
const CONFIRM_MS = 5_000, CONFIRM_ARM_MS = 400;
export const REFRESHING = "The site changed. Refreshing its version…";

const controllers = new WeakMap<QueryClient, ReturnType<typeof createController>>();
export const siteController = (qc: QueryClient) => controllers.get(qc) ?? (controllers.set(qc, createController(qc)), controllers.get(qc)!);

function createController(qc: QueryClient) {
  const entries = new Map<string, Entry>(), starts = new Map<string, { state: StartState; job: Promise<string | null> | null }>(), listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l()), startKey = (canvasId: string, frameId: string) => `${canvasId}\u0000${frameId}`;
  const entry = (makeId: string) => entries.get(makeId) ?? (entries.set(makeId, { write: null, exporting: false, error: null, failed: null, confirm: 0, confirmRev: null, confirmFor: null, confirmAt: 0, confirmTimer: null, lastExport: null, errorSeq: 0, errorCode: null, view: IDLE }), entries.get(makeId)!);
  const cached = (makeId: string) => qc.getQueryData<SiteState>(siteKey(makeId)) ?? null;
  const reserved = (makeId: string) => { const e = entries.get(makeId); if (e && (e.write || e.exporting)) return true; const s = cached(makeId); return !!s?.canvasId && !!s.frameId && chatStartRunning(s.canvasId, s.frameId); };
  const patch = (makeId: string, fn: (e: Entry) => void) => {
    const e = entry(makeId); fn(e);
    e.view = { pending: e.write ?? (e.exporting ? "export" : null), busy: e.write !== null || e.exporting, error: e.error, failed: e.error ? e.failed : null, confirm: e.confirm, confirmRev: e.confirm ? e.confirmRev : null, confirmFor: e.confirm ? e.confirmFor : null, needsRebuild: !!e.error && e.errorCode === "needs_rebuild", lastExport: e.lastExport };
    emit();
  };
  const closeConfirm = (e: Entry) => { if (e.confirmTimer) clearTimeout(e.confirmTimer); e.confirmTimer = null; e.confirm = 0; e.confirmRev = null; e.confirmFor = null; };
  const refreshAfterConflict = async (makeId: string, failed: SitePending) => {
    let seq = 0, next: string;
    patch(makeId, (e) => ((e.failed = failed), (e.error = REFRESHING), (e.errorCode = null), (seq = ++e.errorSeq)));
    try { next = `The site changed. The newest version (rev ${(await qc.fetchQuery({ ...siteQuery(makeId), staleTime: 0, retry: false })).rev}) is loaded now; check it, then try again.`; }
    catch (caught) { next = `The site changed, and refreshing it failed: ${caught instanceof Error && caught.message ? caught.message : "no answer"}. Reload the page.`; }
    if (entries.get(makeId)?.errorSeq === seq) patch(makeId, (e) => (e.error = next));
  };
  qc.getQueryCache().subscribe((ev) => {
    const k = ev.query.queryKey, e = k[0] === "site" && typeof k[1] === "string" ? entries.get(k[1]) : undefined;
    if (!e) return;
    const id = k[1] as string;
    if (ev.type === "removed") { if (!e.write && !e.exporting) (closeConfirm(e), entries.delete(id), emit()); return; }
    const rev = (ev.query.state.data as SiteState | undefined)?.rev;
    if (e.confirm && rev !== undefined && rev !== e.confirmRev) patch(id, closeConfirm);
  });
  const write = async (makeId: string, action: SiteAction): Promise<SiteWriteResponse> => {
    const state = cached(makeId), rev = state?.rev ?? 0;
    if (action.kind === "build-canvas") return siteApi.build(makeId, { source: "canvas", expectRev: rev });
    if (action.kind === "rebuild") { if (!state?.spec) throw new SiteApiError(400, "There is no stored build to repeat. Build from frames instead."); return siteApi.build(makeId, { source: "spec", spec: state.spec, expectRev: rev }); }
    if (action.kind === "edit") return siteApi.edit(makeId, { rev, edits: action.edits });
    if (action.kind === "change") return siteApi.change(makeId, { expectRev: action.expectRev, ops: action.ops });
    return siteApi.restore(makeId, { rev, restoreRev: action.restoreRev });
  };
  const attempt = async (makeId: string, action: SiteAction): Promise<RunOutcome> => {
    if (reserved(makeId)) return { kind: "reserved" };
    patch(makeId, (e) => ((e.write = action.kind), (e.error = null), (e.errorCode = null), e.errorSeq++));
    try {
      const res = await write(makeId, action);
      qc.setQueryData(siteKey(makeId), res.state); entry(makeId).write = null; notifyManager.schedule(() => patch(makeId, () => {}));
      return { kind: "done", res };
    } catch (caught) {
      const err = caught instanceof SiteApiError ? caught : new SiteApiError(500, "Something went wrong.");
      if (err.conflict) { entry(makeId).write = null; return { kind: "conflict", refreshed: refreshAfterConflict(makeId, action.kind) }; }
      patch(makeId, (e) => ((e.write = null), (e.failed = action.kind), (e.error = err.message), (e.errorCode = err.code), e.errorSeq++));
      return { kind: "refused", message: err.message };
    }
  };
  const run = async (makeId: string, action: SiteAction): Promise<SiteWriteResponse | null> => { const out = await attempt(makeId, action); return out.kind === "done" ? out.res : null; };
  const plan = (state: SiteState | null, choice: BuildChoice): { kind: "build-canvas" | "rebuild"; replaces: number } => {
    const edits = state ? (editsSinceBuild(state) ?? EDITS_UNKNOWN) : 0;
    return choice === "again" && state && state.rev > 0 && state.spec ? { kind: "rebuild", replaces: specHoldsEdits(state) ? 0 : edits } : { kind: "build-canvas", replaces: edits };
  };
  const doBuild = async (makeId: string, kind: "build-canvas" | "rebuild", beforeRun?: () => void) => {
    beforeRun?.();
    const res = await run(makeId, { kind });
    if (res) showToast({ message: `${res.version.note}. Version ${res.version.rev} is live in the preview.` });
    return res;
  };
  return {
    get: (makeId: string) => entries.get(makeId)?.view ?? IDLE,
    getStart: (canvasId: string, frameId: string) => starts.get(startKey(canvasId, frameId))?.state ?? START_IDLE,
    subscribe: (listener: () => void) => (listeners.add(listener), () => void listeners.delete(listener)),
    run, attempt,
    async build(makeId: string, beforeRun?: () => void, choice: BuildChoice = "again"): Promise<SiteWriteResponse | "confirm" | null> {
      if (reserved(makeId)) return null;
      const state = cached(makeId), open = entries.get(makeId);
      if (open?.confirm && open.confirmFor !== choice) patch(makeId, closeConfirm);
      const { kind, replaces } = plan(state, choice);
      if (replaces > 0) { if (!entry(makeId).confirm) patch(makeId, (x) => { x.confirm = replaces; x.confirmRev = state!.rev; x.confirmFor = choice; x.confirmAt = Date.now(); x.confirmTimer = setTimeout(() => patch(makeId, closeConfirm), CONFIRM_MS); }); return "confirm"; }
      return doBuild(makeId, kind, beforeRun);
    },
    async confirmBuild(makeId: string, rev: number, beforeRun?: () => void, choice: BuildChoice = "again"): Promise<SiteWriteResponse | "confirm" | null> {
      const e = entries.get(makeId), state = cached(makeId);
      if (!e?.confirm || e.confirmFor !== choice || e.confirmRev !== rev || state?.rev !== rev || reserved(makeId)) return null;
      if (Date.now() - e.confirmAt < CONFIRM_ARM_MS) return "confirm";
      patch(makeId, closeConfirm); return doBuild(makeId, plan(state, choice).kind, beforeRun);
    },
    async rebuildStored(makeId: string, beforeRun?: () => void): Promise<SiteWriteResponse | null> { if (reserved(makeId)) return null; patch(makeId, closeConfirm); return doBuild(makeId, "rebuild", beforeRun); },
    async exportSite(makeId: string, rev?: number): Promise<SiteExportResponse | null> {
      if (reserved(makeId)) return null;
      const at = rev ?? cached(makeId)?.rev;
      patch(makeId, (e) => ((e.exporting = true), (e.error = null), e.errorSeq++));
      try { const res = await siteApi.export(makeId, at); patch(makeId, (e) => ((e.exporting = false), (e.lastExport = res))); void qc.invalidateQueries({ queryKey: siteKey(makeId) }); return res; }
      catch (caught) {
        const err = caught instanceof SiteApiError ? caught : null;
        if (err?.conflict) { entry(makeId).exporting = false; void refreshAfterConflict(makeId, "export"); }
        else patch(makeId, (e) => ((e.exporting = false), (e.failed = "export"), (e.error = err ? err.message : "The export failed."), (e.errorCode = err?.code ?? null), e.errorSeq++));
        return null;
      }
    },
    cancelConfirm: (makeId: string) => entries.get(makeId)?.confirm && patch(makeId, closeConfirm),
    clearError: (makeId: string) => void (entries.get(makeId)?.error && patch(makeId, (e) => ((e.error = null), e.errorSeq++))),
    start(input: { canvasId: string; frameId: string; title: string }, link: (makeId: string) => void): Promise<string | null> {
      const key = startKey(input.canvasId, input.frameId), running = starts.get(key)?.job;
      if (running) return running;
      if (chatStartRunning(input.canvasId, input.frameId)) return Promise.resolve(null);
      const set = (state: StartState, job: Promise<string | null> | null) => (starts.set(key, { state, job }), emit());
      const job = siteApi.ensureMake(input).then(
        (make) => (link(make.id), starts.delete(key), emit(), make.id),
        (caught) => { const err = caught instanceof SiteApiError ? caught : null; set({ pending: false, error: err?.unavailable ? "Starting a site is not available in this build yet (the make service answers 501)." : (err?.message ?? "The site could not be started.") }, null); return null; },
      );
      set({ pending: true, error: null }, job); return job;
    },
    clearStartError(canvasId: string, frameId: string) { const key = startKey(canvasId, frameId), s = starts.get(key); if (s?.state.error) (starts.set(key, { state: START_IDLE, job: s.job }), emit()); },
  };
}

export function useSiteCommands(makeId: string) {
  const ctl = siteController(useQueryClient());
  const read = useCallback(() => ctl.get(makeId), [ctl, makeId]);
  const state = useSyncExternalStore(ctl.subscribe, read, read);
  const actions = useMemo(() => ({
    run: (action: SiteAction) => ctl.run(makeId, action),
    build: (beforeRun?: () => void, choice?: BuildChoice) => ctl.build(makeId, beforeRun, choice),
    confirmBuild: (rev: number, beforeRun?: () => void, choice?: BuildChoice) => ctl.confirmBuild(makeId, rev, beforeRun, choice),
    press: (rev: number, beforeRun?: () => void, choice: BuildChoice = "again") => ctl.get(makeId).confirmFor === choice ? ctl.confirmBuild(makeId, rev, beforeRun, choice) : ctl.build(makeId, beforeRun, choice),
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
  return {
    ...useSyncExternalStore(ctl.subscribe, read, read),
    start: useCallback((title: string, link: (makeId: string) => void) => ctl.start({ canvasId, frameId, title }, link), [ctl, canvasId, frameId]),
    clearError: useCallback(() => ctl.clearStartError(canvasId, frameId), [ctl, canvasId, frameId]),
  };
}
