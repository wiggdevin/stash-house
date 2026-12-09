// @vitest-environment node
import { mkdirSync, mkdtempSync, existsSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { getIdentityStore, getStore, ensurePersonalOwner } from "@stash/data";
import { FIXTURES } from "@stash/schema/fixtures";
import { sweepUploadsSometimes } from "@/library/server/upload-sweep";

it("keeps aged uploads referenced by either workspace, but removes an actual orphan",()=>{
  const root=resolve(process.cwd(),"../../.tmp/data-slice2");
  mkdirSync(root,{recursive:true});
  const dir=mkdtempSync(join(root,"upload-sweep-"));
  vi.stubEnv("STASH_DB",join(dir,"stash.db"));
  vi.stubEnv("STASH_STORE_MEDIA",join(dir,"store"));
  const identity=getIdentityStore(), a=ensurePersonalOwner(identity);
  identity.db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
  identity.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)").run(a.userId);
  const b={workspaceId:"other",userId:a.userId};
  const paths=[a,b,a].map(scope=>join(dir,"store","workspaces",scope.workspaceId,"uploads"));
  for(const abs of paths) mkdirSync(abs,{recursive:true});
  const names=["a","b","c"].map(c=>`u_${c.repeat(32)}.png`);
  const old=new Date(Date.now()-48*60*60*1000);
  const sweepKey=Symbol.for("stash.uploads.lastSweep"), g=globalThis as Record<symbol,unknown>;
  delete g[sweepKey];
  try {
    for(const [i,name] of names.entries()){ const path=join(paths[i]!,name);writeFileSync(path,"synthetic upload");utimesSync(path,old,old); identity.db.prepare("INSERT INTO uploads VALUES (?,?,?,?,?,?,?,?)").run(i===1?b.workspaceId:a.workspaceId,name,"uploads/"+name,a.userId,"image",16,old.toISOString(),"ready"); }
    [a,b].forEach((scope,i)=>{
      const media={root:"store" as const,path:`uploads/${names[i]!}`};
      getStore(scope).putItem({...FIXTURES.image,id:`u_${String(i+1).repeat(32)}`,cover:{media,width:1,height:1},payload:{media,width:1,height:1}} as never);
    });
    sweepUploadsSometimes(a);
    expect(existsSync(join(paths[0]!,names[0]!))).toBe(true);
    expect(existsSync(join(paths[1]!,names[1]!))).toBe(true);
    expect(existsSync(join(paths[2]!,names[2]!))).toBe(false);
  } finally { delete g[sweepKey];getStore(a).close();vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true}); }
});
