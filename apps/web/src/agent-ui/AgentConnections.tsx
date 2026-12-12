"use client";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { appPath } from "@stash/schema";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link2, Monitor, Terminal, Trash2 } from "lucide-react";

type Connection={id:string;name:string;kind:"mcp"|"companion";scope:{type:"library"}|{type:"canvas";canvasId:string};expires:number;lastSeen:number|null;history:{message:string;text:string}[];job:{id:string;message:string;status:string;text:string}|null};
const route=appPath("/api/agent/connect");
async function call<T>(body?:unknown):Promise<T>{
  const res=await fetch(route,{...(body===undefined?{}:{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}),cache:"no-store"});
  const data=await res.json();if(!res.ok)throw Error(data.error??"Connection failed");return data;
}
export function AgentConnections({initialCanvas}:{initialCanvas:string}){
  const [connections,setConnections]=useState<Connection[]>([]);
  const [ready,setReady]=useState(false);const sequence=useRef(0);
  const [name,setName]=useState("My agent");const [kind,setKind]=useState<"mcp"|"companion">("mcp");
  const [canvas,setCanvas]=useState(initialCanvas);const [library,setLibrary]=useState(false);
  const [token,setToken]=useState<{value:string;kind:"mcp"|"companion"}|null>(null);
  const [error,setError]=useState("");const [busy,setBusy]=useState(false);
  const [drafts,setDrafts]=useState<Record<string,string>>({});
  const [selected,setSelected]=useState("");
  const draft=drafts[selected]??"";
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
    const load=()=>{const ticket=++sequence.current;return call<{connections:Connection[]}>().then(d=>{if(active&&ticket===sequence.current){setConnections(d.connections);setReady(true);}}).catch(()=>{if(active&&ticket===sequence.current)setError("Agent connections are not available.");});};
    void load();const timer=setInterval(load,1500);return()=>{active=false;clearInterval(timer);};
  },[]);
  async function action(body:unknown,onAccepted?:()=>void){
    setBusy(true);setError("");++sequence.current;
    try{const result=await call<{token?:string;connection?:Connection}>(body);
      onAccepted?.();
      if(result.token&&result.connection){setToken({value:result.token,kind:result.connection.kind});setSelected(result.connection.id);}
      const ticket=++sequence.current;const list=await call<{connections:Connection[]}>();if(ticket===sequence.current)setConnections(list.connections);
    }catch(e){setError(e instanceof Error?e.message:"Request failed");}finally{setBusy(false);}
  }
  const create=(e:FormEvent)=>{e.preventDefault();void action({action:"create",name,kind,scope:library?{type:"library"}:{type:"canvas",canvasId:canvas.trim()}});};
  const active=connections.find(c=>c.id===selected&&c.kind==="companion");
  const input="w-full rounded-lg border border-border bg-transparent px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-white/60";
  const button="rounded-lg bg-white px-4 py-2 text-sm font-medium text-black disabled:opacity-50";
  return <div className="mt-8 space-y-8">
    <form onSubmit={create} className="space-y-4 rounded-xl border border-border p-5">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {(["mcp","companion"] as const).map(k=><button key={k} type="button" aria-pressed={kind===k} onClick={()=>{setKind(k);setToken(null);}} className={"rounded-lg border p-4 text-left text-sm "+(kind===k?"border-white":"border-border")}>
          {k==="mcp"?<Terminal className="mb-2 size-5"/>:<Monitor className="mb-2 size-5"/>}
          <strong>{k==="mcp"?"Existing agent · MCP":"In-app chat · Companion"}</strong><p className="mt-1 text-xs text-muted-foreground">{k==="mcp"?"Connect Claude Code, Codex, Antigravity or Grok.":"Run an approved chat on your computer."}</p>
        </button>)}
      </div>
      <label className="block text-sm">Connection name<input className={input+" mt-1"} value={name} onChange={e=>setName(e.target.value)} maxLength={60} required/></label>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={library} onChange={e=>setLibrary(e.target.checked)}/>Library only (read-only)</label>
      {!library&&<label className="block text-sm">Canvas ID<input className={input+" mt-1"} value={canvas} onChange={e=>setCanvas(e.target.value)} required/></label>}
      <p className="text-xs text-muted-foreground">Agents can read references and create or edit their own canvas objects. No deletion or image-generation spend.</p>
      <button disabled={busy||!ready} className={button} type="submit"><Link2 className="mr-2 inline size-4"/>Create connection</button>
    </form>
    {token&&<section className="rounded-xl border border-border p-5 space-y-3">
      <h2 className="font-semibold">Connection token</h2><p className="text-xs text-muted-foreground">This is shown once. Treat it like a password. Do not paste it into chat or commit it.</p>
      <div className="flex gap-2"><input readOnly type="password" aria-label="Connection token" value={token.value} className={input}/><button className={button} onClick={()=>void navigator.clipboard.writeText(token.value)}>Copy</button></div>
      {token.kind==="mcp"?<><p className="text-sm">HTTP MCP endpoint</p><code className="block break-all text-xs">{origin}/api/agent/connect/mcp</code><p className="text-xs text-muted-foreground">Set STASH_CONNECT_TOKEN in your Claude Code, Codex or Grok client environment. Use the following configuration, replacing only the URL if needed. Never paste the token into a shell argument.</p><p className="text-xs font-medium">Claude Code · .mcp.json</p><pre className="overflow-auto rounded-lg bg-white/5 p-3 text-xs">{JSON.stringify({mcpServers:{stash:{type:"http",url:origin+appPath("/api/agent/connect/mcp"),headers:{Authorization:"Bearer ${STASH_CONNECT_TOKEN}"}}}},null,2)}</pre><p className="text-xs font-medium">Codex · config.toml</p><pre className="overflow-auto rounded-lg bg-white/5 p-3 text-xs">{`[mcp_servers.stash]\nurl = "${origin}/api/agent/connect/mcp"\nbearer_token_env_var = "STASH_CONNECT_TOKEN"`}</pre><p className="text-xs font-medium">Antigravity · mcp_config.json</p><pre className="overflow-auto rounded-lg bg-white/5 p-3 text-xs">{JSON.stringify({mcpServers:{stash:{serverUrl:origin+appPath("/api/agent/connect/mcp"),headers:{Authorization:"Bearer YOUR_STASH_CONNECTION_TOKEN"}}}},null,2)}</pre><p className="text-xs text-muted-foreground">Antigravity uses a local header value. Replace the placeholder only in a mode-600 local config; never commit it. The token expires after 24 hours.</p><p className="text-xs font-medium">Grok Build · config.toml</p><pre className="overflow-auto rounded-lg bg-white/5 p-3 text-xs">{`[mcp_servers.stash]\nurl = "${origin}/api/agent/connect/mcp"\nbearer_token_env_var = "STASH_CONNECT_TOKEN"`}</pre></>:<><p className="text-sm">Download and unzip the companion on your computer. With Node 24+ installed, open a terminal in that folder and run:</p><ScopedAnchor href={appPath("/api/agent/connect/download")} className="text-sm underline">Download companion (.zip)</ScopedAnchor><code className="block text-sm">node stash-house-companion.mjs</code><p className="text-xs text-muted-foreground">Enter {origin}, the token, and your preferred agent. Sign in to the CLI locally first. Approve each request in the terminal. Antigravity companion is experimental due to its vendor tool inventory.</p></>}
      <button className="text-xs text-muted-foreground underline" onClick={()=>setToken(null)}>Hide token</button>
    </section>}
    {error&&<p role="alert" className="text-sm text-red-400">{error}</p>}
    <section className="space-y-3"><h2 className="font-semibold">Your connections</h2>
      {connections.length===0&&<p className="text-sm text-muted-foreground">No connections yet.</p>}
      {connections.map(c=><div key={c.id} className="flex items-center gap-3 rounded-lg border border-border p-3">
        <div className="min-w-0 flex-1"><p className="truncate text-sm font-medium">{c.name}</p><p className="text-xs text-muted-foreground">{c.kind} · {c.scope.type==="canvas"?c.scope.canvasId:"Library"} · {((c.job?.status==="running"||c.job?.status==="awaiting")||c.lastSeen&&Date.now()-c.lastSeen<10000)?"Connected":"Not connected"}</p></div>
        {c.kind==="companion"&&<button className="text-sm underline" onClick={()=>setSelected(c.id)}>Chat</button>}
        <button aria-label={"Revoke "+c.name} disabled={busy} className="text-muted-foreground hover:text-white" onClick={()=>{setToken(null);void action({action:"revoke",id:c.id},()=>clearDraft(c.id));}}><Trash2 className="size-4"/></button>
      </div>)}
    </section>
    {active&&<section className="space-y-3 rounded-xl border border-border p-5"><h2 className="font-semibold">Chat with {active.name}</h2>
      {active.history.map((h,i)=><div key={i} className="space-y-2 border-b border-border pb-3 text-sm"><p className="whitespace-pre-wrap">{h.message}</p><p className="whitespace-pre-wrap rounded-lg bg-white/5 p-3">{h.text}</p></div>)}
      {active.job&&<div className="space-y-2 text-sm"><p className="whitespace-pre-wrap">{active.job.message}</p><p className="text-xs text-muted-foreground">{active.job.status==="awaiting"?"Waiting for your local approval":active.job.status}</p>{active.job.text&&<p className="whitespace-pre-wrap rounded-lg bg-white/5 p-3">{active.job.text}</p>}{active.job.status==="error"&&<p className="text-xs text-muted-foreground">A companion downloaded before Stash House added tools stops its runs. If this keeps happening, <ScopedAnchor href={appPath("/api/agent/connect/download")} className="underline">download the companion again</ScopedAnchor>.</p>}</div>}
      {active.job&&["queued","awaiting","running"].includes(active.job.status)?<button className={button} disabled={busy} onClick={()=>void action({action:"cancel",id:active.id})}>Cancel request</button>:(
        <form className="space-y-2" onSubmit={e=>{
          e.preventDefault();
          if(draft.trim())void action({action:"send",id:active.id,message:draft},()=>clearDraft(active.id,draft));
        }}>
          <textarea aria-label="Message" className={input} value={draft} onChange={e=>{
            const value=e.target.value;
            setDrafts(current=>({...current,[active.id]:value}));
          }} maxLength={4000} rows={3} required/>
          <button className={button} disabled={busy||!draft.trim()}>Send to my agent</button>
        </form>
      )}
    </section>}
  </div>;
}
