"use client";
/** The Boards and Kinds tabs' first level: rows with counts (DESIGN.md tray rows, 34px). A row opens its items. */
import { ITEM_KINDS, type Board, type FacetsResponse, type ItemKind } from "@stash/schema";
import { ChevronRight, LayoutGrid } from "lucide-react";
import { KIND_RENDERERS } from "@/kinds/registry";
import { rowClass } from "./style";

const fmt = new Intl.NumberFormat("en-US");

export function BoardList({ boards, loading, onOpen }: { boards: Board[]; loading: boolean; onOpen: (b: Board) => void }) {
  if (loading) return <p className="py-6 text-center text-sm text-muted-foreground">Loading</p>;
  if (!boards.length)
    return (
      <p data-testid="canvas-tray-boards-empty" className="py-6 text-center text-sm text-muted-foreground">
        No boards yet
      </p>
    );
  const mine = boards.filter((b) => b.origin !== "library");
  const library = boards.filter((b) => b.origin === "library");
  const group = (title: string, list: Board[]) =>
    list.length ? (
      <section aria-label={title} className="mb-3">
        <h3 className="px-2.5 pb-1 text-[12px] font-medium tracking-wide text-muted-foreground uppercase">{title}</h3>
        <ul>
          {list.map((b) => (
            <li key={b.id}>
              <button type="button" data-testid={`canvas-tray-board-${b.id}`} className={rowClass + " max-sm:h-11 pointer-coarse:h-11"} onClick={() => onOpen(b)}>
                <LayoutGrid strokeWidth={2.15} aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{b.title}</span>
                <span className="text-[13px] text-muted-foreground tabular-nums">{fmt.format(b.itemCount)}</span>
                <ChevronRight strokeWidth={2.15} aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              </button>
            </li>
          ))}
        </ul>
      </section>
    ) : null;
  return (
    <>
      {group("Your boards", mine)}
      {group("Library boards", library)}
    </>
  );
}

export function KindList({ facets, loading, onOpen }: { facets: FacetsResponse | undefined; loading: boolean; onOpen: (k: ItemKind) => void }) {
  if (loading) return <p className="py-6 text-center text-sm text-muted-foreground">Loading</p>;
  // A zero count (or failed counts request) must never remove a former filter choice.
  const counts = new Map(facets?.kinds.map((k) => [k.kind, k.count]));
  const kinds = ITEM_KINDS.map((kind) => ({ kind, count: counts.get(kind) ?? 0 })).sort((a, b) => b.count - a.count);
  return (
    <ul aria-label="Kinds">
      {kinds.map(({ kind, count }) => (
        <li key={kind}>
          <button type="button" data-testid={`canvas-tray-kind-${kind}`} className={rowClass + " max-sm:h-11 pointer-coarse:h-11"} onClick={() => onOpen(kind)}>
            <span className="min-w-0 flex-1 truncate">{KIND_RENDERERS[kind].label}</span>
            <span className="text-[13px] text-muted-foreground tabular-nums">{facets ? fmt.format(count) : null}</span>
            <ChevronRight strokeWidth={2.15} aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          </button>
        </li>
      ))}
    </ul>
  );
}
