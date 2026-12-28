"use client";
import { ITEM_KINDS, type Board, type FacetsResponse, type ItemKind } from "@stash/schema";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { KIND_RENDERERS } from "@/kinds/registry";
import { Button, EmptyState, Row, SectionHeader } from "@/ui";

const fmt = new Intl.NumberFormat("en-US");

const ListRow = ({ id, label, count, onClick }: { id: string; label: string; count?: number; onClick: () => void }) => (
  <li>
    <Row data-testid={`canvas-tray-${id}`} onClick={onClick}>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="text-xs text-muted-foreground tabular-nums">{count === undefined ? null : fmt.format(count)}</span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </Row>
  </li>
);

export const LoadError = ({ children, retry, busy }: { children: ReactNode; retry: () => void; busy: boolean }) => (
  <div role="alert" className="flex flex-col items-center gap-stack px-4 py-6 text-center text-sm text-destructive">
    {children}<Button variant="secondary" size="sm" busy={busy} onClick={retry}>Try again</Button>
  </div>
);

export function BoardList({ boards, loading, error, onOpen }: { boards: Board[]; loading: boolean; error: ReactNode; onOpen: (b: Board) => void }) {
  if (loading) return <EmptyState>Loading</EmptyState>;
  if (error) return error;
  if (!boards.length) return <div data-testid="canvas-tray-boards-empty"><EmptyState>No boards yet</EmptyState></div>;
  const group = (title: string, list: Board[]) => list.length > 0 && (
    <section aria-label={title} className="mb-3">
      <div className="px-3 py-1"><SectionHeader>{title}</SectionHeader></div>
      <ul>{list.map((b) => <ListRow key={b.id} id={`board-${b.id}`} label={b.title} count={b.itemCount} onClick={() => onOpen(b)} />)}</ul>
    </section>
  );
  return <>{group("Your boards", boards.filter((b) => b.origin !== "library"))}{group("Library boards", boards.filter((b) => b.origin === "library"))}</>;
}

export function KindList({ facets, loading, onOpen }: { facets: FacetsResponse | undefined; loading: boolean; onOpen: (k: ItemKind) => void }) {
  if (loading) return <EmptyState>Loading</EmptyState>;
  const counts = new Map(facets?.kinds.map((k) => [k.kind, k.count]));
  const kinds = ITEM_KINDS.map((kind) => ({ kind, count: counts.get(kind) ?? 0 })).sort((a, b) => b.count - a.count);
  return <ul aria-label="Kinds">{kinds.map(({ kind, count }) => <ListRow key={kind} id={`kind-${kind}`} label={KIND_RENDERERS[kind].label} count={facets && count} onClick={() => onOpen(kind)} />)}</ul>;
}
