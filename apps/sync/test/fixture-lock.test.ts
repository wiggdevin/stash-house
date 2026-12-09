import { spawnSync } from "node:child_process";
import { existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync } from "node:fs";
import { dirname,join } from "node:path";
import { expect,it } from "vitest";
import { reserveTestPort } from "./fixture";

it("keeps a live PID lock and reclaims a dead PID lock",async()=>{
  const root=mkdtempSync(join(dirname(process.env.STASH_DB!),"test-port-lock-"));
  const dead=spawnSync(process.execPath,["-e",""]);
  expect(dead.status).toBe(0);
  const liveLock=join(root,"test-port-5540"),deadLock=join(root,"test-port-5541");
  for(const [lock,pid] of [[liveLock,process.pid],[deadLock,dead.pid]] as const){
    mkdirSync(lock);writeFileSync(join(lock,"pid-"+pid),String(pid));
  }
  const lease=await reserveTestPort(root);
  try{
    expect(lease.port).toBe(5541);
    expect(readFileSync(join(deadLock,"pid-"+process.pid),"utf8")).toBe(String(process.pid));
    expect(readFileSync(join(liveLock,"pid-"+process.pid),"utf8")).toBe(String(process.pid));
    expect(existsSync(join(deadLock,"pid-"+dead.pid))).toBe(false);
  }finally{lease.release();}
  expect(existsSync(deadLock)).toBe(false);
});
