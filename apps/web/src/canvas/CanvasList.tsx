"use client";
import { useState,type FormEvent } from "react";
import Link from "@/lib/auth/scoped-link";
import { canvasApiPath,type CanvasAuthority } from "./sync-grant";

export function CanvasList({initial,authority}:{initial:{id:string;title:string}[];authority:CanvasAuthority}){
  const [canvases,setCanvases]=useState(initial),[title,setTitle]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState("");
  async function create(e:FormEvent){
    e.preventDefault();
    if(busy||!title.trim())return;
    setBusy(true);setError("");
    const row={id:crypto.randomUUID(),title:title.trim()};
    try{
      const response=await fetch(canvasApiPath(authority.workspaceId,authority.mode),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(row)});
      if(!response.ok)throw new Error("Could not create canvas");
      setCanvases(list=>[...list,row]);setTitle("");
    }catch{setError("Could not create canvas. Try again.");}
    finally{setBusy(false);}
  }
  return <main className="mx-auto max-w-3xl px-6 py-16 space-y-8 text-white">
    <Link href="/" className="inline-flex min-h-11 items-center text-gray-400 hover:text-white">Back to library</Link>
    <h1 className="text-4xl">Canvases</h1>
    <form onSubmit={create} className="flex flex-wrap gap-3">
      <input required maxLength={200} aria-label="Canvas title" placeholder="Canvas title" value={title} onChange={e=>setTitle(e.target.value)} className="min-h-11 rounded-full border border-gray-700 bg-gray-900 px-5 text-white"/>
      <button disabled={busy} className="min-h-11 rounded-full bg-white px-5 text-black disabled:opacity-50" type="submit">Create canvas</button>
    </form>
    {error&&<p role="alert" className="text-sm text-gray-400">{error}</p>}
    {canvases.length?<ul className="divide-y divide-gray-800">{canvases.map(c=><li key={c.id}><Link className="flex min-h-14 items-center text-lg hover:text-gray-300" href={`/canvas/${encodeURIComponent(c.id)}`}>{c.title}</Link></li>)}</ul>:<p className="text-gray-400">No canvases yet. Create one to start placing references.</p>}
  </main>;
}
