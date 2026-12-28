/**
 * The project side of the Motion Studio screen: its projects, their versions, and what a person changes by hand. Each
 * change is a new version; a stored one is never rewritten.
 */
import { deleteUploads, getStore, MotionRunError, motionMovedOn, saveUpload, uploadTitle, type MotionChangeOrigin, type MotionDraft, type MotionMeasured, type MotionProject, type MotionSource, type MotionStore, type MotionVersion, type MotionVersionInfo } from "@stash/data";
import { MOTION_MODEL_REGISTRY, mediaUrl, type MotionAnswer, type MotionMode, type MotionFinding, type MotionRole, type MotionStudioEdit, type MotionStudioMediaSwap, type MotionStudioSpec, type StoreScope } from "@stash/schema";
import { signedMediaEnd } from "@/lib/auth/signed-media";
import type { MotionCheck } from "./follow";
import { auditsOf, endStaleRuns, liveLoopOf } from "./loop";
import { scoreOf, type MotionScore } from "./score";
import { fontUrls } from "./fonts";
import { interactionWarnings } from "./calls";
import { checkEdit, draftOf, mediaUrls, readSpec, takenFromVideo } from "./specs";
import { checkLook } from "./sources";
import { openMotionStore } from "./state";

export type { MotionScore };
/** What another model found when it compared a version with the video. `n` is the number of a finding, from 1. `answers` is what the maker did with them, once it has worked on them. */
export interface MotionAuditView { model: string; verdict: "pass" | "fix"; summary: string; findings: (MotionFinding & { n: number })[]; answers: MotionAnswer[] | null; /** Only the parts selected for the run were checked. */ selected?: boolean }
export interface MotionVersionView { revision: number; maker: string; score: MotionScore; canUndo: boolean; warnings: string[]; /** The share of the piece, by area and time, that is footage cut from the video: 0 to 1. The server works it out. */ originalFootage: number; /** How the check by a second model ended for this very version. Null: none was asked for, or it is still at work. */ check: MotionCheck | null; audit: MotionAuditView | null }
/** `id` names it for Stop, `input` is what the run was started with, `startedAt` the time in milliseconds. */
export interface MotionLiveRun { id: string; input: { baseRevision: number; lineup: { model: string; role: MotionRole }[]; instruction: string; selection: string[] | null; /** How often the maker may work on what the auditor finds. */ fixRounds: number }; startedAt: number }
export interface MotionLookView { id: string; name: string; url: string }
/** `name` is what the video was called where it came from: text to show, written by others. `poster` is a still of it. Older projects have neither. */
export interface MotionPreviewView { url: string; name?: string; poster: string | null; durationMs: number }
export interface MotionProjectSummary { id: string; title: string; revision: number; request: string; mode: MotionMode; /** Null when what was stored about the video can't be read. */ source: MotionPreviewView | null }
export interface MotionProjectView extends MotionProjectSummary {
  source: MotionPreviewView & { width: number; height: number; fps: number };
  shots: MotionMeasured["shots"]; /** What the measuring could not read in the video. */ unmeasured: MotionMeasured["unmeasured"]; versions: MotionVersionView[];
  /** Pictures that show how it should look. */
  looks: MotionLookView[];
  /** The run that is at work on it now. */
  run: MotionLiveRun | null;
  /** Who worked in the person's newest run on it, also when that is over. */
  last: Pick<MotionLiveRun["input"], "lineup" | "fixRounds"> | null;
}

const refuse = (message: string): never => { throw new MotionRunError("refused", message); };
const missing = (message: string): never => { throw new MotionRunError("missing", message); };
const projectOf = (store: MotionStore, id: string): MotionProject => store.project(id) ?? missing("motion project not found");
const versionOf = (store: MotionStore, id: string, revision: number): MotionVersion => store.version(id, revision) ?? missing(`This project has no revision ${revision}.`);
/** The revision whose spec a version holds: its own, or the one an undo went back to. */
const standsFor = (v: MotionVersionInfo): number => (v.origin.kind === "undo" ? v.origin.to : v.revision);
const labelOf = (model: string): string => MOTION_MODEL_REGISTRY.find((m) => m.id === model)?.label ?? model;
function view(v: MotionVersionInfo, scope: StoreScope, audits: ReturnType<typeof auditsOf>): MotionVersionView {
  const { origin } = v, { check, audit, answers } = audits(v.revision), said = audit?.audit, maker = origin.kind === "run" ? labelOf(origin.model) : v.createdBy === scope.userId ? "You" : "Another person";
  return {
    revision: v.revision, maker, score: scoreOf(scope, v.projectId, v.revision), canUndo: standsFor(v) > 1, warnings: v.warnings, originalFootage: v.originalFootage,
    check, audit: said ? { model: labelOf(audit.model), verdict: said.verdict, summary: said.summary, findings: said.findings.map((f, i) => ({ n: i + 1, ...f })), answers, ...(audit.selection && { selected: true }) } : null,
  };
}

/** The same for the whole of it, whichever seat is at work: what the person asked for, and when. */
const lineupOf = (maker: string, auditor: string | null): MotionLiveRun["input"]["lineup"] => [{ model: maker, role: "maker" }, ...(auditor ? [{ model: auditor, role: "auditor" as const }] : [])];
function runOf(scope: StoreScope, id: string): MotionLiveRun | null {
  const live = liveLoopOf(scope, id);
  if (!live) return null;
  const { baseRevision, maker, auditor, instruction, selection, fixRounds = 1 } = live.input;
  return { id: live.id, input: { baseRevision, lineup: lineupOf(maker, auditor), instruction, selection, fixRounds }, startedAt: live.startedAt };
}
/** Null as long as the person has started none. */
function lastOf(store: MotionStore, id: string): MotionProjectView["last"] {
  const maker = store.lastRun(id);
  return maker ? { lineup: lineupOf(maker.model, maker.auditor), fixRounds: store.fixRounds(maker.loopId) } : null;
}

const sourceView = ({ file, poster, ...facts }: MotionSource, scope: StoreScope): MotionProjectView["source"] =>
  ({ ...facts, url: mediaUrl({ root: "store", path: file }, scope), poster: poster ? mediaUrl({ root: "store", path: poster }, scope) : null });
export const listProjects = (scope: StoreScope): MotionProjectSummary[] => openMotionStore(scope).projects().map(({ source, ...p }) => {
  if (!source) return { ...p, source };
  const { url, name, poster, durationMs } = sourceView(source, scope);
  return { ...p, source: { url, ...(name && { name }), poster, durationMs } };
});
export function openProject(scope: StoreScope, id: string): MotionProjectView {
  const store = openMotionStore(scope), p = projectOf(store, id), { shots, unmeasured } = store.measured(id) ?? { shots: [], unmeasured: [] }, audits = auditsOf(store, id);
  return { id: p.id, title: p.title, revision: p.revision, request: p.request, mode: p.mode, source: sourceView(p.source, scope), shots, unmeasured, versions: store.versions(id).map((v) => view(v, scope, audits)), looks: looksOf(store, scope, id), run: runOf(scope, id), last: lastOf(store, id) };
}
const looksOf = (store: MotionStore, scope: StoreScope, id: string): MotionLookView[] => store.looks(id).map((l) => ({ id: l.id, name: l.name, url: mediaUrl({ root: "store", path: l.file }, scope) }));
/** A picture for the look. The next run gets it; one that is at work keeps what it was given. */
export async function addLook(scope: StoreScope, id: string, picture: { bytes: Uint8Array; name: string }): Promise<MotionLookView[]> {
  const store = openMotionStore(scope); projectOf(store, id); await checkLook(picture.bytes);
  const files = getStore(scope), { path } = saveUpload(picture.bytes, files);
  try { store.addLook(id, { file: path, name: picture.name }); } catch (e) { deleteUploads([path], files); throw e; }
  return looksOf(store, scope, id);
}
export function removeLook(scope: StoreScope, id: string, look: string): MotionLookView[] {
  const store = openMotionStore(scope); projectOf(store, id);
  const file = store.removeLook(id, look) ?? missing("This picture is not in the project.");
  deleteUploads([file], getStore(scope));
  return looksOf(store, scope, id);
}
/** `urls` stop working at `urlsExpireAt` (milliseconds). Reading the version again gives new ones. */
export function readVersion(scope: StoreScope, id: string, revision: number): { spec: MotionStudioSpec; urls: Record<string, string>; urlsExpireAt: number } {
  const store = openMotionStore(scope); projectOf(store, id);
  const spec = readSpec(versionOf(store, id, revision).specJson, revision);
  const ends = signedMediaEnd();
  return { spec, urls: { ...mediaUrls(spec, scope, ends), ...fontUrls(spec) }, urlsExpireAt: ends * 1000 };
}

/** The version a change was made on. The store checks it again as it writes; here it saves the work on one that is behind. */
function currentOf(store: MotionStore, id: string, base: number): MotionVersion {
  const { revision } = projectOf(store, id);
  if (revision !== base) throw new MotionRunError("stale", motionMovedOn(revision, base));
  return base > 0 ? versionOf(store, id, base) : refuse("This project has no version yet, so there is nothing to change.");
}
/** An older version as it was stored. One that can no longer be read is not brought back. */
function again(v: MotionVersion): MotionDraft {
  return { ...draftOf(readSpec(v.specJson, v.revision), v.warnings), specJson: v.specJson };
}
/** The same for a version that comes back. In an original piece, one from before it had its rules comes back only when it keeps them, and calls nothing reused. */
function back(store: MotionStore, id: string, revision: number): MotionDraft {
  const old = versionOf(store, id, revision), spec = projectOf(store, id).mode === "original" ? readSpec(old.specJson, old.revision) : null, taken = spec ? takenFromVideo(spec) : [];
  if (taken.length) return refuse(taken.join("\n"));
  return spec?.report?.reused.length ? draftOf({ ...spec, report: { ...spec.report, reused: [] } }, old.warnings) : again(old);
}
/** A person's change goes first. Runs that were at work on the older version are ended, with the reason in their report. */
function change(scope: StoreScope, store: MotionStore, id: string, base: number, origin: MotionChangeOrigin, draft: MotionDraft): MotionVersionView {
  const v = store.commitChange(id, base, origin, draft);
  endStaleRuns(scope, id);
  return view(v, scope, auditsOf(store, id));
}
const ALT_MAX = 500;
/** New media that comes without a description gets the title of the library item it is from, if there is one. */
function described(scope: StoreScope, edit: MotionStudioEdit): MotionStudioEdit {
  const name = <S extends MotionStudioMediaSwap>(swap: S): S => {
    const title = swap.alt === undefined && swap.media?.root === "store" ? uploadTitle(getStore(scope), swap.media.path) : null;
    return title ? { ...swap, alt: title.slice(0, ALT_MAX) } : swap;
  };
  if (edit.op === "media") return { ...edit, swap: name(edit.swap) };
  return edit.op === "rebrand" && edit.media ? { ...edit, media: Object.fromEntries(Object.entries(edit.media).map(([id, swap]) => [id, name(swap)])) } : edit;
}
export function editProject(scope: StoreScope, id: string, baseRevision: number, edit: MotionStudioEdit): MotionVersionView {
  const store = openMotionStore(scope), base = currentOf(store, id, baseRevision), done = checkEdit(readSpec(base.specJson, base.revision), described(scope, edit));
  if (!done.ok) return refuse(done.problems.join("\n"));
  const { mode, request } = projectOf(store, id), taken = mode === "original" ? takenFromVideo(done.spec) : [];
  if (taken.length) return refuse(taken.join("\n"));
  // What was asked for and is still missing is told with every version.
  const warnings = [...new Set([...interactionWarnings([request, ...store.instructions(id)], done.spec).notes, ...(done.draft.warnings ?? [])])];
  return change(scope, store, id, baseRevision, { kind: "edit", op: edit.op }, { ...done.draft, warnings });
}
/**
 * Takes back the last change that still stands, as a new version, so it goes one step further back each time and never
 * brings back what it took away. The new version holds the older one's spec, byte for byte, unless `back` has to change it. A restore is a change too.
 */
export function undoProject(scope: StoreScope, id: string, baseRevision: number): MotionVersionView {
  const store = openMotionStore(scope), now = currentOf(store, id, baseRevision), of = standsFor(now);
  if (of <= 1) return refuse("There is nothing left to undo.");
  const to = standsFor(versionOf(store, id, of - 1));
  return change(scope, store, id, baseRevision, { kind: "undo", of, to }, back(store, id, to));
}
/** Brings an older version back as a new one. Without `baseRevision` it goes on top of whatever is there. */
export function restoreProject(scope: StoreScope, id: string, revision: number, baseRevision?: number): MotionVersionView {
  const store = openMotionStore(scope), base = baseRevision ?? projectOf(store, id).revision;
  currentOf(store, id, base);
  return change(scope, store, id, base, { kind: "restore", from: revision }, back(store, id, revision));
}
