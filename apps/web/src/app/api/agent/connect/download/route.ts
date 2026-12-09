import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { repoRoot } from "@stash/data/config";
import { connectGuard } from "@/agent-server/connect/http";
export const dynamic="force-dynamic";
async function GET(req:Request){
  const blocked=connectGuard(req);if(blocked)return blocked;
  try{
    const bytes=await readFile(join(repoRoot(),"tools/agent-connect/dist/stash-house-companion.zip"));
    return new Response(new Uint8Array(bytes),{headers:{"content-type":"application/zip","content-disposition":"attachment; filename=stash-house-companion.zip","cache-control":"no-store","x-content-type-options":"nosniff","x-checksum-sha256":createHash("sha256").update(bytes).digest("hex")}});
  }catch{return Response.json({error:"Companion package not built"},{status:404});}
}

const scopedGET = scopedRoute("/api/agent/connect/download", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/agent/connect/download");
