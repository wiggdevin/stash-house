import { record } from "../telemetry";
import { MAKER_RUN_CAPS, SITE_REVIEW_VIEWS, scopeKey, AgentScopeSchema, CANVAS_ID_PATTERN, type AgentScope, type AgentToolName } from "@stash/schema";
import type { RemoteBudget } from "@stash/agent/remote";
import { z } from "zod";
import { PERSONAL_WORKSPACE_ID } from "@stash/data";
import { LIVE_GOAL_MAX, LIVE_TASK_MAX, LIVE_WAIT_ALLOWANCE } from "@/contracts/live-canvas";
import { dropLiveGoal, dropLiveOwnerCanvas, liveGoal, resetLiveForTests, touchLive, wakeLiveTag } from "./live-state";
import { bearerHash, chainGate, ConnectError, globalState, makeToken, newId, ownEntry, sha256, trimTimes } from "./shared";

export { ConnectError };

const DAY = 24 * 60 * 60_000, JOB_TTL = 15 * 60_000, DELIVERY_LEASE_MS = 10_000, MINUTE = 60_000, MAKER_WINDOW = 15 * MINUTE;
const HEX32 = z.string().regex(/^[a-f0-9]{32}$/), ACTIVE_JOB = new Set(["queued", "awaiting", "running"]);
export const CANVAS_MCP_SITE_TOOLS = ["build_site", "read_site", "change_site", "rebuild_site_section"] as const satisfies readonly AgentToolName[];
export const CONNECT_TOOLS = [
  "report_friction", "search_library", "get_item", "list_boards", "get_board", "get_canvas", "get_selection", "get_card", "get_reference",
  "place_item", "move_nodes", "resize_node", "explode_node", "create_section", "update_section", "set_reference",
  "create_frame", "add_text", "add_shape", "add_elements", "add_layer", "set_style", "set_text", "replace_image", "apply_palette", "layout_frame",
  "add_card", "update_card", "add_card_row", "set_card_row",
] as const satisfies readonly AgentToolName[];

export const MANAGE = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), name: z.string().trim().min(1).max(60), kind: z.enum(["mcp", "companion", "observer"]), scope: AgentScopeSchema, live: z.boolean().optional(), task: z.string().max(LIVE_TASK_MAX).optional(), seeImages: z.boolean().optional(), pixels: z.boolean().optional(), motion: z.boolean().optional() }),
  z.strictObject({ action: z.literal("revoke"), id: HEX32 }),
  z.strictObject({ action: z.literal("send"), id: HEX32, message: z.string().trim().min(1).max(4000) }),
  z.strictObject({ action: z.literal("cancel"), id: HEX32 }),
  z.strictObject({ action: z.literal("setLiveTask"), id: HEX32, task: z.string().max(LIVE_TASK_MAX) }),
  z.strictObject({ action: z.literal("setLiveGoal"), canvasId: z.string().regex(CANVAS_ID_PATTERN), goal: z.string().max(LIVE_GOAL_MAX) }),
]);
export const WORKER = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("poll") }),
  z.strictObject({ action: z.literal("approve"), driver: z.enum(["claude", "agy", "codex", "grok"]).optional(), model: z.string().trim().min(1).max(60).optional(), jobId: HEX32, deliveryId: HEX32.optional() }),
  z.strictObject({ action: z.literal("status"), jobId: HEX32 }),
  z.strictObject({ action: z.literal("finish"), jobId: HEX32, ok: z.boolean(), text: z.string().max(32000), deliveryId: HEX32.optional(), declined: z.boolean().optional() }),
]);

type Job = { id: string; message: string; status: "queued" | "awaiting" | "running" | "done" | "error" | "cancelled"; text: string; expires: number; deliveredAt?: number; deliveryId?: string; deliveryCount?: number; runHash?: string };
const makerKeys = ["siteBuilds", "siteEdits", "nodes"] as const;
const freshUsage = () => ({ requests: [] as number[], calls: [] as number[], views: [] as number[], siteBuilds: [] as number[], siteEdits: [] as number[], nodes: [] as number[] });
type Usage = ReturnType<typeof freshUsage>;
const caps = { requests: 500, calls: 120, views: 8, ...MAKER_RUN_CAPS }, lifeCaps = { calls: 300, views: 32, siteBuilds: 8 };

export function lifetime(c: Connection) {
  const b = (k: keyof typeof lifeCaps, on = true) => { const max = on ? lifeCaps[k] : 0; return { max, left: max - c.spent[k] }; };
  return { calls: b("calls"), views: b("views", !!c.seeImages), siteBuilds: b("siteBuilds", c.kind === "mcp" && c.scope.type === "canvas") };
}
export const lifetimeError = (c: Connection, key: keyof typeof lifeCaps) =>
  `Lifetime ${key} cap reached. Remaining: ${Object.entries(lifetime(c)).map(([n, b]) => `${b.left} ${n}`).join(", ")}. The owner can make a new pairing.`;

export function limits(c: Connection) {
  const lim = (k: keyof Usage, seconds: number, used = c.usage[k].length) => ({ max: caps[k], left: caps[k] - used, seconds });
  const maker = (k: typeof makerKeys[number]) => lim(k, MAKER_WINDOW / 1000, c.budget.maker?.[k] ?? 0);
  return { requests: lim("requests", 60), calls: lim("calls", 60), ...(c.seeImages ? { views: lim("views", 60) } : {}), ...(c.scope.type === "canvas" ? { siteBuilds: maker("siteBuilds"), siteEdits: maker("siteEdits"), nodes: maker("nodes") } : {}) };
}

type Connection = {
  spent: typeof lifeCaps; id: string; ownerHash: string; tokenHash: string; name: string; kind: "mcp" | "companion" | "observer"; scope: AgentScope;
  expires: number; lastSeen: number | null; live: boolean; task: string | null; waiting: boolean; waits: number;
  job?: Job; history: { message: string; text: string }[]; usage: Usage; seeImages?: true; busy: boolean; queued: number; tail?: Promise<void>; budget: RemoteBudget;
  reports: number; siteMakes: Set<string>; siteReviews: Map<string, { makeId: string; rev: number }>;
  observed?: { requests: number[]; reads: number[]; pending: number; views: number[] }; pixels?: true; images?: { count: number; lastAt: number | null }; motion?: true;
};
export type BrokerConnection = Connection;
export type LiveConnection = Pick<Connection, "live" | "kind" | "scope" | "ownerHash"> & Partial<Pick<Connection, "task">>;

const taskOf = (task: string | undefined) => (task?.trim() ? task : null), COOKIE = "stash_v2_agent_owner", TOKEN = /^[A-Za-z0-9_-]{43}$/;
const connections = globalState("stash.v2.connection-broker", () => new Map<string, Connection>()).get;
const canvasLocks = globalState("stash.v2.connection-canvas-locks", () => new Map<string, Promise<void>>()).get;
const endConnection = (c: Connection, reason: "cancelled" | "expired") => { const cid = c.kind === "companion" ? c.job?.id : c.id; if (cid) record((log) => log.finish(cid, reason)); };

function sweep() {
  const now = Date.now();
  for (const [cid, c] of connections()) {
    if (c.expires <= now) { connections().delete(cid); endConnection(c, "expired"); forgetLive(c); continue; }
    if (c.job && c.job.expires <= now && ACTIVE_JOB.has(c.job.status)) { endConnection(c, "expired"); c.job.status = "error"; c.job.text = "Connection request expired."; delete c.job.deliveredAt; delete c.job.deliveryId; delete c.job.runHash; }
  }
}

const eligible = (c: Connection) => c.scope.type === "canvas" && ((c.kind === "mcp" && c.live) || c.kind === "observer");
const livePairing = (c: Connection, owner: string, canvasId: string) => eligible(c) && c.ownerHash === owner && c.scope.type === "canvas" && c.scope.canvasId === canvasId;

function forgetLive(c: Connection) {
  if (!eligible(c) || c.scope.type !== "canvas") return;
  wakeLiveTag(c.id);
  const canvasId = c.scope.canvasId;
  if (![...connections().values()].some((o) => o.expires > Date.now() && livePairing(o, c.ownerHash, canvasId))) { dropLiveOwnerCanvas(c.ownerHash, canvasId); dropLiveGoal(c.ownerHash, canvasId); }
}

export const hasLivePairing = (owner: string, canvasId: string) => (sweep(), [...connections().values()].some((c) => livePairing(c, owner, canvasId)));

function cookieToken(req: Request): string | undefined {
  const value = req.headers.get("cookie")?.split(";").map((s) => s.trim()).find((s) => s.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
  return value && TOKEN.test(value) ? value : undefined;
}
export const existingOwner = (req: Request): string | null => { const tok = cookieToken(req); return tok ? sha256(tok) : null; };
export function browserOwner(req: Request, renew = false): { owner: string; cookie?: string } {
  const existing = cookieToken(req);
  if (existing && !renew) return { owner: sha256(existing) };
  const secret = existing ?? makeToken();
  return { owner: sha256(secret), cookie: `${COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/api/agent/connect; Max-Age=86400${new URL(req.url).protocol === "https:" ? "; Secure" : ""}` };
}

function publicConnection(c: Connection) {
  const goal = eligible(c) && c.scope.type === "canvas" ? { goal: liveGoal({ workspaceId: PERSONAL_WORKSPACE_ID, owner: c.ownerHash, canvasId: c.scope.canvasId }) } : {};
  const base = { id: c.id, name: c.name, kind: c.kind, scope: c.scope, expires: c.expires, lastSeen: c.lastSeen, ...goal };
  if (c.kind === "observer") return { ...base, ...(c.pixels ? { pixels: true as const, images: { ...c.images! } } : {}), ...(c.motion ? { motion: true as const } : {}) };
  const job = c.job;
  return { ...base, live: c.live, ...(c.live ? { task: c.task } : {}), ...(c.seeImages ? { seeImages: true } : {}), history: c.history, job: job ? { id: job.id, message: job.message, status: job.status, text: job.text } : null };
}
export const list = (owner: string) => (sweep(), [...connections().values()].filter((c) => c.ownerHash === owner).map(publicConnection));

export const MOTION_NEEDS_PIXELS = "Motion is only for an observer with pixels";
export function manage(owner: string, input: z.infer<typeof MANAGE>) {
  if (input.action === "create") {
    sweep();
    const canvasMcp = input.kind === "mcp" && input.scope.type === "canvas";
    for (const [bad, msg] of [
      [input.live && !canvasMcp, "Live selection is only for a canvas MCP connection"],
      [input.task !== undefined && !input.live, "A task is only for a live canvas connection"],
      [input.kind === "observer" && input.scope.type !== "canvas", "An observer is for one canvas"],
      [input.seeImages !== undefined && !canvasMcp, "Images require a canvas MCP pairing"],
      [input.pixels !== undefined && input.kind !== "observer", "Pixels are only for an observer"],
      [input.motion !== undefined && (input.kind !== "observer" || input.pixels !== true), MOTION_NEEDS_PIXELS],
    ] as [boolean, string][]) if (bad) throw new ConnectError(400, msg);
    if (connections().size >= 64 || list(owner).length >= 8) throw new ConnectError(429, "Connection limit reached");
    const token = makeToken();
    const c: Connection = {
      id: newId(), ownerHash: owner, tokenHash: sha256(token), name: input.name, kind: input.kind,
      spent: { calls: 0, views: 0, siteBuilds: 0 }, reports: 0, siteMakes: new Set(), siteReviews: new Map(),
      scope: input.scope, expires: Date.now() + DAY, lastSeen: null, live: input.live === true, task: taskOf(input.task),
      waiting: false, waits: 0, history: [], usage: freshUsage(), ...(input.seeImages ? { seeImages: true } : {}),
      busy: false, queued: 0, budget: { generations: 0, removals: 0, maker: {} },
      ...(input.kind === "observer" ? { observed: { requests: [], reads: [], pending: 0, views: [] } } : {}),
      ...(input.kind === "observer" && input.pixels ? { pixels: true as const, images: { count: 0, lastAt: null } } : {}),
      ...(input.kind === "observer" && input.pixels && input.motion ? { motion: true as const } : {}),
    };
    if (c.kind !== "companion") record((log) => log.start({ id: c.id, scope: scopeKey(c.scope), driver: c.kind, model: "unknown", door: "connect-mcp" }));
    connections().set(c.id, c);
    return { connection: publicConnection(c), token };
  }
  if (input.action === "setLiveGoal") throw new ConnectError(400, "Bad request");
  sweep();
  const c = ownEntry(connections(), owner, input.id, "Connection not found");
  if (c.kind === "observer" && input.action !== "revoke") throw new ConnectError(400, "An observer is read only");
  if (input.action === "setLiveTask") {
    if (!c.live || c.scope.type !== "canvas") throw new ConnectError(400, "A task is only for a live canvas connection");
    c.task = taskOf(input.task);
    touchLive({ workspaceId: PERSONAL_WORKSPACE_ID, owner: c.ownerHash, canvasId: c.scope.canvasId });
    return { connection: publicConnection(c) };
  }
  if (input.action === "revoke") { connections().delete(c.id); endConnection(c, "cancelled"); forgetLive(c); return { revoked: true }; }
  if (input.action === "cancel") {
    if (c.job && ACTIVE_JOB.has(c.job.status)) { endConnection(c, "cancelled"); c.job.status = "cancelled"; delete c.job.deliveredAt; delete c.job.deliveryId; delete c.job.runHash; }
    return { connection: publicConnection(c) };
  }
  if (c.kind !== "companion") throw new ConnectError(400, "Choose a companion connection");
  if (c.busy || (c.job && ACTIVE_JOB.has(c.job.status))) throw new ConnectError(409, "A request is already active");
  if (c.job?.status === "done") c.history = [...c.history, { message: c.job.message, text: c.job.text.slice(0, 8000) }].slice(-8);
  c.job = { id: newId(), message: input.message, status: "queued", text: "", expires: Date.now() + JOB_TTL };
  return { connection: publicConnection(c) };
}

export function authenticate(req: Request, kind: "mcp" | "companion" | "observer"): Connection {
  sweep();
  const digest = bearerHash(req);
  if (!digest) throw new ConnectError(401, "Connection token required");
  for (const c of connections().values()) {
    if ((kind === "companion" || kind === "observer") && c.kind === kind && c.tokenHash === digest) return c;
    if (kind === "mcp" && ((c.kind === "mcp" && c.tokenHash === digest) || (c.kind === "companion" && c.job?.status === "running" && c.job.runHash === digest))) return c;
  }
  throw new ConnectError(401, "Connection is expired or revoked, or the server restarted. Ask the owner for a new pairing.");
}

export function work(c: Connection, input: z.infer<typeof WORKER>) {
  const now = Date.now();
  c.lastSeen = now;
  const job = c.job;
  if (input.action === "poll") {
    const redeliverable = job?.status === "awaiting" && (job.deliveredAt === undefined || now - job.deliveredAt >= DELIVERY_LEASE_MS);
    if (job?.status !== "queued" && !redeliverable) return { job: null };
    job.status = "awaiting";
    job.deliveredAt = now;
    job.deliveryId = newId();
    job.deliveryCount = (job.deliveryCount ?? 0) + 1;
    return { job: { id: job.id, message: job.message, scope: c.scope, history: c.history, deliveryId: job.deliveryId } };
  }
  if (input.action === "status") return { active: job?.id === input.jobId && job.status === "running" };
  if (!job || job.id !== input.jobId || (job.status !== "awaiting" && job.status !== "running")) throw new ConnectError(409, "Request is no longer active");
  const requireDeliveryMatch = (job.deliveryCount ?? 0) > 1 || input.deliveryId !== undefined;
  if (requireDeliveryMatch && (!input.deliveryId || input.deliveryId !== job.deliveryId)) {
    throw new ConnectError(409, "Delivery is no longer current");
  }
  if (input.action === "approve") {
    if (job.status !== "awaiting") throw new ConnectError(409, "Request already approved");
    const token = makeToken(); job.status = "running"; delete job.deliveredAt; job.runHash = sha256(token);
    c.reports = 0; c.usage = freshUsage(); c.budget = { generations: 0, removals: 0, maker: {} };
    record((log) => log.start({ id: job.id, scope: scopeKey(c.scope), driver: input.driver ?? "companion", model: input.model ?? "unknown", door: "companion" }));
    return { token };
  }
  if (input.declined && job.status !== "awaiting") throw new ConnectError(409, "Request already approved");
  if (input.ok && job.status !== "running") throw new ConnectError(409, "Request has not been approved");
  record((log) => log.finish(job.id, input.ok ? "finished" : "error"));
  delete job.deliveredAt; delete job.deliveryId; delete job.runHash; job.status = input.ok ? "done" : "error"; job.text = input.text;
  return { ok: true };
}

export function claimLiveWait(c: Connection): () => void {
  if (c.waiting) throw new ConnectError(429, "A live canvas wait is already pending");
  if (c.waits >= LIVE_WAIT_ALLOWANCE) throw new ConnectError(429, "Live canvas wait limit reached; reconnect");
  c.waiting = true; c.waits++;
  return () => { c.waiting = false; };
}

export async function beginMcp(req: Request, isCall: boolean, waited = false) {
  const c = authenticate(req, "mcp"), counted = isCall && !waited;
  if (c.queued >= 4) throw new ConnectError(429, "Too many concurrent requests");
  const now = Date.now(), usage = c.usage;
  trimTimes(usage.requests, now - MINUTE); trimTimes(usage.calls, now - MINUTE);
  if (counted && c.spent.calls >= lifeCaps.calls) throw new ConnectError(429, lifetimeError(c, "calls"));
  const full = usage.requests.length >= caps.requests ? usage.requests : counted && usage.calls.length >= caps.calls ? usage.calls : null;
  if (full) throw new ConnectError(429, "Request limit reached. Retry after the rolling minute.", { "Retry-After": String(Math.ceil((full[0]! + MINUTE - now) / 1000)) });
  usage.requests.push(now);
  if (counted) { usage.calls.push(now); c.spent.calls++; }
  const { prior, tail, unlock } = chainGate(c.tail);
  c.tail = tail; c.queued++; c.busy = true;
  let releaseCanvas = () => {};
  const release = () => { releaseCanvas(); releaseCanvas = () => {}; c.queued--; c.busy = c.queued > 0; unlock(); };
  await prior;
  const recheck = () => { if (req.signal.aborted) throw new ConnectError(409, "Request cancelled"); if (authenticate(req, "mcp") !== c) throw new ConnectError(401, "Connection revoked"); };
  try {
    recheck();
    if (isCall && c.scope.type === "canvas") {
      const canvasId = c.scope.canvasId, locks = canvasLocks(), cg = chainGate(locks.get(canvasId));
      locks.set(canvasId, cg.tail);
      releaseCanvas = () => { if (locks.get(canvasId) === cg.tail) locks.delete(canvasId); cg.unlock(); };
      await cg.prior; recheck();
    }
  } catch (e) { release(); throw e; }
  const started = (c.lastSeen = Date.now()), runId = c.kind === "companion" ? c.job!.id : c.id, budget = c.budget;
  for (const key of makerKeys) { trimTimes(usage[key], started - MAKER_WINDOW); (budget.maker ??= {})[key] = usage[key].length; }
  trimTimes(usage.views, started - MINUTE);
  budget.views = c.seeImages ? Math.max(usage.views.length, caps.views - lifetime(c).views.left) : caps.views; budget.siteViews = SITE_REVIEW_VIEWS;
  budget.telemetry = {
    report(input) {
      if (req.signal.aborted || authenticate(req, "mcp") !== c || c.budget !== budget) throw new ConnectError(401, "Pairing ended");
      const rid = record((log) => log.report(runId, input));
      if (rid) c.reports++;
      return rid;
    },
    call(name, ms, error) { record((log) => log.tool(runId, name, ms, error)); },
  };
  return {
    connection: c,
    release: () => {
      c.spent.siteBuilds += (budget.maker?.siteBuilds ?? 0) - usage.siteBuilds.length;
      for (const key of makerKeys) while (usage[key].length < (budget.maker?.[key] ?? 0)) usage[key].push(started);
      delete budget.telemetry; release();
    },
  };
}

export function resetBrokerForTests() { connections().clear(); canvasLocks().clear(); resetLiveForTests(); }
