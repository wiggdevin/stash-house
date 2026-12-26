import { mkdirSync,writeFileSync,lstatSync,readdirSync,unlinkSync,rmdirSync } from "node:fs";
import { dirname,join } from "node:path";
import { assertOutsideDataHome,defaultStorePath } from "@stash/data";

/** Chat runs (r_) and motion runs (mr_) share the folder; each sweeps only its own. */
export type RunKind="r"|"mr";
const RUN_ID={r:/^r_[a-f0-9]{32}$/,mr:/^mr_[a-f0-9]{32}$/} as const;
/** Private to the web OS user. The local OS principal itself is trusted. */
function root() {
  const path=assertOutsideDataHome(join(dirname(defaultStorePath()),"agent-run-credentials"),"agent credentials");
  mkdirSync(path,{recursive:true,mode:0o700});
  const stat=lstatSync(path);
  if(!stat.isDirectory()||stat.mode%512!==0o700||stat.uid!==process.getuid?.())throw new Error("unsafe credential directory");
  return path;
}
export function createRunCredential(token:string,runId:string,kind:RunKind="r") {
  if(!RUN_ID[kind].test(runId))throw new Error("invalid run identity");
  const dir=join(root(),runId);
  mkdirSync(dir,{mode:0o700});
  const path=join(dir,"credential");
  try{writeFileSync(path,token,{flag:"wx",mode:0o600});}
  catch(e){rmdirSync(dir);throw e;}
  return path;
}
export function removeRunCredential(path:string) {
  try{unlinkSync(path);}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
  try{rmdirSync(dirname(path));}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
}
export function removeAbandonedRunCredentials(kind:RunKind="r") {
  const dir=root();
  for(const name of readdirSync(dir)){
    if(!RUN_ID[kind].test(name))continue;
    const sub=join(dir,name),stat=lstatSync(sub);
    if(stat.isDirectory()&&stat.uid===process.getuid?.()&&stat.mode%512===0o700)removeRunCredential(join(sub,"credential"));
  }
}
