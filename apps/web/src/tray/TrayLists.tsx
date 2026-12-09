"use client";
/** The Boards and Kinds tabs' first level: rows with counts (DESIGN.md tray rows, 34px). A row opens its items. */
import type { Board, FacetsResponse, ItemKind } from "@stash/schema";
import { ChevronRight, LayoutGrid } from "lucide-react";
import { KIND_RENDERERS } from "@/kinds/registry";
import { rowClass } from "./style";

const fmt = new Intl.NumberFormat("en-US");

export function BoardList({ boards, loading, onOpen }: { boards: Board[]; loading: boolean; onOpen: (b: Board) => void }) {
  if (loading) return <p className="py-6 text-center text-sm text-[#737373]">Loading</p>;
  if (!boards.length)
    return (
      <p data-testid="canvas-tray-boards-empty" className="py-6 text-center text-sm text-[#737373]">
        No boards yet
      </p>
    );
  const mine = boards.filter((b) => b.origin !== "library");
  const library = boards.filter((b) => b.origin === "library");
  const group = (title: string, list: Board[]) =>
    list.length ? (
      <section aria-label={title} className="mb-3">
        <h3 className="px-2.5 pb-1 text-[12px] font-medium tracking-wide text-[#737373] uppercase">{title}</h3>
        <ul>
          {list.map((b) => (
            <li key={b.id}>
              <button type="button" data-testid={`canvas-tray-board-${b.id}`} className={rowClass} onClick={() => onOpen(b)}>
                <LayoutGrid aria-hidden className="size-4 shrink-0 text-[#737373]" />
                <span className="min-w-0 flex-1 truncate">{b.title}</span>
                <span className="text-[13px] text-[#737373] tabular-nums">{fmt.format(b.itemCount)}</span>
                <ChevronRight aria-hidden className="size-4 shrink-0 text-[#525252]" />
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
  if (loading) return <p className="py-6 text-center text-sm text-[#737373]">Loading</p>;
  const kinds = (facets?.kinds ?? []).filter((k) => k.count > 0).sort((a, b) => b.count - a.count);
  if (!kinds.length)
    return (
      <p data-testid="canvas-tray-kinds-empty" className="py-6 text-center text-sm text-[#737373]">
        {facets ? "No items match" : "Kinds did not load"}
      </p>
    );
  return (
    <ul aria-label="Kinds">
      {kinds.map(({ kind, count }) => (
        <li key={kind}>
          <button type="button" data-testid={`canvas-tray-kind-${kind}`} className={rowClass} onClick={() => onOpen(kind)}>
            <span className="min-w-0 flex-1 truncate">{KIND_RENDERERS[kind].label}</span>
            <span className="text-[13px] text-[#737373] tabular-nums">{fmt.format(count)}</span>
            <ChevronRight aria-hidden className="size-4 shrink-0 text-[#525252]" />
          </button>
        </li>
      ))}
    </ul>
  );
}
