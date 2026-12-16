/** Local V2 connection broker. No provider credentials or raw bearer tokens are stored. */
import { createHash, randomBytes } from "node:crypto";
import { record } from "../telemetry";
import { MAKER_RUN_CAPS, SITE_REVIEW_VIEWS, scopeKey, AgentScopeSchema, CANVAS_ID_PATTERN, type AgentScope, type AgentToolName } from "@stash/schema";
import type { RemoteBudget } from "@stash/agent/remote";
import { z } from "zod";
import { PERSONAL_WORKSPACE_ID } from "@stash/data";
import { LIVE_GOAL_MAX, LIVE_TASK_MAX, LIVE_WAIT_ALLOWANCE } from "@/contracts/live-canvas";
import { dropLiveGoal, dropLiveOwnerCanvas, liveGoal, resetLiveForTests, touchLive, wakeLiveTag } from "./live-state";

const DAY = 24 * 60 * 60_000;
const JOB_TTL = 15 * 60_000;
export const CANVAS_MCP_SITE_TOOLS = ["build_site", "read_site", "change_site", "rebuild_site_section"] as const satisfies readonly AgentToolName[];
export const CONNECT_TOOLS = [
  "report_friction", "search_library", "get_item", "list_boards", "get_board", "get_canvas", "get_selection", "get_card", "get_reference",
  "place_item", "move_nodes", "resize_node", "explode_node", "create_section", "update_section", "set_reference",
  "create_frame", "add_text", "add_shape", "add_elements", "add_layer", "set_style", "set_text", "replace_image", "apply_palette", "layout_frame",
  "add_card", "update_card", "add_card_row", "set_card_row",
] as const satisfies readonly AgentToolName[];
export const CREATE = z.strictObject({ action: z.literal("create"), name: z.string().trim().min(1).max(60), kind: z.enum(["mcp","companion","observer"]), scope: AgentScopeSchema, live: z.boolean().optional(),
  /** The owner's optional "what to solve" for a live pairing; only get_live_canvas returns it. */
  task: z.string().max(LIVE_TASK_MAX).optional(),
  seeImages: z.boolean().optional(),
  /** Observer only, fixed at creation: also offer view_live_selection (one JPEG of the selected frame). */
  pixels: z.boolean().optional(),
  /** Observer with pixels only, fixed at creation: also offer view_live_motion (a contact sheet of the selected clip). */
  motion: z.boolean().optional() });
export const MANAGE = z.discriminatedUnion("action", [
  CREATE,
  z.strictObject({ action: z.literal("revoke"), id: z.string().regex(/^[a-f0-9]{32}$/) }),
  z.strictObject({ action: z.literal("send"), id: z.string().regex(/^[a-f0-9]{32}$/), message: z.string().trim().min(1).max(4000) }),
  z.strictObject({ action: z.literal("cancel"), id: z.string().regex(/^[a-f0-9]{32}$/) }),
  /** Edits or clears (empty text) a live pairing's task. */
  z.strictObject({ action: z.literal("setLiveTask"), id: z.string().regex(/^[a-f0-9]{32}$/), task: z.string().max(LIVE_TASK_MAX) }),
  /** Sets or clears (blank text) the owner's shared goal on one canvas. Handled by live-owner, not by manage. */
  z.strictObject({ action: z.literal("setLiveGoal"), canvasId: z.string().regex(CANVAS_ID_PATTERN), goal: z.string().max(LIVE_GOAL_MAX) }),
]);
export const WORKER = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("poll") }),
  z.strictObject({ action: z.literal("approve"), driver: z.enum(["claude","agy","codex","grok"]).optional(), model: z.string().trim().min(1).max(60).optional(), jobId: z.string().regex(/^[a-f0-9]{32}$/) }),
  z.strictObject({ action: z.literal("status"), jobId: z.string().regex(/^[a-f0-9]{32}$/) }),
  z.strictObject({ action: z.literal("finish"), jobId: z.string().regex(/^[a-f0-9]{32}$/), ok: z.boolean(), text: z.string().max(32000) }),
]);
type Job = { id: string; message: string; status: "queued"|"awaiting"|"running"|"done"|"error"|"cancelled"; text: string; expires: number; runHash?: string };
const makerKeys = ["siteBuilds", "siteEdits", "nodes"] as const;
const freshUsage = () => ({
  requests: [] as number[], calls: [] as number[], views: [] as number[],
  siteBuilds: [] as number[], siteEdits: [] as number[], nodes: [] as number[],
});
type Usage = ReturnType<typeof freshUsage>;
const minute = 60_000;
const makerWindow = 15 * minute;
const caps = { requests: 500, calls: 120, views: 8, ...MAKER_RUN_CAPS };
const lifeCaps = { calls: 300, views: 32, siteBuilds: 8 };
export function lifetime(c: Connection) {
  const balance = (key: keyof typeof lifeCaps, enabled = true) => {
    const max = enabled ? lifeCaps[key] : 0;
    return { max, left: max - c.spent[key] };
  };
  return {
    calls: balance("calls"),
    views: balance("views", !!c.seeImages),
    siteBuilds: balance("siteBuilds", c.kind === "mcp" && c.scope.type === "canvas"),
  };
}
export function lifetimeError(c: Connection, key: keyof typeof lifeCaps) {
  const remaining = Object.entries(lifetime(c)).map(([name, b]) => b.left + " " + name).join(", ");
  return `Lifetime ${key} cap reached. Remaining: ${remaining}. The owner can make a new pairing.`;
}
function trim(times: number[], now: number, windowMs: number) {
  while (times.length && times[0]! <= now - windowMs) times.shift();
}
export function limits(c: Connection) {
  const limit = (key: keyof Usage, seconds: number, used = c.usage[key].length) => ({
    max: caps[key], left: caps[key] - used, seconds,
  });
  const maker = (key: typeof makerKeys[number]) => limit(key, makerWindow / 1000, c.budget.maker?.[key] ?? 0);
  return {
    requests: limit("requests", 60), calls: limit("calls", 60),
    ...(c.seeImages ? { views: limit("views", 60) } : {}),
    ...(c.scope.type === "canvas" ? {
      siteBuilds: maker("siteBuilds"), siteEdits: maker("siteEdits"), nodes: maker("nodes"),
    } : {}),
  };
}
type Connection = {
  spent: typeof lifeCaps;
  id: string; ownerHash: string; tokenHash: string; name: string; kind: "mcp"|"companion"|"observer"; scope: AgentScope;
  expires: number; lastSeen: number | null; live: boolean; task: string | null; waiting: boolean; waits: number; job?: Job; history: {message:string;text:string}[]; usage: Usage; seeImages?: true; busy: boolean; queued:number; tail?:Promise<void>; budget: RemoteBudget;
  reports: number; siteMakes: Set<string>;
  siteReviews: Map<string, { makeId: string; rev: number }>;
  /** Observer only: accepted request and get_live_canvas read times in the rolling minute, and pending waits. */
  /** `views`: accepted view_live_selection calls (rolling minute). */
  observed?: { requests: number[]; reads: number[]; pending: number; views: number[] };
  /** An observer created with pixels on; `images` counts images delivered. */
  pixels?: true; images?: { count: number; lastAt: number | null };
  /** An observer with pixels, created with motion on: also view_live_motion. Its sheets count in `images`. */
  motion?: true;
};
export type BrokerConnection = Connection;
/** What the live read needs to know about a connection. */
export type LiveConnection = Pick<Connection, "live" | "kind" | "scope" | "ownerHash"> & Partial<Pick<Connection, "task">>;
/** Blank text is no task. */
const taskOf = (task: string | undefined) => (task?.trim() ? task : null);
const makeToken = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const id = () => randomBytes(16).toString("hex");
const COOKIE = "stash_v2_agent_owner";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const KEY = Symbol.for("stash.v2.connection-broker");
const CANVAS_KEY = Symbol.for("stash.v2.connection-canvas-locks");
const g = globalThis as typeof globalThis & { [KEY]?: Map<string, Connection>; [CANVAS_KEY]?: Map<string, Promise<void>> };
const connections = () => (g[KEY] ??= new Map());
const canvasLocks = () => (g[CANVAS_KEY] ??= new Map());
export class ConnectError extends Error { constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}) { super(message); } }
function endConnection(c: Connection, reason: "cancelled"|"expired") {
  const id = c.kind==="companion" ? c.job?.id : c.id;
  if (id) record(log=>log.finish(id,reason));
}
function sweep() {
  const now = Date.now();
  for (const [id, c] of connections()) {
    if (c.expires <= now) { connections().delete(id); endConnection(c,"expired"); forgetLive(c); continue; }
    if (c.job && c.job.expires <= now && ["running","queued","awaiting"].includes(c.job.status)) {
      endConnection(c,"expired"); c.job.status = "error"; c.job.text = "Connection request expired."; delete c.job.runHash;
    }
  }
}
/** An eligible pairing reads the owner's live canvas: a canvas MCP pairing with live switched on, or an observer. */
const eligible = (c: Connection) => c.scope.type === "canvas" && ((c.kind === "mcp" && c.live) || c.kind === "observer");
const livePairing = (c: Connection, owner: string, canvasId: string) =>
  eligible(c) && c.ownerHash === owner && c.scope.type === "canvas" && c.scope.canvasId === canvasId;
/** After an eligible pairing ends, drop its owner's tabs and goal on that canvas unless another eligible pairing remains. */
function forgetLive(c: Connection) {
  if (!eligible(c) || c.scope.type !== "canvas") return;
  wakeLiveTag(c.id);
  const canvasId = c.scope.canvasId;
  if (![...connections().values()].some(o => o.expires > Date.now() && livePairing(o, c.ownerHash, canvasId))) {
    dropLiveOwnerCanvas(c.ownerHash, canvasId); dropLiveGoal(c.ownerHash, canvasId);
  }
}
/** Whether this owner has an unexpired eligible (live or observer) pairing on the canvas. */
export function hasLivePairing(owner: string, canvasId: string): boolean {
  sweep(); return [...connections().values()].some(c => livePairing(c, owner, canvasId));
}
/** The owner of an existing cookie, or null. Never mints an owner or a cookie. */
export function existingOwner(req: Request): string | null {
  const value = req.headers.get("cookie")?.split(";").map(s => s.trim()).find(s => s.startsWith(COOKIE + "="))?.slice(COOKIE.length+1);
  return value && TOKEN.test(value) ? hash(value) : null;
}
export function browserOwner(req: Request, renew = false): { owner: string; cookie?: string } {
  const value = req.headers.get("cookie")?.split(";").map(s => s.trim()).find(s => s.startsWith(COOKIE + "="))?.slice(COOKIE.length+1);
  const existing = value && TOKEN.test(value) ? value : undefined;
  if (existing && !renew) return { owner: hash(existing) };
  const secret = existing ?? makeToken();
  return { owner: hash(secret), cookie: `${COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/api/agent/connect; Max-Age=86400${new URL(req.url).protocol === "https:" ? "; Secure" : ""}` };
}
function publicConnection(c: Connection) {
  const goal = eligible(c) && c.scope.type === "canvas" ? { goal: liveGoal({ workspaceId: PERSONAL_WORKSPACE_ID, owner: c.ownerHash, canvasId: c.scope.canvasId }) } : {};
  // An observer has no task, history or job.
  if (c.kind === "observer") return { id: c.id, name: c.name, kind: c.kind, scope: c.scope, expires: c.expires, lastSeen: c.lastSeen, ...goal,
    ...(c.pixels ? { pixels: true as const, images: { ...c.images! } } : {}), ...(c.motion ? { motion: true as const } : {}) };
  const job = c.job;
  return { id: c.id, name: c.name, kind: c.kind, scope: c.scope, live: c.live, ...(c.live ? { task: c.task } : {}), expires: c.expires, lastSeen: c.lastSeen,
    ...(c.seeImages ? { seeImages: true } : {}), ...goal, history:c.history, job: job ? { id: job.id, message: job.message, status: job.status, text: job.text } : null };
}
export function list(owner: string) {
  sweep(); return [...connections().values()].filter(c => c.ownerHash === owner).map(publicConnection);
}
function own(owner: string, id: string): Connection {
  sweep(); const c = connections().get(id);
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
    const c: Connection = { id: id(), ownerHash: owner, tokenHash: hash(token), name: input.name, kind: input.kind,
      spent: {calls:0, views:0, siteBuilds:0}, reports: 0, siteMakes: new Set(), siteReviews: new Map(), scope: input.scope, expires: Date.now()+DAY, lastSeen: null, live: input.live === true, task: taskOf(input.task), waiting: false, waits: 0, history:[], usage: freshUsage(), ...(input.seeImages ? { seeImages: true } : {}), busy: false, queued:0, budget: {generations:0,removals:0,maker:{}},
      ...(input.kind === "observer" ? { observed: { requests: [], reads: [], pending: 0, views: [] } } : {}),
      ...(input.kind === "observer" && input.pixels ? { pixels: true as const, images: { count: 0, lastAt: null } } : {}),
      ...(input.kind === "observer" && input.pixels && input.motion ? { motion: true as const } : {}) };
    if(c.kind!=="companion") record(log=>log.start({id:c.id,scope:scopeKey(c.scope),driver:c.kind,model:"unknown",door:"connect-mcp"}));
    connections().set(c.id,c); return { connection: publicConnection(c), token };
  }
  if (input.action === "setLiveGoal") throw new ConnectError(400, "Bad request");
  const c = own(owner,input.id);
  if (c.kind === "observer" && input.action !== "revoke") throw new ConnectError(400, "An observer is read only");
  if (input.action === "setLiveTask") {
    if (!c.live || c.scope.type !== "canvas") throw new ConnectError(400, "A task is only for a live canvas connection");
    c.task = taskOf(input.task);
    // The pairing's reads see the new task: its cursor moves and a pending wait ends.
    touchLive({ workspaceId: PERSONAL_WORKSPACE_ID, owner: c.ownerHash, canvasId: c.scope.canvasId });
    return { connection: publicConnection(c) };
  }
  if (input.action === "revoke") { connections().delete(c.id); endConnection(c,"cancelled"); forgetLive(c); return { revoked: true }; }
  if (input.action === "cancel") {
    if (c.job && ["queued","awaiting","running"].includes(c.job.status)) { endConnection(c,"cancelled"); c.job.status="cancelled"; delete c.job.runHash; }
    return { connection: publicConnection(c) };
  }
  if (c.kind !== "companion") throw new ConnectError(400,"Choose a companion connection");
  if (c.busy || (c.job && ["queued","awaiting","running"].includes(c.job.status))) throw new ConnectError(409,"A request is already active");
  if(c.job?.status==="done")c.history=[...c.history,{message:c.job.message,text:c.job.text.slice(0,8000)}].slice(-8);
  c.job = { id: id(), message: input.message, status:"queued", text:"", expires: Date.now()+JOB_TTL };
  return { connection: publicConnection(c) };
}
function bearer(req: Request): string {
  const token = req.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  if (!token) throw new ConnectError(401,"Connection token required"); return hash(token);
}
/** Exclusive by kind: an observer token never matches "mcp" or "companion", and theirs never match "observer". */
export function authenticate(req: Request, kind: "mcp"|"companion"|"observer"): Connection {
  sweep(); const digest = bearer(req);
  for (const c of connections().values()) {
    if (kind === "companion" && c.kind === "companion" && c.tokenHash === digest) return c;
    if (kind === "observer" && c.kind === "observer" && c.tokenHash === digest) return c;
    if (kind === "mcp" && ((c.kind === "mcp" && c.tokenHash === digest) || (c.kind === "companion" && c.job?.status === "running" && c.job.runHash === digest))) return c;
  }
  throw new ConnectError(401,"Connection is expired or revoked, or the server restarted. Ask the owner for a new pairing.");
}
export function work(c: Connection,input: z.infer<typeof WORKER>) {
  c.lastSeen=Date.now(); const job=c.job;
  if (input.action === "poll") {
    if (job?.status !== "queued") return { job: null };
    job.status="awaiting";
    return { job: { id:job.id, message:job.message, scope:c.scope, history:c.history } };
  }
  if(input.action==="status")return {active:job?.id===input.jobId&&job.status==="running"};
  if (!job || job.id !== input.jobId || !["awaiting","running"].includes(job.status)) throw new ConnectError(409,"Request is no longer active");
  if(input.action==="approve"){
    if(job.status!=="awaiting")throw new ConnectError(409,"Request already approved");
    const token=makeToken(); job.status="running"; job.runHash=hash(token);
    c.reports=0; c.usage=freshUsage(); c.budget={generations:0,removals:0,maker:{}};
    record(log=>log.start({id:job.id,scope:scopeKey(c.scope),driver:input.driver??"companion",model:input.model??"unknown",door:"companion"}));
    return {token};
  }
  if(input.ok&&job.status!=="running")throw new ConnectError(409,"Request has not been approved");
  record(log=>log.finish(job.id,input.ok?"finished":"error"));
  delete job.runHash; job.status=input.ok ? "done":"error"; job.text=input.text;
  return { ok:true };
}
/** One live canvas wait at a time per connection, from its own allowance. Held outside the FIFO and canvas lock. */
export function claimLiveWait(c: Connection): () => void {
  if (c.waiting) throw new ConnectError(429, "A live canvas wait is already pending");
  if (c.waits >= LIVE_WAIT_ALLOWANCE) throw new ConnectError(429, "Live canvas wait limit reached; reconnect");
  c.waiting = true; c.waits++;
  return () => { c.waiting = false; };
}
/** Bounded per-connection and per-canvas FIFO: canvas cap checks and writes are sequential across pairings, and authorization is rechecked after waiting. */
export async function beginMcp(req:Request, isCall:boolean, waited=false) {
  const c=authenticate(req,"mcp");
  // A read after a live wait was charged to the wait allowance, not the 120 tool calls.
  const counted=isCall && !waited;
  if(c.queued>=4)throw new ConnectError(429,"Too many concurrent requests");
  const now = Date.now();
  const usage = c.usage;
  trim(usage.requests, now, minute);
  trim(usage.calls, now, minute);
  if (counted && c.spent.calls >= lifeCaps.calls) throw new ConnectError(429, lifetimeError(c, "calls"));
  const full = usage.requests.length >= caps.requests ? usage.requests : counted && usage.calls.length >= caps.calls ? usage.calls : null;
  if (full) throw new ConnectError(429, "Request limit reached. Retry after the rolling minute.", { "Retry-After": String(Math.ceil((full[0]! + minute - now) / 1000)) });
  usage.requests.push(now);
  if (counted) { usage.calls.push(now); c.spent.calls++; }
  const prior=c.tail??Promise.resolve();
  let unlock!:()=>void;
  const gate=new Promise<void>(resolve=>{unlock=resolve;});
  c.tail=prior.then(()=>gate);c.queued++;c.busy=true;
  let releaseCanvas=()=> {};
  const release=()=>{releaseCanvas();releaseCanvas=()=>{};c.queued--;c.busy=c.queued>0;unlock();};
  await prior;
  try {
    if(req.signal.aborted)throw new ConnectError(409,"Request cancelled");
    if(authenticate(req,"mcp")!==c)throw new ConnectError(401,"Connection revoked");
    if(isCall && c.scope.type==="canvas"){
      const canvasId=c.scope.canvasId;
      const locks=canvasLocks();
      const priorCanvas=locks.get(canvasId)??Promise.resolve();
      let unlockCanvas!:()=>void;
      const canvasGate=new Promise<void>(resolve=>{unlockCanvas=resolve;});
      const tailCanvas=priorCanvas.then(()=>canvasGate);
      locks.set(canvasId,tailCanvas);
      releaseCanvas=()=>{if(locks.get(canvasId)===tailCanvas)locks.delete(canvasId);unlockCanvas();};
      await priorCanvas;
      if(req.signal.aborted)throw new ConnectError(409,"Request cancelled");
      if(authenticate(req,"mcp")!==c)throw new ConnectError(401,"Connection revoked");
    }
  }
  catch(e){release();throw e;}
  c.lastSeen=Date.now();
  const runId = c.kind==="companion" ? c.job!.id : c.id;
  const budget = c.budget;
  // The FIFO owns the mutable handler budget until release. Restore rolling balances
  // before dispatch, then charge only units the handler kept after refunds.
  const started = Date.now();
  for (const key of makerKeys) {
    trim(usage[key], started, makerWindow);
    (budget.maker ??= {})[key] = usage[key].length;
  }
  trim(usage.views, started, minute);
  budget.views = c.seeImages ? usage.views.length : caps.views;
  budget.siteViews = SITE_REVIEW_VIEWS; // Connect has one shared rolling view allowance.
  budget.telemetry = {
    report(input) {
      // A peer may have spent seconds syncing after leaving the queue.
      if (req.signal.aborted || authenticate(req,"mcp")!==c || c.budget!==budget) throw new ConnectError(401,"Pairing ended");
      const id = record(log=>log.report(runId,input));
      if (id) c.reports++;
      return id;
    },
    call(name,ms,error) { record(log=>log.tool(runId,name,ms,error)); },
  };
  return {connection:c,release:()=>{
    c.spent.siteBuilds += (budget.maker?.siteBuilds ?? 0) - usage.siteBuilds.length;
    for (const key of makerKeys) while (usage[key].length < (budget.maker?.[key] ?? 0)) usage[key].push(started);
    delete budget.telemetry;
    release();
  }};
}
export function resetBrokerForTests() { connections().clear(); canvasLocks().clear(); resetLiveForTests(); }
