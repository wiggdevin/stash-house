"use client";
import { useId } from "react";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { domainOf } from "../shared/media";
import { CardShell, DetailShell, ExternalLink, MediaImage, PosterTile, Section, SheetShell, TextTile, TileFooter } from "../shared/ui";
import { sheetDetail, viewString, viewWriter } from "../shared/view";

export function LinkCard({ summary, size, inView }: CardProps) {
  const domain = domainOf(summary.sourceUrl) ?? summary.source;
  if (!summary.cover) {
    return (
      <CardShell summary={summary}>
        <TextTile summary={summary} size={size} label="Link" meta={domain} />
      </CardShell>
    );
  }
  return (
    <CardShell summary={summary}>
      <PosterTile summary={summary} inView={inView} playable="none">
        <TileFooter className="bg-gradient-to-t from-black/70 to-transparent px-3 pb-2 pt-6">
          <figcaption data-testid="link-domain" className="truncate text-xs text-white/80">{domain}</figcaption>
        </TileFooter>
      </PosterTile>
    </CardShell>
  );
}

export function LinkDetail({ item }: DetailProps<"link">) {
  const p = item.payload;
  return (
    <DetailShell kind="link" title={item.title} summary={p.description ?? item.summary} label="Link">
      <div className="flex flex-wrap items-center gap-3">
        <span data-testid="link-domain" className="text-sm text-muted-foreground">{p.domain}</span>
        <ExternalLink href={p.url} testId="link-open" label={`Open ${p.domain}`} className="text-sm">
          Open link
        </ExternalLink>
      </div>
      {p.screenshot ? (
        <Section title="Screenshot" testId="link-screenshot">
          <MediaImage media={p.screenshot} alt={`${item.title} screenshot`} className="w-full" />
        </Section>
      ) : null}
      {p.ogImage ? (
        <Section title="Preview image" testId="link-og">
          <MediaImage media={p.ogImage} alt={`${item.title} preview`} className="max-w-xl" />
        </Section>
      ) : null}
      {!p.screenshot && !p.ogImage ? (
        <p data-testid="link-no-media" className="rounded-grid bg-gray-900 p-6 text-sm text-muted-foreground">
          No screenshot captured for this link.
        </p>
      ) : null}
    </DetailShell>
  );
}

/** Sheet: screenshot or og image, never a live iframe. View keys: viewTitle, viewNote. */
export function LinkSheet({ item, node, screenWidth, onViewChange }: SheetProps<"link">) {
  const p = item.payload;
  const detail = sheetDetail(screenWidth);
  const set = viewWriter("link", onViewChange);
  const title = viewString(node, "viewTitle", item.title);
  const note = viewString(node, "viewNote", "");
  const id = useId();
  const media = p.screenshot ?? p.ogImage;
  return (
    <SheetShell kind="link" title={title} detail={detail}>
      {media ? <MediaImage media={media} alt={title} className="w-full object-cover" testId="link-sheet-media" /> : null}
      {detail !== "tiny" ? <span className="truncate text-xs text-muted-foreground">{p.domain}</span> : null}
      {detail === "full" ? (
        <div className="space-y-2">
          <label htmlFor={`${id}-title`} className="block space-y-1 text-xs text-muted-foreground">
            <span>Title</span>
            <input
              id={`${id}-title`}
              data-testid="link-view-title"
              value={title}
              onChange={(e) => set("viewTitle", e.target.value)}
              className="block h-7 w-full rounded-md border border-input bg-gray-950 px-2 text-sm text-white"
            />
          </label>
          <label htmlFor={`${id}-note`} className="block space-y-1 text-xs text-muted-foreground">
            <span>Note</span>
            <textarea
              id={`${id}-note`}
              data-testid="link-view-note"
              value={note}
              rows={3}
              onChange={(e) => set("viewNote", e.target.value)}
              className="block w-full resize-none rounded-md border border-input bg-gray-950 px-2 py-1 text-sm text-white"
            />
          </label>
          <ExternalLink href={p.url} testId="link-sheet-open" label={`Open ${p.domain}`} className="text-xs">
            Open link
          </ExternalLink>
        </div>
      ) : null}
    </SheetShell>
  );
}
