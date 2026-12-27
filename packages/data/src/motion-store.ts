import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  MOTION_STUDIO_LIMITS, MOTION_TOOL_INPUTS, MotionProjectIdSchema, MotionRunIdSchema, MotionRunRequestSchema, MotionRunStatusSchema,
  MotionRoleSchema, StoredMotionModelSchema, StoredMotionToolSchema, motionModelEntry, motionRoleAllowed, motionToolsFor, type MotionAnswer, type MotionAudit, type MotionFinding, type MotionModel, type MotionRole, type MotionRunRequest, type MotionRunStatus, type MotionToolName, type MotionMode,
} from "@stash/schema";
import { randomAuthToken } from "./auth";
import type { Store } from "./store";
import { registeredUpload, uploadExists } from "./uploads";
import { nowIso, sha256, uid } from "./util";

type Row = Record<string, unknown>;
export const MOTION_BRIEF_PAGE_MAX = 24_000;
const TITLE_MAX = 200, REQUEST_MAX = 8000, BRIEF_PAGES_MAX = 100;
/** What people read as the name of a video. It came with the file or its page, so it is text to show and nothing else. */
export const MOTION_SOURCE_NAME_MAX = 120;
const LOOK_FILE = /^uploads\/u_[0-9a-f]{32}\.(?:png|jpg|webp|gif|avif)$/;
/** `file` and `poster`, a still of it, are registered uploads of the workspace, so the upload rules keep them while the project names them (uploads.ts). Projects made before `name` and `poster` have neither. */
export const MotionSourceSchema = z.strictObject({
  file: z.string().regex(/^uploads\/u_[0-9a-f]{32}\.(?:mp4|mov|webm)$/), width: z.number().int().positive(), height: z.number().int().positive(), durationMs: z.number().int().positive().max(120_000), fps: z.number().positive().max(240),
  name: z.string().min(1).max(MOTION_SOURCE_NAME_MAX).optional(), poster: z.string().regex(LOOK_FILE).optional(),
});
export type MotionSource = z.infer<typeof MotionSourceSchema>;
const BriefSchema = z.array(z.string().min(1).max(MOTION_BRIEF_PAGE_MAX)).max(BRIEF_PAGES_MAX);
export interface MotionProject { id: string; title: string; request: string; /** Set when the project is made, and never changed. */ mode: MotionMode; source: MotionSource; brief: string[]; revision: number; createdAt: string; updatedAt: string }
/** A still picture that shows how the piece should look. It says nothing about motion. */
export interface MotionLook { id: string; file: string; name: string }
export const MOTION_LOOKS_MAX = 4;
const Ms = z.number().min(0);
/** What a project's screen shows of its measurement: the shots, and what could not be read. */
export const MotionMeasuredSchema = z.strictObject({
  shots: z.array(z.strictObject({ startMs: Ms, endMs: Ms, label: z.string() })),
  unmeasured: z.array(z.strictObject({ what: z.string(), reason: z.string(), startMs: Ms.optional(), endMs: Ms.optional() })),
});
export type MotionMeasured = z.infer<typeof MotionMeasuredSchema>;
/** How a version came to be: a model's run, or a person. `of` and `from` are the revisions that were undone or brought back. */
export type MotionOrigin =
  | { kind: "run"; runId: string; model: string; role: MotionRole; tool: string; selection: string[] | null }
  | MotionChangeOrigin;
export type MotionChangeOrigin = { kind: "edit"; op: string } | /** Takes back revision `of`. `to` is the older revision whose spec it holds again, never itself an undo. */ { kind: "undo"; of: number; to: number } | { kind: "restore"; from: number };
export interface MotionVersionInfo { projectId: string; revision: number; parentRevision: number; bytes: number; origin: MotionOrigin; /** What the check said about it when it was stored. */ warnings: string[]; /** The share of the piece, by area and time, that is footage cut from the video: 0 to 1. */ originalFootage: number; createdBy: string; createdAt: string }
export interface MotionVersion extends MotionVersionInfo {
  specJson: string;
  /** The workspace's uploads the spec shows. The upload cleaners keep them while the version exists (uploads.ts). */
  uploads: string[];
}
/** Only what a maker stored is measured against the video, and nothing that carries another brand. */
export const motionScorable = (v: Pick<MotionVersion, "origin" | "specJson">): boolean => v.origin.kind === "run" && v.origin.role === "maker" && (JSON.parse(v.specJson) as { rebranded?: unknown }).rebranded !== true;
/** A checked spec, ready to be stored. `uploads` names every stored file in it, with the slot that shows it. */
export interface MotionDraft { specJson: string; warnings?: readonly string[]; uploads?: readonly { path: string; label: string }[]; /** Every way to a new version has to work this out: it is never what a model says. */ originalFootage: number }
export interface MotionRunLimits { deadlineMs: number; calls: number; views: number; writes: number }
export const MOTION_RUN_LIMITS = { calls: 80, views: 20, writes: 8 } as const;
/** `model` and `tools` are kept as they were: a run stays readable after its model or a tool is retired. */
export interface MotionRun {
  id: string; projectId: string; /** The revision it was started from. */ startRevision: number; /** The revision it works from now: its own last one, once it stored any. */ baseRevision: number;
  role: MotionRole; model: string; selection: string[] | null; instruction: string; tools: string[];
  status: MotionRunStatus; createdAt: number; deadlineAt: number; endedAt: number | null; calls: number; views: number; writes: number; audit: MotionAudit | null;
  /** What the server knows the run was given: the brief pages it must have read, those it got, and the times of every frame sheet it got. */
  pagesNeeded: number[]; pagesRead: number[]; framesSeen: number[][];
  /** The first run of the loop it belongs to: a maker, its auditor, the maker again. A run on its own is a loop of one. */
  loopId: string; /** Chosen beside the maker, on a maker's run only. */ auditor: string | null;
  given: MotionGiven | null; /** What a maker said to each finding it was given. */ answers: MotionAnswer[] | null;
}
/** What a run gets from the runs before it: an audit, for the maker to work on (`answers` null), or for the next auditor to check again. */
export interface MotionGiven { auditRunId: string; findings: MotionFinding[]; answers: MotionAnswer[] | null }
/** The place of a run in its loop. */
export interface MotionSeat { loopId?: string; auditor?: MotionModel | null; given?: MotionGiven | null; /** How often the maker may work on findings, told with the first run of a loop. */ fixRounds?: number }
/** The brief pages a run must have been given before anything it hands in is stored. Numbers are those of the revision it starts from. */
export type MotionPagesNeeded = (project: MotionProject, run: MotionRun, base: MotionBase | null) => number[];
/** What a brief takes from the version a run starts from. */
export type MotionBase = Pick<MotionVersion, "specJson" | "warnings"> & { /** How it measured against the video, as `saveScore` got it. */ score: string | null };
/** What a run has put in the store, however it ended. */
export const motionRunStored = (run: MotionRun): { revision: number | null; audit: boolean; answers: boolean } => ({ revision: run.baseRevision > run.startRevision ? run.baseRevision : null, audit: run.audit !== null, answers: run.answers !== null });

export type MotionEnd = Exclude<MotionRunStatus, "running">;
/** For the person whose change came too late. */
export const motionMovedOn = (current: number, expected: number): string => `The project is now at revision ${current}, and this change was made on revision ${expected}. Nothing was changed. Load the current version and try again.`;
const AUDITED = "this run already handed in its report, and it is stored; a run keeps only its first one", ANSWERED = "this run already answered its findings, and its answers are stored";
const SAME_MODEL = "the auditor must be another model than the maker: a model does not check its own work";
export type MotionRefusal = "unknown" | "stopped" | "expired" | "stale" | "tool" | "budget" | "role" | "missing" | "invalid" | "unread" | "repeated" | "media" | "unreadable" | "refused" | "too_large";
const STATUS: Record<MotionRefusal, number> = { unknown: 401, stopped: 409, expired: 409, stale: 409, tool: 403, budget: 429, role: 400, missing: 404, invalid: 400, unread: 409, repeated: 409, media: 422, unreadable: 422, refused: 422, too_large: 413 };
export class MotionRunError extends Error {
  readonly status: number;
  constructor(readonly reason: MotionRefusal, message: string) { super(message); this.name = "MotionRunError"; this.status = STATUS[reason]; }
}

/** Null when it can't be read. */
function sourceOf(r: Row): MotionSource | null {
  try { return MotionSourceSchema.parse(JSON.parse(String(r.source_json))); } catch { return null; }
}
const unreadable = (): never => { throw new MotionRunError("unreadable", "This project can’t be read: what was stored about its video is damaged, or in a format this version doesn’t know."); };
const modeOf = (v: unknown): MotionMode => (v === "original" ? "original" : "recreate");
const MODE = "(SELECT mode FROM motion_project_modes m WHERE m.workspace_id = motion_projects.workspace_id AND m.project_id = motion_projects.id) AS mode";
const toProject = (r: Row): MotionProject => ({
  id: String(r.id), title: String(r.title), request: String(r.request), mode: modeOf(r.mode), source: sourceOf(r) ?? unreadable(), brief: BriefSchema.parse(JSON.parse(String(r.brief_json))),
  revision: Number(r.current_revision), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
});
const Numbers = z.array(z.number()), json = (v: unknown): unknown => JSON.parse(String(v));
const VERSION_INFO = "project_id, revision, parent_revision, bytes, origin_json, warnings_json, original_footage, created_by, created_at", Strings = z.array(z.string());
const toVersionInfo = (r: Row): MotionVersionInfo => ({
  projectId: String(r.project_id), revision: Number(r.revision), parentRevision: Number(r.parent_revision), bytes: Number(r.bytes), origin: json(r.origin_json) as MotionOrigin,
  warnings: Strings.parse(json(r.warnings_json)), originalFootage: Number(r.original_footage), createdBy: String(r.created_by), createdAt: String(r.created_at),
});
const toRun = (r: Row): MotionRun => ({
  id: String(r.id), projectId: String(r.project_id), startRevision: Number(r.start_revision), baseRevision: Number(r.base_revision), role: MotionRoleSchema.parse(r.role), model: StoredMotionModelSchema.parse(r.model),
  selection: r.selection_json == null ? null : z.array(z.string()).parse(json(r.selection_json)), instruction: String(r.instruction),
  tools: z.array(StoredMotionToolSchema).parse(json(r.tools)), status: MotionRunStatusSchema.parse(r.status),
  createdAt: Number(r.created_at), deadlineAt: Number(r.deadline_at), endedAt: r.ended_at == null ? null : Number(r.ended_at), calls: Number(r.calls), views: Number(r.views), writes: Number(r.writes),
  // An auditor whose run did not end well did not do the check it reports, for one because it never opened the pictures it was given. Its verdict counts nowhere.
  audit: r.audit_json == null || !["running", "done"].includes(String(r.status)) ? null : (json(r.audit_json) as MotionAudit),
  loopId: String(r.loop_id), auditor: r.auditor == null ? null : String(r.auditor), given: r.given_json == null ? null : (json(r.given_json) as MotionGiven), answers: r.answers_json == null ? null : (json(r.answers_json) as MotionAnswer[]),
  pagesNeeded: Numbers.parse(json(r.pages_needed)), pagesRead: Numbers.parse(json(r.pages_read)), framesSeen: z.array(Numbers).parse(json(r.frames_seen)),
});
const OWN = "workspace_id = :workspace", OWN_RUN = "motion_runs WHERE workspace_id = :workspace AND user_id = :actor AND id = ?";
const WRITES: ReadonlySet<MotionToolName> = new Set(["motion_submit_spec", "motion_patch_spec"]);
const ranges = (pages: number[]): string => {
  const out: string[] = [];
  for (let i = 0; i < pages.length; i++) { const from = pages[i]!; while (pages[i + 1] === pages[i]! + 1) i++; out.push(from === pages[i] ? `${from}` : `${from} to ${pages[i]}`); }
  return `page${pages.length === 1 ? "" : "s"} ${out.join(", ")}`;
};
/**
 * What the run was never given and must read before its work is stored; null when nothing is missing. A run that has
 * stored a revision works from its own spec: no other run can move the project without ending it, so nothing is unread.
 */
function unread(run: MotionRun, mode: MotionMode): string | null {
  if (run.baseRevision > run.startRevision) return null;
  const got = new Set(run.pagesRead), pages = run.pagesNeeded.filter((p) => !got.has(p));
  const left = [...(pages.length ? [`brief ${ranges(pages)} (motion_get_brief)`] : []), ...(run.framesSeen.length ? [] : [mode === "original" ? "any frame (motion_view_frames)" : "any frame of the video (motion_view_frames)"])];
  return left.length ? `Not stored: this run has not read ${left.join(" or ")}. Do that first, check your work against it, then send it again. This did not use up a submission.` : null;
}

export class MotionStore {
  /** `clock` is read inside the write transaction, so time spent waiting for the database counts. */
  constructor(readonly store: Store, private readonly clock: () => number = Date.now) { store.ensureMotionTables(); }

  /** `measurement` is kept whole, as the JSON it came as: the score needs all of it. */
  createProject(p: { title: string; request: string; mode?: MotionMode; source: MotionSource; brief: string[]; measured?: { measurement: string; summary: MotionMeasured }; looks?: readonly Omit<MotionLook, "id">[] }): MotionProject {
    const id = uid("mp"), now = nowIso(), source = MotionSourceSchema.parse(p.source), brief = BriefSchema.parse(p.brief), summary = p.measured && MotionMeasuredSchema.parse(p.measured.summary), request = p.request.trim().slice(0, REQUEST_MAX);
    return this.store.transaction(() => {
      if (!registeredUpload(this.store, source.file)) throw new MotionRunError("missing", "the video is not one of this workspace's uploads");
      if (source.poster && !registeredUpload(this.store, source.poster)) throw new MotionRunError("missing", "the still of the video is not one of this workspace's uploads");
      this.store.prepare("INSERT INTO motion_projects (workspace_id, id, created_by, title, request, source_json, brief_json, current_revision, created_at, updated_at) VALUES (:workspace, ?, :actor, ?, ?, ?, ?, 0, ?, ?)")
        .run(id, p.title.trim().slice(0, TITLE_MAX) || "Motion", request, JSON.stringify(source), JSON.stringify(brief), now, now);
      if (p.mode === "original") {
        if (!request) throw new MotionRunError("invalid", "say what to make: an original project needs a request");
        this.store.prepare("INSERT INTO motion_project_modes (workspace_id, project_id, mode) VALUES (:workspace, ?, 'original')").run(id);
      }
      if (p.measured) this.store.prepare("INSERT INTO motion_measurements (workspace_id, project_id, measurement_json, summary_json, created_at) VALUES (:workspace, ?, ?, ?, ?)").run(id, p.measured.measurement, JSON.stringify(summary), now);
      for (const look of p.looks ?? []) this.addLook(id, look);
      return this.project(id)!;
    });
  }
  looks(projectId: string): MotionLook[] {
    return this.store.prepare(`SELECT id, file, name FROM motion_looks WHERE ${OWN} AND project_id = ? ORDER BY rowid`).all(projectId).map((r) => ({ id: String(r.id), file: String(r.file), name: String(r.name) }));
  }
  addLook(projectId: string, look: Omit<MotionLook, "id">): MotionLook {
    return this.store.transaction(() => {
      if (!this.project(projectId)) throw new MotionRunError("missing", "motion project not found");
      if (!LOOK_FILE.test(look.file) || !registeredUpload(this.store, look.file)) throw new MotionRunError("missing", "the picture is not one of this workspace's uploads");
      if (this.looks(projectId).length >= MOTION_LOOKS_MAX) throw new MotionRunError("refused", `A project holds ${MOTION_LOOKS_MAX} pictures for its look. Take one away first.`);
      const made = { id: uid("ml"), file: look.file, name: look.name.trim().slice(0, TITLE_MAX) || "Picture" };
      this.store.prepare("INSERT INTO motion_looks (workspace_id, project_id, id, file, name, created_at) VALUES (:workspace, ?, ?, ?, ?, ?)").run(projectId, made.id, made.file, made.name, nowIso());
      return made;
    });
  }
  /** The file is given back, for the caller to delete. Null: there is no such picture. */
  removeLook(projectId: string, id: string): string | null {
    return this.store.transaction(() => {
      const look = this.looks(projectId).find((l) => l.id === id);
      if (look) this.store.prepare(`DELETE FROM motion_looks WHERE ${OWN} AND project_id = ? AND id = ?`).run(projectId, id);
      return look?.file ?? null;
    });
  }
  project(id: string): MotionProject | null {
    if (!MotionProjectIdSchema.safeParse(id).success) return null;
    const r = this.store.prepare(`SELECT *, ${MODE} FROM motion_projects WHERE ${OWN} AND id = ?`).get(id);
    return r ? toProject(r) : null;
  }
  mode(projectId: string): MotionMode {
    return modeOf(this.store.prepare(`SELECT mode FROM motion_project_modes WHERE ${OWN} AND project_id = ?`).get(projectId)?.mode);
  }
  /** Null for a project made without a measurement. */
  measured(projectId: string): MotionMeasured | null {
    const r = this.store.prepare(`SELECT summary_json FROM motion_measurements WHERE ${OWN} AND project_id = ?`).get(projectId);
    return r ? MotionMeasuredSchema.parse(json(r.summary_json)) : null;
  }
  /** The whole measurement, as the JSON the measuring gave. */
  measurement(projectId: string): string | null {
    const r = this.store.prepare(`SELECT measurement_json FROM motion_measurements WHERE ${OWN} AND project_id = ?`).get(projectId);
    return r ? String(r.measurement_json) : null;
  }
  version(projectId: string, revision: number): MotionVersion | null {
    const r = this.store.prepare(`SELECT * FROM motion_versions WHERE ${OWN} AND project_id = ? AND revision = ?`).get(projectId, revision);
    return r ? { ...toVersionInfo(r), specJson: String(r.spec_json), uploads: Strings.parse(json(r.uploads_json)) } : null;
  }
  /** A version as a run starts from it. */
  base(projectId: string, revision: number): MotionBase | null {
    const v = revision > 0 ? this.version(projectId, revision) : null;
    return v && { ...v, score: this.score(projectId, revision) };
  }
  /** How a version measured against the video, as JSON, or null when nobody measured it. An Original project has none, whatever is in the table. A version that was undone to or restored has the score of the version it is byte for byte the same as. */
  score(projectId: string, revision: number): string | null {
    if (this.mode(projectId) === "original") return null;
    const own = this.store.prepare(`SELECT score_json FROM motion_scores WHERE ${OWN} AND project_id = ? AND revision = ?`).get(projectId, revision);
    if (own) return String(own.score_json);
    const same = this.store.prepare(`SELECT s.score_json FROM motion_versions me
      JOIN motion_versions v ON v.workspace_id = me.workspace_id AND v.project_id = me.project_id AND v.bytes = me.bytes AND v.spec_json = me.spec_json
      JOIN motion_scores s ON s.workspace_id = v.workspace_id AND s.project_id = v.project_id AND s.revision = v.revision
      WHERE me.workspace_id = :workspace AND me.project_id = ? AND me.revision = ? AND json_extract(me.origin_json, '$.kind') IN ('undo', 'restore') ORDER BY v.revision DESC LIMIT 1`).get(projectId, revision);
    return same ? String(same.score_json) : null;
  }
  /** Keeps the score of a version a maker stored, once. A person's change and a piece with another brand are meant to differ from the video, so they never get one: false. */
  saveScore(projectId: string, revision: number, scoreJson: string): boolean {
    return this.store.transaction(() => {
      const v = this.version(projectId, revision);
      if (!v || !motionScorable(v) || this.mode(projectId) === "original") return false;
      return this.store.prepare("INSERT OR IGNORE INTO motion_scores (workspace_id, project_id, revision, score_json, created_at) VALUES (:workspace, ?, ?, ?, ?)").run(projectId, revision, scoreJson, nowIso()).changes === 1;
    });
  }
  /** The workspace's projects, the last changed first. One whose source can't be read has none, and doesn't hide the others. */
  projects(): (Pick<MotionProject, "id" | "title" | "request" | "mode" | "revision"> & { source: MotionSource | null })[] {
    return this.store.prepare(`SELECT id, title, request, source_json, current_revision, ${MODE} FROM motion_projects WHERE ${OWN} ORDER BY updated_at DESC, id`).all()
      .map((r) => ({ id: String(r.id), title: String(r.title), request: String(r.request), mode: modeOf(r.mode), source: sourceOf(r), revision: Number(r.current_revision) }));
  }
  /** Every version of a project, oldest first, without the specs. */
  versions(projectId: string): MotionVersionInfo[] {
    return this.store.prepare(`SELECT ${VERSION_INFO} FROM motion_versions WHERE ${OWN} AND project_id = ? ORDER BY revision`).all(projectId).map(toVersionInfo);
  }

  /** The credential is returned once and kept only as a hash. */
  startRun(input: MotionRunRequest, limits: MotionRunLimits, pagesNeeded: MotionPagesNeeded, seat: MotionSeat = {}): { run: MotionRun; token: string } {
    if (!motionRoleAllowed(input.model, input.role)) throw new MotionRunError("role", `${motionModelEntry(input.model).label} cannot be an auditor`);
    const parsed = MotionRunRequestSchema.safeParse(input);
    if (!parsed.success) throw new MotionRunError("invalid", parsed.error.issues[0]?.message ?? "invalid run request");
    const req = parsed.data, id = uid("mr"), token = randomAuthToken(), auditor = seat.auditor ?? null, tools = motionToolsFor(req.role, req.selection, !!seat.given);
    if (auditor && (!motionRoleAllowed(auditor, "auditor") || auditor === req.model || req.role !== "maker")) throw new MotionRunError("role", auditor === req.model ? SAME_MODEL : `${motionModelEntry(auditor).label} cannot be an auditor`);
    return this.store.transaction(() => {
      const now = this.clock(), deadline = now + Math.min(limits.deadlineMs, motionModelEntry(req.model).maxMs), project = this.project(req.projectId);
      if (!project) throw new MotionRunError("missing", "no such motion project");
      if (project.revision !== req.baseRevision) throw new MotionRunError("stale", `the project is at revision ${project.revision}, not ${req.baseRevision}; start again from the current one`);
      const base = req.baseRevision > 0 ? this.version(req.projectId, req.baseRevision) : null, given = base && this.base(req.projectId, req.baseRevision);
      if (req.baseRevision > 0 && !base) throw new MotionRunError("missing", `revision ${req.baseRevision} is not stored`);
      if (req.role === "auditor" && base?.origin.kind === "run" && base.origin.model === req.model) throw new MotionRunError("role", SAME_MODEL);
      this.store.prepare(`INSERT INTO motion_runs (id, workspace_id, user_id, project_id, start_revision, base_revision, role, model, selection_json, instruction, tools, credential_hash, created_at, deadline_at, max_calls, max_views, max_writes, loop_id, auditor, given_json)
        VALUES (?, :workspace, :actor, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, req.projectId, req.baseRevision, req.baseRevision, req.role, req.model, req.selection ? JSON.stringify(req.selection) : null, req.instruction, JSON.stringify(tools), sha256(token), now, deadline, limits.calls, limits.views, limits.writes, seat.loopId ?? id, auditor, seat.given ? JSON.stringify(seat.given) : null);
      this.store.prepare(`UPDATE motion_runs SET pages_needed = ? WHERE ${OWN} AND id = ?`).run(JSON.stringify(pagesNeeded(project, this.run(id)!, given)), id);
      if (!seat.loopId && (seat.fixRounds ?? 1) > 1) this.store.prepare("INSERT INTO motion_run_rounds (workspace_id, project_id, loop_id, fix_rounds) VALUES (:workspace, ?, ?, ?)").run(req.projectId, id, seat.fixRounds!);
      return { run: this.run(id)!, token };
    });
  }
  run(id: string): MotionRun | null {
    if (!MotionRunIdSchema.safeParse(id).success) return null;
    const r = this.store.prepare(`SELECT * FROM ${OWN_RUN}`).get(id);
    return r ? toRun(r) : null;
  }
  /** The person's newest run on a project that made something, and so says who worked on it. A check on its own does not. */
  lastRun(projectId: string): MotionRun | null {
    const r = this.store.prepare(`SELECT * FROM motion_runs WHERE ${OWN} AND user_id = :actor AND project_id = ? AND role = 'maker' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(projectId);
    return r ? toRun(r) : null;
  }
  /** The runs of one loop, in order. */
  loopRuns(loopId: string): MotionRun[] {
    return this.store.prepare(`SELECT * FROM motion_runs WHERE ${OWN} AND user_id = :actor AND loop_id = ? ORDER BY rowid`).all(loopId).map(toRun);
  }
  /** How often the maker of a loop could work on findings. Told, like its runs, to the person who started it. */
  fixRounds(loopId: string): number {
    return Number(this.store.prepare(`SELECT fix_rounds FROM motion_run_rounds WHERE ${OWN} AND loop_id = ? AND (project_id, loop_id) IN (SELECT project_id, loop_id FROM motion_runs WHERE ${OWN} AND user_id = :actor)`).get(loopId)?.fix_rounds ?? 1);
  }
  /** What each run on a project was told beyond the request, oldest first. */
  instructions(projectId: string): string[] {
    return this.store.prepare(`SELECT instruction FROM motion_runs WHERE ${OWN} AND project_id = ? AND instruction <> '' ORDER BY rowid`).all(projectId).map((r) => String(r.instruction));
  }
  /** Every run that audited a version of the project, was asked to have one audited, or answered an audit, in order. Versions belong to the workspace, and so does what was found about them. */
  auditRuns(projectId: string): MotionRun[] {
    return this.store.prepare(`SELECT * FROM motion_runs WHERE ${OWN} AND project_id = ? AND (role = 'auditor' OR auditor IS NOT NULL) ORDER BY rowid`).all(projectId).map(toRun);
  }
  /** Ends a run once; a later end changes nothing. `status` may depend on what the run stored, which cannot change in between. */
  endRun(id: string, status: MotionEnd | ((run: MotionRun) => MotionEnd)): MotionRun | null {
    return this.store.transaction(() => {
      const run = this.run(id);
      if (run?.status !== "running") return run;
      this.store.prepare("UPDATE motion_runs SET status = ?, ended_at = ? WHERE workspace_id = :workspace AND user_id = :actor AND id = ? AND status = 'running'").run(typeof status === "function" ? status(run) : status, this.clock(), id);
      return this.run(id);
    });
  }
  /** Runs an earlier server process left open: nothing is working on them any more. A maker that had stored something is done, as after any other end. An auditor is not: whether it looked at what it was given is only known at its end. */
  endAbandonedRuns(startedBefore: number): void {
    this.store.prepare("UPDATE motion_runs SET status = CASE WHEN answers_json IS NOT NULL OR base_revision > start_revision THEN 'done' ELSE 'failed' END, ended_at = ? WHERE workspace_id = :workspace AND user_id = :actor AND status = 'running' AND created_at < ?").run(this.clock(), startedBefore);
  }
  /** The server gave the run this brief page. */
  gavePage(id: string, page: number): void { this.note(id, (run) => (run.pagesRead.includes(page) ? null : ["pages_read", [...run.pagesRead, page].sort((a, b) => a - b)])); }
  /** The server gave the run a picture of the video at these times. */
  gaveFrames(id: string, timesMs: readonly number[]): void { this.note(id, (run) => ["frames_seen", [...run.framesSeen, timesMs]]); }
  private note(id: string, change: (run: MotionRun) => ["pages_read" | "frames_seen", unknown] | null): void {
    this.store.transaction(() => {
      const run = this.run(id), to = run?.status === "running" ? change(run) : null;
      if (to) this.store.prepare(`UPDATE motion_runs SET ${to[0]} = ? WHERE ${OWN} AND id = ?`).run(JSON.stringify(to[1]), id);
    });
  }

  /** Every check a call needs. Runs inside the caller's transaction, so what it saw still holds when that writes. */
  private authority(id: string, token: string, tool: MotionToolName): MotionRun {
    const now = this.clock(), row = MotionRunIdSchema.safeParse(id).success && /^[A-Za-z0-9_-]{43}$/.test(token) ? this.store.prepare(`SELECT * FROM ${OWN_RUN}`).get(id) : undefined;
    if (!row || !timingSafeEqual(Buffer.from(String(row.credential_hash), "hex"), Buffer.from(sha256(token), "hex"))) throw new MotionRunError("unknown", "this motion run is not known");
    const run = toRun(row);
    if (run.status === "expired" || (run.status === "running" && now >= run.deadlineAt)) throw new MotionRunError("expired", "this run's time is over; nothing more is accepted from it");
    if (run.status !== "running") throw new MotionRunError("stopped", `this run was ${run.status === "stopped" ? "stopped" : "ended"}; nothing more is accepted from it`);
    if (!run.tools.includes(tool)) throw new MotionRunError("tool", run.role === "auditor" ? `an auditor cannot call ${tool}` : run.selection ? `this run is limited to the selected parts and cannot call ${tool}` : `this run cannot call ${tool}`);
    const current = this.store.prepare(`SELECT current_revision FROM motion_projects WHERE ${OWN} AND id = ?`).get(run.projectId);
    if (!current || Number(current.current_revision) !== run.baseRevision) throw new MotionRunError("stale", `the project moved on to another revision while this run worked from revision ${run.baseRevision}; its result is not accepted`);
    return run;
  }
  /** Checks a call and counts it. Call it before any work; a write is checked again when it is stored. A hand-in refused for unread evidence costs a call, never a submission. */
  takeCall(id: string, token: string, tool: MotionToolName): MotionRun {
    const { run, problem } = this.store.transaction(() => {
      const before = this.authority(id, token, tool), handsIn = WRITES.has(tool) || tool === "motion_report_audit" || tool === "motion_answer_findings";
      if (tool === "motion_report_audit" && before.audit) throw new MotionRunError("repeated", AUDITED);
      if (tool === "motion_answer_findings" && before.answers) throw new MotionRunError("repeated", ANSWERED);
      const missing = handsIn ? unread(before, this.mode(before.projectId)) : null;
      const view = tool === "motion_view_frames" ? 1 : 0, write = WRITES.has(tool) && !missing ? 1 : 0;
      const n = this.store.prepare(`UPDATE motion_runs SET calls = calls + 1, views = views + ?, writes = writes + ? WHERE workspace_id = :workspace AND id = ? AND calls < max_calls AND views + ? <= max_views AND writes + ? <= max_writes`).run(view, write, id, view, write).changes;
      if (Number(n) !== 1) throw new MotionRunError("budget", `this run has used all its ${view ? "frame views" : write ? "submissions" : "tool calls"}`);
      return { run: this.run(id)!, problem: missing };
    });
    if (problem) throw new MotionRunError("unread", problem);
    return run;
  }
  /** Stores a checked spec as the next version. The run then works from that version, so its next change builds on it. */
  commitVersion(id: string, token: string, tool: "motion_submit_spec" | "motion_patch_spec", expected: number, draft: MotionDraft): MotionVersion {
    return this.store.transaction(() => {
      const run = this.authority(id, token, tool), missing = unread(run, this.mode(run.projectId));
      if (missing) throw new MotionRunError("unread", missing);
      if (expected !== run.baseRevision) throw new MotionRunError("stale", `baseRevision is ${expected}, but this run works from revision ${run.baseRevision}`);
      const v = this.append(run.projectId, run.baseRevision, { kind: "run", runId: run.id, model: run.model, role: run.role, tool, selection: run.selection }, draft);
      this.store.prepare(`UPDATE motion_runs SET base_revision = ? WHERE ${OWN} AND id = ?`).run(v.revision, id);
      return v;
    });
  }
  /**
   * Stores a person's change as the next version. It never waits for a run: a run that works from an older revision is
   * refused from then on, by the same rule as after another run's version.
   */
  commitChange(projectId: string, expected: number, origin: MotionChangeOrigin, draft: MotionDraft): MotionVersion {
    return this.store.transaction(() => {
      const project = this.project(projectId);
      if (!project) throw new MotionRunError("missing", "motion project not found");
      if (project.revision !== expected) throw new MotionRunError("stale", motionMovedOn(project.revision, expected));
      return this.append(projectId, expected, origin, draft);
    });
  }
  /** The one way a version is written. Call it inside the transaction that checked `base` is the project's revision. */
  private append(projectId: string, base: number, origin: MotionOrigin, d: MotionDraft): MotionVersion {
    const bytes = Buffer.byteLength(d.specJson), max = MOTION_STUDIO_LIMITS.maxBytes, next = base + 1, at = nowIso(), uploads = [...new Set((d.uploads ?? []).map((u) => u.path))];
    if (bytes > max) throw new MotionRunError("invalid", `the spec is ${bytes} bytes and may be ${max}`);
    const gone = (d.uploads ?? []).find((u) => !uploadExists(u.path, this.store));
    if (gone) throw new MotionRunError("media", `"${gone.label}": this file is not one of the workspace's uploads; upload it first, or set the slot's media to null`);
    this.store.prepare("INSERT INTO motion_versions (workspace_id, project_id, revision, parent_revision, spec_json, bytes, origin_json, warnings_json, uploads_json, original_footage, created_by, created_at) VALUES (:workspace, ?, ?, ?, ?, ?, ?, ?, ?, ?, :actor, ?)")
      .run(projectId, next, base, d.specJson, bytes, JSON.stringify(origin), JSON.stringify(d.warnings ?? []), JSON.stringify(uploads), d.originalFootage, at);
    this.store.prepare(`UPDATE motion_projects SET current_revision = ?, updated_at = ? WHERE ${OWN} AND id = ?`).run(next, at, projectId);
    return this.version(projectId, next)!;
  }
  recordAudit(id: string, token: string, audit: MotionAudit): MotionRun {
    const report = JSON.stringify(MOTION_TOOL_INPUTS.motion_report_audit.parse(audit));
    return this.store.transaction(() => {
      const run = this.authority(id, token, "motion_report_audit"), missing = unread(run, this.mode(run.projectId));
      if (run.audit) throw new MotionRunError("repeated", AUDITED);
      if (missing) throw new MotionRunError("unread", missing);
      this.store.prepare(`UPDATE motion_runs SET audit_json = ? WHERE ${OWN} AND id = ? AND audit_json IS NULL`).run(report, id);
      return this.run(id)!;
    });
  }
  /** What the maker did with the findings it was given: one answer for each, once. Nothing can be called fixed by a run that stored nothing. */
  recordAnswers(id: string, token: string, answers: readonly MotionAnswer[]): MotionRun {
    return this.store.transaction(() => {
      const run = this.authority(id, token, "motion_answer_findings"), missing = unread(run, this.mode(run.projectId)), wanted = run.given?.findings.map((_, i) => i + 1) ?? [], got = answers.map((a) => a.finding);
      if (run.answers) throw new MotionRunError("repeated", ANSWERED);
      if (missing) throw new MotionRunError("unread", missing);
      const none = wanted.filter((n) => !got.includes(n)), odd = got.filter((n, i) => !wanted.includes(n) || got.indexOf(n) !== i);
      if (none.length || odd.length) throw new MotionRunError("refused", `Not stored: give one answer for each finding, 1 to ${wanted.length}.${none.length ? ` Missing: ${none.join(", ")}.` : ""}${odd.length ? ` Not a finding, or answered twice: ${[...new Set(odd)].join(", ")}.` : ""}`);
      const fixed = answers.filter((a) => a.done === "fixed");
      if (fixed.length && run.baseRevision === run.startRevision) throw new MotionRunError("refused", `Not stored: finding ${fixed.map((a) => a.finding).join(", ")} cannot be fixed, because this run has stored no change. Hand the change in first, or answer "left" and say why.`);
      this.store.prepare(`UPDATE motion_runs SET answers_json = ? WHERE ${OWN} AND id = ? AND answers_json IS NULL`).run(JSON.stringify([...answers].sort((a, b) => a.finding - b.finding)), id);
      return this.run(id)!;
    });
  }
}
