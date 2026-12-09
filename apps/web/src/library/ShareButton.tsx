"use client";
import { appPath } from "@stash/schema";
/**
 * Share button from the Savee board header (board-1440.png): a gray-900 pill with an upload icon. Copy link
 * only (no share sheet, no network): it copies the page URL and shows "Copied" for two seconds.
 */
import { Check, Share } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/lib/cn";

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the textarea path (insecure origin, denied permission)
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function ShareButton({ path, className }: { path?: string; className?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(t);
  }, [state]);
  const onClick = async () => {
    const url = path ? new URL(appPath(path), window.location.origin).toString() : window.location.href;
    setState((await copyText(url)) ? "copied" : "failed");
  };
  return (
    <button
      type="button"
      data-testid="share-button"
      data-state={state}
      aria-label={state === "copied" ? "Link copied" : "Share: copy link"}
      onClick={() => void onClick()}
      className={cn(
        // 390: 78x32 pill (board-390.png); sm and up: 40px high (board-1440.png).
        "inline-flex h-8 items-center gap-1.5 rounded-full bg-gray-900 px-3 text-[13px] font-medium text-white transition-colors duration-over hover:bg-gray-800 sm:h-10 sm:gap-2 sm:px-4 sm:text-sm",
        className,
      )}
    >
      {state === "copied" ? <Check aria-hidden className="size-4" /> : <Share aria-hidden className="size-4" />}
      <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Share"}</span>
    </button>
  );
}
