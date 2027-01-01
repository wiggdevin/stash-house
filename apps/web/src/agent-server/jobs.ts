import { buildUserItem, deleteUploads, findApprovalRetiredBy, getApprovalRecord, getIdentityStore, getStore, recoverOutstandingGeneration, releaseSyncGrant, retireApprovalRecord, saveApprovalRecord, saveUpload, UploadError, type GenerationFollowContext } from "@stash/data";
import { agentEditRefusal, completeGeneration, frameChildren, generationTarget, landGeneration, listItemNodes, placedSize, placeGenerationPlaceholder, SERVER, setGenerationStatus, type OpOrigin } from "@stash/doc";
import {
  CANVAS_ID_PATTERN, CreateItemInputSchema, generatedRights, GenEstimateRequestSchema, isFinalGenStatus, mediaUrl,
  PAID_RUN_OFF_MESSAGE, StashItemSchema, type GenApproval, type GenCanvasTarget, type GenErrorCode, type GenEstimate,
  type GenEstimateRequest, type GenerateRequest, type GenJob, type GenKeyStatus, type StashItem, type StoreScope,
} from "@stash/schema";
import { findSummary } from "@/library/server/catalog";
import { openCanvasPeerGrant, openJobCanvasPeerGrant, withCanvasPeer } from "./canvas-peer";
import { agentServerConfig, paidRunAllowed } from "./config";
import { choiceFor, estimateWithSources, localDay } from "./costs";
import { AgentHttpError } from "./errors";
import { isPlaceholderItem, cropChain } from "./placeholders";
import { getProvider, ProviderError } from "./providers";
import type { GenChoice } from "./providers/options";
import { providerCopies, resolveSource, snapshotSources, sourceApproval, sourceDigests, type ResolvedSource } from "./sources";
import { agentGlobals, agentStore, liveRun, type LiveRun } from "./state";

interface StartJobOptions {
  requestedBy: string; runId?: string;
  /** Runs in the transaction that reserves the credits and records the job. A throw undoes all of it, so nothing is spent or sent. */
  onReserve?: (job: GenJob) => void;
}
type EstimateRouteArgs = Parameters<typeof estimateWithSources>[1] & { canvas?: GenEstimateRequest["canvas"] };
export const MAX_OPEN_JOBS = 4;

const JOB_TIMEOUT_MS = 7 * 60_000, APPROVAL_MAX = 500, APPROVAL_TTL_MS = 24 * 60 * 60_000;
const NOT_LIVE = "this agent run is not live: no estimate card was shown in the chat";
const PRE_PROVIDER: ReadonlySet<GenErrorCode> = new Set(["source_not_found", "source_not_image", "references_unsupported", "cap_exceeded", "estimate_changed"]);
const hex32 = () => crypto.randomUUID().replaceAll("-", "");
const err = (status: number, msg: string, code: GenErrorCode | null = null, extra?: Record<string, unknown>) => new AgentHttpError(status, msg, code, extra);
const changed = (why: string) => err(409, `the estimate changed (${why}); check the price again`, "estimate_changed");

export function nameFromPrompt(prompt: string): string {
  const words = prompt.replace(/[^\p{L}\p{N}\s'-]/gu, " ").split(/\s+/).filter(Boolean);
  while (words.length > 3 && /^(a|an|the|photo|picture|image|of)$/i.test(words[0]!)) words.shift();
  let n = words.slice(0, 6).join(" ") || "Generated image";
  if (n.length > 48) n = n.slice(0, 48).replace(/\s+\S*$/, "");
  return n.charAt(0).toUpperCase() + n.slice(1).toLowerCase();
}

export function refusePlaceholders(run: LiveRun, itemIds: readonly string[]): void {
  const mock = run.storeScope ? itemIds.filter((id) => isPlaceholderItem(run.storeScope, id)) : [];
  if (mock.length) throw err(403, `a mock placeholder is not a real image and cannot be used: ${mock.slice(0, 4).join(", ")}`, "source_not_found");
}

/** `ok` for the item, or for the item it was cropped from: a crop shows nothing its original does not, and cannot be edited. */
function allowedOrCropOf(run: LiveRun, itemId: string, ok: (id: string) => boolean): boolean {
  const chain = run.storeScope ? cropChain(run.storeScope, itemId) : [itemId];
  if (run.storeScope && chain.some((id) => isPlaceholderItem(run.storeScope, id))) return false;
  return chain.some(ok);
}

async function checkSources(run: LiveRun, sources: readonly { itemId: string }[], ok: (id: string) => boolean): Promise<void> {
  refusePlaceholders(run, sources.map((s) => s.itemId));
  const outsideOf = () => sources.filter((s) => !allowedOrCropOf(run, s.itemId, ok)).map((s) => s.itemId);
  if (!outsideOf().length) return;
  if (run.refreshSources) try { await run.refreshSources(); } catch {}
  const outside = outsideOf();
  if (outside.length) throw err(403, `the agent may use only items the user selected, items on this canvas, or items on the board in context; not allowed: ${outside.slice(0, 12).join(", ")}${outside.length > 12 ? ` and ${outside.length - 12} more` : ""}`, "source_not_found");
}

/** What may be sent to an image provider (generation and its estimate). Stricter than local use: see checkLocalUse. */
export const checkRunSources = (run: LiveRun, sources: readonly { itemId: string }[]): Promise<void> =>
  checkSources(run, sources, (id) => run.sourceItemIds.has(id));

/**
 * What the makers may draw from on this machine (layers, clips, kits, sites): the generation sources, plus what the run
 * or an earlier agent run put on the canvas, made or saved from it, and any font of the built-in library: a search would
 * allow it anyway, and agents know font ids from earlier chats. None of this makes an item a generation source.
 */
export const checkLocalUse = (run: LiveRun, sources: readonly { itemId: string }[]): Promise<void> =>
  checkSources(run, sources, (id) => {
    if (run.sourceItemIds.has(id) || run.siteSourceItemIds?.has(id) || run.localItemIds?.has(id)) return true;
    if (!run.storeScope) return false;
    const store = getStore(run.storeScope), known = findSummary(id, store);
    if (known?.kind === "font-family" && known.origin === "library") return true;
    const made = store.getItem(id)?.provenance.sourceMeta;
    return typeof made?.makeId === "string" && run.scope === `canvas:${made.canvasId}`;
  });

function checkReferences(req: { mode: "generate" | "remix"; sources: readonly unknown[] }): void {
  if (req.mode !== "generate" || !req.sources.length) return;
  const provider = getProvider(agentServerConfig().provider);
  if (!provider.acceptsReferences("generate")) throw err(422, `the ${provider.name} image provider cannot take reference images for generate; generate without sources, or remix them instead`, "references_unsupported");
}

async function withReleasedPeer<T>(grant: { documentName: string; token: string }, fn: Parameters<typeof withCanvasPeer<T>>[1]): Promise<T> {
  try { return await withCanvasPeer(grant.documentName, fn, { token: grant.token }); }
  finally { try { releaseSyncGrant(getIdentityStore(), grant.token); } catch {} }
}

async function canvasWrite(canvasId: string, fn: Parameters<typeof withCanvasPeer>[1]): Promise<boolean> {
  try { await withReleasedPeer(openCanvasPeerGrant(canvasId), fn); return true; }
  catch (e) { console.warn("[generate] canvas write failed:", e instanceof Error ? e.name : "error"); return false; }
}

const withJobPeer = <T>(storeScope: StoreScope, canvasId: string, jobId: string, fn: (doc: Parameters<Parameters<typeof withCanvasPeer>[1]>[0]) => T) =>
  withReleasedPeer(openJobCanvasPeerGrant(storeScope, canvasId, jobId), fn);

function recordJobFailure(
  storeScope: StoreScope, jobId: string, code: GenErrorCode,
  opts: { reported?: number | null; refund?: boolean; unknown?: boolean; frameId?: string | null; runId?: string } = {},
) {
  const store = agentStore(storeScope);
  const failed = store.store.transaction(() => {
    const row = store.getJob(jobId);
    if (!row || isFinalGenStatus(row.status)) return null;
    if (opts.reported != null) store.setSpend(jobId, opts.reported);
    else if (opts.refund) store.refundSpend(jobId);
    return store.putJob({
      ...row, ...(opts.reported != null ? { chargedCredits: opts.reported } : {}), status: "failure", errorCode: code,
      ...(opts.unknown ? { outcome: "unknown" as const } : {}), updatedAt: new Date().toISOString(),
      ...(opts.frameId ? { landing: { placed: false, reason: "not made; the frame was left as it was" } } : {}),
    });
  });
  if (failed && opts.runId) agentGlobals().runs.get(opts.runId)?.push({ type: "generation", job: failed });
  return failed;
}

export function recoverOpenJobs(storeScope: StoreScope): void {
  const g = agentGlobals();
  if (g.recovered) return;
  const openMode = process.env.STASH_AUTH_MODE === "open";
  const recovered = recoverOutstandingGeneration(getIdentityStore(), new Set(g.jobs.keys()), openMode);
  if (openMode) {
    for (const { workspaceId, userId, job } of recovered) {
      if (workspaceId !== storeScope.workspaceId || userId !== storeScope.userId) continue;
      try {
        const hasSaved = getStore(storeScope).getItem(job.itemId)?.provenance.generation?.jobId === job.id;
        if (job.providerJobId || hasSaved) {
          if (g.jobs.has(job.id)) continue;
          const context = agentStore(storeScope).getFollowContext(job.id);
          if (!context) throw new Error("accepted generation has no recovery context");
          trackJob(storeScope, job, context);
        } else if (job.canvasId) void canvasWrite(job.canvasId, (doc) => setGenerationStatus(doc, job.id, "failure", "internal", SERVER));
      } catch (e) {
        console.warn("[generate] recovery context failed:", e instanceof Error ? e.name : "error");
        try {
          const failed = recordJobFailure(storeScope, job.id, "internal", { unknown: true });
          if (failed?.canvasId && !failed.frameId) void canvasWrite(failed.canvasId, (doc) => setGenerationStatus(doc, failed.id, "failure", "internal", SERVER));
        } catch (writeError) { console.warn("[generate] could not record unknown recovery:", writeError instanceof Error ? writeError.name : "error"); }
      }
    }
  }
  g.recovered = true;
}

interface Quote extends GenApproval {
  readonly workspaceId: string; readonly userId: string; readonly mode: "generate" | "remix";
  readonly prompt: string; readonly sources: string; readonly sourceApproval: string;
  readonly askedWidth: number | null; readonly askedHeight: number | null;
  readonly width: number | null; readonly height: number | null;
  readonly canvasId: string | null; readonly frameId: string | null; readonly state: string | null;
  readonly authority: "run" | "owner"; readonly levelNamed: boolean;
}
interface Approval extends Quote { readonly expiresAt: number; starting: Promise<GenJob> | null; }
interface Book { approvals: Map<string, Approval>; slots: Set<string>; retired: Map<string, StoreScope>; next: Map<string, string>; }

const BOOK = Symbol.for("stash.gen-approvals");
function book(): Book {
  const b = ((globalThis as { [BOOK]?: Partial<Book> })[BOOK] ??= {});
  b.approvals ??= new Map(); b.slots ??= new Set(); if (!(b.retired instanceof Map)) b.retired = new Map(); b.next ??= new Map();
  return b as Book;
}
const trim = <K, V>(m: Map<K, V>, keep?: (value: V) => boolean) => { for (const [k, v] of m) { if (m.size <= APPROVAL_MAX) break; if (!keep?.(v)) m.delete(k); } };
const slotOf = (canvasId: string, frameId: string) => `${canvasId}\u0000${frameId}`;
const sourcesKey = (sources: readonly { itemId: string; part?: string | null }[]) => JSON.stringify(sources.map((s) => [s.itemId, s.part ?? null]));
const sameActor = (a: StoreScope | undefined, b: StoreScope) => a?.workspaceId === b.workspaceId && a.userId === b.userId;
function persistedRetiredBy(storeScope: StoreScope, key: string): string | null {
  try {
    const rec = getApprovalRecord<Quote>(getStore(storeScope), key);
    return rec && rec.retiredBy !== null && sameActor(rec.quote, storeScope) ? rec.retiredBy : null;
  } catch { return null; }
}
function scopeOf(k: string, storeScope: StoreScope): Approval | null {
  const b = book();
  const cached = b.approvals.get(k);
  if (cached) {
    if (!sameActor(cached, storeScope)) return null;
    if (cached.expiresAt <= Date.now() && !cached.starting) { b.approvals.delete(k); return null; }
    return cached;
  }
  if (b.retired.has(k)) return null;
  try {
    const rec = getApprovalRecord<Quote>(getStore(storeScope), k);
    const expiresAt = rec ? Date.parse(rec.expiresAt) : NaN;
    if (!rec || rec.retiredBy !== null || !Number.isFinite(expiresAt) || expiresAt <= Date.now() || !sameActor(rec.quote, storeScope)) return null;
    const hydrated: Approval = { ...rec.quote, expiresAt, starting: null };
    b.approvals.set(k, hydrated);
    trim(b.approvals, (a) => a.starting !== null);
    return hydrated;
  } catch {
    return null;
  }
}
const runCanvas = (run: LiveRun) => (run.scope.startsWith("canvas:") ? run.scope.slice("canvas:".length) : null);
const refuseBusySlot = (canvasId: string, frameId: string) => { if (book().slots.has(slotOf(canvasId, frameId))) throw err(409, `a picture is already being made for frame ${frameId}; wait for it to finish`); };

async function readTarget(canvasId: string, frameId: string, agent?: { origin: OpOrigin; selected: readonly string[] }) {
  let t: ReturnType<typeof generationTarget>, refusal: string | null = null;
  try {
    t = await withReleasedPeer(openCanvasPeerGrant(canvasId), (doc) => {
      const target = generationTarget(doc, frameId);
      if (target.ok && agent) refusal = agentEditRefusal(doc, frameId, agent.origin, agent.selected);
      return target;
    });
  } catch { throw err(503, "the canvas sync server is not reachable, so the frame cannot be read; nothing was spent", "internal"); }
  if (!t.ok) throw err(422, t.reason);
  if (refusal) throw err(403, `${refusal}; the agent may target only a frame it made or one the user selected`);
  const f = t.frame;
  return { frame: { id: f.id, width: f.width, height: f.height, name: f.name.trim() || (t.kind === "shot" ? `Shot ${f.page + 1}` : "the frame"), fit: t.fit }, state: t.state };
}

async function jobOfKey(storeScope: StoreScope, key: string): Promise<GenJob | null> {
  const a = scopeOf(key, storeScope);
  if (a?.starting) try { await a.starting; } catch {}
  return agentStore(storeScope).findJobByApprovalKey(key);
}

function nextKeys(storeScope: StoreScope, key: string): string[] | null {
  const b = book();
  const inMemory = sameActor(b.retired.get(key), storeScope);
  const first = (inMemory ? b.next.get(key) : undefined) ?? persistedRetiredBy(storeScope, key);
  if (!inMemory && !first) return null;
  const seen = new Set([key]), out: string[] = [];
  for (let k: string | null = first; k && !seen.has(k); ) {
    seen.add(k); out.push(k);
    k = b.next.get(k) ?? persistedRetiredBy(storeScope, k);
  }
  return out;
}

export async function approvalStatus(storeScope: StoreScope, key: string): Promise<GenKeyStatus> {
  recoverOpenJobs(storeScope);
  const job = await jobOfKey(storeScope, key);
  if (job) return { status: "job", job };
  const chain = nextKeys(storeScope, key);
  if (chain) {
    for (const k of chain) { const later = await jobOfKey(storeScope, k); if (later) return { status: "job", job: later }; }
    return { status: "replaced" };
  }
  return scopeOf(key, storeScope) ? { status: "unused" } : { status: "unknown" };
}

/** The user pressed Run and the job row is not written yet (sources are being copied and priced again). */
export const approvalStarting = (storeScope: StoreScope, key: string): boolean =>
  [key, ...(nextKeys(storeScope, key) ?? [])].some((k) => { const a = book().approvals.get(k); return !!a?.starting && sameActor(a, storeScope); });

export function jobForApprovalKey(storeScope: StoreScope, key: string): GenJob | null {
  const store = agentStore(storeScope);
  for (const k of [key, ...(nextKeys(storeScope, key) ?? [])]) { const hit = store.findJobByApprovalKey(k); if (hit) return hit; }
  return null;
}

export function approvalKeysBefore(storeScope: StoreScope, key: string): string[] {
  const b = book(), prev = new Map<string, string>(), out: string[] = [], seen = new Set([key]);
  for (const [old, later] of b.next) prev.set(later, old);
  const priorOf = (k: string): string | null => {
    const hit = prev.get(k);
    if (hit && sameActor(b.retired.get(hit), storeScope)) return hit;
    try {
      const rec = findApprovalRetiredBy<Quote>(getStore(storeScope), k);
      return rec && sameActor(rec.quote, storeScope) ? rec.key : null;
    } catch { return null; }
  };
  for (let k = priorOf(key); k && !seen.has(k); k = priorOf(k)) { seen.add(k); out.push(k); }
  return out;
}

function retire(storeScope: StoreScope, key: string) {
  const b = book(), old = scopeOf(key, storeScope);
  if (old?.starting || agentStore(storeScope).findJobByApprovalKey(key)) throw err(409, "This estimate already made a picture. Ask for a new estimate.");
  if (sameActor(b.retired.get(key), storeScope) || persistedRetiredBy(storeScope, key)) throw err(409, "This estimate was already priced again in another place. Ask for a new estimate.");
  if (!old) throw err(409, "This estimate expired. Ask for a new one in the chat.");
  b.retired.set(key, storeScope); trim(b.retired);
  return { old, release: () => b.retired.delete(key) };
}

function cardRequest(run: LiveRun, args: unknown, choice: GenChoice, estimate: GenEstimate, levelNamed: boolean): { request?: GenEstimateRequest; frameRequest?: GenEstimateRequest } {
  const parsed = GenEstimateRequestSchema.safeParse(args);
  if (!parsed.success) return {};
  const { resolution: _r, quality: _q, canvas: target, ...rest } = parsed.data;
  const level = { ...(choice.resolution ? { resolution: choice.resolution } : {}), ...(choice.quality ? { quality: choice.quality } : {}) };
  const req: GenEstimateRequest = { ...rest, model: choice.model, ...level };
  if (target?.frameId) return { frameRequest: { ...rest, model: choice.model, ...(levelNamed ? level : {}), canvas: { canvasId: target.canvasId, frameId: target.frameId } } };
  const canvasId = runCanvas(run);
  let canvas: GenCanvasTarget | null = canvasId ? { canvasId } : null;
  if (target) {
    const { frameId: _f, align, ...base } = target, w = req.width ?? estimate.width, h = req.height ?? estimate.height;
    canvas = align === "left" && base.x !== undefined && w && h ? { ...base, x: base.x + placedSize({ cache: { title: "", cover: null, width: w, height: h } }).width / 2 } : base;
  }
  return { request: canvas ? { ...req, canvas } : req };
}

/** The source digests an approval key was made over, in the order of its request. Call it straight after the estimate. */
export function approvedDigests(storeScope: StoreScope, key: string): string[] {
  return (JSON.parse(scopeOf(key, storeScope)!.sourceApproval) as [string, string, string][]).map(([, digest]) => digest);
}

export async function estimateForRequest(storeScope: StoreScope, input: EstimateRouteArgs, runId?: string, replaces?: string, preview = false): Promise<GenEstimate> {
  recoverOpenJobs(storeScope);
  const run = liveRun(runId);
  if (runId && !run) throw err(403, NOT_LIVE);
  checkReferences(input);
  const canvasId = input.canvas?.canvasId ?? null, frameId = input.canvas?.frameId ?? null;
  if (frameId && run && runCanvas(run) !== canvasId) throw err(403, "an agent may target a frame only on the canvas of its own conversation");
  if (canvasId && frameId) refuseBusySlot(canvasId, frameId);
  const replaced = replaces ? retire(storeScope, replaces) : null;
  try {
    const old = replaced?.old;
    const args = old && !old.levelNamed && (input.resolution ?? null) === old.resolution && (input.quality ?? null) === old.quality ? { ...input, resolution: undefined, quality: undefined } : input;
    const levelNamed = args.resolution !== undefined || args.quality !== undefined;
    const agent = run ? { origin: `agent:${run.agentName}` as OpOrigin, selected: run.selectedNodeIds ?? [] } : undefined;
    const target = canvasId && frameId ? await readTarget(canvasId, frameId, agent) : null;
    if (run) await checkRunSources(run, args.sources);
    const { estimate: priced, choice, sources } = await estimateWithSources(agentStore(storeScope), { ...args, frame: target?.frame });
    if (preview) { const { approvalKey: _none, ...price } = priced; return price; }
    const version = sourceApproval(sources, await sourceDigests(sources).catch(() => { throw changed("a source image is no longer available"); }));
    if (run?.closed) throw err(409, NOT_LIVE);
    const key = `a_${hex32()}`, { approvals } = book();
    const quote: Quote = {
      workspaceId: storeScope.workspaceId, userId: storeScope.userId, mode: args.mode, prompt: args.prompt,
      sources: sourcesKey(args.sources), sourceApproval: version, provider: priced.provider, model: priced.model,
      resolution: priced.resolution ?? null, quality: priced.quality ?? null, aspect: priced.aspect ?? "",
      sourceCount: priced.sourceCount ?? 0, askedWidth: args.width ?? null, askedHeight: args.height ?? null,
      width: priced.width ?? null, height: priced.height ?? null, credits: priced.credits, canvasId, frameId,
      state: target?.state ?? null, authority: run ? "run" : "owner", levelNamed,
    };
    const expiresAtMs = Date.now() + APPROVAL_TTL_MS, expiresAt = new Date(expiresAtMs).toISOString();
    const store = getStore(storeScope), aStore = agentStore(storeScope);
    store.transaction(() => {
      if (replaces && aStore.findJobByApprovalKey(replaces)) {
        throw err(409, "This estimate already made a picture. Ask for a new estimate.");
      }
      saveApprovalRecord(store, { key, quote, expiresAt });
      if (replaces && !retireApprovalRecord(store, replaces, key)) {
        throw err(409, "This estimate was already priced again in another place. Ask for a new estimate.");
      }
    });
    approvals.set(key, { ...quote, expiresAt: expiresAtMs, starting: null });
    trim(approvals, (a) => a.starting !== null);
    if (replaces) { book().next.set(replaces, key); trim(book().next); }
    const estimate: GenEstimate = { ...priced, approvalKey: key, issuedAt: Date.now() };
    run?.push({ type: "estimate", callId: "", estimate, ...cardRequest(run, args, choice, estimate, levelNamed) });
    return estimate;
  } catch (e) { replaced?.release(); throw e; }
}

function quoteMismatch(q: Quote, req: GenerateRequest): string | null {
  const a = req.approved;
  return ([
    ["provider", a.provider === q.provider && (req.provider === undefined || req.provider === q.provider)],
    ["model", a.model === q.model && (req.model === undefined || req.model === q.model)],
    ["level", a.resolution === q.resolution && (req.resolution === undefined || req.resolution === q.resolution)],
    ["quality", a.quality === q.quality && (req.quality === undefined || req.quality === q.quality)],
    ["aspect", a.aspect === q.aspect],
    ["sources", a.sourceCount === q.sourceCount && sourcesKey(req.sources) === q.sources],
    ["credits", a.credits === q.credits && req.maxCredits === q.credits],
    ["request", req.mode === q.mode && req.prompt === q.prompt],
    ["size", (req.width ?? null) === q.askedWidth && (req.height ?? null) === q.askedHeight],
    ["target frame", (req.canvas?.frameId ?? null) === q.frameId && (!q.frameId || req.canvas?.canvasId === q.canvasId)],
  ] as [string, boolean][]).find(([, ok]) => !ok)?.[0] ?? null;
}

function approvalMismatch(a: GenApproval, e: GenEstimate): string | null {
  const now: GenApproval = { provider: e.provider, model: e.model, resolution: e.resolution ?? null, quality: e.quality ?? null, aspect: e.aspect ?? "", sourceCount: e.sourceCount ?? 0, credits: e.credits };
  return (Object.keys(now) as (keyof GenApproval)[]).find((k) => now[k] !== a[k]) ?? null;
}

interface Claim { key: string; quote: Quote; slot: string | null; }
type Submission = { choice: GenChoice; sources: ResolvedSource[]; runId?: string; stillApproved?: () => boolean; cleanup?: () => Promise<void>; };

export async function startJob(storeScope: StoreScope, req: GenerateRequest, opts: StartJobOptions): Promise<GenJob> {
  recoverOpenJobs(storeScope);
  const key = req.approved?.key ?? null;
  if (!key) {
    if (req.canvas?.frameId) throw changed("a picture for a frame needs the approval key of its estimate");
    return startClaimed(storeScope, req, opts, null);
  }
  const a = scopeOf(key, storeScope);
  if (a?.starting) return a.starting;
  const prior = agentStore(storeScope).findJobByApprovalKey(key);
  if (prior) return prior;
  if (book().retired.has(key) || persistedRetiredBy(storeScope, key)) throw err(409, "this estimate was priced again; run the new one", "estimate_changed");
  if (!a) throw err(409, "this estimate has expired; check the price again", "estimate_changed");
  const moved = quoteMismatch(a, req);
  if (moved) throw changed(`${moved} is not what this estimate priced`);
  const slot = a.canvasId && a.frameId ? slotOf(a.canvasId, a.frameId) : null;
  if (slot) { refuseBusySlot(a.canvasId!, a.frameId!); book().slots.add(slot); }
  const started = startClaimed(storeScope, req, opts, { key, quote: a, slot });
  a.starting = started;
  try {
    const result = await started;
    if (slot && !agentGlobals().jobs.has(result.id)) book().slots.delete(slot);
    return result;
  } catch (e) { if (slot) book().slots.delete(slot); throw e; }
  finally { a.starting = null; }
}

async function startClaimed(storeScope: StoreScope, req: GenerateRequest, opts: StartJobOptions, claim: Claim | null): Promise<GenJob> {
  const g = agentGlobals(); g.starting ??= 0;
  if (g.jobs.size + g.starting >= MAX_OPEN_JOBS) throw err(429, `${MAX_OPEN_JOBS} generations are already running; start this one when one finishes`);
  g.starting++;
  let run: LiveRun | null = null, counted = false;
  const checkRun = () => { if (run?.closed) throw err(409, "this agent run has ended"); };
  try {
    if (opts.runId) {
      run = liveRun(opts.runId) ?? null;
      if (!run) throw err(403, "this agent run is not live");
      if (!run.allowGeneration) throw err(403, "generation is not allowed in this run");
      if (run.generations >= run.maxGenerations) throw err(429, `this run may start at most ${run.maxGenerations} generations`);
    }
    checkReferences(req);
    if (run) {
      await checkRunSources(run, req.sources);
      checkRun();
      if (run.generations >= run.maxGenerations) throw err(429, `this run may start at most ${run.maxGenerations} generations`);
      run.generations++; counted = true;
    }
    const store = agentStore(storeScope);
    try { store.requireGenerationFollow(); } catch (e) {
      if (!(e instanceof Error) || !e.message.includes("no such table: generation_follow")) throw e;
      throw err(503, "Generation needs a database migration: migrate.mjs --phase generation-follow --apply. Nothing was spent.", "internal");
    }
    if (claim && !store.store.hasGenerationApproval()) throw err(503, "Generation needs a database migration: migrate.mjs --phase generation-approval --apply. Nothing was spent.", "internal");
    const requestedBy = run ? `agent:${run.agentName}` : opts.requestedBy, origin = run ? (`agent:${run.agentName}` as `agent:${string}`) : SERVER;
    if (req.canvas && !CANVAS_ID_PATTERN.test(req.canvas.canvasId)) throw err(400, "bad canvas id");
    if (req.boardId && !getStore(storeScope).getBoard(req.boardId)) throw err(404, "board not found");

    const config = agentServerConfig(), configured = config.provider;
    if ((req.provider && req.provider !== configured) || req.approved.provider !== configured) throw err(409, `the image provider changed to ${configured}; check the price again`, "estimate_changed");
    if (!paidRunAllowed(config)) throw err(403, PAID_RUN_OFF_MESSAGE, "paid_run_off");
    if (!claim && configured !== "mock") { choiceFor({ ...req, sourceCount: req.sources.length }); throw changed("a paid run needs the approval key of its estimate"); }
    const frameId = req.canvas?.frameId ?? null, target = req.canvas && frameId ? await readTarget(req.canvas.canvasId, frameId) : null;
    if (target && target.state !== claim?.quote.state) throw changed("the frame changed after the estimate");
    const { estimate, sources, choice } = await estimateWithSources(store, { ...req, frame: target?.frame }).catch((e: unknown) => {
      if (claim && e instanceof AgentHttpError && (e.code === "source_not_found" || e.code === "source_not_image")) throw changed("a source image is no longer available");
      throw e;
    });
    checkRun(); run?.push({ type: "estimate", callId: "", estimate });
    if (estimate.credits > req.maxCredits) throw err(409, `the estimate changed: ${estimate.credits} credits, more than the ${req.maxCredits} you approved`, "estimate_changed", { estimate });
    const moved = approvalMismatch(req.approved, estimate) ?? (claim && (approvalMismatch(claim.quote, estimate) ?? ((estimate.width ?? null) !== claim.quote.width ? "width" : (estimate.height ?? null) !== claim.quote.height ? "height" : null)));
    if (moved) throw err(409, `the estimate changed (${moved}); check the price again`, "estimate_changed", { estimate });
    if (!estimate.allowed) throw err(402, estimate.reason ?? "daily cap reached", "cap_exceeded", { estimate });

    const now = new Date().toISOString(), size = { width: estimate.width!, height: estimate.height! };
    const job: GenJob = {
      id: `g_${hex32()}`, status: "initiated", mode: req.mode, provider: estimate.provider, model: choice.model,
      resolution: choice.resolution, quality: choice.quality, aspect: choice.aspect, prompt: req.prompt,
      sources: sources.map((s) => ({ itemId: s.itemId, part: s.part })), credits: estimate.credits, approvedCredits: req.maxCredits,
      chargedCredits: null, itemId: `u_${hex32()}`, canvasId: req.canvas?.canvasId ?? null, nodeId: null, frameId,
      approvalKey: claim?.key ?? null, ...size, requestedBy, errorCode: null, createdAt: now, updatedAt: now,
    };
    const cap = job.credits === 0 ? Number.POSITIVE_INFINITY : agentServerConfig().dailyCap;
    const context: GenerationFollowContext = { boardId: req.boardId ?? null, state: claim?.quote.state ?? null, origin, sourceRights: sources.map((s) => s.rights) };
    let snapshot: Awaited<ReturnType<typeof snapshotSources>> | undefined, handedOff = false;
    try {
      if (claim && sources.length) {
        const sourceChanged = () => changed("the source images or their rights changed after the estimate");
        snapshot = await snapshotSources(sources).catch(() => { throw sourceChanged(); });
        if (sourceApproval(sources, snapshot.digests) !== claim.quote.sourceApproval || !sourcesStillApproved(storeScope, sources, claim.quote.sourceApproval, snapshot.digests)) throw sourceChanged();
        snapshot.sources = await providerCopies(snapshot.sources);
        checkRun();
      }
      const existing = store.store.transaction(() => {
        const previous = claim && store.findJobByApprovalKey(claim.key);
        if (previous) return previous;
        if (claim) {
          const rec = getApprovalRecord<Quote>(store.store, claim.key);
          if (!rec || !sameActor(rec.quote, storeScope)) {
            throw err(409, "this estimate has expired; check the price again", "estimate_changed");
          }
          if (rec.retiredBy !== null || book().retired.has(claim.key)) {
            throw err(409, "this estimate was priced again; run the new one", "estimate_changed");
          }
          const expiresAt = Date.parse(rec.expiresAt);
          if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
            throw err(409, "this estimate has expired; check the price again", "estimate_changed");
          }
        }
        if (!store.reserveSpend(job.id, job.provider, job.credits, localDay(), cap)) throw err(402, "daily cap reached", "cap_exceeded", { estimate: { ...estimate, allowed: false } });
        store.putJob(job); store.putFollowContext(job.id, context);
        opts.onReserve?.(job);
        return null;
      });
      if (existing) return existing;

      if (req.canvas && !frameId) {
        const node = placedSize({ cache: { title: "", cover: null, ...size } }), canvas = req.canvas;
        const x = canvas.x !== undefined && canvas.align === "left" ? canvas.x + node.width / 2 : canvas.x;
        try {
          job.nodeId = await withJobPeer(storeScope, canvas.canvasId, job.id, (doc) => placeGenerationPlaceholder(doc, { itemId: job.itemId, jobId: job.id, name: nameFromPrompt(req.prompt), ...node, x, y: canvas.y }, origin));
          store.putJob(job);
        } catch {
          const placed = job.nodeId !== null;
          try { recordJobFailure(storeScope, job.id, "internal", { refund: true }); } catch {}
          void canvasWrite(canvas.canvasId, (doc) => setGenerationStatus(doc, job.id, "failure", "internal", SERVER));
          throw placed
            ? err(500, "internal error", "internal")
            : err(503, "the canvas sync server is not reachable; nothing was spent", "internal");
        }
      }

      if (run) { if (job.provider !== "mock") run.sourceItemIds.add(job.itemId); run.push({ type: "generation", job }); }
      const digests = snapshot?.digests;
      trackJob(storeScope, job, context, {
        choice, sources: snapshot?.sources ?? sources, cleanup: snapshot?.cleanup, runId: run?.runId,
        stillApproved: claim && digests ? () => sourcesStillApproved(storeScope, sources, claim.quote.sourceApproval, digests) : undefined,
      });
      handedOff = true; return job;
    } finally { if (!handedOff) await snapshot?.cleanup(); }
  } catch (e) { if (counted && run) run.generations--; throw e; }
  finally { g.starting--; }
}

function sourcesStillApproved(scope: StoreScope, sources: ResolvedSource[], approved: string, digests: string[]): boolean {
  try { return sourceApproval(sources.map((s) => resolveSource(scope, s)), digests) === approved; }
  catch (e) { if (e instanceof AgentHttpError) return false; throw e; }
}

function trackJob(storeScope: StoreScope, job: GenJob, context: GenerationFollowContext, submission?: Submission): void {
  const g = agentGlobals();
  if (g.jobs.has(job.id)) return;
  const slot = job.canvasId && job.frameId ? slotOf(job.canvasId, job.frameId) : null;
  if (slot) book().slots.add(slot);
  const done = Promise.resolve().then(() => finish(storeScope, job, context, submission))
    .catch((e) => console.warn("[generate] background job failed:", e instanceof Error ? e.name : "error"))
    .finally(async () => {
      try { await submission?.cleanup?.(); } catch {}
      if (g.jobs.get(job.id) === done) { g.jobs.delete(job.id); if (slot) book().slots.delete(slot); }
    });
  g.jobs.set(job.id, done);
}

class JobAlreadyFinal extends Error {}

async function finish(storeScope: StoreScope, job: GenJob, at: GenerationFollowContext, submission?: Submission): Promise<void> {
  const runId = submission?.runId;
  let current = job, providerStarted = !!job.providerJobId || job.status === "in_progress", ageExpired = false, unknown = false;
  const choice: GenChoice = submission?.choice ?? { model: job.model, resolution: job.resolution ?? null, quality: job.quality ?? null, aspect: job.aspect ?? "", sourceCount: job.sources.length };
  let savedPath: string | null = null, itemStored = false;
  try {
    const store = agentStore(storeScope), latest = store.getJob(job.id);
    if (!latest || isFinalGenStatus(latest.status)) return;
    current = latest; providerStarted ||= !!current.providerJobId;
    const update = (fields: Partial<GenJob>, charged: number | null = null) => {
      current = store.store.transaction(() => {
        const row = store.getJob(job.id);
        if (!row || isFinalGenStatus(row.status)) throw new JobAlreadyFinal();
        if (charged !== null) store.setSpend(job.id, charged);
        return store.putJob({ ...row, ...fields, updatedAt: new Date().toISOString() });
      });
      agentGlobals().runs.get(runId ?? "")?.push({ type: "generation", job: current });
      return current;
    };
    let item: StashItem | null = getStore(storeScope).getItem(job.itemId);
    if (item?.provenance.generation?.jobId !== job.id) item = null;
    if (item) itemStored = true;
    if (!item) {
      if (submission) {
        update({ status: "in_progress" });
        if (current.canvasId && !job.frameId) await canvasWrite(current.canvasId, (doc) => setGenerationStatus(doc, job.id, "in_progress", null, SERVER));
      }
      const provider = getProvider(job.provider), remaining = Date.parse(job.createdAt) + JOB_TIMEOUT_MS - Date.now();
      if (!Number.isFinite(remaining) || remaining <= 0) { ageExpired = true; throw new ProviderError("provider_timeout", "the job took too long"); }
      const deadline = new AbortController();
      const timer = setTimeout(() => { ageExpired = true; deadline.abort(new ProviderError("provider_timeout", "the job took too long")); }, remaining);
      timer.unref?.();
      const signal = deadline.signal, input = { mode: job.mode, prompt: job.prompt, choice, width: job.width, height: job.height, signal };
      const result = await (async () => {
        if (current.providerJobId) { if (!provider.follow) throw new ProviderError("provider_error", "provider cannot follow an accepted job"); return provider.follow(current.providerJobId, input); }
        if (!submission) { providerStarted = true; unknown = true; throw new ProviderError("internal", "cannot follow without a provider job id"); }
        if (submission.stillApproved && !submission.stillApproved()) throw new ProviderError("estimate_changed", "a source image or its rights changed before submission", true);
        const runInput = { ...input, sourceFiles: submission.sources.map((s) => s.file) };
        providerStarted = true;
        if (!provider.submit || !provider.follow) return provider.run(runInput);
        const providerJobId = await provider.submit(runInput);
        update({ providerJobId });
        return provider.follow(providerJobId, input);
      })().catch((e) => {
        if (ageExpired) throw new ProviderError("provider_timeout", "the job took too long", false, e instanceof ProviderError ? e.charged : null);
        throw e instanceof ProviderError ? e : signal.aborted ? new ProviderError("provider_timeout", "timeout") : new ProviderError("provider_error", "provider failed");
      }).finally(() => clearTimeout(timer));
      const charged = Number.isFinite(result.credits) && result.credits >= 0 ? result.credits : null;
      if (ageExpired) throw new ProviderError("provider_timeout", "the job took too long", false, charged);
      update(charged === null ? {} : { chargedCredits: charged }, charged);
      const stored = getStore(storeScope).getItem(job.itemId);
      if (stored?.provenance.generation?.jobId === job.id) { item = stored; itemStored = true; }
      else {
        let saved: ReturnType<typeof saveUpload>;
        try { saved = saveUpload(result.bytes, getStore(storeScope)); }
        catch (e) { throw new ProviderError("bad_result", e instanceof UploadError ? "result is not an image" : "result could not be saved"); }
        savedPath = saved.path;
        if (saved.kind !== "image") throw new ProviderError("bad_result", "result is not an image");
        update({
          resultWidth: result.width, resultHeight: result.height,
          ...(result.width !== job.width || result.height !== job.height ? { sizeNote: `asked ${job.width ?? "?"} × ${job.height ?? "?"} px, received ${result.width} × ${result.height} px` } : {}),
        });
        const now = new Date().toISOString();
        const base = buildUserItem(CreateItemInputSchema.parse({
          kind: "image", title: job.provider === "mock" ? `Placeholder: ${nameFromPrompt(job.prompt)}` : nameFromPrompt(job.prompt),
          summary: job.prompt.slice(0, 2000), payload: { media: { root: "store", path: saved.path }, width: result.width, height: result.height },
        }), { id: job.itemId, now });
        item = StashItemSchema.parse({
          ...base,
          provenance: {
            ...base.provenance,
            generation: {
              jobId: job.id, mode: job.mode, provider: job.provider, model: result.model || job.model, prompt: job.prompt,
              sourceItemIds: job.sources.map((s) => s.itemId), sources: job.sources, resolution: choice.resolution, quality: choice.quality,
              aspect: choice.aspect, canvasId: job.canvasId, frameId: job.frameId ?? null, width: job.width, height: job.height,
              resultWidth: result.width, resultHeight: result.height, quotedCredits: job.credits, chargedCredits: current.chargedCredits ?? null,
              ...(!job.canvasId && !job.frameId && !at.boardId ? { draft: true as const } : {}),
            },
          },
          rights: generatedRights({ setAt: now.slice(0, 10), provider: job.provider, model: result.model || job.model, sources: at.sourceRights, resolution: choice.resolution, quality: choice.quality }),
        });
        getStore(storeScope).putItem(item); itemStored = true;
      }
    }
    if (item.kind !== "image") throw new ProviderError("bad_result", "stored result is not an image");
    const model = item.provenance.generation?.model || job.model;
    if (at.boardId) try { getStore(storeScope).addSaves(at.boardId, [item.id]); } catch { console.warn("[generate] could not save the result to its board"); }

    const canvasId = job.frameId ? job.canvasId : current.canvasId;
    if (!canvasId) { update({ status: "success", model }); return; }
    if (!job.frameId && (!item.payload.width || !item.payload.height)) throw new ProviderError("bad_result", "stored result has no dimensions");
    let landing: NonNullable<GenJob["landing"]>;
    try {
      landing = await withJobPeer(storeScope, canvasId, job.id, (doc) => {
        if (job.frameId) {
          const existing = frameChildren(doc, job.frameId).find((n) => n.type === "layer" && n.itemId === job.itemId);
          const r = existing ? { ok: true as const, ids: [existing.id] } : landGeneration(doc, { frameId: job.frameId, state: at.state ?? "", item, name: nameFromPrompt(job.prompt) }, at.origin);
          return r.ok ? { placed: true, reason: null, layerId: r.ids[0] } : { placed: false, reason: `made, not placed: ${r.reason}` };
        }
        const nodes = listItemNodes(doc), { width, height, media } = item.payload;
        if (nodes.some((n) => n.genJobId === job.id && n.itemId === job.itemId)) {
          completeGeneration(doc, job.id, { title: item.title, cover: mediaUrl(media), width: width!, height: height! }, SERVER);
          return { placed: true, reason: null };
        }
        const placed = nodes.some((n) => n.id === current.nodeId && n.itemId === job.itemId && !n.genJobId);
        return { placed, reason: placed ? null : "made, not placed: the placeholder is gone" };
      });
    } catch { landing = { placed: false, reason: job.frameId ? "made, not placed: the canvas sync server was not reachable" : "made, not placed: the canvas sync server did not confirm placement" }; }
    update({ status: "success", model, landing });
  } catch (e) {
    if (savedPath && !itemStored) try { deleteUploads([savedPath], getStore(storeScope)); } catch {}
    if (e instanceof JobAlreadyFinal) return;
    const code: GenErrorCode = e instanceof ProviderError ? e.code : "internal";
    console.warn(`[generate] job failed: ${code}`);
    try {
      const reported = e instanceof ProviderError && e.charged !== null ? e.charged : null;
      const refund = reported === null && !unknown && !(ageExpired && providerStarted) && (!providerStarted || job.provider === "mock" || (e instanceof ProviderError && e.beforeSubmit) || PRE_PROVIDER.has(code));
      const failed = recordJobFailure(storeScope, job.id, code, { reported, refund, unknown, frameId: job.frameId, runId });
      if (failed?.canvasId && !failed.frameId) await canvasWrite(failed.canvasId, (doc) => setGenerationStatus(doc, job.id, "failure", code, SERVER));
    } catch (writeError) { console.warn("[generate] could not record job failure:", writeError instanceof Error ? writeError.name : "error"); }
  }
}

export function getJob(storeScope: StoreScope, id: string): GenJob | null { recoverOpenJobs(storeScope); return agentStore(storeScope).getJob(id); }
