"use client";
import { useId } from "react";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { Field } from "@/ui";
import { DetailShell, domainOf, ExternalLink, KindCard, LinkButton, MediaImage, safeHref, Section, sheetDetail, SheetShell, TileFooter, viewString, viewWriter } from "../shared/ui";

export function LinkCard({ summary, size, inView }: CardProps) {
  const domain = domainOf(summary.sourceUrl) ?? summary.source;
  return <KindCard summary={summary} size={size} inView={inView} label="Link" meta={domain} posterChildren={<TileFooter className="bg-gradient-to-t from-black/70 to-transparent px-3 pb-2 pt-6"><figcaption data-testid="link-domain" className="truncate text-xs text-white/80">{domain}</figcaption></TileFooter>} />;
}

export function LinkDetail({ item }: DetailProps<"link">) {
  const p = item.payload;
  return (
    <DetailShell kind="link" title={item.title} summary={p.description ?? item.summary} label="Link">
      <div className="flex flex-wrap items-center gap-3">
        <span data-testid="link-domain" className="text-sm text-muted-foreground">{p.domain}</span>
        <LinkButton href={safeHref(p.url)} testId="link-open" label={`Open ${p.domain}`}>Open link</LinkButton>
      </div>
      {p.screenshot && <Section title="Screenshot" testId="link-screenshot"><MediaImage media={p.screenshot} alt={`${item.title} screenshot`} className="w-full" /></Section>}
      {p.ogImage && <Section title="Preview image" testId="link-og"><MediaImage media={p.ogImage} alt={`${item.title} preview`} className="max-w-xl" /></Section>}
      {!p.screenshot && !p.ogImage && <p data-testid="link-no-media" className="text-sm text-muted-foreground">No screenshot.</p>}
    </DetailShell>
  );
}

export function LinkSheet({ item, node, screenWidth, onViewChange }: SheetProps<"link">) {
  const p = item.payload, detail = sheetDetail(screenWidth), set = viewWriter("link", onViewChange);
  const title = viewString(node, "viewTitle", item.title), note = viewString(node, "viewNote", ""), id = useId(), media = p.screenshot ?? p.ogImage;
  return (
    <SheetShell kind="link" title={title} detail={detail}>
      {media && <MediaImage media={media} alt={title} className="w-full object-cover" testId="link-sheet-media" />}
      {detail !== "tiny" && <span className="shrink-0 truncate text-xs text-muted-foreground">{p.domain}</span>}
      {detail === "full" && (
        <div className="grid grid-cols-1 gap-stack">
          <Field label="Title" id={`${id}-title`} data-testid="link-view-title" value={title} onChange={(e) => set("viewTitle", e.target.value)} className="w-full" />
          <Field as="textarea" label="Note" id={`${id}-note`} data-testid="link-view-note" value={note} rows={3} onChange={(e) => set("viewNote", e.target.value)} className="w-full resize-none" />
          <ExternalLink href={p.url} testId="link-sheet-open" label={`Open ${p.domain}`} className="w-fit text-sm">Open link</ExternalLink>
        </div>
      )}
    </SheetShell>
  );
}
