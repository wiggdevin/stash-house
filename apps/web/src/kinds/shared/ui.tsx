"use client";
import { ScopedAnchor, ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
import { PreviewImg } from "@/lib/preview-img";
import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { CANVAS_SPEC, mediaUrl, type Asset, type CanvasItemNode, type Chapter, type ItemKind, type ItemSummary, type MediaRef, type SizedMedia, type Swatch, type Typeface } from "@stash/schema";
import type { SheetProps } from "@/contracts";
import { cn } from "@/lib/cn";
import { PartsList, partNamer } from "./assets";

export type SheetDetail = "tiny" | "compact" | "full";
export const sheetDetail = (w: number): SheetDetail => (w < 160 ? "tiny" : w < 360 ? "compact" : "full");
export const isSvg = (ref: MediaRef) => /\.svg$/i.test((ref.root === "remote" ? ref.url : ref.path).split("?")[0] ?? "");
export const ratioOf = (w: number | null | undefined, h: number | null | undefined, fb = 4 / 5) => (w && h ? w / h : fb);
export const fmtVal = (v: unknown) => (v == null ? "–" : typeof v === "string" ? v : JSON.stringify(v));

export function displayUrl(ref: MediaRef | null | undefined, poster?: MediaRef | null): string | null {
  if (!ref) return poster ? displayUrl(poster) : null;
  return isSvg(ref) ? (poster && !isSvg(poster) ? mediaUrl(poster) : null) : mediaUrl(ref);
}

export function safeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try { const u = new URL(url); return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null; }
  catch { return null; }
}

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

export const CHIP_CLS = "inline-flex h-7 items-center rounded-md border border-gray-700 bg-gray-800 px-2.5 text-[12px] font-medium text-gray-300";
export const NAV_CLS = "inline-flex h-7 w-7 items-center justify-center rounded-md border border-gray-700 bg-gray-800 text-gray-300 hover:text-white disabled:opacity-40";
export const chipToggleCls = (on: boolean) =>
  cn("inline-flex h-7 items-center rounded-md border px-2.5 text-[12px] font-medium transition-colors duration-over", on ? "border-gray-400 bg-gray-700 text-white" : "border-gray-700 bg-gray-800 text-gray-300 hover:text-white");

export const Chip = ({ children, className, testId }: { children: ReactNode; className?: string; testId?: string }) =>
  <span data-testid={testId} className={cn(CHIP_CLS, className)}>{children}</span>;

export function TileChip({ label, raised = false }: { label: string; raised?: boolean }) {
  const id = `tile-chip-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <span data-testid="tile-chip" aria-label={label} className={cn("pointer-events-none absolute left-3 inline-flex h-5 items-center px-1.5 text-xs font-medium uppercase max-sm:left-1.5 max-sm:h-4 max-sm:px-1 max-sm:text-[10px]", raised ? "bottom-5 max-sm:bottom-3.5" : "bottom-3 max-sm:bottom-1.5")}>
      <span aria-hidden className="invisible leading-none">{label}</span>
      <svg aria-hidden className="absolute inset-0 h-full w-full overflow-visible" focusable="false">
        <defs><mask id={id}><rect width="100%" height="100%" rx="4" fill="white" /><text x="50%" y="50%" textAnchor="middle" dominantBaseline="central" fill="black" style={{ font: "inherit", textTransform: "uppercase" }}>{label.toUpperCase()}</text></mask></defs>
        <rect width="100%" height="100%" rx="4" fill="rgb(253 253 253 / 0.18)" mask={`url(#${id})`} />
      </svg>
    </span>
  );
}

export const Section = ({ title, children, testId, className }: { title: string; children: ReactNode; testId?: string; className?: string }) =>
  <section data-testid={testId} className={cn("space-y-3", className)}><h2 className="text-sm font-medium text-muted-foreground">{title}</h2>{children}</section>;

export function MetaList({ rows, testId }: { rows: [string, ReactNode][]; testId?: string }) {
  const shown = rows.filter(([, v]) => v !== null && v !== undefined && v !== "");
  if (!shown.length) return null;
  return (
    <dl data-testid={testId} className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5 text-sm">
      {shown.map(([k, v]) => <div key={k} className="contents"><dt className="text-muted-foreground">{k}</dt><dd className="text-white">{v}</dd></div>)}
    </dl>
  );
}

export function ExternalLink({ href, children, testId, className, label }: { href: string | null | undefined; children: ReactNode; testId: string; className?: string; label?: string }) {
  const safe = safeHref(href);
  return safe ? <ScopedAnchor data-testid={testId} href={safe} target="_blank" rel="noopener noreferrer" aria-label={label} className={cn("inline-flex items-center gap-1 text-white underline decoration-gray-600 underline-offset-4 hover:decoration-white", className)}>{children}<span aria-hidden>↗</span></ScopedAnchor> : null;
}

export function FileLink({ media, testId, children, label }: { media: MediaRef | null; testId: string; children: ReactNode; label: string }) {
  const href = !media ? null : media.root === "remote" ? safeHref(media.url) : mediaUrl(media);
  return href ? <ScopedAnchor data-testid={testId} href={href} target="_blank" rel="noopener noreferrer" aria-label={label} className={cn(CHIP_CLS, "gap-1 hover:text-white")}>{children}<span aria-hidden>↗</span></ScopedAnchor> : null;
}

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

export function CopyButton({ text, label, testId, className, children }: { text: string; label: string; testId: string; className?: string; children?: ReactNode }) {
  const [state, setState] = useFlash<"idle" | "copied" | "failed">("idle", 1400);
  return (
    <button type="button" data-testid={testId} data-state={state} aria-label={label} onClick={() => void copyText(text).then((ok) => setState(ok ? "copied" : "failed"))} className={cn(CHIP_CLS, "transition-colors duration-over hover:text-white", className)}>
      {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : (children ?? "Copy")}
    </button>
  );
}

export const SwatchStrip = ({ colors, className }: { colors: readonly string[]; className?: string }) =>
  colors.length ? <div data-testid="swatch-strip" aria-hidden className={cn("flex h-3 w-full overflow-hidden", className)}>{colors.slice(0, 8).map((c, i) => <span key={`${c}-${i}`} className="h-full flex-1" style={{ backgroundColor: c }} />)}</div> : null;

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
    <button type="button" data-testid={testId} aria-label={`Copy ${swatch.name} ${hex}`} onClick={() => void copyText(hex).then(setCopied)} className="group block w-full text-left">
      <span className={cn("block w-full rounded-grid border border-white/10", compact ? "h-10" : "h-20")} style={{ backgroundColor: swatch.hex }} />
      {!compact && <span className="mt-2 block truncate text-sm text-white">{swatch.name}</span>}
      <span className="block truncate font-mono text-xs text-muted-foreground group-hover:text-white">{copied ? "Copied" : hex}</span>
      {!compact && swatch.role ? <span className="block truncate text-xs text-muted-foreground">{swatch.role}</span> : null}
    </button>
  );
}

export function TypefaceList({ typefaces, testId = "typeface-list" }: { typefaces: readonly Typeface[]; testId?: string }) {
  if (!typefaces.length) return null;
  return (
    <ul data-testid={testId} className="divide-y divide-gray-800 rounded-grid bg-gray-900">
      {typefaces.map((t, i) => (
        <li key={`${t.name}-${i}`} className="flex items-baseline justify-between gap-4 px-4 py-3">
          <div className="min-w-0">
            <p className="truncate text-xl text-white">{t.name}</p>
            <p className="truncate text-xs text-muted-foreground">{[t.role, t.foundry, t.classification, t.licence].filter(Boolean).join(" · ")}</p>
          </div>
          <ExternalLink href={t.url} testId={`typeface-link-${i}`} label={`Open ${t.name} source`} className="shrink-0 text-xs">Source</ExternalLink>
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
    <div data-testid={`${testIdPrefix}-viewer`} className="space-y-3">
      <div className={cn("overflow-hidden rounded-grid bg-placeholder", tall && "max-h-[75vh] overflow-y-auto")}>
        {src && <ScopedImg data-testid={`${testIdPrefix}-page-image`} src={src} alt={`${title}: ${page.label}`} width={page.media.width ?? undefined} height={page.media.height ?? undefined} className={cn("mx-auto block h-auto w-full", !tall && "max-h-[75vh] object-contain")} />}
      </div>
      <div className="flex items-center gap-2">
        <button type="button" data-testid={`${testIdPrefix}-prev`} aria-label="Previous page" disabled={i === 0} onClick={() => onPage(i - 1)} className={NAV_CLS}>‹</button>
        <p className="flex-1 truncate text-center text-sm text-gray-300"><span className="text-white">{page.label}</span><span className="ml-2 text-muted-foreground">{i + 1} / {pages.length}</span></p>
        <button type="button" data-testid={`${testIdPrefix}-next`} aria-label="Next page" disabled={i >= pages.length - 1} onClick={() => onPage(i + 1)} className={NAV_CLS}>›</button>
      </div>
      {thumbs && pages.length > 1 && (
        <ol className="flex gap-2 overflow-x-auto pb-1">
          {pages.map((pg, n) => {
            const t = displayUrl(pg.media.media);
            return (
              <li key={`${pg.label}-${n}`} className="shrink-0">
                <button type="button" data-testid={`${testIdPrefix}-thumb-${n}`} aria-label={`Show page ${n + 1}: ${pg.label}`} aria-current={n === i ? "page" : undefined} onClick={() => onPage(n)} className={cn("block h-16 w-24 overflow-hidden rounded-sm border", n === i ? "border-white" : "border-transparent opacity-70 hover:opacity-100")}>
                  {t && <PreviewImg src={t} intrinsicWidth={pg.media.width} sizes="96px" fallbackWidth={320} alt="" loading="lazy" className="h-full w-full object-cover object-top" />}
                </button>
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
    <ol data-testid={`${testIdPrefix}-list`} className="space-y-1">
      {chapters.map((c, i) => {
        const locator = c.startS != null ? formatTime(c.startS) : c.page != null ? `p. ${c.page}` : null;
        const body = <><span className="w-12 shrink-0 font-mono text-xs text-muted-foreground">{locator ?? "–"}</span><span className="min-w-0 flex-1 truncate">{c.title}</span>{c.label && <span className="shrink-0 text-xs text-muted-foreground">{c.label}</span>}</>;
        return (
          <li key={`${c.title}-${i}`}>
            {onPick && (c.startS != null || c.page != null) ? (
              <button type="button" data-testid={`${testIdPrefix}-${i}`} aria-label={`Go to chapter ${c.title}`} aria-current={activeIndex === i ? "true" : undefined} onClick={() => onPick(c, i)} className={cn("flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm text-gray-300 transition-colors duration-over hover:bg-gray-800 hover:text-white", activeIndex === i && "bg-gray-800 text-white")}>{body}</button>
            ) : <div className="flex items-center gap-3 px-2 py-1.5 text-sm text-gray-300">{body}</div>}
          </li>
        );
      })}
    </ol>
  );
}

export function Markdown({ children, testId }: { children: string; testId?: string }) {
  return (
    <div data-testid={testId} className="space-y-2 text-sm text-gray-300 [&_a]:text-white [&_a]:underline [&_code]:rounded-xs [&_code]:bg-gray-800 [&_code]:px-1 [&_li]:ml-4 [&_ol]:list-decimal [&_strong]:text-white [&_table]:w-full [&_td]:border [&_td]:border-gray-800 [&_td]:px-2 [&_th]:border [&_th]:border-gray-800 [&_th]:px-2 [&_ul]:list-disc">
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml urlTransform={(u) => safeHref(u) ?? ""} components={{ a: ({ href, children: c }) => { const s = safeHref(href); return s ? <ScopedAnchor href={s} target="_blank" rel="noopener noreferrer" data-testid="markdown-link">{c}</ScopedAnchor> : <span>{c}</span>; }, img: ({ alt }) => <span className="text-muted-foreground">[{alt || "image"}]</span> }}>
        {children}
      </ReactMarkdown>
    </div>
  );
}

export const CardShell = ({ summary, children, className }: { summary: ItemSummary; children: ReactNode; className?: string }) =>
  <figure data-testid="item-card" data-kind={summary.kind} data-item-id={summary.id} className={cn("relative overflow-hidden rounded-grid bg-placeholder", className)}>{children}</figure>;

const loadListeners = new Set<() => void>();
function subscribeLoad(cb: () => void) {
  if (typeof window === "undefined" || document.readyState === "complete") return () => {};
  if (!loadListeners.size) window.addEventListener("load", () => { for (const l of [...loadListeners]) l(); loadListeners.clear(); }, { once: true });
  loadListeners.add(cb);
  return () => { loadListeners.delete(cb); };
}
/** True once the window load event has fired. Tile players (full GIFs, videos) wait for it so the page's posters load first. */
export const usePageLoaded = () => useSyncExternalStore(subscribeLoad, () => document.readyState === "complete", () => false);

export function PosterTile({ summary, inView, chip, playable = "video", children }: { summary: ItemSummary; inView: boolean; chip?: string | null; playable?: "video" | "image" | "none"; children?: ReactNode }) {
  const cover = summary.cover;
  const coverSrc = cover ? displayUrl(cover.media) : null;
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const loaded = usePageLoaded();
  const play = loaded && inView && playable !== "none" && summary.playable ? displayUrl(summary.playable) : null;
  // The cover underneath stays visible until the video has a frame: no second poster download, no empty flash.
  const [framed, setFramed] = useState<string | null>(null);
  return (
    <div className="relative h-full w-full overflow-hidden" style={{ aspectRatio: ratioOf(cover?.width, cover?.height) }}>
      {coverSrc && coverSrc !== failedCover ? (
        <PreviewImg data-testid="card-poster" src={coverSrc} still={playable === "image" && !!summary.playable} intrinsicWidth={cover?.width} sizes="(max-width: 640px) 50vw, 320px" onFail={() => setFailedCover(coverSrc)} alt={summary.title} loading="lazy" decoding="async" className="absolute inset-0 block h-full w-full animate-image-entrance object-cover" />
      ) : <div className="absolute inset-0 grid place-items-center bg-gray-900 p-4 text-center text-sm text-muted-foreground [overflow-wrap:anywhere]">{summary.title}</div>}
      {play && playable === "video" && <ScopedVideo data-testid="card-player" data-framed={framed === play || undefined} src={play} onLoadedData={() => setFramed(play)} onPlaying={() => setFramed(play)} autoPlay muted loop playsInline preload="metadata" aria-label={`${summary.title} preview`} className={cn("absolute inset-0 h-full w-full object-cover", framed !== play && "opacity-0")} />}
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
    <span className="text-xs font-medium uppercase text-muted-foreground">{label}</span>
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
  <article data-testid="item-detail" data-kind={kind} className="flex w-full flex-col gap-8 p-page text-foreground">
    {!media && <header className="space-y-2"><span className="text-xs font-medium uppercase text-muted-foreground">{label}</span><h1 className="text-4xl text-white">{title}</h1>{summary && <p className="max-w-2xl text-base text-muted-foreground">{summary}</p>}</header>}
    {children}
  </article>
);

export const SheetShell = ({ kind, title, detail, children, className }: { kind: ItemKind; title: string; detail: SheetDetail; children?: ReactNode; className?: string }) => (
  <div data-testid="item-sheet" data-kind={kind} data-detail={detail} className={cn("flex h-full w-full flex-col gap-3 overflow-hidden rounded-grid bg-card p-3 text-sm", className)}>
    {detail !== "tiny" && <p className="truncate text-white">{title}</p>}
    {children}
  </div>
);

export function MediaImage({ media, alt, className, testId, poster }: { media: SizedMedia | null; alt: string; className?: string; testId?: string; poster?: SizedMedia["media"] | null }) {
  const src = media ? displayUrl(media.media, poster) : null;
  return media && src ? <ScopedImg data-testid={testId} src={src} alt={alt} loading="lazy" decoding="async" width={media.width ?? undefined} height={media.height ?? undefined} className={cn("block h-auto max-w-full rounded-grid", className)} /> : null;
}
