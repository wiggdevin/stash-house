"use client";
import { ScopedAnchor, ScopedImg } from "@/lib/auth/scoped-tags";
/** Page viewer shared by brand-guideline and site-template (owner: B). Controlled: page index in, onPage out. */
import { mediaUrl, type MediaRef, type SizedMedia } from "@stash/schema";
import { cn } from "@/lib/cn";
import { displayUrl, safeHref } from "./media";

export interface ViewerPage {
  label: string;
  media: SizedMedia;
}

export function PageViewer({ pages, index, onPage, testIdPrefix, title, tall = false, thumbs = true }: {
  pages: readonly ViewerPage[];
  index: number;
  onPage: (i: number) => void;
  testIdPrefix: string;
  title: string;
  /** Tall full-page captures scroll inside the frame instead of being squeezed. */
  tall?: boolean;
  thumbs?: boolean;
}) {
  if (pages.length === 0) return null;
  const i = Math.min(Math.max(0, index), pages.length - 1);
  const page = pages[i]!;
  const src = displayUrl(page.media.media);
  return (
    <div data-testid={`${testIdPrefix}-viewer`} className="space-y-3">
      <div className={cn("overflow-hidden rounded-grid bg-placeholder", tall && "max-h-[75vh] overflow-y-auto")}>
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <ScopedImg
            data-testid={`${testIdPrefix}-page-image`}
            src={src}
            alt={`${title}: ${page.label}`}
            width={page.media.width ?? undefined}
            height={page.media.height ?? undefined}
            className={cn("mx-auto block h-auto w-full", !tall && "max-h-[75vh] object-contain")}
          />
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <button type="button" data-testid={`${testIdPrefix}-prev`} aria-label="Previous page" disabled={i === 0} onClick={() => onPage(i - 1)} className={navClass}>
          ‹
        </button>
        <p className="flex-1 truncate text-center text-sm text-gray-300">
          <span className="text-white">{page.label}</span>
          <span className="ml-2 text-muted-foreground">
            {i + 1} / {pages.length}
          </span>
        </p>
        <button type="button" data-testid={`${testIdPrefix}-next`} aria-label="Next page" disabled={i >= pages.length - 1} onClick={() => onPage(i + 1)} className={navClass}>
          ›
        </button>
      </div>
      {thumbs && pages.length > 1 ? (
        <ol className="flex gap-2 overflow-x-auto pb-1">
          {pages.map((pg, n) => {
            const t = displayUrl(pg.media.media);
            return (
              <li key={`${pg.label}-${n}`} className="shrink-0">
                <button
                  type="button"
                  data-testid={`${testIdPrefix}-thumb-${n}`}
                  aria-label={`Show page ${n + 1}: ${pg.label}`}
                  aria-current={n === i ? "page" : undefined}
                  onClick={() => onPage(n)}
                  className={cn("block h-16 w-24 overflow-hidden rounded-sm border", n === i ? "border-white" : "border-transparent opacity-70 hover:opacity-100")}
                >
                  {t ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <ScopedImg src={t} alt="" loading="lazy" className="h-full w-full object-cover object-top" />
                  ) : null}
                </button>
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}

const navClass =
  "inline-flex h-7 w-7 items-center justify-center rounded-md border border-gray-700 bg-gray-800 text-gray-300 hover:text-white disabled:opacity-40";

/** Link to a local or remote file (PDF). Local refs go through mediaUrl(); remote only when http(s). */
export function FileLink({ media, testId, children, label }: { media: MediaRef | null; testId: string; children: React.ReactNode; label: string }) {
  if (!media) return null;
  const href = media.root === "remote" ? safeHref(media.url) : mediaUrl(media);
  if (!href) return null;
  return (
    <ScopedAnchor
      data-testid={testId}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      className="inline-flex h-7 items-center gap-1 rounded-md border border-gray-700 bg-gray-800 px-2.5 text-[12px] font-medium text-gray-300 hover:text-white"
    >
      {children}
      <span aria-hidden>↗</span>
    </ScopedAnchor>
  );
}
