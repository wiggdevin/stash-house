import { ConnectError } from "./broker";
import { rejectForeignCaller } from "@/library/server/http";
export function connectGuard(req:Request): Response | null {
  if (process.env.STASH_ENABLE_BYOA !== "1") return Response.json({error:"Not enabled"},{status:404});
  return rejectForeignCaller(req);
}
export function connectError(e:unknown):Response {
  const status=e instanceof ConnectError ? e.status : 500;
  return Response.json({error:e instanceof ConnectError ? e.message : "Connection request failed"},{
    status,headers:{"cache-control":"no-store",...(e instanceof ConnectError?e.headers:{}),...(status===401?{"www-authenticate":"Bearer"}:{})},
  });
}
export function reply(data:unknown,cookie?:string) {
  return Response.json(data,{headers:{"cache-control":"no-store",...(cookie?{"set-cookie":cookie}:{})}});
}
