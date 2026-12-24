"use client";
import { ScopedAnchor, ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
import { PreviewImg } from "@/lib/preview-img";
import { usePageLoaded } from "@/lib/page-loaded";
import { useEffect, useId, useState, type ReactNode } from "react";
import { displayUrl, safeHref } from "@/lib/display";
export { displayUrl, isSvg, safeHref } from "@/lib/display";
export { Markdown } from "@/lib/Markdown";
import { CANVAS_SPEC, mediaUrl, type Asset, type CanvasItemNode, type Chapter, type ItemKind, type ItemSummary, type MediaRef, type SizedMedia, type Swatch, type Typeface } from "@stash/schema";
import type { SheetProps } from "@/contracts";
import { cn } from "@/lib/cn";
import { Button, IconButton, Row, SectionHeader } from "@/ui";
import { ArrowUpRight, Check, ChevronLeft, ChevronRight, Copy, X } from "lucide-react";
import { PartsList, partNamer } from "./assets";

export type SheetDetail = "tiny" | "compact" | "full";
export const sheetDetail = (w: number): SheetDetail => (w < 160 ? "tiny" : w < 360 ? "compact" : "full");
export const ratioOf = (w: number | null | undefined, h: number | null | undefined, fb = 4 / 5) => (w && h ? w / h : fb);
export const fmtVal = (v: unknown) => (v == null ? "–" : typeof v === "string" ? v : JSON.stringify(v));

export const domainOf = (url: string | null | undefined) => { const h = safeHref(url); return h ? new URL(h).hostname.replace(/^www\./, "") : null; };

export function formatTime(s: number | null | undefined): string {
  if (s == null || !Number.isFinite(s)) return "–";
  const t = Math.max(0, Math.round(s));
  return `${Math.floor(t / 60)}:${(t % 60).toString().padStart(2, "0")}`;
}

export function viewWriter(kind: ItemKind, onViewChange: SheetProps["onViewChange"]) {
  const allowed = new Set(CANVAS_SPEC[kind].viewKeys);
  return (key: `view${string}`, value: unknown): boolean | void => {
    if (!allowed.has(key)) {
      if (process.env.NODE_ENV !== "production") console.warn(`[kinds] ${kind}: view key ${key} is not allowed`);
      return false;
    }
    return onViewChange({ [key]: value } as Record<`view${string}`, unknown>);
  };
}

const rawView = (n: CanvasItemNode, k: `view${string}`) => (n as Record<string, unknown>)[k];
export const viewNumber = (n: CanvasItemNode, k: `view${string}`, fb: number) => { const v = rawView(n, k); return typeof v === "number" && Number.isFinite(v) ? v : fb; };
export const viewBool = (n: CanvasItemNode, k: `view${string}`, fb: boolean) => { const v = rawView(n, k); return typeof v === "boolean" ? v : fb; };
export const viewString = (n: CanvasItemNode, k: `view${string}`, fb: string) => { const v = rawView(n, k); return typeof v === "string" ? v : fb; };
export function viewRecord(n: CanvasItemNode, k: `view${string}`): Record<string, number> {
  const v = rawView(n, k);
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "number" && Number.isFinite(x)));
}

export function TileChip({ label, raised = false }: { label: string; raised?: boolean }) {
  const id = `tile-chip-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <span data-testid="tile-chip" aria-label={label} className={cn("pointer-events-none absolute left-3 inline-flex h-5 items-center px-1.5 text-xs font-medium uppercase max-sm:left-1.5 max-sm:h-4 max-sm:px-1", raised ? "bottom-5 max-sm:bottom-3.5" : "bottom-3 max-sm:bottom-1.5")}>
      <span aria-hidden className="invisible leading-none">{label}</span>
      <svg aria-hidden className="absolute inset-0 h-full w-full overflow-visible" focusable="false">
        <defs><mask id={id}><rect width="100%" height="100%" rx="4" fill="white" /><text x="50%" y="50%" textAnchor="middle" dominantBaseline="central" fill="black" style={{ font: "inherit", textTransform: "uppercase" }}>{label.toUpperCase()}</text></mask></defs>
        <rect width="100%" height="100%" rx="4" fill="rgb(253 253 253 / 0.18)" mask={`url(#${id})`} />
      </svg>
    </span>
  );
}

export const Section = ({ title, children, testId, action }: { title: string; children: ReactNode; testId?: string; action?: ReactNode }) =>
  <section data-testid={testId} className="grid min-w-0 grid-cols-1 content-start gap-stack"><SectionHeader action={action}>{title}</SectionHeader>{children}</section>;

export function MetaList({ rows, testId }: { rows: [string, ReactNode][]; testId?: string }) {
  const shown = rows.filter(([, v]) => v !== null && v !== undefined && v !== "");
  if (!shown.length) return null;
  return (
    <dl data-testid={testId} className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-block gap-y-float text-sm">
      {shown.map(([k, v]) => <div key={k} className="contents"><dt className="text-muted-foreground">{k}</dt><dd className="break-words text-white">{v}</dd></div>)}
    </dl>
  );
}

export function ExternalLink({ href, children, testId, className, label }: { href: string | null | undefined; children: ReactNode; testId: string; className?: string; label?: string }) {
  const safe = safeHref(href);
  return safe ? <ScopedAnchor data-testid={testId} href={safe} target="_blank" rel="noopener noreferrer" aria-label={label} className={cn("inline-flex items-center gap-1 text-white underline decoration-gray-600 underline-offset-4 hover:decoration-white max-sm:min-h-11 pointer-coarse:min-h-11", className)}>{children}<ArrowUpRight aria-hidden className="size-4 shrink-0" /></ScopedAnchor> : null;
}

export function LinkButton({ href, children, testId, label }: { href: string | null | undefined; children: ReactNode; testId: string; label: string }) {
  return href ? <Button data-testid={testId} href={href} target="_blank" rel="noopener noreferrer" aria-label={label} size="sm" variant="secondary" className="w-fit">{children}<ArrowUpRight aria-hidden className="size-4" /></Button> : null;
}

export const fileHref = (media: MediaRef | null) => !media ? null : media.root === "remote" ? safeHref(media.url) : mediaUrl(media);

async function copyText(text: string): Promise<boolean> {
  try {
    const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clip?.writeText) return false;
    await clip.writeText(text);
    return true;
  } catch { return false; }
}

function useFlash<T>(initial: T, ms: number) {
  const [val, setVal] = useState<T>(initial);
  useEffect(() => { if (val === initial) return; const t = setTimeout(() => setVal(initial), ms); return () => clearTimeout(t); }, [val, initial, ms]);
  return [val, setVal] as const;
}

const COPY_ICON = { idle: Copy, copied: Check, failed: X };
const COPY_TEXT = { copied: "Copied", failed: "Copy failed" };

/** Without children it is an icon whose hint names what it copies. */
export function CopyButton({ text, label, testId, children }: { text: string; label: string; testId: string; children?: string }) {
  const [state, setState] = useFlash<"idle" | "copied" | "failed">("idle", 1400);
  const shared = {
    "data-testid": testId, "data-state": state, icon: COPY_ICON[state], size: "sm" as const,
    onClick: () => void copyText(text).then((ok) => setState(ok ? "copied" : "failed")),
  };
  const result = state === "idle" ? null : COPY_TEXT[state];
  return children ? <Button {...shared} variant="secondary" aria-label={label}>{result ?? children}</Button>
    : <IconButton {...shared} label={result ?? label} />;
}

export const SwatchStrip = ({ colors, className }: { colors: readonly string[]; className?: string }) =>
  colors.length ? <div data-testid="swatch-strip" aria-hidden className={cn("flex h-3 w-full shrink-0 overflow-hidden", className)}>{colors.slice(0, 8).map((c, i) => <span key={`${c}-${i}`} className="h-full flex-1" style={{ backgroundColor: c }} />)}</div> : null;

export function Swatches({ swatches, testIdPrefix = "swatch", compact = false }: { swatches: readonly Swatch[]; testIdPrefix?: string; compact?: boolean }) {
  if (!swatches.length) return null;
  return (
    <ul data-testid={`${testIdPrefix}-list`} className={cn("grid gap-3", compact ? "grid-cols-4" : "grid-cols-[repeat(auto-fill,minmax(120px,1fr))]")}>
      {swatches.map((s, i) => <li key={`${s.hex}-${i}`} className="min-w-0"><SwatchButton swatch={s} testId={`${testIdPrefix}-copy-${i}`} compact={compact} /></li>)}
    </ul>
  );
}

function SwatchButton({ swatch, testId, compact }: { swatch: Swatch; testId: string; compact: boolean }) {
  const [copied, setCopied] = useFlash(false, 1200);
  const hex = swatch.hex.toUpperCase();
  return (
    <Button variant="quiet" data-testid={testId} aria-label={`Copy ${swatch.name} ${hex}`} onClick={() => void copyText(hex).then(setCopied)} className="group block w-full rounded-grid p-0 text-left actionable:hover:bg-transparent">
      <span className={cn("block w-full rounded-grid border border-white/10", compact ? "h-10" : "h-20")} style={{ backgroundColor: swatch.hex }} />
      {!compact && <span className="mt-2 block truncate text-sm text-white">{swatch.name}</span>}
      <span className="mt-1 block truncate font-mono text-xs text-muted-foreground group-hover:text-white">{copied ? "Copied" : hex}</span>
      {!compact && swatch.role ? <span className="block truncate text-xs text-muted-foreground">{swatch.role}</span> : null}
    </Button>
  );
}

export function TypefaceList({ typefaces, testId = "typeface-list" }: { typefaces: readonly Typeface[]; testId?: string }) {
  if (!typefaces.length) return null;
  return (
    <ul data-testid={testId} className="divide-y divide-white/10 rounded-card bg-surface">
      {typefaces.map((t, i) => (
        <li key={`${t.name}-${i}`} className="flex items-baseline justify-between gap-4 px-4 py-3">
          <div className="min-w-0">
            <p className="truncate text-xl text-white">{t.name}</p>
            <p className="truncate text-xs text-muted-foreground">{[t.role, t.foundry, t.classification, t.licence].filter(Boolean).join(" · ")}</p>
          </div>
          <ExternalLink href={t.url} testId={`typeface-link-${i}`} label={`Open ${t.name} source`} className="shrink-0 text-sm">Source</ExternalLink>
        </li>
      ))}
    </ul>
  );
}

export function KitSections({ prefix, palette, typefaces, parts, assets, part, onPartChange }: {
  prefix: string; palette: readonly Swatch[]; typefaces: readonly Typeface[]; parts?: readonly string[]; assets?: readonly Asset[]; part?: string | null; onPartChange?: (p: string | null) => void;
}) {
  return (
    <>
      {palette.length > 0 && <Section title="Palette" testId={`${prefix}-palette`}><Swatches swatches={palette} testIdPrefix={`${prefix}-swatch`} /></Section>}
      {typefaces.length > 0 && <Section title="Typefaces" testId={`${prefix}-typefaces`}><TypefaceList typefaces={typefaces} /></Section>}
      {parts && parts.length > 0 && <Section title="Parts" testId={`${prefix}-parts`}><PartsList parts={parts} active={part ?? null} onPick={onPartChange} describe={partNamer(assets ?? [], typefaces)} /></Section>}
    </>
  );
}

export function PageViewer({ pages, index, onPage, testIdPrefix, title, tall = false, thumbs = true }: {
  pages: readonly { label: string; media: SizedMedia }[]; index: number; onPage: (i: number) => void; testIdPrefix: string; title: string; tall?: boolean; thumbs?: boolean;
}) {
  if (!pages.length) return null;
  const i = Math.min(Math.max(0, index), pages.length - 1);
  const page = pages[i]!;
  const src = displayUrl(page.media.media);
  return (
    <div data-testid={`${testIdPrefix}-viewer`} className="grid min-w-0 grid-cols-1 gap-stack">
      <div className={cn("overflow-hidden rounded-grid bg-placeholder", tall && "max-h-[75vh] overflow-y-auto")}>
        {src && <ScopedImg data-testid={`${testIdPrefix}-page-image`} src={src} alt={`${title}: ${page.label}`} width={page.media.width ?? undefined} height={page.media.height ?? undefined} className={cn("mx-auto block h-auto w-full", !tall && "max-h-[75vh] object-contain")} />}
      </div>
      <div className="flex items-center gap-2">
        <IconButton data-testid={`${testIdPrefix}-prev`} label="Previous page" icon={ChevronLeft} disabled={i === 0} onClick={() => onPage(i - 1)} />
        <p className="flex-1 truncate text-center text-sm text-gray-300"><span className="text-white">{page.label}</span><span className="ml-2 text-muted-foreground">{i + 1} / {pages.length}</span></p>
        <IconButton data-testid={`${testIdPrefix}-next`} label="Next page" icon={ChevronRight} disabled={i >= pages.length - 1} onClick={() => onPage(i + 1)} />
      </div>
      {thumbs && pages.length > 1 && (
        <ol className="flex gap-2 overflow-x-auto p-1">
          {pages.map((pg, n) => {
            const t = displayUrl(pg.media.media);
            return (
              <li key={`${pg.label}-${n}`} className="shrink-0">
                <Button variant="quiet" data-testid={`${testIdPrefix}-thumb-${n}`} aria-label={`Show page ${n + 1}: ${pg.label}`} aria-current={n === i ? "page" : undefined} onClick={() => onPage(n)} className={cn("block h-16 w-24 overflow-hidden rounded-grid p-0", n === i ? "ring-2 ring-white" : "opacity-70 hover:opacity-100")}>
                  {t && <PreviewImg src={t} intrinsicWidth={pg.media.width} sizes="96px" fallbackWidth={320} alt="" loading="lazy" className="h-full w-full object-cover object-top" />}
                </Button>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

export function ChapterList({ chapters, onPick, activeIndex, testIdPrefix = "chapter" }: { chapters: readonly Chapter[]; onPick?: (chapter: Chapter, index: number) => void; activeIndex?: number | null; testIdPrefix?: string }) {
  if (!chapters.length) return null;
  return (
    <ol data-testid={`${testIdPrefix}-list`}>
      {chapters.map((c, i) => {
        const locator = c.startS != null ? formatTime(c.startS) : c.page != null ? `p. ${c.page}` : null;
        const body = <><span className="w-12 shrink-0 font-mono text-xs text-muted-foreground">{locator ?? "–"}</span><span className="min-w-0 flex-1 truncate">{c.title}</span>{c.label && <span className="shrink-0 text-xs text-muted-foreground">{c.label}</span>}</>;
        return (
          <li key={`${c.title}-${i}`}>
            {onPick && (c.startS != null || c.page != null) ? (
              <Row data-testid={`${testIdPrefix}-${i}`} aria-label={`Go to chapter ${c.title}`} aria-current={activeIndex === i ? "true" : undefined} onClick={() => onPick(c, i)} className={cn(activeIndex === i && "bg-white/10 text-white")}>{body}</Row>
            ) : <div className="flex min-h-row items-center gap-stack px-3 text-sm2 text-foreground">{body}</div>}
          </li>
        );
      })}
    </ol>
  );
}


export const CardShell = ({ summary, children, className }: { summary: ItemSummary; children: ReactNode; className?: string }) =>
  <figure data-testid="item-card" data-kind={summary.kind} data-item-id={summary.id} className={cn("relative overflow-hidden rounded-grid bg-placeholder", className)}>{children}</figure>;

export { usePageLoaded } from "@/lib/page-loaded";

/**
 * A tile's video. The cover underneath stays visible until this player has a frame: no second poster download, no empty
 * flash. Mounted with each video, so a player that comes back into view waits for its own frame again.
 */
function TilePlayer({ src, title }: { src: string; title: string }) {
  const [framed, setFramed] = useState(false);
  return <ScopedVideo data-testid="card-player" data-framed={framed || undefined} src={src} onLoadedData={() => setFramed(true)} onPlaying={() => setFramed(true)} autoPlay muted loop playsInline preload="metadata" aria-label={`${title} preview`} className={cn("absolute inset-0 h-full w-full object-cover", !framed && "opacity-0")} />;
}

export function PosterTile({ summary, inView, chip, playable = "video", children }: { summary: ItemSummary; inView: boolean; chip?: string | null; playable?: "video" | "image" | "none"; children?: ReactNode }) {
  const cover = summary.cover;
  const coverSrc = cover ? displayUrl(cover.media) : null;
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const loaded = usePageLoaded();
  const play = loaded && inView && playable !== "none" && summary.playable ? displayUrl(summary.playable) : null;
  return (
    <div className="relative h-full w-full overflow-hidden" style={{ aspectRatio: ratioOf(cover?.width, cover?.height) }}>
      {coverSrc && coverSrc !== failedCover ? (
        <PreviewImg data-testid="card-poster" src={coverSrc} still={playable === "image" && !!summary.playable} intrinsicWidth={cover?.width} sizes="(max-width: 640px) 50vw, 320px" onFail={() => setFailedCover(coverSrc)} alt={summary.title} loading="lazy" decoding="async" className="absolute inset-0 block h-full w-full animate-image-entrance object-cover" />
      ) : <div className="absolute inset-0 grid place-items-center bg-gray-900 p-4 text-center text-sm text-muted-foreground [overflow-wrap:anywhere]">{summary.title}</div>}
      {play && playable === "video" && <TilePlayer key={play} src={play} title={summary.title} />}
      {play && playable === "image" && <ScopedImg key={play} data-testid="card-player" src={play} onError={(e) => { e.currentTarget.hidden = true; }} alt="" aria-hidden className="absolute inset-0 h-full w-full object-cover" />}
      {children}
      {chip && <TileChip label={chip} raised={Boolean(children)} />}
    </div>
  );
}

export const TileFooter = ({ children, className }: { children: ReactNode; className?: string }) =>
  <div className={cn("pointer-events-none absolute inset-x-0 bottom-0", className)}>{children}</div>;

export const TextTile = ({ summary, size, label, meta, children }: { summary: ItemSummary; size: "small" | "medium" | "large"; label: string; meta?: string | null; children?: ReactNode }) => (
  <div className="flex h-full w-full flex-col gap-3 overflow-hidden bg-gray-900 p-4" style={{ aspectRatio: ratioOf(summary.cover?.width, summary.cover?.height) }}>
    <span className="text-xs font-medium text-muted-foreground">{label}</span>
    <p className={cn("line-clamp-3 text-white", size === "small" ? "text-base" : "text-2xl")}>{summary.title}</p>
    {children}
    <div className="mt-auto space-y-1">
      {size !== "small" && summary.summary && <p className="line-clamp-3 text-sm text-muted-foreground">{summary.summary}</p>}
      {meta && <p className="truncate text-xs text-muted-foreground">{meta}</p>}
    </div>
  </div>
);

export const KindCard = ({ summary, size, inView, label, chip, meta, playable = "none", hasMedia = Boolean(summary.cover), textChildren, posterChildren, afterPoster }: {
  summary: ItemSummary; size: "small" | "medium" | "large"; inView: boolean; label: string; chip?: string | null; meta?: string | null;
  playable?: "video" | "image" | "none"; hasMedia?: boolean; textChildren?: ReactNode; posterChildren?: ReactNode; afterPoster?: ReactNode;
}) => (
  <CardShell summary={summary}>
    {!hasMedia ? <TextTile summary={summary} size={size} label={label} meta={meta}>{textChildren}</TextTile> : <><PosterTile summary={summary} inView={inView} chip={chip} playable={playable}>{posterChildren}</PosterTile>{afterPoster}</>}
  </CardShell>
);

export const DetailShell = ({ kind, title, summary, label, children, media = false }: { kind: ItemKind; title: string; summary?: string | null; label: string; children: ReactNode; media?: boolean }) => (
  <article data-testid="item-detail" data-kind={kind} className="flex w-full flex-col gap-block p-page text-foreground">
    {!media && <header className="space-y-2"><span className="text-sm text-muted-foreground">{label}</span><h1 className="text-4xl text-white">{title}</h1>{summary && <p className="max-w-2xl text-base text-muted-foreground">{summary}</p>}</header>}
    {children}
  </article>
);

export const SheetShell = ({ kind, title, detail, children, className }: { kind: ItemKind; title: string; detail: SheetDetail; children?: ReactNode; className?: string }) => (
  <div data-testid="item-sheet" data-kind={kind} data-detail={detail} className={cn("flex h-full w-full flex-col gap-stack rounded-grid bg-card p-stack text-sm", detail === "tiny" ? "overflow-hidden" : "overflow-auto", className)}>
    {detail !== "tiny" && <p className="shrink-0 truncate text-white">{title}</p>}
    {children}
  </div>
);

export function MediaImage({ media, alt, className, testId, poster }: { media: SizedMedia | null; alt: string; className?: string; testId?: string; poster?: SizedMedia["media"] | null }) {
  const src = media ? displayUrl(media.media, poster) : null;
  return media && src ? <ScopedImg data-testid={testId} src={src} alt={alt} loading="lazy" decoding="async" width={media.width ?? undefined} height={media.height ?? undefined} className={cn("block h-auto max-w-full rounded-grid", className)} /> : null;
}
