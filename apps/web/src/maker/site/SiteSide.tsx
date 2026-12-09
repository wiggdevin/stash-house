"use client";
/**
 * The editor's side column pieces (Maker-D): the element list (keyboard path to every selectable element), the
 * build notes and the newest export with a copy button.
 */
import type { SiteVersion } from "@stash/schema";
import { AlertTriangle, Copy } from "lucide-react";
import { fadeMaskY, useEdgeFadeY } from "@/canvas/useEdgeFade";
import { showToast } from "@/library/Toast";
import { tagLabel, usePageOutline, type SiteSelection } from "./outline";

const mb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function OutlineList({ src, onSelect }: { src: string | null; onSelect: (s: SiteSelection) => void }) {
  const outline = usePageOutline(src);
  const items = outline.data ?? [];
  const list = useEdgeFadeY<HTMLUListElement>();
  return (
    <section aria-label="Elements on this page" className="flex flex-col gap-1" data-testid="site-outline">
      <h3 className="mb-1 text-[13px] leading-4 font-medium text-gray-400">On this page</h3>
      {outline.isPending && src ? <div className="h-24 animate-pulse rounded-[10px] bg-white/5" /> : null}
      {outline.isError ? <p className="text-[14px] leading-5 text-gray-400">The element list could not be read. Click in the preview instead.</p> : null}
      {outline.isSuccess && items.length === 0 ? <p className="text-[14px] leading-5 text-gray-400">This page has no text or images to edit.</p> : null}
      <ul ref={list.ref} style={fadeMaskY(list.fade)} data-testid="site-outline-list" className="flex max-h-60 flex-col gap-0.5 overflow-y-auto overscroll-contain">
        {items.map((el) => (
          <li key={el.stashId}>
            <button
              type="button"
              onClick={() => onSelect(el)}
              className="flex min-h-[30px] w-full items-center gap-2 rounded-[10px] px-2.5 py-1 text-left transition-colors duration-100 outline-none hover:bg-white/5 focus-visible:bg-white/10"
              data-testid={`site-outline-${el.stashId}`}
            >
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
      <summary className="flex cursor-pointer items-center gap-2 text-[13px] leading-4 text-gray-300">
        <AlertTriangle className="size-3.5 text-amber-300" aria-hidden />
        {n} note{n === 1 ? "" : "s"} from the build
      </summary>
      <ul className="mt-2 flex flex-col gap-1 text-[13px] leading-[18px] text-gray-400">
        {version.warnings.map((w) => (
          <li key={w}>{w}</li>
        ))}
      </ul>
    </details>
  );
}

export function ExportCard({ result, scroll = false }: { result: { rev: number; folder: string; files: number; bytes: number } | null; scroll?: boolean }) {
  if (!result) return null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(result.folder);
      showToast({ message: "Folder path copied" });
    } catch {
      showToast({ message: "Copy did not work. Select the path instead.", tone: "error" });
    }
  };
  return (
    <section aria-label="Export" className="flex flex-col gap-2 rounded-[10px] bg-white/5 p-3" data-testid="site-export-result">
      <p className="text-[13px] leading-4 text-gray-300">
        Exported version {result.rev}: {result.files} files, {mb(result.bytes)}.{" "}
        {scroll
          ? "Opened straight from the folder, the page shows still frames: browsers do not load its videos from a file. Put the folder on a web host to see them play."
          : "Open index.html from the folder; it needs no server."}
      </p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-gray-400" title={result.folder}>
          {result.folder}
        </code>
        <button type="button" onClick={() => void copy()} className="rounded-full p-1.5 text-gray-300 transition-colors duration-over hover:bg-white/10 hover:text-white" aria-label="Copy the export folder path" data-testid="site-export-copy">
          <Copy className="size-3.5" aria-hidden />
        </button>
      </div>
    </section>
  );
}
