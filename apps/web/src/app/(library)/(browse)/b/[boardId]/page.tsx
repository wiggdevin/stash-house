import { acceptsSaves } from "@/library/types";
import { getStore } from "@stash/data";
import { MADE_BOARD_ID } from "@stash/schema";
import { ChevronLeft } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { pageStoreScope } from "@/lib/auth/page-context";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { control } from "@/ui";
import { BoardManager } from "@/library/boards/Deletions";
import { BoardTools } from "@/library/boards/BoardTools";
import { shortAge } from "@/library/format";
import { BoardSelect, GridCount, LibraryGrid } from "@/library/LibraryGrid";
import { boardCard, childBoards, findBoard, libraryGenerated, listItems } from "@/library/server/catalog";
import { safeDecode } from "@/library/server/http";
import { ShareButton } from "@/library/ShareButton";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ boardId: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const store = getStore(await pageStoreScope());
  return { title: findBoard(safeDecode((await params).boardId), store)?.title ?? "Board" };
}

export default async function BoardPage({ params }: Props) {
  const scope = await pageStoreScope(), store = getStore(scope);
  const board = findBoard(safeDecode((await params).boardId), store);
  if (!board) notFound();
  const parent = board.parentId ? findBoard(board.parentId, store) : null;
  const children = board.origin === "user" ? childBoards(board.id, store).map((b) => boardCard(b, store)) : [];
  const query = { board: board.id, limit: 60 };
  const initial = listItems(query, store);
  const saveeUrl = board.description?.match(/^Synced from Savee, one way: (https:\/\/savee\.com\/\S+) \(savee board [0-9a-f]{24}\)$/)?.[1];
  const made = board.id === MADE_BOARD_ID;
  const when = board.origin === "user" ? (board.updatedAt ?? board.createdAt) : made ? null : libraryGenerated();
  const age = shortAge(when);
  const heading = (
    <>
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-1 pt-7 pb-block sm:gap-stack xl:grid-cols-3" data-testid="board-header" data-origin={board.origin}>
        <Link href={parent ? `/b/${encodeURIComponent(parent.id)}` : "/boards"} aria-label={parent ? `Back to ${parent.title}` : "Back to boards"}
          className={cn(control("quiet", "sm", true), "-ml-3 max-sm:-ml-4 pointer-coarse:-ml-4")} data-testid="board-back">
          <ChevronLeft aria-hidden className="size-5 max-sm:-translate-x-0.5 pointer-coarse:-translate-x-0.5" />
        </Link>
        <div className="min-w-0 xl:text-center">
          {parent && <p className="truncate text-xs text-muted-foreground">{parent.title}</p>}
          <h1 className="truncate text-base font-medium text-white sm:text-2xl" title={board.title}>{board.title}</h1>
          <p className="truncate text-xs text-muted-foreground" data-testid="board-meta">
            <GridCount />
            {age && <span className="max-sm:sr-only"><span aria-hidden className="mx-2">·</span><time dateTime={when ?? undefined}>Updated {age === "now" ? "just now" : `${age} ago`}</time></span>}
          </p>
          {board.description && (
            <p className="truncate text-sm text-muted-foreground" title={saveeUrl ? undefined : board.description}>
              {saveeUrl ? <a href={saveeUrl} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-white">Synced from Savee</a> : board.description}
            </p>
          )}
        </div>
        <BoardTools key={board.id} board={board} canDelete={scope.role === "owner"}>
          <BoardSelect />
          <ShareButton path={`/b/${encodeURIComponent(board.id)}`} />
        </BoardTools>
      </div>
      {children.length > 0 && (
        <section aria-labelledby="sub-boards" className="space-y-stack pb-8">
          <BoardManager canDelete={scope.role === "owner"} boards={children} label="Sub-boards"
            heading={<h2 id="sub-boards" className="text-sm2 font-medium text-muted-foreground">Sub-boards</h2>} />
        </section>
      )}
    </>
  );
  return (
    <LibraryGrid heading={heading}
      query={query}
      smartId={board.kind === "smart" ? board.id : undefined}
      writableBoard={acceptsSaves(board) ? { id: board.id, title: board.title } : undefined}
      initial={{ items: initial.items, pageInfo: { nextCursor: initial.nextCursor, total: initial.total } }}
      label={board.title}
      empty={board.kind === "smart" ? "No items match this rule yet." : made ? "Nothing made yet. Select a frame on a canvas and press Save to Made." : board.origin === "user" ? "Nothing saved here yet. Open an item and press S to save it." : "This board is empty."}
    />
  );
}
