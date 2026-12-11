import { getIdentityStore, recoverOutstandingGeneration } from "@stash/data";
import type { StoreScope } from "@stash/schema";
/**
 * Generation jobs (owner: Agent-A). Port of morphic-studio-clone server/src/generate.ts + outcomes.ts.
 *
 * startJob:
 *   1. Estimate; refuse with estimate_changed (409) when credits > maxCredits, cap_exceeded (402) past the cap.
 *   2. Allocate job id g_<hex> and item id u_<hex>; reserve spend (cap check + insert in one transaction); store the
 *      job (initiated).
 *   3. With a canvas target: place a placeholder item node (agent-ops placeGenerationPlaceholder, origin
 *      `agent:<name>` or "server" for UI-started jobs) through a server-side Hocuspocus peer.
 *   4. Run the provider in the background (in_progress). Sources resolve with resolveMediaPath inside the data
 *      home or store media; remote refs are refused (source_not_image).
 *   5. success: saveUpload the bytes, buildUserItem (kind image, origin user, provenance.generation, rights from
 *      generatedRights), store it, completeGeneration on the node. failure: refund spend only when the paid call
 *      surely never went out (before the provider ran, the mock, or a ProviderError marked beforeSubmit), then
 *      setGenerationStatus failure + errorCode. Over-counting is the safe side of the daily cap.
 * Target frame (W1-B1): an estimate or a job with `canvas.frameId` reads the frame on the server (generationTarget: a
 * storyboard shot or a frame with no make; anything else is refused before any spend). The frame sets the aspect and can
 * raise the default level. Each estimate stores one quote under its approval key (fix batch 1, M1); a keyed Run must
 * match that quote exactly before anything is reserved. One key starts at most one job (a repeat returns that job), and
 * one frame has at most one open job. An agent run may target only a frame on its own canvas that it made or Devin
 * selected (B-02). A frame job places no placeholder: once the item is saved, it lands as a layer in the frame only
 * when the frame and its still are exactly as at the estimate; otherwise the job ends "made, not placed" with the
 * reason and the item stays in the library. The quotes live in this process's memory: one web process.
 * Jobs left open at server start are marked failure (internal); only `initiated` ones are refunded (an `in_progress`
 * job may already have been charged).
 * A chat run (x-stash-agent-run) may start jobs only while it is live, only with allowGeneration, at most
 * maxGenerations times (counted before the provider work starts, so parallel calls cannot pass it), and only from
 * sources in the run's allowed set (selection, this canvas, the context board, its own results). Its estimate and
 * generation events go into the run.
 */
import { buildUserItem, deleteUploads, saveUpload, UploadError } from "@stash/data";
import { agentEditRefusal, completeGeneration, generationTarget, landGeneration, placedSize, placeGenerationPlaceholder, setGenerationStatus, SERVER, type OpOrigin } from "@stash/doc";
import {
  CANVAS_ID_PATTERN,
  CreateItemInputSchema,
  GenEstimateRequestSchema,
  generatedRights,
  isFinalGenStatus,
  mediaUrl,
  StashItemSchema,
  type GenApproval,
  type GenCanvasTarget,
  type GenErrorCode,
  type GenEstimate,
  type GenEstimateRequest,
  type GenJob,
  type GenKeyStatus,
  type GenerateRequest,
  PAID_RUN_OFF_MESSAGE,
} from "@stash/schema";
import { getStore } from "@stash/data";
import { withCanvasPeer, openCanvasPeerGrant, openJobCanvasPeerGrant } from "./canvas-peer";
import { agentServerConfig, paidRunAllowed } from "./config";
import { estimateWithSources, localDay } from "./costs";
import { AgentHttpError } from "./errors";
import { isPlaceholderItem } from "./placeholders";
import { getProvider, ProviderError } from "./providers";
import type { GenChoice } from "./providers/options";
import type { ResolvedSource } from "./sources";
import { agentGlobals, agentStore, liveRun, type LiveRun } from "./state";

export interface StartJobOptions {
  /** "user" for the UI, `agent:<name>` for the chat agent. */
  requestedBy: string;
  /** Chat run that started it, if any (from x-stash-agent-run). */
  runId?: string;
}

const JOB_TIMEOUT_MS = 7 * 60_000;
/**
 * Failure codes raised by our own checks before any provider call. Provider codes (auth, credits, rejected) are not
 * here: they can come after the paid call went out (a moderation fail, a CLI message that matches a pattern), so only
 * a ProviderError marked beforeSubmit refunds.
 */
const PRE_PROVIDER: ReadonlySet<GenErrorCode> = new Set(["source_not_found", "source_not_image", "references_unsupported", "cap_exceeded", "estimate_changed"]);

const hex32 = () => crypto.randomUUID().replaceAll("-", "");

/** Short title from the prompt (Morphic generate.ts nameFromPrompt). */
export function nameFromPrompt(prompt: string): string {
  const words = prompt.replace(/[^\p{L}\p{N}\s'-]/gu, " ").split(/\s+/).filter(Boolean);
  while (words.length > 3 && /^(a|an|the|photo|picture|image|of)$/i.test(words[0]!)) words.shift();
  // Six words, cut at 48 characters: three words named results "Turn this into" (QA 2026-12-08).
  let n = words.slice(0, 6).join(" ") || "Generated image";
  if (n.length > 48) n = n.slice(0, 48).replace(/\s+\S*$/, "");
  return n.charAt(0).toUpperCase() + n.slice(1).toLowerCase();
}

/** The live run behind x-stash-agent-run, checked for permission to spend. */
export function runForGeneration(runId: string | undefined): LiveRun | null {
  if (!runId) return null;
  const run = liveRun(runId);
  if (!run) throw new AgentHttpError(403, "this agent run is not live");
  if (!run.allowGeneration) throw new AgentHttpError(403, "generation is not allowed in this run");
  return run;
}

const outsideOf = (run: LiveRun, sources: readonly { itemId: string }[]) => sources.filter((s) => !run.sourceItemIds.has(s.itemId)).map((s) => s.itemId);

/**
 * An agent run may send only media in its allowed set: Devin's selection, the items on the scoped canvas, the items on
 * the context board, and results this run made (inspiration.ts). A miss re-reads the canvas once (an item Devin added
 * mid-run counts; one this conversation's agent placed does not).
 */
export async function checkRunSources(run: LiveRun, sources: readonly { itemId: string }[]): Promise<void> {
  refusePlaceholders(run, sources.map((s) => s.itemId));
  if (!outsideOf(run, sources).length) return;
  if (run.refreshSources) {
    try {
      await run.refreshSources();
    } catch {
      /* the canvas could not be read: the set stays as it was */
    }
  }
  const outside = outsideOf(run, sources);
  if (outside.length) {
    throw new AgentHttpError(
      403,
      `the agent may use only items Devin selected, items on this canvas, or items on the board in context; not allowed: ${outside.slice(0, 4).join(", ")}`,
      "source_not_found",
    );
  }
}

/**
 * A mock placeholder is never a source (decision 2), checked when it is used: the set's own check runs when an id is
 * added, before a same-run mock item exists in the store. A hand-built run without a store (tests) skips this.
 */
export function refusePlaceholders(run: LiveRun, itemIds: readonly string[]): void {
  if (!run.storeScope) return;
  const mock = itemIds.filter((id) => isPlaceholderItem(run.storeScope, id));
  if (mock.length) {
    throw new AgentHttpError(403, `a mock placeholder is not a real image and cannot be used: ${mock.slice(0, 4).join(", ")}`, "source_not_found");
  }
}

/** generate with reference sources needs a provider that takes them; refused before anything is counted or spent. */
export function checkReferences(req: { mode: "generate" | "remix"; sources: readonly unknown[] }): void {
  if (req.mode !== "generate" || req.sources.length === 0) return;
  const provider = getProvider(agentServerConfig().provider);
  if (!provider.acceptsReferences("generate")) {
    throw new AgentHttpError(
      422,
      `the ${provider.name} image provider cannot take reference images for generate; generate without sources, or remix them instead`,
      "references_unsupported",
    );
  }
}

/** Run once per process: open jobs from an earlier process can never finish. */
export function recoverOpenJobs(storeScope: StoreScope): void {
  const g = agentGlobals();
  if (g.recovered) return;
  const recovered = recoverOutstandingGeneration(getIdentityStore());
  g.recovered = true;
  // Canvas recovery remains open-only; Google job write ordering waits for 4b.
  if (process.env.STASH_AUTH_MODE === "open") {
    for (const {workspaceId, job} of recovered) {
      if (workspaceId === storeScope.workspaceId && job.canvasId) {
        void canvasWrite(job.canvasId, (doc) => setGenerationStatus(doc, job.id, "failure", "internal", SERVER));
      }
    }
  }
}

/** Best-effort canvas write: a missing sync server must not fail the job (the item is in the library either way). */
async function canvasWrite(canvasId: string, fn: Parameters<typeof withCanvasPeer>[1]): Promise<boolean> {
  try {
    const grant=openCanvasPeerGrant(canvasId);
    await withCanvasPeer(grant.documentName, fn,{token:grant.token});
    return true;
  } catch (e) {
    console.warn("[generate] canvas write failed:", e instanceof Error ? e.name : "error");
    return false;
  }
}

// ---- Quotes and frame slots (W1-B1, fix batch 1 M1). Process memory under its own key: one quote per approval key,
// immutable after the estimate. The job row keeps the key, so a used key is still known after a restart.

/** What one estimate priced, for whom and where. A Run with its key must match it exactly (B-01). */
interface Quote {
  readonly workspaceId: string;
  readonly mode: "generate" | "remix";
  readonly prompt: string;
  /** Canonical sources: itemId and part (null when none). */
  readonly sources: string;
  readonly provider: string;
  readonly model: string;
  readonly resolution: string | null;
  readonly quality: string | null;
  readonly aspect: string;
  readonly sourceCount: number;
  /** The width and height the caller asked for (null when none), and the size the picture is made at. */
  readonly askedWidth: number | null;
  readonly askedHeight: number | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly credits: number;
  readonly canvasId: string | null;
  readonly frameId: string | null;
  /** generationTarget's state at the estimate; the start and the landing compare against it. */
  readonly state: string | null;
  /** Who may target the frame: a live chat run that made or was given it, or the owner's own browser (B-02). */
  readonly authority: "run" | "owner";
  /** The caller named the level (resolution or quality); a re-price keeps a named level, a default may rise (W-06). */
  readonly levelNamed: boolean;
}
interface Approval extends Quote {
  jobId: string | null;
  starting: Promise<GenJob> | null;
}
interface Book {
  approvals: Map<string, Approval>;
  slots: Set<string>;
  /** Keys a re-price replaced (B-05): never run, never priced again. Known or not to this process. */
  retired: Set<string>;
  /** Old key → the key its re-price minted, so a stored card finds the job its re-price ran (process memory). */
  next: Map<string, string>;
}
const APPROVAL_MAX = 500;
const BOOK = Symbol.for("stash.gen-approvals");
function book(): Book {
  const g = globalThis as { [BOOK]?: Partial<Book> };
  const b = (g[BOOK] ??= {});
  b.approvals ??= new Map();
  b.slots ??= new Set();
  b.retired ??= new Set();
  b.next ??= new Map();
  return b as Book;
}
/** Oldest entries go first once a set passes APPROVAL_MAX. */
function trim<K>(m: { size: number; keys(): IterableIterator<K>; delete(k: K): boolean }): void {
  for (const old of m.keys()) {
    if (m.size <= APPROVAL_MAX) break;
    m.delete(old);
  }
}
const slotOf = (canvasId: string, frameId: string) => `${canvasId}\u0000${frameId}`;
const changed = (why: string) => new AgentHttpError(409, `the estimate changed (${why}); check the price again`, "estimate_changed");
const expired = () => new AgentHttpError(409, "this estimate has expired; check the price again", "estimate_changed");
const sourcesKey = (sources: readonly { itemId: string; part?: string | null }[]) => JSON.stringify(sources.map((s) => [s.itemId, s.part ?? null]));
const scopeOf = (k: string, storeScope: StoreScope) => {
  const a = book().approvals.get(k);
  return a && a.workspaceId === storeScope.workspaceId ? a : null;
};

function refuseBusySlot(canvasId: string, frameId: string): void {
  if (book().slots.has(slotOf(canvasId, frameId))) {
    throw new AgentHttpError(409, `a picture is already being made for frame ${frameId}; wait for it to finish`);
  }
}

/** The run's own canvas, from its scope (`canvas:<id>`), or null. */
const runCanvas = (run: LiveRun) => (run.scope.startsWith("canvas:") ? run.scope.slice("canvas:".length) : null);

/**
 * The frame as it is now, through a server peer. No canvas, no frame job: it never falls back to the root. With an
 * agent, the same read applies the agent edit rule (B-02): the frame must be one this agent made or one Devin selected
 * for the turn; frame grants do not count here.
 */
async function readTarget(
  canvasId: string,
  frameId: string,
  agent?: { origin: OpOrigin; selected: readonly string[] },
): Promise<{ frame: { id: string; width: number; height: number; name: string }; state: string }> {
  let t: ReturnType<typeof generationTarget>;
  let refusal: string | null = null;
  try {
    const grant = openCanvasPeerGrant(canvasId);
    t = await withCanvasPeer(grant.documentName, (doc) => {
      const target = generationTarget(doc, frameId);
      if (target.ok && agent) refusal = agentEditRefusal(doc, frameId, agent.origin, agent.selected);
      return target;
    }, { token: grant.token });
  } catch {
    throw new AgentHttpError(503, "the canvas sync server is not reachable, so the frame cannot be read; nothing was spent", "internal");
  }
  if (!t.ok) throw new AgentHttpError(422, t.reason);
  if (refusal) throw new AgentHttpError(403, `${refusal}; the agent may target only a frame it made or one Devin selected`);
  const f = t.frame;
  const name = f.name.trim() || (t.kind === "shot" ? `Shot ${f.page + 1}` : "the frame");
  return { frame: { id: f.id, width: f.width, height: f.height, name }, state: t.state };
}

/** The job a key started, once a start in flight has settled; null when it started none. */
async function jobOfKey(storeScope: StoreScope, key: string): Promise<GenJob | null> {
  const a = scopeOf(key, storeScope);
  if (a?.starting) {
    try {
      await a.starting;
    } catch {
      /* the start was refused: the key is as it was */
    }
  }
  const store = agentStore(storeScope);
  return (a?.jobId ? store.getJob(a.jobId) : null) ?? store.findJobByApprovalKey(key);
}

/**
 * A key's status for a card (B-05): the job it started, still unused, replaced by a re-price, or unknown (expired). A
 * replaced key reports the job of the newest key its re-prices led to, so a card re-priced and then run shows that job.
 */
export async function approvalStatus(storeScope: StoreScope, key: string): Promise<GenKeyStatus> {
  const job = await jobOfKey(storeScope, key);
  if (job) return { status: "job", job };
  const b = book();
  if (b.retired.has(key)) {
    const seen = new Set([key]);
    for (let k = b.next.get(key); k && !seen.has(k); k = b.next.get(k)) {
      seen.add(k);
      const later = await jobOfKey(storeScope, k);
      if (later) return { status: "job", job: later };
    }
    return { status: "replaced" };
  }
  return scopeOf(key, storeScope) ? { status: "unused" } : { status: "unknown" };
}

/**
 * A re-price names the key it replaces (B-05). Refused when that key has a job, is starting one, was already
 * replaced, or is not known to this process; otherwise the old key is retired now, before any await, so a second tab re-pricing the same card is
 * refused. `release` puts it back when this estimate fails.
 */
function retire(storeScope: StoreScope, key: string): { old: Approval | null; release(): void } {
  const b = book();
  const old = scopeOf(key, storeScope);
  const used = old?.jobId || old?.starting || agentStore(storeScope).findJobByApprovalKey(key);
  // No error code: the card shows these words, not "the price changed".
  if (used) throw new AgentHttpError(409, "This estimate already made a picture. Ask for a new estimate.");
  if (b.retired.has(key)) throw new AgentHttpError(409, "This estimate was already priced again in another place. Ask for a new estimate.");
  // A key this process does not know (a restart, an evicted entry) may already have been re-priced and run: it is
  // never priced again, so one card cannot end with a second runnable key (verify V-01).
  if (!old) throw new AgentHttpError(409, "This estimate expired. Ask for a new one in the chat.");
  b.retired.add(key);
  trim(b.retired);
  return { old, release: () => b.retired.delete(key) };
}

export type EstimateRouteArgs = Parameters<typeof estimateWithSources>[1] & { canvas?: GenEstimateRequest["canvas"] };

/**
 * Estimate for an estimate route call; pushes it into the run when an agent asked. `preview` (W2-1b fix batch 1, W1):
 * the price only. It mints no approval key, writes nothing to the key book and pushes nothing into a run, so a live
 * price while typing can never evict a key a confirm already holds. The confirm still asks without `preview`.
 */
export async function estimateForRequest(storeScope: StoreScope, input: EstimateRouteArgs, runId?: string, replaces?: string, preview = false): Promise<GenEstimate> {
  recoverOpenJobs(storeScope);
  const run = liveRun(runId);
  checkReferences(input);
  const canvasId = input.canvas?.canvasId ?? null;
  const frameId = input.canvas?.frameId ?? null;
  // Frame authority at the boundary (B-02): a run header must name a live run, on this canvas.
  if (frameId && runId && !run) throw new AgentHttpError(403, "this agent run is not live");
  if (frameId && run && runCanvas(run) !== canvasId) throw new AgentHttpError(403, "an agent may target a frame only on the canvas of its own conversation");
  if (canvasId && frameId) refuseBusySlot(canvasId, frameId);
  const replaced = replaces ? retire(storeScope, replaces) : null;
  try {
    // A re-price keeps the quote's level choice (W-06): a level that was the default is not pinned by being written out.
    const old = replaced?.old;
    const args =
      old && !old.levelNamed && (input.resolution ?? null) === old.resolution && (input.quality ?? null) === old.quality
        ? { ...input, resolution: undefined, quality: undefined }
        : input;
    const levelNamed = args.resolution !== undefined || args.quality !== undefined;
    const agent = run ? { origin: `agent:${run.agentName}` as OpOrigin, selected: run.selectedNodeIds ?? [] } : undefined;
    const target = canvasId && frameId ? await readTarget(canvasId, frameId, agent) : null;
    if (run) await checkRunSources(run, args.sources);
    const { estimate: priced, choice } = await estimateWithSources(agentStore(storeScope), { ...args, frame: target?.frame });
    if (preview) {
      const { approvalKey: _none, ...price } = priced;
      return price;
    }
    const key = `a_${hex32()}`;
    const { approvals } = book();
    approvals.set(key, {
      workspaceId: storeScope.workspaceId,
      mode: args.mode,
      prompt: args.prompt,
      sources: sourcesKey(args.sources),
      provider: priced.provider,
      model: priced.model,
      resolution: priced.resolution ?? null,
      quality: priced.quality ?? null,
      aspect: priced.aspect ?? "",
      sourceCount: priced.sourceCount ?? 0,
      askedWidth: args.width ?? null,
      askedHeight: args.height ?? null,
      width: priced.width ?? null,
      height: priced.height ?? null,
      credits: priced.credits,
      canvasId,
      frameId,
      state: target?.state ?? null,
      authority: run ? "run" : "owner",
      levelNamed,
      jobId: null,
      starting: null,
    });
    trim(approvals);
    if (replaces) {
      book().next.set(replaces, key);
      trim(book().next);
    }
    const estimate: GenEstimate = { ...priced, approvalKey: key };
    run?.push({ type: "estimate", callId: "", estimate, ...cardRequest(run, args, choice, estimate, levelNamed) });
    return estimate;
  } catch (e) {
    replaced?.release();
    throw e;
  }
}

/**
 * The request the chat card's Run posts (Neon review BLOCK 2): exactly what was priced, with the resolved model and
 * level written out (G-A3), placed on the run's canvas when the agent named no canvas. Absent when it does not validate.
 * A frame card (fix batch 1, B-06) keeps no `request`: a release before W1-B1 runs `request` and cannot run a frame
 * job. Its request goes in `frameRequest`, with the level only when the caller named it (a re-price may raise a default).
 */
function cardRequest(run: LiveRun, args: unknown, choice: GenChoice, estimate: GenEstimate, levelNamed: boolean): { request?: GenEstimateRequest; frameRequest?: GenEstimateRequest } {
  const parsed = GenEstimateRequestSchema.safeParse(args);
  if (!parsed.success) return {};
  const { resolution: _r, quality: _q, canvas: target, ...rest } = parsed.data;
  const level = {
    ...(choice.resolution ? { resolution: choice.resolution } : {}),
    ...(choice.quality ? { quality: choice.quality } : {}),
  };
  const req: GenEstimateRequest = { ...rest, model: choice.model, ...level };
  if (target?.frameId) {
    return { frameRequest: { ...rest, model: choice.model, ...(levelNamed ? level : {}), canvas: { canvasId: target.canvasId, frameId: target.frameId } } };
  }
  const canvasId = runCanvas(run);
  const canvas = target ? storedCanvas(target, req, estimate) : canvasId ? { canvasId } : null;
  return { request: canvas ? { ...req, canvas } : req };
}

/**
 * The canvas target as the stored card keeps it: a release before W1-B1 reads stored chat events strictly, so the
 * card holds no `align` (a left edge becomes the centre of the result's card size here).
 */
function storedCanvas(target: GenCanvasTarget, req: GenEstimateRequest, estimate: GenEstimate): GenCanvasTarget {
  const { frameId: _f, align, ...canvas } = target;
  const width = req.width ?? estimate.width;
  const height = req.height ?? estimate.height;
  if (align !== "left" || canvas.x === undefined || !width || !height) return canvas;
  return { ...canvas, x: canvas.x + placedSize({ cache: { title: "", cover: null, width, height } }).width / 2 };
}

/**
 * The first part of a keyed Run that differs from its quote (B-01), or null: the approved tuple, maxCredits, the
 * request (mode, prompt, sources, level, size) and the target. Synchronous, before any reservation or await.
 */
function quoteMismatch(q: Quote, req: GenerateRequest): string | null {
  const a = req.approved;
  const checks: [string, boolean][] = [
    ["provider", a.provider === q.provider && (req.provider === undefined || req.provider === q.provider)],
    ["model", a.model === q.model && (req.model === undefined || req.model === q.model)],
    ["level", a.resolution === q.resolution && (req.resolution === undefined || req.resolution === q.resolution)],
    ["quality", a.quality === q.quality && (req.quality === undefined || req.quality === q.quality)],
    ["aspect", a.aspect === q.aspect],
    ["sources", a.sourceCount === q.sourceCount && sourcesKey(req.sources) === q.sources],
    ["credits", a.credits === q.credits && req.maxCredits === q.credits],
    ["request", req.mode === q.mode && req.prompt === q.prompt],
    ["size", (req.width ?? null) === q.askedWidth && (req.height ?? null) === q.askedHeight],
    // Where a result without a frame is placed is not priced; a frame target is part of the quote.
    ["target frame", (req.canvas?.frameId ?? null) === q.frameId && (!q.frameId || req.canvas?.canvasId === q.canvasId)],
  ];
  return checks.find(([, ok]) => !ok)?.[0] ?? null;
}

/** Generations that may run at once on this machine (each holds a provider call and up to 8 source files). */
export const MAX_OPEN_JOBS = 4;

/** The first field of the approved tuple that the fresh estimate no longer matches, or null (Sol review WARN 1). */
export function approvalMismatch(a: GenApproval, e: GenEstimate): string | null {
  const now: GenApproval = {
    provider: e.provider,
    model: e.model,
    resolution: e.resolution ?? null,
    quality: e.quality ?? null,
    aspect: e.aspect ?? "",
    sourceCount: e.sourceCount ?? 0,
    credits: e.credits,
  };
  return (Object.keys(now) as (keyof GenApproval)[]).find((k) => now[k] !== a[k]) ?? null;
}

/** The first field of a quote that the fresh estimate at Run no longer matches, or null (B-01). */
function freshMismatch(q: Quote, e: GenEstimate): string | null {
  const now = { provider: e.provider, model: e.model, resolution: e.resolution ?? null, quality: e.quality ?? null, aspect: e.aspect ?? "", sourceCount: e.sourceCount ?? 0, credits: e.credits, width: e.width ?? null, height: e.height ?? null };
  return (Object.keys(now) as (keyof typeof now)[]).find((k) => now[k] !== q[k]) ?? null;
}

/**
 * Start a job. An approval key starts at most one job: a repeat, at the same time or later, gets that job back. A keyed
 * Run must match its quote exactly (B-01); a target frame needs its estimate's key and a free slot. All of this runs
 * before the first await, so two calls cannot both pass.
 */
export async function startJob(storeScope: StoreScope, req: GenerateRequest, opts: StartJobOptions): Promise<GenJob> {
  recoverOpenJobs(storeScope);
  const key = req.approved?.key ?? null;
  const frameId = req.canvas?.frameId ?? null;
  if (!key) {
    if (frameId) throw changed("a picture for a frame needs the approval key of its estimate");
    return startOpen(storeScope, req, opts, null);
  }
  const a = scopeOf(key, storeScope);
  if (a?.jobId) {
    const prior = agentStore(storeScope).getJob(a.jobId);
    if (prior) return prior;
  }
  if (a?.starting) return a.starting;
  if (!a) {
    const prior = agentStore(storeScope).findJobByApprovalKey(key);
    if (prior) return prior;
  }
  if (book().retired.has(key)) throw new AgentHttpError(409, "this estimate was priced again; run the new one", "estimate_changed");
  if (!a) throw expired();
  const moved = quoteMismatch(a, req);
  if (moved) throw changed(`${moved} is not what this estimate priced`);
  const slot = a.canvasId && a.frameId ? slotOf(a.canvasId, a.frameId) : null;
  if (slot) {
    refuseBusySlot(a.canvasId!, a.frameId!);
    book().slots.add(slot);
  }
  const started = startOpen(storeScope, req, opts, { key, quote: a, slot });
  a.starting = started;
  try {
    const job = await started;
    a.jobId = job.id;
    return job;
  } catch (e) {
    if (slot) book().slots.delete(slot);
    throw e;
  } finally {
    a.starting = null;
  }
}

/** What startJob claimed for a keyed run: the key, its quote and the frame slot it holds. */
interface Claim {
  key: string;
  quote: Quote;
  slot: string | null;
}

async function startOpen(storeScope: StoreScope, req: GenerateRequest, opts: StartJobOptions, claim: Claim | null): Promise<GenJob> {
  const g = agentGlobals();
  g.starting ??= 0;
  if (g.jobs.size + g.starting >= MAX_OPEN_JOBS) {
    throw new AgentHttpError(429, `${MAX_OPEN_JOBS} generations are already running; start this one when one finishes`);
  }
  g.starting++;
  try {
    return await startForRun(storeScope, req, opts, claim);
  } finally {
    g.starting--;
  }
}

async function startForRun(storeScope: StoreScope, req: GenerateRequest, opts: StartJobOptions, claim: Claim | null): Promise<GenJob> {
  const run = runForGeneration(opts.runId);
  if (run && run.generations >= run.maxGenerations) {
    throw new AgentHttpError(429, `this run may start at most ${run.maxGenerations} generations`);
  }
  checkReferences(req);
  if (run) {
    await checkRunSources(run, req.sources);
    // Checked again after the await: the run may have been stopped, or a parallel call taken the last slot meanwhile.
    if (run.closed) throw new AgentHttpError(409, "this agent run has ended");
    if (run.generations >= run.maxGenerations) throw new AgentHttpError(429, `this run may start at most ${run.maxGenerations} generations`);
  }
  // Taken now, before any further await: parallel calls from one run each see the count already raised.
  if (run) run.generations++;
  try {
    return await startCounted(storeScope, req, opts, run, claim);
  } catch (e) {
    if (run) run.generations--;
    throw e;
  }
}

async function startCounted(storeScope: StoreScope, req: GenerateRequest, opts: StartJobOptions, run: LiveRun | null, claim: Claim | null): Promise<GenJob> {
  const requestedBy = run ? `agent:${run.agentName}` : opts.requestedBy;
  const origin: OpOrigin = run ? (`agent:${run.agentName}` as OpOrigin) : SERVER;
  if (req.canvas && !CANVAS_ID_PATTERN.test(req.canvas.canvasId)) throw new AgentHttpError(400, "bad canvas id");
  if (req.boardId && !getStore(storeScope).getBoard(req.boardId)) throw new AgentHttpError(404, "board not found");

  const store = agentStore(storeScope);
  // The estimate the user approved was for this provider: a changed provider needs a new estimate and a new click.
  const config = agentServerConfig();
  const configured = config.provider;
  if ((req.provider && req.provider !== configured) || req.approved.provider !== configured) {
    throw new AgentHttpError(409, `the image provider changed to ${configured}; check the price again`, "estimate_changed");
  }
  // Paid Run is off unless the server opts in (narrow 2026-12-08): before any price, reservation or provider call.
  if (!paidRunAllowed(config)) throw new AgentHttpError(403, PAID_RUN_OFF_MESSAGE, "paid_run_off");
  // The frame is read again: it must be as it was at the estimate (W1-B1).
  const frameId = req.canvas?.frameId ?? null;
  const target = req.canvas && frameId ? await readTarget(req.canvas.canvasId, frameId) : null;
  if (target && target.state !== claim?.quote.state) throw changed("the frame changed after the estimate");
  // Defaults resolve once, here; the job runs with this choice (G-A3).
  const { estimate, sources, choice } = await estimateWithSources(store, { ...req, frame: target?.frame });
  if (run?.closed) throw new AgentHttpError(409, "this agent run has ended");
  run?.push({ type: "estimate", callId: "", estimate });
  if (estimate.credits > req.maxCredits) {
    throw new AgentHttpError(409, `the estimate changed: ${estimate.credits} credits, more than the ${req.maxCredits} you approved`, "estimate_changed", { estimate });
  }
  // The fresh price must equal the approved tuple, and for a keyed Run the quote too: tuple, credits and size (B-01).
  const moved = approvalMismatch(req.approved, estimate) ?? (claim && freshMismatch(claim.quote, estimate));
  if (moved) throw new AgentHttpError(409, `the estimate changed (${moved}); check the price again`, "estimate_changed", { estimate });
  if (!estimate.allowed) throw new AgentHttpError(402, estimate.reason ?? "daily cap reached", "cap_exceeded", { estimate });

  const now = new Date().toISOString();
  // One size calculation (W-04): the job asks the provider for the size the estimate showed.
  const size = { width: estimate.width!, height: estimate.height! };
  const job: GenJob = {
    id: `g_${hex32()}`,
    status: "initiated",
    mode: req.mode,
    provider: estimate.provider,
    model: choice.model,
    resolution: choice.resolution,
    quality: choice.quality,
    aspect: choice.aspect,
    prompt: req.prompt,
    sources: sources.map((s) => ({ itemId: s.itemId, part: s.part })),
    credits: estimate.credits,
    approvedCredits: req.maxCredits,
    chargedCredits: null,
    itemId: `u_${hex32()}`,
    canvasId: req.canvas?.canvasId ?? null,
    nodeId: null,
    frameId,
    approvalKey: claim?.key ?? null,
    ...size,
    requestedBy,
    errorCode: null,
    createdAt: now,
    updatedAt: now,
  };
  // Cap check and insert in one transaction: two jobs racing for the last credits cannot both pass. A 0-credit job
  // reserves nothing and skips the cap; its row stays so a provider that does charge is still recorded (setSpend).
  const cap = job.credits === 0 ? Number.POSITIVE_INFINITY : agentServerConfig().dailyCap;
  if (!store.reserveSpend(job.id, job.provider, job.credits, localDay(), cap)) {
    throw new AgentHttpError(402, "daily cap reached", "cap_exceeded", { estimate: { ...estimate, allowed: false } });
  }
  store.putJob(job);

  // A frame job draws its progress from the job, not from a node; any other canvas job places a placeholder at the
  // result's own aspect, card size, beside the point it was given (its left edge there with align "left").
  if (req.canvas && !frameId) {
    const node = placedSize({ cache: { title: "", cover: null, ...size } });
    const canvas = req.canvas;
    const x = canvas.x !== undefined && canvas.align === "left" ? canvas.x + node.width / 2 : canvas.x;
    try {
      const grant=openJobCanvasPeerGrant(storeScope,canvas.canvasId,job.id);
      job.nodeId = await withCanvasPeer(grant.documentName, (doc) =>
        placeGenerationPlaceholder(doc, { itemId: job.itemId, jobId: job.id, name: nameFromPrompt(req.prompt), ...node, x, y: canvas.y }, origin),
        {token:grant.token},
      );
    } catch {
      store.refundSpend(job.id);
      store.putJob({ ...job, status: "failure", errorCode: "internal", updatedAt: new Date().toISOString() });
      // The placeholder may have reached the server before the acknowledgement timed out: mark it failed, best effort.
      void canvasWrite(canvas.canvasId, (doc) => setGenerationStatus(doc, job.id, "failure", "internal", SERVER));
      throw new AgentHttpError(503, "the canvas sync server is not reachable; nothing was spent", "internal");
    }
    store.putJob(job);
  }

  if (run) {
    // A mock result is a placeholder (decision 2): its item is not saved yet, so the set's own check cannot see it.
    if (job.provider !== "mock") run.sourceItemIds.add(job.itemId);
    run.push({ type: "generation", job });
  }
  const g = agentGlobals();
  const done = finish(storeScope, job, req, choice, sources, { runId: run?.runId, state: claim?.quote.state ?? null, origin }).finally(() => {
    g.jobs.delete(job.id);
    if (claim?.slot) book().slots.delete(claim.slot);
  });
  g.jobs.set(job.id, done);
  return job;
}

async function finish(
  storeScope: StoreScope,
  job: GenJob,
  req: GenerateRequest,
  choice: GenChoice,
  sources: ResolvedSource[],
  at: { runId?: string; state: string | null; origin: OpOrigin },
): Promise<void> {
  const runId = at.runId;
  const store = agentStore(storeScope);
  let current = job;
  let providerStarted = false;
  let savedPath: string | null = null;
  let itemStored = false;
  const update = (fields: Partial<GenJob>) => {
    current = store.putJob({ ...current, ...fields, updatedAt: new Date().toISOString() });
    agentGlobals().runs.get(runId ?? "")?.push({ type: "generation", job: current });
    return current;
  };
  try {
    update({ status: "in_progress" });
    if (current.canvasId && !job.frameId) await canvasWrite(current.canvasId, (doc) => setGenerationStatus(doc, job.id, "in_progress", null, SERVER));
    const provider = getProvider(job.provider);
    // The job deadline aborts with provider_timeout as the reason, so providers report a timeout, not "canceled".
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new ProviderError("provider_timeout", "the job took too long")), JOB_TIMEOUT_MS);
    timer.unref?.();
    const signal = deadline.signal;
    providerStarted = true;
    const result = await provider.run({
      mode: job.mode,
      prompt: job.prompt,
      choice,
      width: job.width,
      height: job.height,
      sourceFiles: sources.map((s) => s.file),
      signal,
    }).catch((e) => {
      throw e instanceof ProviderError ? e : signal.aborted ? new ProviderError("provider_timeout", "timeout") : new ProviderError("provider_error", "provider failed");
    }).finally(() => clearTimeout(timer));
    // The ledger keeps what the provider reports it charged, as soon as it reports it (before the result is saved, so a
    // charge for a result that cannot be saved still counts). A charge above the estimate is counted in full, never
    // clamped; the job keeps both numbers (G-A6).
    const charged = Number.isFinite(result.credits) && result.credits >= 0 ? result.credits : null;
    if (charged !== null && charged !== job.credits) store.setSpend(job.id, charged);
    if (charged !== null) update({ chargedCredits: charged });

    let saved: ReturnType<typeof saveUpload>;
    try {
      saved = saveUpload(result.bytes, getStore(storeScope));
    } catch (e) {
      throw new ProviderError("bad_result", e instanceof UploadError ? "result is not an image" : "result could not be saved");
    }
    savedPath = saved.path;
    if (saved.kind !== "image") throw new ProviderError("bad_result", "result is not an image");
    // The size the provider really returned, on the job; a note when it is not the size asked (W-04).
    const asked = `${job.width ?? "?"} × ${job.height ?? "?"}`;
    update({
      resultWidth: result.width,
      resultHeight: result.height,
      ...(result.width !== job.width || result.height !== job.height ? { sizeNote: `asked ${asked} px, received ${result.width} × ${result.height} px` } : {}),
    });
    const now = new Date().toISOString();
    const input = CreateItemInputSchema.parse({
      kind: "image",
      // A mock result is a placeholder, not a real image (dock intent decision 2): its title says so.
      title: job.provider === "mock" ? `Placeholder: ${nameFromPrompt(job.prompt)}` : nameFromPrompt(job.prompt),
      summary: job.prompt.slice(0, 2000),
      payload: { media: { root: "store", path: saved.path }, width: result.width, height: result.height },
    });
    const base = buildUserItem(input, { id: job.itemId, now });
    const item = StashItemSchema.parse({
      ...base,
      provenance: {
        ...base.provenance,
        generation: {
          jobId: job.id,
          mode: job.mode,
          provider: job.provider,
          model: result.model || job.model,
          prompt: job.prompt,
          sourceItemIds: sources.map((s) => s.itemId),
          sources: sources.map((s) => ({ itemId: s.itemId, part: s.part })),
          resolution: choice.resolution,
          quality: choice.quality,
          aspect: choice.aspect,
          canvasId: job.canvasId,
          frameId: job.frameId ?? null,
          quotedCredits: job.credits,
          chargedCredits: current.chargedCredits ?? null,
        },
      },
      rights: generatedRights({
        setAt: now.slice(0, 10),
        provider: job.provider,
        model: result.model || job.model,
        sources: sources.map((s) => s.rights),
        resolution: choice.resolution,
        quality: choice.quality,
      }),
    });
    getStore(storeScope).putItem(item);
    itemStored = true;
    if (req.boardId) {
      // The board may have been deleted while the job ran: the item stays in the library either way.
      try {
        getStore(storeScope).addSaves(req.boardId, [item.id]);
      } catch {
        console.warn("[generate] could not save the result to its board");
      }
    }

    if (job.frameId && job.canvasId) {
      // Landed only after the item is saved, and only on the frame as approved; otherwise "made, not placed".
      const frameId = job.frameId;
      let landing: NonNullable<GenJob["landing"]>;
      try {
        const grant = openJobCanvasPeerGrant(storeScope, job.canvasId, job.id);
        const r = await withCanvasPeer(grant.documentName, (doc) => landGeneration(doc, { frameId, state: at.state ?? "", item, name: nameFromPrompt(job.prompt) }, at.origin), { token: grant.token });
        landing = r.ok ? { placed: true, reason: null, layerId: r.ids[0] } : { placed: false, reason: `made, not placed: ${r.reason}` };
      } catch {
        landing = { placed: false, reason: "made, not placed: the canvas sync server was not reachable" };
      }
      update({ status: "success", model: result.model || job.model, landing });
      return;
    }
    update({ status: "success", model: result.model || job.model });
    if (current.canvasId) {
      await canvasWrite(current.canvasId, (doc) =>
        completeGeneration(doc, job.id, { title: item.title, cover: mediaUrl({ root: "store", path: saved.path }), width: result.width, height: result.height }, SERVER),
      );
    }
  } catch (e) {
    const code: GenErrorCode = e instanceof ProviderError ? e.code : "internal";
    console.warn(`[generate] job failed: ${code}`);
    const beforeSubmit = e instanceof ProviderError && e.beforeSubmit;
    // A provider that reported a charge before failing (a charged result it could not use) keeps that charge.
    const reported = e instanceof ProviderError && e.charged !== null ? e.charged : null;
    if (reported !== null) {
      if (reported !== job.credits) store.setSpend(job.id, reported);
      update({ chargedCredits: reported });
    } else if (!providerStarted || job.provider === "mock" || beforeSubmit || PRE_PROVIDER.has(code)) store.refundSpend(job.id);
    // A result file that never became an item is not left in the store.
    if (savedPath && !itemStored) {
      try {
        deleteUploads([savedPath], getStore(storeScope));
      } catch {
        /* best effort */
      }
    }
    if (!isFinalGenStatus(current.status)) {
      update({ status: "failure", errorCode: code, ...(job.frameId ? { landing: { placed: false, reason: "not made; the frame was left as it was" } } : {}) });
    }
    if (current.canvasId && !job.frameId) await canvasWrite(current.canvasId, (doc) => setGenerationStatus(doc, job.id, "failure", code, SERVER));
  }
}

export function getJob(storeScope: StoreScope, id: string): GenJob | null {
  recoverOpenJobs(storeScope);
  return agentStore(storeScope).getJob(id);
}
