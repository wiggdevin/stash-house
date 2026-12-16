"use client";
import { ScopedAnchor, ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
/**
 * Shared building blocks for kind renderers (owner: B). Savee tokens only: gray-900 cards, white titles,
 * muted-foreground meta, rounded-grid, keyboard-chip style for chips (DESIGN.md).
 */
import { useEffect, useId, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Chapter, ItemKind, ItemSummary, SizedMedia, Swatch, Typeface } from "@stash/schema";
import { cn } from "@/lib/cn";
import { displayUrl, ratioOf, safeHref } from "./media";
import type { SheetDetail } from "./view";

// ---------------------------------------------------------------------------
// Chips and small text
// ---------------------------------------------------------------------------

/** Keyboard-chip style (DESIGN.md): 28px, radius 6, border-gray-700 bg-gray-800 text-gray-300, 12px medium. */
export function Chip({ children, className, testId }: { children: ReactNode; className?: string; testId?: string }) {
  return (
    <span
      data-testid={testId}
      className={cn(
        "inline-flex h-7 items-center rounded-md border border-gray-700 bg-gray-800 px-2.5 text-[12px] font-medium text-gray-300",
        className,
      )}
    >
      {children}
    </span>
  );
}

/**
 * Savee's "VIDEO" tile chip (board-1440.png, measured): 12px from the tile's bottom-left, 20px high, radius 4,
 * a white wash at 18% and the label knocked out of it, so the tile shows through the letters. On a light tile
 * it almost disappears, as on Savee. The knockout is an SVG mask; the hidden span sizes the box.
 */
export function TileChip({ label, raised = false }: { label: string; raised?: boolean }) {
  const id = `tile-chip-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <span
      data-testid="tile-chip"
      aria-label={label}
      className={cn(
        "pointer-events-none absolute left-3 inline-flex h-5 items-center px-1.5 text-xs font-medium uppercase",
        "max-sm:left-1.5 max-sm:h-4 max-sm:px-1 max-sm:text-[10px]",
        raised ? "bottom-5 max-sm:bottom-3.5" : "bottom-3 max-sm:bottom-1.5",
      )}
    >
      <span aria-hidden className="invisible leading-none">{label}</span>
      <svg aria-hidden className="absolute inset-0 h-full w-full overflow-visible" focusable="false">
        <defs>
          <mask id={id}>
            <rect width="100%" height="100%" rx="4" fill="white" />
            <text x="50%" y="50%" textAnchor="middle" dominantBaseline="central" fill="black" style={{ font: "inherit", textTransform: "uppercase" }}>
              {label.toUpperCase()}
            </text>
          </mask>
        </defs>
        <rect width="100%" height="100%" rx="4" fill="rgb(253 253 253 / 0.18)" mask={`url(#${id})`} />
      </svg>
    </span>
  );
}

export function Section({ title, children, testId, className }: { title: string; children: ReactNode; testId?: string; className?: string }) {
  return (
    <section data-testid={testId} className={cn("space-y-3", className)}>
      <h2 className="text-sm font-medium text-muted-foreground">{title}</h2>
      {children}
    </section>
  );
}

/** Label/value rows; rows with an empty value are skipped. */
export function MetaList({ rows, testId }: { rows: [string, ReactNode][]; testId?: string }) {
  const shown = rows.filter(([, v]) => v !== null && v !== undefined && v !== "");
  if (shown.length === 0) return null;
  return (
    <dl data-testid={testId} className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5 text-sm">
      {shown.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="text-white">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** External link from data: rendered only for http(s), always new tab, no referrer. */
export function ExternalLink({ href, children, testId, className, label }: { href: string | null | undefined; children: ReactNode; testId: string; className?: string; label?: string }) {
  const safe = safeHref(href);
  if (!safe) return null;
  return (
    <ScopedAnchor
      data-testid={testId}
      href={safe}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      className={cn("inline-flex items-center gap-1 text-white underline decoration-gray-600 underline-offset-4 hover:decoration-white", className)}
    >
      {children}
      <span aria-hidden>↗</span>
    </ScopedAnchor>
  );
}

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------

export async function copyText(text: string): Promise<boolean> {
  try {
    const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clip?.writeText) return false;
    await clip.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function CopyButton({ text, label, testId, className, children }: { text: string; label: string; testId: string; className?: string; children?: ReactNode }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 1400);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <button
      type="button"
      data-testid={testId}
      data-state={state}
      aria-label={label}
      onClick={() => void copyText(text).then((ok) => setState(ok ? "copied" : "failed"))}
      className={cn(
        "inline-flex h-7 items-center rounded-md border border-gray-700 bg-gray-800 px-2.5 text-[12px] font-medium text-gray-300 transition-colors duration-over hover:text-white",
        className,
      )}
    >
      {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : (children ?? "Copy")}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Colour and type
// ---------------------------------------------------------------------------

/** Decorative strip of colours (cards). */
export function SwatchStrip({ colors, className }: { colors: readonly string[]; className?: string }) {
  if (colors.length === 0) return null;
  return (
    <div data-testid="swatch-strip" aria-hidden className={cn("flex h-3 w-full overflow-hidden", className)}>
      {colors.slice(0, 8).map((c, i) => (
        <span key={`${c}-${i}`} className="h-full flex-1" style={{ backgroundColor: c }} />
      ))}
    </div>
  );
}

/** Swatches with hex copy. Each swatch is a button that copies its hex. */
export function Swatches({ swatches, testIdPrefix = "swatch", compact = false }: { swatches: readonly Swatch[]; testIdPrefix?: string; compact?: boolean }) {
  if (swatches.length === 0) return null;
  return (
    <ul data-testid={`${testIdPrefix}-list`} className={cn("grid gap-3", compact ? "grid-cols-4" : "grid-cols-[repeat(auto-fill,minmax(120px,1fr))]")}>
      {swatches.map((s, i) => (
        <li key={`${s.hex}-${i}`} className="min-w-0">
          <SwatchButton swatch={s} testId={`${testIdPrefix}-copy-${i}`} compact={compact} />
        </li>
      ))}
    </ul>
  );
}

function SwatchButton({ swatch, testId, compact }: { swatch: Swatch; testId: string; compact: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(t);
  }, [copied]);
  const hex = swatch.hex.toUpperCase();
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={`Copy ${swatch.name} ${hex}`}
      onClick={() => void copyText(hex).then(setCopied)}
      className="group block w-full text-left"
    >
      <span
        className={cn("block w-full rounded-grid border border-white/10", compact ? "h-10" : "h-20")}
        style={{ backgroundColor: swatch.hex }}
      />
      {compact ? null : (
        <span className="mt-2 block truncate text-sm text-white">{swatch.name}</span>
      )}
      <span className="block truncate font-mono text-xs text-muted-foreground group-hover:text-white">
        {copied ? "Copied" : hex}
      </span>
      {!compact && swatch.role ? <span className="block truncate text-xs text-muted-foreground">{swatch.role}</span> : null}
    </button>
  );
}

export function TypefaceList({ typefaces, testId = "typeface-list" }: { typefaces: readonly Typeface[]; testId?: string }) {
  if (typefaces.length === 0) return null;
  return (
    <ul data-testid={testId} className="divide-y divide-gray-800 rounded-grid bg-gray-900">
      {typefaces.map((t, i) => (
        <li key={`${t.name}-${i}`} className="flex items-baseline justify-between gap-4 px-4 py-3">
          <div className="min-w-0">
            <p className="truncate text-xl text-white">{t.name}</p>
            <p className="truncate text-xs text-muted-foreground">
              {[t.role, t.foundry, t.classification, t.licence].filter(Boolean).join(" · ")}
            </p>
          </div>
          <ExternalLink href={t.url} testId={`typeface-link-${i}`} label={`Open ${t.name} source`} className="shrink-0 text-xs">
            Source
          </ExternalLink>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// Chapters
// ---------------------------------------------------------------------------

/** Chapter list. Chapters with a time or page get a button when onPick is set; others stay as text (kept, not dropped). */
export function ChapterList({ chapters, onPick, activeIndex, testIdPrefix = "chapter" }: {
  chapters: readonly Chapter[];
  onPick?: (chapter: Chapter, index: number) => void;
  activeIndex?: number | null;
  testIdPrefix?: string;
}) {
  if (chapters.length === 0) return null;
  return (
    <ol data-testid={`${testIdPrefix}-list`} className="space-y-1">
      {chapters.map((c, i) => {
        const locator = c.startS != null ? formatClock(c.startS) : c.page != null ? `p. ${c.page}` : null;
        const pickable = onPick && (c.startS != null || c.page != null);
        const body = (
          <>
            <span className="w-12 shrink-0 font-mono text-xs text-muted-foreground">{locator ?? "–"}</span>
            <span className="min-w-0 flex-1 truncate">{c.title}</span>
            {c.label ? <span className="shrink-0 text-xs text-muted-foreground">{c.label}</span> : null}
          </>
        );
        return (
          <li key={`${c.title}-${i}`}>
            {pickable ? (
              <button
                type="button"
                data-testid={`${testIdPrefix}-${i}`}
                aria-label={`Go to chapter ${c.title}`}
                aria-current={activeIndex === i ? "true" : undefined}
                onClick={() => onPick(c, i)}
                className={cn(
                  "flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm text-gray-300 transition-colors duration-over hover:bg-gray-800 hover:text-white",
                  activeIndex === i && "bg-gray-800 text-white",
                )}
              >
                {body}
              </button>
            ) : (
              <div className="flex items-center gap-3 px-2 py-1.5 text-sm text-gray-300">{body}</div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function formatClock(s: number): string {
  const total = Math.max(0, Math.round(s));
  return `${Math.floor(total / 60)}:${(total % 60).toString().padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Markdown (data, never HTML)
// ---------------------------------------------------------------------------

/** Markdown rendered as data: raw HTML is skipped, links only for http(s). */
export function Markdown({ children, testId }: { children: string; testId?: string }) {
  return (
    <div
      data-testid={testId}
      className="space-y-2 text-sm text-gray-300 [&_a]:text-white [&_a]:underline [&_code]:rounded-xs [&_code]:bg-gray-800 [&_code]:px-1 [&_li]:ml-4 [&_ol]:list-decimal [&_strong]:text-white [&_table]:w-full [&_td]:border [&_td]:border-gray-800 [&_td]:px-2 [&_th]:border [&_th]:border-gray-800 [&_th]:px-2 [&_ul]:list-disc"
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={(url) => safeHref(url) ?? ""}
        components={{
          a: ({ href, children: c }) => {
            const safe = safeHref(href);
            return safe ? (
              <ScopedAnchor href={safe} target="_blank" rel="noopener noreferrer" data-testid="markdown-link">
                {c}
              </ScopedAnchor>
            ) : (
              <span>{c}</span>
            );
          },
          img: ({ alt }) => <span className="text-muted-foreground">[{alt || "image"}]</span>,
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Card building blocks (summary only, no fetch)
// ---------------------------------------------------------------------------

export function CardShell({ summary, children, className }: { summary: ItemSummary; children: ReactNode; className?: string }) {
  return (
    <figure
      data-testid="item-card"
      data-kind={summary.kind}
      data-item-id={summary.id}
      className={cn("relative overflow-hidden rounded-grid bg-placeholder", className)}
    >
      {children}
    </figure>
  );
}

/**
 * Poster-first tile. The cover image always renders first. When `inView` and a playable file exists, a muted
 * looping <video> (or the animated gif) mounts over it; off screen nothing but the poster is in the DOM.
 * Plain `src` so the browser streams the file with range requests.
 */
export function PosterTile({ summary, inView, chip, playable = "video", children }: {
  summary: ItemSummary;
  inView: boolean;
  chip?: string | null;
  playable?: "video" | "image" | "none";
  /** Overlays (strips, captions). They sit inside the cover box so the card keeps the slot ratio. */
  children?: ReactNode;
}) {
  const cover = summary.cover;
  const ratio = ratioOf(cover?.width, cover?.height);
  const coverSrc = cover ? displayUrl(cover.media) : null;
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const play = inView && playable !== "none" && summary.playable ? displayUrl(summary.playable) : null;
  return (
    <div className="relative h-full w-full overflow-hidden" style={{ aspectRatio: ratio }}>
      {coverSrc && coverSrc !== failedCover ? (
        // eslint-disable-next-line @next/next/no-img-element
        <ScopedImg
          data-testid="card-poster"
          src={coverSrc}
          // A server-rendered image can fail before React attaches onError.
          ref={(img) => { if (img?.complete && !img.naturalWidth) setFailedCover(coverSrc); }}
          onError={() => setFailedCover(coverSrc)}
          alt={summary.title}
          loading="lazy"
          decoding="async"
          className="absolute inset-0 block h-full w-full animate-image-entrance object-cover"
        />
      ) : (
        <div className="absolute inset-0 grid place-items-center bg-gray-900 p-4 text-center text-sm text-muted-foreground [overflow-wrap:anywhere]">
          {summary.title}
        </div>
      )}
      {play && playable === "video" ? (
        <ScopedVideo
          data-testid="card-player"
          src={play}
          poster={coverSrc === failedCover ? undefined : coverSrc ?? undefined}
          autoPlay
          muted
          loop
          playsInline
          preload="metadata"
          aria-label={`${summary.title} preview`}
          className="absolute inset-0 h-full w-full object-cover"
        />
      ) : null}
      {play && playable === "image" ? (
        // eslint-disable-next-line @next/next/no-img-element
        <ScopedImg key={play} data-testid="card-player" src={play} onError={(e) => { e.currentTarget.hidden = true; }} alt="" aria-hidden className="absolute inset-0 h-full w-full object-cover" />
      ) : null}
      {children}
      {chip ? <TileChip label={chip} raised={Boolean(children)} /> : null}
    </div>
  );
}

/** Bottom overlay inside a tile (caption or swatch strip). */
export function TileFooter({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("pointer-events-none absolute inset-x-0 bottom-0", className)}>{children}</div>;
}

/** Card for kinds with no Savee precedent: gray-900, kind chip, white title, muted meta. */
export function TextTile({ summary, size, label, meta, children }: {
  summary: ItemSummary;
  size: "small" | "medium" | "large";
  label: string;
  meta?: string | null;
  children?: ReactNode;
}) {
  // Same box as the masonry slot: cover ratio, else 4:5 (MasonryGrid DEFAULT_ASPECT).
  const ratio = ratioOf(summary.cover?.width, summary.cover?.height);
  return (
    <div className="flex h-full w-full flex-col gap-3 overflow-hidden bg-gray-900 p-4" style={{ aspectRatio: ratio }}>
      <span className="text-xs font-medium uppercase text-muted-foreground">{label}</span>
      <p className={cn("line-clamp-3 text-white", size === "small" ? "text-base" : "text-2xl")}>{summary.title}</p>
      {children}
      <div className="mt-auto space-y-1">
        {size !== "small" && summary.summary ? (
          <p className="line-clamp-3 text-sm text-muted-foreground">{summary.summary}</p>
        ) : null}
        {meta ? <p className="truncate text-xs text-muted-foreground">{meta}</p> : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detail and sheet shells
// ---------------------------------------------------------------------------

export function DetailShell({ kind, title, summary, label, children, media = false }: {
  kind: ItemKind;
  title: string;
  summary?: string | null;
  label: string;
  children: ReactNode;
  /** Media kinds show the media first and no header, as the Savee item page does. */
  media?: boolean;
}) {
  return (
    <article data-testid="item-detail" data-kind={kind} className="flex w-full flex-col gap-8 p-page text-foreground">
      {media ? null : (
        <header className="space-y-2">
          <span className="text-xs font-medium uppercase text-muted-foreground">{label}</span>
          <h1 className="text-4xl text-white">{title}</h1>
          {summary ? <p className="max-w-2xl text-base text-muted-foreground">{summary}</p> : null}
        </header>
      )}
      {children}
    </article>
  );
}

export function SheetShell({ kind, title, detail, children, className }: {
  kind: ItemKind;
  title: string;
  detail: SheetDetail;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-testid="item-sheet"
      data-kind={kind}
      data-detail={detail}
      className={cn("flex h-full w-full flex-col gap-3 overflow-hidden rounded-grid bg-card p-3 text-sm", className)}
    >
      {detail === "tiny" ? null : <p className="truncate text-white">{title}</p>}
      {children}
    </div>
  );
}

/** Image from sized media (svg-safe). */
export function MediaImage({ media, alt, className, testId, poster }: { media: SizedMedia | null; alt: string; className?: string; testId?: string; poster?: SizedMedia["media"] | null }) {
  if (!media) return null;
  const src = displayUrl(media.media, poster);
  if (!src) return null;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <ScopedImg
      data-testid={testId}
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      width={media.width ?? undefined}
      height={media.height ?? undefined}
      className={cn("block h-auto max-w-full rounded-grid", className)}
    />
  );
}
