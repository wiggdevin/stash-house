"use client";
import type { SiteVersion } from "@stash/schema";
import { AlertTriangle, Copy, History } from "lucide-react";
import { fadeMaskY, useEdgeFadeY } from "@/canvas/useEdgeFade";
import { showToast } from "@/library/Toast";
import { tagLabel, usePageOutline, type SiteSelection } from "./outline";

const mb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const timeAgo = (iso: string, now = Date.now()) => {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 45 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86_400 ? `${Math.round(s / 3600)} h ago` : new Date(iso).toLocaleDateString();
};

export function OutlineList({ src, onSelect }: { src: string | null; onSelect: (s: SiteSelection) => void }) {
  const outline = usePageOutline(src), items = outline.data ?? [], list = useEdgeFadeY<HTMLUListElement>();
  return (
    <section aria-label="Elements on this page" className="flex flex-col gap-1" data-testid="site-outline">
      <h3 className="mb-1 text-[13px] leading-4 font-medium text-gray-400">On this page</h3>
      {outline.isPending && src && <div className="h-24 animate-pulse rounded-[10px] bg-white/5" />}
      {outline.isError && <p className="text-[14px] leading-5 text-gray-400">The element list could not be read. Click in the preview instead.</p>}
      {outline.isSuccess && !items.length && <p className="text-[14px] leading-5 text-gray-400">This page has no text or images to edit.</p>}
      <ul ref={list.ref} style={fadeMaskY(list.fade)} data-testid="site-outline-list" className="flex max-h-60 flex-col gap-0.5 overflow-y-auto overscroll-contain">
        {items.map((el) => (
          <li key={el.stashId}>
            <button type="button" onClick={() => onSelect(el)} className="flex min-h-[30px] w-full items-center gap-2 rounded-[10px] px-2.5 py-1 text-left transition-colors duration-100 outline-none hover:bg-white/5 focus-visible:bg-white/10" data-testid={`site-outline-${el.stashId}`}>
              <span className="w-16 shrink-0 text-[12px] leading-4 text-muted-foreground">{tagLabel(el.tag)}</span>
              <span className="min-w-0 flex-1 truncate text-[14px] leading-5 text-gray-200">{el.tag === "img" ? el.alt || "Image without alt text" : el.text}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function BuildNotes({ version }: { version: SiteVersion | null }) {
  if (!version?.warnings.length) return null;
  const n = version.warnings.length;
  return (
    <details className="rounded-[10px] bg-white/5 px-3 py-2" data-testid="site-warnings">
      <summary className="flex cursor-pointer items-center gap-2 text-[13px] leading-4 text-gray-300"><AlertTriangle className="size-3.5 text-amber-300" aria-hidden />{n} note{n === 1 ? "" : "s"} from the build</summary>
      <ul className="mt-2 flex flex-col gap-1 text-[13px] leading-[18px] text-gray-400">{version.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
    </details>
  );
}

export function ExportCard({ result, scroll = false }: { result: { rev: number; folder: string; files: number; bytes: number } | null; scroll?: boolean }) {
  if (!result) return null;
  const copy = () => navigator.clipboard.writeText(result.folder).then(() => showToast({ message: "Folder path copied" }), () => showToast({ message: "Copy did not work. Select the path instead.", tone: "error" }));
  return (
    <section aria-label="Export" className="flex flex-col gap-2 rounded-[10px] bg-white/5 p-3" data-testid="site-export-result">
      <p className="text-[13px] leading-4 text-gray-300">
        Exported version {result.rev}: {result.files} files, {mb(result.bytes)}.{" "}
        {scroll ? "Opened straight from the folder, the page shows still frames: browsers do not load its videos from a file. Put the folder on a web host to see them play." : "Open index.html from the folder; it needs no server."}
      </p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-gray-400" title={result.folder}>{result.folder}</code>
        <button type="button" onClick={() => void copy()} className="rounded-full p-1.5 text-gray-300 transition-colors duration-over hover:bg-white/10 hover:text-white" aria-label="Copy the export folder path" data-testid="site-export-copy"><Copy className="size-3.5" aria-hidden /></button>
      </div>
    </section>
  );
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
            {v.rev === current ? <span className="shrink-0 rounded-full bg-white/85 px-2 py-0.5 text-[12px] leading-4 font-medium text-black">Current</span> : (
              <button type="button" disabled={busy} onClick={() => onRestore(v.rev)} aria-label={`Restore version ${v.rev}`} className="inline-flex shrink-0 items-center gap-1 rounded-full border border-gray-800 px-2 py-0.5 text-[12px] leading-4 text-gray-300 transition-colors duration-over hover:border-white/30 hover:text-white disabled:opacity-50" data-testid={`site-version-restore-${v.rev}`}>
                <History className="size-3" aria-hidden />Restore
              </button>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
