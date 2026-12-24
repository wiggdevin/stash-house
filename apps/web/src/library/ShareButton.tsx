"use client";
import { appPath } from "@stash/schema";
import { Check, Share } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/ui";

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
    <Button variant="secondary" size="sm" icon={state === "copied" ? Check : Share} data-testid="share-button" data-state={state}
      aria-label={state === "copied" ? "Link copied" : state === "failed" ? "Copy failed" : "Share: copy link"} onClick={() => void onClick()} className={className}>
      <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Share"}</span>
    </Button>
  );
}
