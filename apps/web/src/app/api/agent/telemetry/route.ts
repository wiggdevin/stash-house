import { randomUUID } from "node:crypto";
import { BrowserReportSchema, TelemetryQuery } from "@stash/schema";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
import { firstParams, guarded, readJson, rejectForeignCaller } from "@/library/server/http";
import { localLogHost, telemetry } from "@/agent-server/telemetry";

export const dynamic = "force-dynamic";
const path = "/api/agent/telemetry";
const headers = {"cache-control":"private, no-store"};
function owner(req: Request) {
  const host = req.headers.get("host");
  if (!localLogHost(host) || req.headers.has("authorization") || rejectForeignCaller(req)) return null;
  const scope = requestStoreScope(req);
  return scope.role==="owner" ? telemetry(scope.workspaceId) : null;
}
const denied = () => Response.json({error:"Local owner required"},{status:403});
const invalid = (field: PropertyKey|undefined) => Response.json({error:"Invalid or missing "+String(field??"body")},{status:400});

export const POST = scopedRoute(path,"POST",guarded(async (req: Request) => {
  const log = owner(req);
  if (!log) return denied();
  const parsed = BrowserReportSchema.safeParse(await readJson(req,16384));
  if (!parsed.success) return invalid(parsed.error.issues[0]?.path[0]);
  const {agent,model,canvasId,...report} = parsed.data;
  const run = randomUUID();
  log.start({id:run,door:"browser",driver:agent??"browser",model:model??"unknown",scope:canvasId?"canvas:"+canvasId:"library"});
  const id = log.report(run,report);
  log.finish(run,"finished");
  return Response.json({id},{status:201,headers});
}));

export const GET = scopedRoute(path,"GET",guarded(async (req: Request) => {
  const log = owner(req);
  if (!log) return denied();
  const parsed = TelemetryQuery.safeParse(firstParams(new URL(req.url).searchParams));
  if (!parsed.success) return invalid(parsed.error.issues[0]?.path[0]);
  const records = log.list(parsed.data);
  return parsed.data.format==="jsonl"
    ? new Response(records.map(r=>JSON.stringify(r)+"\n").join(""),{headers:{...headers,"content-type":"application/x-ndjson"}})
    : Response.json({records},{headers});
}));
export const OPTIONS = scopedOptions(path);
