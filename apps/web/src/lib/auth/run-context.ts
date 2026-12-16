import type { RunContext } from "@stash/schema";
import { getIdentityStore, verifyAgentRun } from "@stash/data";
import type { GoogleAuthConfig } from "./config";

/** Match the canonical unprefixed operation, not the public route's HEAD/OPTIONS inheritance. */
const segment = "[A-Za-z0-9_.:%-]+";
const grantPath = /^\/api\/canvases\/([A-Za-z0-9_-]{1,128})\/sync-grant$/;
const operations: {method:string; pattern:RegExp; route:string; tools?:string[]}[] = [
  {method:"GET",pattern:/^\/api\/items$/,route:"/api/items",tools:["search_library","get_board"]},
  {method:"GET",pattern:new RegExp(`^/api/items/${segment}$`),route:"/api/items/[id]",tools:["get_item","place_item","get_selection"]},
  {method:"GET",pattern:new RegExp(`^/api/items/${segment}/doc$`),route:"/api/items/[id]/doc",tools:["get_item"]},
  {method:"GET",pattern:/^\/api\/boards$/,route:"/api/boards",tools:["list_boards"]},
  {method:"GET",pattern:new RegExp(`^/api/boards/${segment}$`),route:"/api/boards/[id]",tools:["get_board"]},
  {method:"POST",pattern:/^\/api\/agent\/view$/,route:"/api/agent/view",tools:["view_items"]},
  {method:"GET",pattern:/^\/api\/agent\/history$/,route:"/api/agent/history",tools:["get_canvas_history"]},
  {method:"POST",pattern:/^\/api\/web-references\/search$/,route:"/api/web-references/search",tools:["search_web_references"]},
  {method:"POST",pattern:grantPath,route:"/api/canvases/[canvasId]/sync-grant"},
];
export function runMarked(req:Request):boolean {
  return req.headers.has("x-stash-agent-run") || req.headers.has("x-stash-agent-credential");
}
export function runOnlyPath(path:string):boolean {
  return path==="/api/agent/view" || path==="/api/agent/history" || path==="/api/web-references/search";
}
export function runOperation(req:Request):typeof operations[number] | undefined {
  const url=new URL(req.url);
  const op=operations.find(o=>o.method===req.method && o.pattern.test(url.pathname));
  if (!op) return;
  // "agent": search_library's ranked search (Spec 1A); it reads the same rows. "similarTo": search_library's "more like
  // this" (Spec 3B2b), the same scoped rows; the route takes it with limit only. "threadId": get_canvas_history's filter.
  const allowed = op.route==="/api/items" ? new Set(["q","kind","board","favorite","limit","cursor","sort","agent","similarTo"]) : op.route==="/api/agent/history" ? new Set(["threadId"]) : new Set<string>();
  const seen=new Set<string>();
  for(const key of url.searchParams.keys()){
    if(!allowed.has(key)||seen.has(key))return;
    seen.add(key);
  }
  return op;
}

/** Transport checks corroborate the proof; no proxy marker or forwarded field is authority. */
export function resolveRunContext(req:Request,cfg:GoogleAuthConfig):RunContext|null {
  try {
    const host="127.0.0.1:"+cfg.webPort;
    const h=req.headers;
    if(h.get("host")!==host || h.has("cookie") || h.has("origin") || h.has("authorization") ||
      h.has("x-stash-workspace") || h.has("forwarded"))return null;
    const forwarding:Record<string,string>={"x-forwarded-host":host,"x-forwarded-port":cfg.webPort,"x-forwarded-proto":"http","x-forwarded-for":"127.0.0.1"};
    for(const name of h.keys()){
      if(name.startsWith("sec-fetch-")||name.startsWith("tailscale-"))return null;
      if(name.startsWith("x-forwarded-")&&h.get(name)!==forwarding[name])return null;
    }
    if([...h.keys()].some(n=>n.startsWith("x-forwarded-"))&&Object.keys(forwarding).some(n=>h.get(n)!==forwarding[n]))return null;
    const op=runOperation(req), id=h.get("x-stash-agent-run"), token=h.get("x-stash-agent-credential");
    if(!op||!id||!token)return null;
    const actor=verifyAgentRun(getIdentityStore(),id,token);
    if(!actor||!actor.sessionId)return null;
    if(op.tools&&!op.tools.some(n=>actor.tools.includes(n)))return null;
    // similarTo is search_library's "more like this" only: a run that holds get_board alone may not send it.
    if(op.route==="/api/items"&&new URL(req.url).searchParams.has("similarTo")&&!actor.tools.includes("search_library"))return null;
    if(op.pattern===grantPath && grantPath.exec(new URL(req.url).pathname)?.[1]!==actor.canvasId)return null;
    return Object.freeze({...actor,tools:[...actor.tools],sessionId:actor.sessionId,credentialKind:"run",role:"owner"});
  } catch {return null;}
}
