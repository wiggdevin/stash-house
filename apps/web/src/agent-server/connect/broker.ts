/** Local V2 connection broker. No provider credentials or raw bearer tokens are stored. */
import { createHash, randomBytes } from "node:crypto";
import { AgentScopeSchema, type AgentScope, type AgentToolName } from "@stash/schema";
import type { RemoteBudget } from "@stash/agent/remote";
import { z } from "zod";

const DAY = 24 * 60 * 60_000;
const JOB_TTL = 15 * 60_000;
export const CONNECT_TOOLS = [
  "search_library", "get_item", "list_boards", "get_board", "get_canvas", "get_selection", "get_card",
  "place_item", "move_nodes", "resize_node", "explode_node", "create_section",
  "create_frame", "add_text", "add_shape", "add_layer", "set_style", "set_text", "replace_image", "apply_palette", "layout_frame",
  "add_card", "update_card", "add_card_row", "set_card_row",
] as const satisfies readonly AgentToolName[];
export const CREATE = z.strictObject({ action: z.literal("create"), name: z.string().trim().min(1).max(60), kind: z.enum(["mcp","companion"]), scope: AgentScopeSchema });
export const MANAGE = z.discriminatedUnion("action", [
  CREATE,
  z.strictObject({ action: z.literal("revoke"), id: z.string().regex(/^[a-f0-9]{32}$/) }),
  z.strictObject({ action: z.literal("send"), id: z.string().regex(/^[a-f0-9]{32}$/), message: z.string().trim().min(1).max(4000) }),
  z.strictObject({ action: z.literal("cancel"), id: z.string().regex(/^[a-f0-9]{32}$/) }),
]);
export const WORKER = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("poll") }),
  z.strictObject({ action: z.literal("approve"), jobId: z.string().regex(/^[a-f0-9]{32}$/) }),
  z.strictObject({ action: z.literal("status"), jobId: z.string().regex(/^[a-f0-9]{32}$/) }),
  z.strictObject({ action: z.literal("finish"), jobId: z.string().regex(/^[a-f0-9]{32}$/), ok: z.boolean(), text: z.string().max(32000) }),
]);
type Job = { id: string; message: string; status: "queued"|"awaiting"|"running"|"done"|"error"|"cancelled"; text: string; expires: number; runHash?: string };
type Connection = {
  id: string; ownerHash: string; tokenHash: string; name: string; kind: "mcp"|"companion"; scope: AgentScope;
  expires: number; lastSeen: number | null; job?: Job; history: {message:string;text:string}[]; requests:number; calls: number; busy: boolean; queued:number; tail?:Promise<void>; budget: RemoteBudget;
};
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
export class ConnectError extends Error { constructor(readonly status: number, message: string) { super(message); } }
function sweep() {
  const now = Date.now();
  for (const [id, c] of connections()) {
    if (c.expires <= now) { connections().delete(id); continue; }
    if (c.job && c.job.expires <= now && ["running","queued","awaiting"].includes(c.job.status)) {
      c.job.status = "error"; c.job.text = "Connection request expired."; delete c.job.runHash;
    }
  }
}
export function browserOwner(req: Request): { owner: string; cookie?: string } {
  const value = req.headers.get("cookie")?.split(";").map(s => s.trim()).find(s => s.startsWith(COOKIE + "="))?.slice(COOKIE.length+1);
  if (value && TOKEN.test(value)) return { owner: hash(value) };
  const secret = makeToken();
  return { owner: hash(secret), cookie: `${COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/api/agent/connect; Max-Age=86400${new URL(req.url).protocol === "https:" ? "; Secure" : ""}` };
}
function publicConnection(c: Connection) {
  const job = c.job;
  return { id: c.id, name: c.name, kind: c.kind, scope: c.scope, expires: c.expires, lastSeen: c.lastSeen,
    history:c.history, job: job ? { id: job.id, message: job.message, status: job.status, text: job.text } : null };
}
export function list(owner: string) {
  sweep(); return [...connections().values()].filter(c => c.ownerHash === owner).map(publicConnection);
}
function own(owner: string, id: string): Connection {
  sweep(); const c = connections().get(id);
  if (!c || c.ownerHash !== owner) throw new ConnectError(404, "Connection not found");
  return c;
}
export function manage(owner: string, input: z.infer<typeof MANAGE>) {
  if (input.action === "create") {
    sweep();
    if (connections().size >= 64 || list(owner).length >= 8) throw new ConnectError(429, "Connection limit reached");
    const token = makeToken();
    const c: Connection = { id: id(), ownerHash: owner, tokenHash: hash(token), name: input.name, kind: input.kind,
      scope: input.scope, expires: Date.now()+DAY, lastSeen: null, history:[], requests:0, calls: 0, busy: false, queued:0, budget: {generations:0,removals:0,maker:{}} };
    connections().set(c.id,c); return { connection: publicConnection(c), token };
  }
  const c = own(owner,input.id);
  if (input.action === "revoke") { connections().delete(c.id); return { revoked: true }; }
  if (input.action === "cancel") {
    if (c.job && ["queued","awaiting","running"].includes(c.job.status)) { c.job.status="cancelled"; delete c.job.runHash; }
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
export function authenticate(req: Request, kind: "mcp"|"companion"): Connection {
  sweep(); const digest = bearer(req);
  for (const c of connections().values()) {
    if (kind === "companion" && c.kind === "companion" && c.tokenHash === digest) return c;
    if (kind === "mcp" && ((c.kind === "mcp" && c.tokenHash === digest) || (c.kind === "companion" && c.job?.status === "running" && c.job.runHash === digest))) return c;
  }
  throw new ConnectError(401,"Connection is expired or revoked");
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
    c.calls=0; c.requests=0; c.budget={generations:0,removals:0,maker:{}};
    return {token};
  }
  if(input.ok&&job.status!=="running")throw new ConnectError(409,"Request has not been approved");
  delete job.runHash; job.status=input.ok ? "done":"error"; job.text=input.text;
  return { ok:true };
}
/** Bounded per-connection and per-canvas FIFO: canvas cap checks and writes are sequential across pairings, and authorization is rechecked after waiting. */
export async function beginMcp(req:Request, isCall:boolean) {
  const c=authenticate(req,"mcp");
  if(c.queued>=4)throw new ConnectError(429,"Too many concurrent requests");
  if(c.requests>=500 || (isCall && c.calls>=120))throw new ConnectError(429,"Request limit reached; reconnect");
  c.requests++; if(isCall)c.calls++;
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
  return {connection:c,release};
}
export function resetBrokerForTests() { connections().clear(); canvasLocks().clear(); }
