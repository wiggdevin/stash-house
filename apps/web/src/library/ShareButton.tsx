"use client";
import { appPath } from "@stash/schema";
import { Check, Share } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/lib/cn";

async function copyText(text: string): Promise<boolean> {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* fallback */ }
  try {
    const ta = Object.assign(document.createElement("textarea"), { value: text, readOnly: true });
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}

export function ShareButton({ path, className }: { path?: string; className?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(t);
  }, [state]);
  const onClick = async () => setState((await copyText(path ? new URL(appPath(path), window.location.origin).toString() : window.location.href)) ? "copied" : "failed");
  return (
    <button type="button" data-testid="share-button" data-state={state} aria-label={state === "copied" ? "Link copied" : "Share: copy link"} onClick={() => void onClick()} className={cn("inline-flex h-8 items-center gap-1.5 rounded-full bg-gray-900 px-3 text-[13px] font-medium text-white transition-colors duration-over hover:bg-gray-800 sm:h-10 sm:gap-2 sm:px-4 sm:text-sm", className)}>
      {state === "copied" ? <Check aria-hidden className="size-4" /> : <Share aria-hidden className="size-4" />}
      <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Share"}</span>
    </button>
  );
}
