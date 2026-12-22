"use client";
import { NearColorSchema } from "@stash/schema";
import { Pipette } from "lucide-react";
import { useState } from "react";
import { COLOR_BUCKETS } from "./color-filter";
import { field, primary } from "./Panel";

export function ExactColour({ value, apply }: { value?: string; apply: (hex: string) => void }) {
  const [text, set] = useState(value ? "#" + value : ""), hex = NearColorSchema.safeParse(text.trim());
  const Dropper = (window as Window & { EyeDropper?: new () => { open(): Promise<{ sRGBHex: string }> } }).EyeDropper;
  const [error, fail] = useState(false);
  return <form onSubmit={e => { e.preventDefault(); if (hex.success) apply(hex.data); }} className="mt-3 border-t border-border pt-3">
    <label htmlFor="exact-colour" className="text-xs text-gray-400">Colour code · closest first</label>
    <div className="mt-1 flex items-center gap-1">
      <input type="color" aria-label="Pick a colour" value={hex.success ? "#"+hex.data : COLOR_BUCKETS.find(b => b.id === "gray")!.swatch} onChange={e => set(e.target.value)} className="size-11 shrink-0 cursor-pointer" />
      <input id="exact-colour" placeholder={`e.g. ${COLOR_BUCKETS[5].swatch}`} value={text} onChange={e => set(e.target.value)} className={field} aria-invalid={!!text && !hex.success} />
      {Dropper && <button type="button" aria-label="Sample a colour" className="grid size-11 shrink-0 place-items-center" onClick={async () => {
        fail(false);
        try { set((await new Dropper().open()).sRGBHex); } catch (e) { if (!(e instanceof DOMException && e.name === "AbortError")) fail(true); }
      }}><Pipette className="size-4" /></button>}
      <button disabled={!hex.success} className={primary}>Find</button>
    </div>
    {text && !hex.success && <p role="status" className="p-1 text-xs">Enter six hex digits.</p>}
    {error && <p role="alert">Can’t sample here. Use the picker.</p>}
  </form>;
}
