import { DatabaseSync } from "node:sqlite";
import { existsSync,mkdirSync,readdirSync,rmdirSync,unlinkSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { CANVAS_UPDATE_SCHEMA, getIdentityStore, getStore, ensurePersonalOwner, mintSyncGrant, checkSyncGrant } from "@stash/data";
import { canvasDocName } from "@stash/doc";
import { startSyncServer,type SyncServerOptions,type SyncServerHandle } from "../src/server";

export function fixtureGrant(canvasId:string){
  const identity=getIdentityStore(),scope=ensurePersonalOwner(identity);
  getStore(scope).registerCanvas(canvasId,canvasId);
  const grant=mintSyncGrant(identity,{...scope,canvasId,purpose:"browser",sessionId:null,jobId:null},"open")!;
  return {...grant,name:canvasDocName(scope.workspaceId,canvasId),checked:checkSyncGrant(identity,grant.token,"open")!};
}

/** Reclaim only a known dead owner; an empty or unknown lock stays busy. */
function reclaimDeadLock(lock:string):boolean{
  let entries:string[];
  try{entries=readdirSync(lock);}
  catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return true;throw error;}
  if(entries.length!==1||!/^pid-[1-9][0-9]*$/.test(entries[0]!))return false;
  const owner=entries[0]!,pid=Number(owner.slice(4));
  if(!Number.isSafeInteger(pid))return false;
  try{process.kill(pid,0);return false;}
  catch(error){if((error as NodeJS.ErrnoException).code!=="ESRCH")return false;}
  // The owner-specific filename prevents a competing reclaimer from removing a new owner's lock.
  try{unlinkSync(join(lock,owner));}
  catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return false;throw error;}
  rmdirSync(lock);
  return true;
}

/**
 * One lock folder for the machine: every checkout and worktree listens on the same six ports, so a lock inside one
 * checkout cannot stop a second checkout from taking a port in use (EADDRINUSE in parallel worktree checks, 2026-12-14).
 * A fixed path, not os.tmpdir(): the web tests give every test file its own TMPDIR (`apps/web/test/isolated-data.ts`),
 * so a folder under it is one lock set per file and locks nothing (16 web files failed the same day).
 */
export function testPortRoot():string{return "/tmp/stash-house-test-ports";}
/** All test listeners use one of the six isolated ports, never an ephemeral or live port (three starved 14 web suites: Gate 1 check, 2026-12-11). */
export async function reserveTestPort(root=testPortRoot()):Promise<{port:number;release:()=>void}>{
  mkdirSync(root,{recursive:true});
  const deadline=Date.now()+30_000;
  while(Date.now()<deadline){
    for(const port of [5540,5541,5542,5543,5544,5545]){
      const lock=join(root,"test-port-"+port);
      try{mkdirSync(lock);}
      catch(error){
        if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;
        if(!reclaimDeadLock(lock))continue;
        try{mkdirSync(lock);}
        catch(race){if((race as NodeJS.ErrnoException).code==="EEXIST")continue;throw race;}
      }
      const owner=join(lock,"pid-"+process.pid);
      writeFileSync(owner,String(process.pid),{flag:"wx"});
      return {port,release:()=>{unlinkSync(owner);rmdirSync(lock);}};
    }
    await new Promise(r=>setTimeout(r,100));
  }
  throw new Error("isolated test ports unavailable");
}
export async function startTestSync(opts:Omit<SyncServerOptions,"port">):Promise<SyncServerHandle>{
  const identity=opts.identity??getIdentityStore();
  if(!existsSync(opts.dbPath)){
    const db=new DatabaseSync(opts.dbPath);db.exec(CANVAS_UPDATE_SCHEMA);db.close();
  }
  const lease=await reserveTestPort();
  try{
    const server=await startSyncServer({...opts,identity,port:lease.port});
    let stopped=false;
    return {...server,async stop(){if(stopped)return;stopped=true;try{await server.stop();}finally{lease.release();}}};
  }catch(e){lease.release();throw e;}
}

export async function withFixtureDoc<T>(hocus:SyncServerHandle["hocuspocus"],canvasId:string,fn:(doc:import("yjs").Doc)=>T):Promise<T>{
  const {withDoc}=await import("../src/server");
  const grant=fixtureGrant(canvasId);
  return withDoc(hocus,grant.name,grant.checked,fn);
}
