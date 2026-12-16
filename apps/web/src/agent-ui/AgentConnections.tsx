"use client";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { appPath } from "@stash/schema";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Eye, Link2, Monitor, Terminal, Trash2 } from "lucide-react";
import { promptLimitText } from "./dock/Composer";
import { usePersonalReviews } from "./review/connect";
import { ReviewList } from "./review/Reviews";
import { SetupList } from "./setup/SetupList";

type Kind="mcp"|"companion"|"observer";
/** An observer has no task, history or job; live and observer pairings carry their canvas's shared goal. */
type Connection={id:string;name:string;kind:Kind;scope:{type:"library"}|{type:"canvas";canvasId:string};live?:boolean;seeImages?:boolean;pixels?:true;motion?:true;images?:{count:number;lastAt:number|null};task?:string|null;goal?:string|null;expires:number;lastSeen:number|null;history?:{message:string;text:string}[];job?:{id:string;message:string;status:string;text:string}|null};
const KIND_TEXT:Record<Kind,[string,string]>={
  mcp:["Existing agent · MCP","Connect Claude Code, Codex, Antigravity or Grok."],
  companion:["In-app chat · Companion","Run an approved chat on your computer."],
  observer:["Observer · read only","An MCP agent that reads your selection and goal on one canvas."],
};
const route=appPath("/api/agent/connect");
/** A list read that has not answered by then is given up, so a hung request cannot stop the polling. */
const LIST_TIMEOUT_MS=10_000;
const LIST_ERROR="Agent connections are not available.";
async function call<T>(body?:unknown,signal?:AbortSignal):Promise<T>{
  const res=await fetch(route,{...(body===undefined?{}:{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}),cache:"no-store",signal});
  const data=await res.json();if(!res.ok)throw Error(data.error??"Connection failed");return data;
}
export function AgentConnections({initialCanvas}:{initialCanvas:string}){
  const reviews = usePersonalReviews();
  const [connections,setConnections]=useState<Connection[]>([]);
  const [ready,setReady]=useState(false);const sequence=useRef(0);const reload=useRef(()=>{});
  const [name,setName]=useState("My agent");const [kind,setKind]=useState<Kind>("mcp");
  const [canvas,setCanvas]=useState(initialCanvas);const [library,setLibrary]=useState(false);const [live,setLive]=useState(false);const [task,setTask]=useState("");
  const [seeImages,setSeeImages]=useState(false);
  const imageHelpId=useId();
  const [pixels,setPixels]=useState(false);
  const [motion,setMotion]=useState(false);
  const picturesHelpId=useId();
  const motionHelpId=useId();
  function setPictures(checked:boolean){
    setSeeImages(false);
    setPixels(checked);
    if(!checked)setMotion(false);
  }
  const [taskEdit,setTaskEdit]=useState<{id:string;text:string}|null>(null);
  const [goalEdit,setGoalEdit]=useState<{canvasId:string;text:string}|null>(null);
  const [token,setToken]=useState<{id:string;value:string;kind:Kind;pixels?:true;motion?:true}|null>(null);
  const [error,setError]=useState("");const [busy,setBusy]=useState(false);
  const [drafts,setDrafts]=useState<Record<string,string>>({});
  const [revoking,setRevoking]=useState("");
  const [selected,setSelected]=useState("");
  const draft=drafts[selected]??"";
  const draftLimit=promptLimitText(draft,4000);
  const [origin,setOrigin]=useState("");
  function clearDraft(id:string,submitted?:string){
    setDrafts(current=>{
      if(submitted!==undefined&&current[id]!==submitted)return current;
      const next={...current};
      delete next[id];
      return next;
    });
  }
  useEffect(()=>{
    setOrigin(window.location.origin);let active=true;
    // One shared list read at a time, given up after LIST_TIMEOUT_MS. A poll skips while one is open; a read asked for
    // after a change drops the open read's answer and runs as soon as it ends.
    let open:AbortController|null=null;let again=false;
    const load=()=>{
      const ctrl=new AbortController();open=ctrl;const ticket=++sequence.current;
      const limit=setTimeout(()=>ctrl.abort(),LIST_TIMEOUT_MS);
      call<{connections:Connection[]}>(undefined,ctrl.signal).then(d=>{if(active&&ticket===sequence.current){setConnections(d.connections);setReady(true);setError(e=>e===LIST_ERROR?"":e);}}).catch(()=>{if(active&&ticket===sequence.current)setError(LIST_ERROR);}).finally(()=>{clearTimeout(limit);open=null;if(active&&again){again=false;load();}});
    };
    const poll=()=>{if(!open)load();};
    reload.current=()=>{if(!active)return;++sequence.current;if(open)again=true;else load();};
    poll();const timer=setInterval(poll,1500);return()=>{active=false;clearInterval(timer);open?.abort();};
  },[]);
  async function action(body:unknown,onAccepted?:()=>void){
    setBusy(true);setError("");++sequence.current;
    try{const result=await call<{token?:string;connection?:Connection}>(body);
      onAccepted?.();
      if(result.token&&result.connection){setToken({id:result.connection.id,value:result.token,kind:result.connection.kind,pixels:result.connection.pixels,motion:result.connection.motion});setSelected(result.connection.id);}
      reload.current();
    }catch(e){setError(e instanceof Error?e.message:"Request failed");}finally{setBusy(false);}
  }
  // Live selection is a personal, canvas MCP option; it is sent only when shown and ticked.
  // An observer is personal, for one canvas, and read only: no library scope, live switch or task.
  const observer=kind==="observer";
  const onLibrary=library&&!observer;
  const liveOption=reviews&&kind==="mcp"&&!library;
  const create=(e:FormEvent)=>{
    e.preventDefault();
    void action({
      action:"create",name,kind,scope:onLibrary?{type:"library"}:{type:"canvas",canvasId:canvas.trim()},
      ...(liveOption&&live?{live:true,...(task.trim()?{task}:{})}:{}),
      ...(liveOption&&seeImages?{seeImages:true}:{}),
      ...(observer&&pixels?{pixels:true,...(motion?{motion:true}:{})}:{}),
    },()=>{setTask("");setPictures(false);});
  };
  // The shared goal is the owner's own words for one canvas; it is only ever sent from the goal fields.
  const saveGoal=(canvasId:string,text:string)=>void action({action:"setLiveGoal",canvasId,goal:text},()=>setGoalEdit(null));
  const goals=new Map<string,{goal:string|null;names:string[]}>();
  for(const c of connections)if(c.scope.type==="canvas"&&(c.kind==="observer"||(c.kind==="mcp"&&c.live))){
    const g=goals.get(c.scope.canvasId)??{goal:c.goal??null,names:[]};g.names.push(c.name);goals.set(c.scope.canvasId,g);
  }
  // The task is the owner's own words for a live pairing; it is only ever sent from these fields.
  const saveTask=(id:string,text:string)=>void action({action:"setLiveTask",id,task:text},()=>setTaskEdit(null));
  const active=connections.find(c=>c.id===selected&&c.kind==="companion");
  const input="w-full min-w-0 rounded-lg border border-border bg-transparent px-3 py-2 text-sm";
  const button="shrink-0 rounded-lg bg-white px-4 py-2 text-sm font-medium text-black disabled:opacity-50";
  return <div className="agent-connections mt-8 space-y-8 wrap-anywhere">
    {reviews && ready && <ReviewList />}
    {reviews && ready && <SetupList />}
    <form onSubmit={create} className="space-y-4 rounded-xl border border-border p-5">
      <div className={"grid grid-cols-1 gap-3 "+(reviews?"sm:grid-cols-3":"sm:grid-cols-2")}>
        {(reviews?["mcp","companion","observer"] as const:["mcp","companion"] as const).map(k=><button key={k} type="button" aria-pressed={kind===k} onClick={()=>{if(k!==kind){setPictures(false);setToken(null);}setKind(k);}} className={"rounded-lg border p-4 text-left text-sm "+(kind===k?"border-white":"border-border")}>
          {k==="mcp"?<Terminal className="mb-2 size-5"/>:k==="companion"?<Monitor className="mb-2 size-5"/>:<Eye className="mb-2 size-5"/>}
          <strong>{KIND_TEXT[k][0]}</strong><p className="mt-1 text-xs text-muted-foreground">{KIND_TEXT[k][1]}</p>
        </button>)}
      </div>
      <label className="block text-sm">Connection name<input className={input+" mt-1"} value={name} onChange={e=>setName(e.target.value)} maxLength={60} required/></label>
      {!observer&&<label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={library} onChange={e=>{setLibrary(e.target.checked);setSeeImages(false);}}/>Library only (read-only)</label>}
      {!onLibrary&&<label className="block text-sm">Canvas ID<input className={input+" mt-1"} value={canvas} onChange={e=>{setCanvas(e.target.value);setPictures(false);}} required/></label>}
      {liveOption&&<><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={live} onChange={e=>setLive(e.target.checked)}/>Let this agent see what I select</label>
      <p className="text-xs text-muted-foreground">While this canvas is open here, the agent can read which objects you select and their reference roles and notes. It cannot edit them.</p>
      {live&&<label className="block text-sm">What should the agent help solve? (optional)<textarea className={input+" mt-1"} value={task} onChange={e=>setTask(e.target.value)} maxLength={2000} rows={2}/></label>}</>}
      {liveOption&&<><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={seeImages} onChange={e=>setSeeImages(e.target.checked)} aria-describedby={imageHelpId}/>Let this agent see images</label>
      <p id={imageHelpId} className="text-xs text-muted-foreground">The agent can request library images, video samples and frame previews on this canvas for 24 hours. A remote model may see them. Revoke to stop future requests.</p></>}
      {observer?<><p className="text-xs text-muted-foreground">While this canvas is open here, the observer can read which objects you select, their reference roles and notes, where each tab is looking and the canvas goal. It cannot edit the canvas.</p>
      <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={pixels} onChange={e=>setPictures(e.target.checked)} aria-describedby={picturesHelpId}/>Let this observer request pictures of selected frames</label>
      <p id={picturesHelpId} className="text-xs text-muted-foreground">Selecting a layer also shares its whole visible frame, including other layers and text. The observer can request pictures without another prompt for up to 24 hours. Revoke the connection to stop future requests. Pictures already sent cannot be recalled.</p>
      <label className={"flex min-h-11 items-center gap-2 text-sm"+(pixels?"":" text-muted-foreground")}><input type="checkbox" disabled={!pixels} checked={motion} onChange={e=>setMotion(e.target.checked)} aria-describedby={motionHelpId}/>Also allow timed previews of selected videos, GIFs and animated frames</label>
      <p id={motionHelpId} className="text-xs text-muted-foreground">{!pixels&&"Turn on pictures to allow timed previews. "}The observer can request previews without another prompt for up to 24 hours. The observer can see samples from the entire original clip, including footage you cropped, covered or trimmed out. A preview of an animated frame shows the whole frame over time, including layers that start outside the frame or are covered at rest. A remote model may process these images. Images already sent cannot be recalled. Revoke the connection to stop future requests.</p></>
      :<p className="text-xs text-muted-foreground">Agents can read references and create or edit their own canvas objects. No deletion or image-generation spend.</p>}
      <button disabled={busy||!ready} className={button} type="submit"><Link2 className="mr-2 inline size-4"/>Create connection</button>
    </form>
    {token&&<section className="rounded-xl border border-border p-5 space-y-3">
      <h2 className="font-semibold">Connection token</h2><p className="text-xs text-muted-foreground">This is shown once. Treat it like a password. Do not paste it into chat or commit it.</p>
      <div className="flex gap-2"><input readOnly type="password" aria-label="Connection token" value={token.value} className={input}/><button className={button} onClick={()=>void navigator.clipboard.writeText(token.value)}>Copy</button></div>
      {token.kind==="observer"&&<p className="text-sm">{token.pixels&&token.motion
        ?"This read-only connection offers get_live_canvas, view_live_selection, view_live_motion and view_live_frame_motion for one canvas. Pictures and timed previews come only from the active tab."
        :token.pixels
        ?"This read-only connection offers get_live_canvas and view_live_selection for one canvas. Pictures come only from the active tab."
        :"This connection is read only: it offers only get_live_canvas for its one canvas, and nothing it sends can change the canvas."}</p>}
      {token.kind!=="companion"?<><p className="text-sm">HTTP MCP endpoint</p><code className="block break-all text-xs">{origin}/api/agent/connect/mcp</code><p className="text-xs text-muted-foreground">Set STASH_CONNECT_TOKEN in your Claude Code, Codex or Grok client environment. Use the following configuration, replacing only the URL if needed. Never paste the token into a shell argument.</p><p className="text-xs font-medium">Claude Code · .mcp.json</p><pre className="overflow-auto rounded-lg bg-white/5 p-3 text-xs">{JSON.stringify({mcpServers:{stash:{type:"http",url:origin+appPath("/api/agent/connect/mcp"),headers:{Authorization:"Bearer ${STASH_CONNECT_TOKEN}"}}}},null,2)}</pre><p className="text-xs font-medium">Codex · config.toml</p><pre className="overflow-auto rounded-lg bg-white/5 p-3 text-xs">{`[mcp_servers.stash]\nurl = "${origin}/api/agent/connect/mcp"\nbearer_token_env_var = "STASH_CONNECT_TOKEN"`}</pre><p className="text-xs font-medium">Antigravity · mcp_config.json</p><pre className="overflow-auto rounded-lg bg-white/5 p-3 text-xs">{JSON.stringify({mcpServers:{stash:{serverUrl:origin+appPath("/api/agent/connect/mcp"),headers:{Authorization:"Bearer YOUR_STASH_CONNECTION_TOKEN"}}}},null,2)}</pre><p className="text-xs text-muted-foreground">Antigravity uses a local header value. Replace the placeholder only in a mode-600 local config; never commit it. The token expires after 24 hours.</p><p className="text-xs font-medium">Grok Build · config.toml</p><pre className="overflow-auto rounded-lg bg-white/5 p-3 text-xs">{`[mcp_servers.stash]\nurl = "${origin}/api/agent/connect/mcp"\nbearer_token_env_var = "STASH_CONNECT_TOKEN"`}</pre></>:<><p className="text-sm">Download and unzip the companion on your computer. With Node 24+ installed, open a terminal in that folder and run:</p><ScopedAnchor href={appPath("/api/agent/connect/download")} className="text-sm underline">Download companion (.zip)</ScopedAnchor><code className="block text-sm">node stash-house-companion.mjs</code><p className="text-xs text-muted-foreground">Enter {origin}, the token, and your preferred agent. Sign in to the CLI locally first. Approve each request in the terminal. Antigravity companion is experimental due to its vendor tool inventory.</p></>}
      <button className="text-xs text-muted-foreground underline" onClick={()=>setToken(null)}>Hide token</button>
    </section>}
    {error&&<p role="alert" className="text-sm text-red-400">{error}</p>}
    {goals.size>0&&<section className="space-y-3"><h2 className="font-semibold">Canvas goals</h2>
      <p className="text-xs text-muted-foreground">One goal per canvas, read by your live and observer connections on it as your own words. It is cleared when the last of them ends.</p>
      {[...goals].map(([canvasId,g])=><div key={canvasId} className="flex items-start gap-3 rounded-lg border border-border p-3">
        <div className="min-w-0 flex-1"><p className="truncate text-sm font-medium">{canvasId}</p>
          {g.goal&&goalEdit?.canvasId!==canvasId&&<p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{g.goal}</p>}
          <p className="mt-1 text-xs text-muted-foreground">Received by {g.names.join(", ")}</p>
          {goalEdit?.canvasId===canvasId&&<form className="mt-2 space-y-2" onSubmit={e=>{e.preventDefault();saveGoal(canvasId,goalEdit.text);}}>
            <textarea aria-label={"Goal for "+canvasId} className={input} value={goalEdit.text} onChange={e=>setGoalEdit({canvasId,text:e.target.value})} maxLength={2000} rows={2}/>
            <div className="flex gap-3"><button className={button} disabled={busy}>Save goal</button><button type="button" className="text-xs text-muted-foreground underline" disabled={busy} onClick={()=>saveGoal(canvasId,"")}>Clear goal</button></div>
          </form>}</div>
        {goalEdit?.canvasId!==canvasId&&<button aria-label={"Edit goal for "+canvasId} className="text-sm underline" onClick={()=>setGoalEdit({canvasId,text:g.goal??""})}>Goal</button>}
      </div>)}
    </section>}
    <section className="space-y-3"><h2 className="font-semibold">Your connections</h2>
      {connections.length===0&&<p className="text-sm text-muted-foreground">No connections yet.</p>}
      {connections.map(c=>revoking===c.id?<div key={c.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-border p-3">
        <p className="min-w-0 grow basis-full wrap-anywhere text-sm font-medium sm:basis-auto">Revoke {c.name}?</p>
        <button autoFocus disabled={busy} className="text-sm underline" onClick={()=>setRevoking("")}>Keep connection</button>
        <button disabled={busy} className={button} onClick={()=>{
          // The shown-once token goes only with its own connection, and only once the revoke is accepted.
          void action({action:"revoke",id:c.id},()=>{clearDraft(c.id);setRevoking("");setToken(t=>t?.id===c.id?null:t);});
        }}>Confirm revoke</button>
      </div>:<div key={c.id} className="flex items-center gap-3 rounded-lg border border-border p-3">
        <div className="min-w-0 flex-1"><p className="truncate text-sm font-medium">{c.name}</p><p className="text-xs text-muted-foreground">{c.kind} · {c.scope.type==="canvas"?c.scope.canvasId:"Library"}{c.live?" · sees your selection":""}{c.kind==="mcp"&&c.scope.type==="canvas"&&(c.seeImages?" · Images on":" · Images off")}{c.kind==="observer"?" · read only":""} · {((c.job?.status==="running"||c.job?.status==="awaiting")||c.lastSeen&&Date.now()-c.lastSeen<10000)?"Connected":"Not connected"}</p>
          {c.kind==="observer"&&c.pixels&&c.images&&<p className="mt-1 text-xs text-muted-foreground">
            Pictures on · {c.motion&&"Motion previews on · "}{c.images.count} {c.motion?"image":"picture"}{c.images.count!==1&&"s"} returned
            {c.images.count>0&&c.images.lastAt!==null&&" · Last returned "+new Date(c.images.lastAt).toLocaleString()}
          </p>}
          {c.live&&c.task&&taskEdit?.id!==c.id&&<p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{c.task}</p>}
          {c.live&&taskEdit?.id===c.id&&<form className="mt-2 space-y-2" onSubmit={e=>{e.preventDefault();saveTask(c.id,taskEdit.text);}}>
            <textarea aria-label={"Task for "+c.name} className={input} value={taskEdit.text} onChange={e=>setTaskEdit({id:c.id,text:e.target.value})} maxLength={2000} rows={2}/>
            <div className="flex gap-3"><button className={button} disabled={busy}>Save task</button><button type="button" className="text-xs text-muted-foreground underline" disabled={busy} onClick={()=>saveTask(c.id,"")}>Clear task</button></div>
          </form>}</div>
        {c.live&&taskEdit?.id!==c.id&&<button aria-label={"Edit task for "+c.name} className="text-sm underline" onClick={()=>setTaskEdit({id:c.id,text:c.task??""})}>Task</button>}
        {c.kind==="companion"&&<button className="text-sm underline" onClick={()=>setSelected(c.id)}>Chat</button>}
        <button aria-label={"Revoke "+c.name} disabled={busy} className="grid place-items-center text-muted-foreground hover:text-white" onClick={()=>setRevoking(c.id)}><Trash2 className="size-4"/></button>
      </div>)}
    </section>
    {active&&<section className="space-y-3 rounded-xl border border-border p-5"><h2 className="font-semibold">Chat with {active.name}</h2>
      {(active.history??[]).map((h,i)=><div key={i} className="space-y-2 border-b border-border pb-3 text-sm"><p className="whitespace-pre-wrap">{h.message}</p><p className="whitespace-pre-wrap rounded-lg bg-white/5 p-3">{h.text}</p></div>)}
      {active.job&&<div className="space-y-2 text-sm"><p className="whitespace-pre-wrap">{active.job.message}</p><p className="text-xs text-muted-foreground">{active.job.status==="awaiting"?"Waiting for your local approval":active.job.status}</p>{active.job.text&&<p className="whitespace-pre-wrap rounded-lg bg-white/5 p-3">{active.job.text}</p>}{active.job.status==="error"&&<p className="text-xs text-muted-foreground">A companion downloaded before Stash House added tools stops its runs. If this keeps happening, <ScopedAnchor href={appPath("/api/agent/connect/download")} className="underline">download the companion again</ScopedAnchor>.</p>}</div>}
      {active.job&&["queued","awaiting","running"].includes(active.job.status)?<button className={button} disabled={busy} onClick={()=>void action({action:"cancel",id:active.id})}>Cancel request</button>:(
        <form className="space-y-2" onSubmit={e=>{
          e.preventDefault();
          if(draft.trim()&&!draftLimit.over)void action({action:"send",id:active.id,message:draft},()=>clearDraft(active.id,draft));
        }}>
          <textarea aria-label="Message" aria-invalid={draftLimit.over||undefined} className={input} value={draft} onChange={e=>{
            const value=e.target.value;
            setDrafts(current=>({...current,[active.id]:value}));
          }} rows={3} required/>
          {draftLimit.text&&<p role={draftLimit.over?"alert":"status"} className={"text-xs tabular-nums "+(draftLimit.over?"text-amber-200":"text-muted-foreground")}>{draftLimit.text}</p>}
          <button className={button} disabled={busy||!draft.trim()||draftLimit.over}>Send to my agent</button>
        </form>
      )}
    </section>}
  </div>;
}
