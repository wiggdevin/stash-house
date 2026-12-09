import { ScopedImg } from "@/lib/auth/scoped-tags";
/**
 * Generic renderers (owner: B). Every kind starts on these; B replaces them kind by kind.
 * Media goes through mediaUrl() so it is served by /media/* (never raw svg).
 */
import { mediaUrl, type ItemKind } from "@stash/schema";
import type { CardProps, DetailProps, KindRenderer, SheetProps } from "@/contracts";

export function FallbackCard({ summary }: CardProps) {
  const cover = summary.cover;
  const ratio = cover?.width && cover.height ? cover.width / cover.height : 4 / 5;
  return (
    <figure data-testid="item-card" data-kind={summary.kind} className="overflow-hidden rounded-grid bg-placeholder">
      {cover ? (
        // eslint-disable-next-line @next/next/no-img-element
        <ScopedImg src={mediaUrl(cover.media)} alt={summary.title} loading="lazy" className="block h-auto w-full" style={{ aspectRatio: ratio }} />
      ) : (
        <div className="grid place-items-center p-4 text-sm text-muted-foreground" style={{ aspectRatio: ratio }}>
          {summary.title}
        </div>
      )}
    </figure>
  );
}

export function FallbackDetail({ item }: DetailProps) {
  return (
    <article data-testid="item-detail" data-kind={item.kind} className="space-y-3 p-page">
      <h1 className="text-2xl text-white">{item.title}</h1>
      {item.summary ? <p className="text-sm text-muted-foreground">{item.summary}</p> : null}
      {item.cover ? (
        // eslint-disable-next-line @next/next/no-img-element
        <ScopedImg src={mediaUrl(item.cover.media)} alt={item.title} className="max-h-[70vh] w-auto rounded-grid" />
      ) : null}
    </article>
  );
}

export function FallbackSheet({ item, screenWidth }: SheetProps) {
  return (
    <div data-testid="item-sheet" data-kind={item.kind} className="h-full w-full overflow-hidden rounded-lg bg-card p-3 text-sm">
      {screenWidth > 120 ? <p className="truncate text-white">{item.title}</p> : null}
    </div>
  );
}

export function fallbackRenderer<K extends ItemKind>(kind: K, label: string): KindRenderer<K> {
  return { kind, label, Card: FallbackCard, Detail: FallbackDetail as unknown as KindRenderer<K>["Detail"], Sheet: FallbackSheet as unknown as KindRenderer<K>["Sheet"] };
}
