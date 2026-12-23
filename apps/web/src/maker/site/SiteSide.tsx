"use client";
import type { SiteVersion } from "@stash/schema";
import { AlertTriangle, Copy, History } from "lucide-react";
import { fadeMaskY, useEdgeFadeY } from "@/canvas/useEdgeFade";
import { cn } from "@/lib/cn";
import { showToast } from "@/library/Toast";
import { Badge, focusRing, IconButton, Row, SectionHeader, Surface } from "@/ui";
import { tagLabel, usePageOutline, type SiteSelection } from "./outline";

const mb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const timeAgo = (iso: string, now = Date.now()) => {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 45 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86_400 ? `${Math.round(s / 3600)} h ago` : new Date(iso).toLocaleDateString();
};

export function OutlineList({ src, onSelect }: { src: string | null; onSelect: (s: SiteSelection) => void }) {
  const outline = usePageOutline(src), items = outline.data ?? [], list = useEdgeFadeY<HTMLUListElement>();
  return (
    <section aria-label="Elements on this page" className="flex flex-col gap-2" data-testid="site-outline">
      <SectionHeader>On this page</SectionHeader>
      {outline.isPending && src && <div className="h-24 rounded-row bg-raised motion-safe:animate-pulse" />}
      {outline.isError && <p className="text-sm text-muted-foreground">The element list could not be read. Click in the preview instead.</p>}
      {outline.isSuccess && !items.length && <p className="text-sm text-muted-foreground">This page has no text or images to edit.</p>}
      <ul ref={list.ref} style={fadeMaskY(list.fade)} data-testid="site-outline-list" className="flex max-h-60 flex-col overflow-y-auto overscroll-contain">
        {items.map((el) => (
          <li key={el.stashId}>
            <Row onClick={() => onSelect(el)} className="min-h-control-sm focus-visible:-outline-offset-2 max-sm:min-h-11 pointer-coarse:min-h-11" data-testid={`site-outline-${el.stashId}`}>
              <span className="w-18 shrink-0 text-xs text-muted-foreground">{tagLabel(el.tag)}</span>
              <span className="min-w-0 flex-1 truncate text-sm">{el.tag === "img" ? el.alt || "Image without alt text" : el.text}</span>
            </Row>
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
    <details className="rounded-card bg-raised px-3 text-sm" data-testid="site-warnings">
      <summary className={cn("flex min-h-control cursor-pointer items-center gap-2 rounded-card text-foreground max-sm:min-h-11 pointer-coarse:min-h-11", focusRing)}><AlertTriangle className="size-4 shrink-0" aria-hidden />{n} note{n === 1 ? "" : "s"} from the build</summary>
      <ul className="flex flex-col gap-1 pb-3 break-words text-muted-foreground">{version.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
    </details>
  );
}

export function ExportCard({ result, scroll = false }: { result: { rev: number; folder: string; files: number; bytes: number } | null; scroll?: boolean }) {
  if (!result) return null;
  const copy = () => navigator.clipboard.writeText(result.folder).then(() => showToast({ message: "Folder path copied" }), () => showToast({ message: "Copy did not work. Select the path instead.", tone: "error" }));
  return (
    <Surface role="region" aria-label="Export" className="flex flex-col gap-1 p-stack text-sm" data-testid="site-export-result">
      <p>Exported version {result.rev} · {result.files} files · {mb(result.bytes)}</p>
      {scroll && <p className="text-muted-foreground">Opened from the folder, its videos show still frames. Put it on a web host to play them.</p>}
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={result.folder}>{result.folder}</code>
        <IconButton label="Copy the export folder path" icon={Copy} onClick={() => void copy()} data-testid="site-export-copy" />
      </div>
    </Surface>
  );
}

export function VersionList({ versions, current, busy, onRestore }: { versions: SiteVersion[]; current: number; busy: boolean; onRestore: (rev: number) => void }) {
  if (!versions.length) return null;
  return (
    <section aria-label="Versions" className="flex flex-col gap-2" data-testid="site-versions">
      <SectionHeader>Versions</SectionHeader>
      <ol className="flex max-h-64 flex-col gap-0.5 overflow-y-auto overscroll-contain">
        {versions.map((v) => (
          <li key={v.rev} className="flex min-h-control-sm items-center gap-stack pl-3 max-sm:min-h-11 pointer-coarse:min-h-11" data-testid={`site-version-${v.rev}`}>
            <span className="flex min-w-0 flex-1 gap-1 text-sm whitespace-nowrap text-muted-foreground tabular-nums">
              v{v.rev} · <span className="truncate text-foreground">{v.note}</span> · <span className="shrink-0">{timeAgo(v.createdAt)}</span>
            </span>
            {v.rev === current ? <Badge>Current</Badge>
              : <IconButton label={`Restore version ${v.rev}`} icon={History} disabled={busy} onClick={() => onRestore(v.rev)} data-testid={`site-version-restore-${v.rev}`} />}
          </li>
        ))}
      </ol>
    </section>
  );
}
