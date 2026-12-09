"use client";
/** Versions of a site, newest first (Maker-D). Restoring copies an old version into a new one; nothing is lost. */
import type { SiteVersion } from "@stash/schema";
import { History } from "lucide-react";

export function timeAgo(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

export function VersionList({ versions, current, busy, onRestore }: { versions: SiteVersion[]; current: number; busy: boolean; onRestore: (rev: number) => void }) {
  if (!versions.length) return null;
  return (
    <section aria-label="Versions" className="flex flex-col gap-1" data-testid="site-versions">
      <h3 className="mb-1 text-[13px] leading-4 font-medium text-gray-400">Versions</h3>
      <ol className="flex max-h-64 flex-col gap-0.5 overflow-y-auto">
        {versions.map((v) => (
          <li key={v.rev} className="group flex min-h-[34px] items-center gap-2 rounded-[10px] px-2.5 py-1 transition-colors duration-100 hover:bg-white/5" data-testid={`site-version-${v.rev}`}>
            <span className="w-7 shrink-0 text-[13px] text-muted-foreground tabular-nums">v{v.rev}</span>
            <span className="min-w-0 flex-1 truncate text-[14px] leading-5 text-gray-200">{v.note}</span>
            <span className="shrink-0 text-[12px] text-muted-foreground">{timeAgo(v.createdAt)}</span>
            {v.rev === current ? (
              <span className="shrink-0 rounded-full bg-white/85 px-2 py-0.5 text-[12px] leading-4 font-medium text-black">Current</span>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => onRestore(v.rev)}
                aria-label={`Restore version ${v.rev}`}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-gray-800 px-2 py-0.5 text-[12px] leading-4 text-gray-300 transition-colors duration-over hover:border-white/30 hover:text-white disabled:opacity-50"
                data-testid={`site-version-restore-${v.rev}`}
              >
                <History className="size-3" aria-hidden />
                Restore
              </button>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
