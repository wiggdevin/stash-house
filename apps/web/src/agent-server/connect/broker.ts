/** Local V2 connection broker. No provider credentials or raw bearer tokens are stored. */
import { record } from "../telemetry";
import { MAKER_RUN_CAPS, SITE_REVIEW_VIEWS, scopeKey, AgentScopeSchema, CANVAS_ID_PATTERN, type AgentScope, type AgentToolName } from "@stash/schema";
import type { RemoteBudget } from "@stash/agent/remote";
import { z } from "zod";
import { PERSONAL_WORKSPACE_ID } from "@stash/data";
import { LIVE_GOAL_MAX, LIVE_TASK_MAX, LIVE_WAIT_ALLOWANCE } from "@/contracts/live-canvas";
import { dropLiveGoal, dropLiveOwnerCanvas, liveGoal, resetLiveForTests, touchLive, wakeLiveTag } from "./live-state";
import { bearerHash, ConnectError, makeToken, newId, sha256 } from "./shared";

export { ConnectError };

const DAY = 24 * 60 * 60_000, JOB_TTL = 15 * 60_000, MINUTE = 60_000, MAKER_WINDOW = 15 * MINUTE;
const HEX32 = z.string().regex(/^[a-f0-9]{32}$/);
const ACTIVE_JOB = new Set(["queued", "awaiting", "running"]);
export const CANVAS_MCP_SITE_TOOLS = ["build_site", "read_site", "change_site", "rebuild_site_section"] as const satisfies readonly AgentToolName[];
export const CONNECT_TOOLS = [
  "report_friction", "search_library", "get_item", "list_boards", "get_board", "get_canvas", "get_selection", "get_card", "get_reference",
  "place_item", "move_nodes", "resize_node", "explode_node", "create_section", "update_section", "set_reference",
  "create_frame", "add_text", "add_shape", "add_elements", "add_layer", "set_style", "set_text", "replace_image", "apply_palette", "layout_frame",
  "add_card", "update_card", "add_card_row", "set_card_row",
] as const satisfies readonly AgentToolName[];

const CREATE = z.strictObject({
  action: z.literal("create"), name: z.string().trim().min(1).max(60), kind: z.enum(["mcp", "companion", "observer"]),
  scope: AgentScopeSchema, live: z.boolean().optional(), task: z.string().max(LIVE_TASK_MAX).optional(),
  seeImages: z.boolean().optional(), pixels: z.boolean().optional(), motion: z.boolean().optional(),
});
export const MANAGE = z.discriminatedUnion("action", [
  CREATE,
  z.strictObject({ action: z.literal("revoke"), id: HEX32 }),
  z.strictObject({ action: z.literal("send"), id: HEX32, message: z.string().trim().min(1).max(4000) }),
  z.strictObject({ action: z.literal("cancel"), id: HEX32 }),
  z.strictObject({ action: z.literal("setLiveTask"), id: HEX32, task: z.string().max(LIVE_TASK_MAX) }),
  z.strictObject({ action: z.literal("setLiveGoal"), canvasId: z.string().regex(CANVAS_ID_PATTERN), goal: z.string().max(LIVE_GOAL_MAX) }),
]);
export const WORKER = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("poll") }),
  z.strictObject({ action: z.literal("approve"), driver: z.enum(["claude", "agy", "codex", "grok"]).optional(), model: z.string().trim().min(1).max(60).optional(), jobId: HEX32 }),
  z.strictObject({ action: z.literal("status"), jobId: HEX32 }),
  z.strictObject({ action: z.literal("finish"), jobId: HEX32, ok: z.boolean(), text: z.string().max(32000) }),
]);

type Job = { id: string; message: string; status: "queued" | "awaiting" | "running" | "done" | "error" | "cancelled"; text: string; expires: number; runHash?: string };
const makerKeys = ["siteBuilds", "siteEdits", "nodes"] as const;
const freshUsage = () => ({ requests: [] as number[], calls: [] as number[], views: [] as number[], siteBuilds: [] as number[], siteEdits: [] as number[], nodes: [] as number[] });
type Usage = ReturnType<typeof freshUsage>;
const caps = { requests: 500, calls: 120, views: 8, ...MAKER_RUN_CAPS };
const lifeCaps = { calls: 300, views: 32, siteBuilds: 8 };

export function lifetime(c: Connection) {
  const balance = (key: keyof typeof lifeCaps, enabled = true) => { const max = enabled ? lifeCaps[key] : 0; return { max, left: max - c.spent[key] }; };
  return { calls: balance("calls"), views: balance("views", !!c.seeImages), siteBuilds: balance("siteBuilds", c.kind === "mcp" && c.scope.type === "canvas") };
}
export function lifetimeError(c: Connection, key: keyof typeof lifeCaps) {
  const remaining = Object.entries(lifetime(c)).map(([name, b]) => `${b.left} ${name}`).join(", ");
  return `Lifetime ${key} cap reached. Remaining: ${remaining}. The owner can make a new pairing.`;
}
function trim(times: number[], now: number, windowMs: number) {
  while (times.length && times[0]! <= now - windowMs) times.shift();
}
export function limits(c: Connection) {
  const limit = (key: keyof Usage, seconds: number, used = c.usage[key].length) => ({ max: caps[key], left: caps[key] - used, seconds });
  const maker = (key: typeof makerKeys[number]) => limit(key, MAKER_WINDOW / 1000, c.budget.maker?.[key] ?? 0);
  return {
    requests: limit("requests", 60), calls: limit("calls", 60),
    ...(c.seeImages ? { views: limit("views", 60) } : {}),
    ...(c.scope.type === "canvas" ? { siteBuilds: maker("siteBuilds"), siteEdits: maker("siteEdits"), nodes: maker("nodes") } : {}),
  };
}

type Connection = {
  spent: typeof lifeCaps;
  id: string; ownerHash: string; tokenHash: string; name: string; kind: "mcp" | "companion" | "observer"; scope: AgentScope;
  expires: number; lastSeen: number | null; live: boolean; task: string | null; waiting: boolean; waits: number;
  job?: Job; history: { message: string; text: string }[]; usage: Usage; seeImages?: true; busy: boolean; queued: number; tail?: Promise<void>; budget: RemoteBudget;
  reports: number; siteMakes: Set<string>; siteReviews: Map<string, { makeId: string; rev: number }>;
  observed?: { requests: number[]; reads: number[]; pending: number; views: number[] };
  pixels?: true; images?: { count: number; lastAt: number | null }; motion?: true;
};
export type BrokerConnection = Connection;
export type LiveConnection = Pick<Connection, "live" | "kind" | "scope" | "ownerHash"> & Partial<Pick<Connection, "task">>;

const taskOf = (task: string | undefined) => (task?.trim() ? task : null);
const COOKIE = "stash_v2_agent_owner";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const KEY = Symbol.for("stash.v2.connection-broker");
const CANVAS_KEY = Symbol.for("stash.v2.connection-canvas-locks");
const g = globalThis as typeof globalThis & { [KEY]?: Map<string, Connection>; [CANVAS_KEY]?: Map<string, Promise<void>> };
const connections = () => (g[KEY] ??= new Map());
const canvasLocks = () => (g[CANVAS_KEY] ??= new Map());

function endConnection(c: Connection, reason: "cancelled" | "expired") {
  const cid = c.kind === "companion" ? c.job?.id : c.id;
  if (cid) record((log) => log.finish(cid, reason));
}
function sweep() {
  const now = Date.now();
  for (const [cid, c] of connections()) {
    if (c.expires <= now) { connections().delete(cid); endConnection(c, "expired"); forgetLive(c); continue; }
    if (c.job && c.job.expires <= now && ACTIVE_JOB.has(c.job.status)) {
      endConnection(c, "expired"); c.job.status = "error"; c.job.text = "Connection request expired."; delete c.job.runHash;
    }
  }
}

const eligible = (c: Connection) => c.scope.type === "canvas" && ((c.kind === "mcp" && c.live) || c.kind === "observer");
const livePairing = (c: Connection, owner: string, canvasId: string) =>
  eligible(c) && c.ownerHash === owner && c.scope.type === "canvas" && c.scope.canvasId === canvasId;

function forgetLive(c: Connection) {
  if (!eligible(c) || c.scope.type !== "canvas") return;
  wakeLiveTag(c.id);
  const canvasId = c.scope.canvasId;
  if (![...connections().values()].some((o) => o.expires > Date.now() && livePairing(o, c.ownerHash, canvasId))) {
    dropLiveOwnerCanvas(c.ownerHash, canvasId); dropLiveGoal(c.ownerHash, canvasId);
  }
}

export function hasLivePairing(owner: string, canvasId: string): boolean {
  sweep(); return [...connections().values()].some((c) => livePairing(c, owner, canvasId));
}

function cookieToken(req: Request): string | undefined {
  const value = req.headers.get("cookie")?.split(";").map((s) => s.trim()).find((s) => s.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
  return value && TOKEN.test(value) ? value : undefined;
}
export function existingOwner(req: Request): string | null {
  const tok = cookieToken(req);
  return tok ? sha256(tok) : null;
}
export function browserOwner(req: Request, renew = false): { owner: string; cookie?: string } {
  const existing = cookieToken(req);
  if (existing && !renew) return { owner: sha256(existing) };
  const secret = existing ?? makeToken();
  return { owner: sha256(secret), cookie: `${COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/api/agent/connect; Max-Age=86400${new URL(req.url).protocol === "https:" ? "; Secure" : ""}` };
}

function publicConnection(c: Connection) {
  const goal = eligible(c) && c.scope.type === "canvas" ? { goal: liveGoal({ workspaceId: PERSONAL_WORKSPACE_ID, owner: c.ownerHash, canvasId: c.scope.canvasId }) } : {};
  if (c.kind === "observer") {
    return {
      id: c.id, name: c.name, kind: c.kind, scope: c.scope, expires: c.expires, lastSeen: c.lastSeen, ...goal,
      ...(c.pixels ? { pixels: true as const, images: { ...c.images! } } : {}), ...(c.motion ? { motion: true as const } : {}),
    };
  }
  const job = c.job;
  return {
    id: c.id, name: c.name, kind: c.kind, scope: c.scope, live: c.live, ...(c.live ? { task: c.task } : {}), expires: c.expires, lastSeen: c.lastSeen,
    ...(c.seeImages ? { seeImages: true } : {}), ...goal, history: c.history, job: job ? { id: job.id, message: job.message, status: job.status, text: job.text } : null,
  };
}
export function list(owner: string) {
  sweep(); return [...connections().values()].filter((c) => c.ownerHash === owner).map(publicConnection);
}
function own(owner: string, cid: string): Connection {
  sweep(); const c = connections().get(cid);
  if (!c || c.ownerHash !== owner) throw new ConnectError(404, "Connection not found");
  return c;
}

export const MOTION_NEEDS_PIXELS = "Motion is only for an observer with pixels";
export function manage(owner: string, input: z.infer<typeof MANAGE>) {
  if (input.action === "create") {
    sweep();
    if (input.live && (input.kind !== "mcp" || input.scope.type !== "canvas")) throw new ConnectError(400, "Live selection is only for a canvas MCP connection");
    if (input.task !== undefined && !input.live) throw new ConnectError(400, "A task is only for a live canvas connection");
    if (input.kind === "observer" && input.scope.type !== "canvas") throw new ConnectError(400, "An observer is for one canvas");
    if (input.seeImages !== undefined && (input.kind !== "mcp" || input.scope.type !== "canvas")) throw new ConnectError(400, "Images require a canvas MCP pairing");
    if (input.pixels !== undefined && input.kind !== "observer") throw new ConnectError(400, "Pixels are only for an observer");
    if (input.motion !== undefined && (input.kind !== "observer" || input.pixels !== true)) throw new ConnectError(400, MOTION_NEEDS_PIXELS);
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
  const c = own(owner, input.id);
  if (c.kind === "observer" && input.action !== "revoke") throw new ConnectError(400, "An observer is read only");
  if (input.action === "setLiveTask") {
    if (!c.live || c.scope.type !== "canvas") throw new ConnectError(400, "A task is only for a live canvas connection");
    c.task = taskOf(input.task);
    touchLive({ workspaceId: PERSONAL_WORKSPACE_ID, owner: c.ownerHash, canvasId: c.scope.canvasId });
    return { connection: publicConnection(c) };
  }
  if (input.action === "revoke") { connections().delete(c.id); endConnection(c, "cancelled"); forgetLive(c); return { revoked: true }; }
  if (input.action === "cancel") {
    if (c.job && ACTIVE_JOB.has(c.job.status)) { endConnection(c, "cancelled"); c.job.status = "cancelled"; delete c.job.runHash; }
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
  c.lastSeen = Date.now();
  const job = c.job;
  if (input.action === "poll") {
    if (job?.status !== "queued") return { job: null };
    job.status = "awaiting";
    return { job: { id: job.id, message: job.message, scope: c.scope, history: c.history } };
  }
  if (input.action === "status") return { active: job?.id === input.jobId && job.status === "running" };
  if (!job || job.id !== input.jobId || (job.status !== "awaiting" && job.status !== "running")) throw new ConnectError(409, "Request is no longer active");
  if (input.action === "approve") {
    if (job.status !== "awaiting") throw new ConnectError(409, "Request already approved");
    const token = makeToken(); job.status = "running"; job.runHash = sha256(token);
    c.reports = 0; c.usage = freshUsage(); c.budget = { generations: 0, removals: 0, maker: {} };
    record((log) => log.start({ id: job.id, scope: scopeKey(c.scope), driver: input.driver ?? "companion", model: input.model ?? "unknown", door: "companion" }));
    return { token };
  }
  if (input.ok && job.status !== "running") throw new ConnectError(409, "Request has not been approved");
  record((log) => log.finish(job.id, input.ok ? "finished" : "error"));
  delete job.runHash; job.status = input.ok ? "done" : "error"; job.text = input.text;
  return { ok: true };
}

export function claimLiveWait(c: Connection): () => void {
  if (c.waiting) throw new ConnectError(429, "A live canvas wait is already pending");
  if (c.waits >= LIVE_WAIT_ALLOWANCE) throw new ConnectError(429, "Live canvas wait limit reached; reconnect");
  c.waiting = true; c.waits++;
  return () => { c.waiting = false; };
}

export async function beginMcp(req: Request, isCall: boolean, waited = false) {
  const c = authenticate(req, "mcp");
  const counted = isCall && !waited;
  if (c.queued >= 4) throw new ConnectError(429, "Too many concurrent requests");
  const now = Date.now(), usage = c.usage;
  trim(usage.requests, now, MINUTE);
  trim(usage.calls, now, MINUTE);
  if (counted && c.spent.calls >= lifeCaps.calls) throw new ConnectError(429, lifetimeError(c, "calls"));
  const full = usage.requests.length >= caps.requests ? usage.requests : counted && usage.calls.length >= caps.calls ? usage.calls : null;
  if (full) throw new ConnectError(429, "Request limit reached. Retry after the rolling minute.", { "Retry-After": String(Math.ceil((full[0]! + MINUTE - now) / 1000)) });
  usage.requests.push(now);
  if (counted) { usage.calls.push(now); c.spent.calls++; }
  const prior = c.tail ?? Promise.resolve();
  let unlock!: () => void;
  const gate = new Promise<void>((resolve) => { unlock = resolve; });
  c.tail = prior.then(() => gate); c.queued++; c.busy = true;
  let releaseCanvas = () => {};
  const release = () => { releaseCanvas(); releaseCanvas = () => {}; c.queued--; c.busy = c.queued > 0; unlock(); };
  await prior;
  const recheck = () => {
    if (req.signal.aborted) throw new ConnectError(409, "Request cancelled");
    if (authenticate(req, "mcp") !== c) throw new ConnectError(401, "Connection revoked");
  };
  try {
    recheck();
    if (isCall && c.scope.type === "canvas") {
      const canvasId = c.scope.canvasId, locks = canvasLocks(), priorCanvas = locks.get(canvasId) ?? Promise.resolve();
      let unlockCanvas!: () => void;
      const canvasGate = new Promise<void>((resolve) => { unlockCanvas = resolve; });
      const tailCanvas = priorCanvas.then(() => canvasGate);
      locks.set(canvasId, tailCanvas);
      releaseCanvas = () => { if (locks.get(canvasId) === tailCanvas) locks.delete(canvasId); unlockCanvas(); };
      await priorCanvas;
      recheck();
    }
  } catch (e) { release(); throw e; }
  c.lastSeen = Date.now();
  const runId = c.kind === "companion" ? c.job!.id : c.id, budget = c.budget, started = Date.now();
  for (const key of makerKeys) { trim(usage[key], started, MAKER_WINDOW); (budget.maker ??= {})[key] = usage[key].length; }
  trim(usage.views, started, MINUTE);
  budget.views = c.seeImages ? usage.views.length : caps.views;
  budget.siteViews = SITE_REVIEW_VIEWS;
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
      delete budget.telemetry;
      release();
    },
  };
}

export function resetBrokerForTests() { connections().clear(); canvasLocks().clear(); resetLiveForTests(); }
