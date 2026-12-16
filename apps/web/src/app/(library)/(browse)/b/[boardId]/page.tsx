import { getStore as scopedStore } from "@stash/data";
import { pageStoreScope } from "@/lib/auth/page-context";
import { MADE_BOARD_ID } from "@stash/schema";
import type { Metadata } from "next";
import { ChevronLeft } from "lucide-react";
import Link from "@/lib/auth/scoped-link";
import { notFound } from "next/navigation";
import { BoardActions } from "@/library/BoardActions";
import { BoardTiles } from "@/library/BoardTile";
import { BoardTools } from "@/library/boards/BoardTools";
import { shortAge } from "@/library/format";
import { LibraryGrid } from "@/library/LibraryGrid";
import { boardCard, childBoards, findBoard, libraryGenerated, listItems } from "@/library/server/catalog";
import { ShareButton } from "@/library/ShareButton";
import { safeDecode } from "@/library/server/http";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ boardId: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const storeScope = await pageStoreScope();
  const board = findBoard(safeDecode((await params).boardId), scopedStore(storeScope));
  return { title: board?.title ?? "Board" };
}

export default async function BoardPage({ params }: Props) {
  const storeScope = await pageStoreScope();
  const id = safeDecode((await params).boardId);
  const board = findBoard(id, scopedStore(storeScope));
  if (!board) notFound();
  const parent = board.parentId ? findBoard(board.parentId, scopedStore(storeScope)) : null;
  const children = board.origin === "user" ? childBoards(board.id, scopedStore(storeScope)).map(b=>boardCard(b,scopedStore(storeScope))) : [];
  const query = { board: board.id, limit: 60 };
  const initial = listItems(query, scopedStore(storeScope));
  const saveeUrl = board.description?.match(/^Synced from Savee, one way: (https:\/\/savee\.com\/\S+) \(savee board [0-9a-f]{24}\)$/)?.[1];
  // Savee meta: "5,080 saves · 6h". User boards use their own time; library boards have none of their own,
  // so they show when library.json was generated (the same age on every library board).
  const made = board.id === MADE_BOARD_ID;
  const when = board.origin === "user" ? (board.updatedAt ?? board.createdAt) : made ? null : libraryGenerated();
  const age = shortAge(when);
  return (
    <>
      <div className="grid grid-cols-[auto_1fr] items-start gap-x-4 gap-y-5 pt-6 pb-16 sm:pt-14 xl:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] xl:gap-y-4 lg:pt-12 lg:pb-20" data-testid="board-header" data-origin={board.origin}>
        <Link
          href={parent ? `/b/${encodeURIComponent(parent.id)}` : "/boards"}
          aria-label={parent ? `Back to ${parent.title}` : "Back to boards"}
          data-testid="board-back"
          className="-ml-2.5 inline-flex size-10 items-center justify-center justify-self-start rounded-full text-gray-400 hover:bg-gray-900 hover:text-white"
        >
          <ChevronLeft aria-hidden className="size-5" />
        </Link>
        <div className="col-span-2 row-start-2 mx-auto min-w-0 max-w-[480px] text-center [overflow-wrap:anywhere] xl:col-span-1 xl:col-start-2 xl:row-start-1">
          {parent ? <p className="text-xs text-muted-foreground">{parent.title}</p> : null}
          <h1 className="text-4xl2 text-white">{board.title}</h1>
          <p className="mt-1 text-sm2 text-gray-500" data-testid="board-meta">
            {board.itemCount.toLocaleString("en-US")} {board.itemCount === 1 ? "save" : "saves"}
            {age ? (
              <>
                <span aria-hidden className="mx-2">·</span>
                <time dateTime={when ?? undefined}>{age}</time>
              </>
            ) : null}
          </p>
          {board.description ? (
            <p className="mx-auto mt-3 max-w-xl text-sm text-muted-foreground">
              {saveeUrl ? (
                <a href={saveeUrl} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-white">
                  Synced from Savee
                </a>
              ) : board.description}
            </p>
          ) : null}
        </div>
        <div className="col-span-2 row-start-3 flex min-w-0 flex-wrap items-center justify-center gap-1.5 sm:gap-2 xl:col-span-1 xl:col-start-3 xl:row-start-1 xl:justify-end">
          <BoardTools board={{ id: board.id, title: board.title, origin: board.origin, itemCount: board.itemCount }} />
          {board.origin === "user" ? <BoardActions board={board} subBoardCount={children.length} /> : null}
          <ShareButton path={`/b/${encodeURIComponent(board.id)}`} />
        </div>
      </div>
      {children.length ? (
        <section aria-labelledby="sub-boards" className="pb-8">
          <h2 id="sub-boards" className="pb-4 text-sm text-muted-foreground">Sub-boards</h2>
          <BoardTiles boards={children} label="Sub-boards" />
        </section>
      ) : null}
      <LibraryGrid
        query={query}
        writableBoard={board.origin === "user" && !made ? { id: board.id, title: board.title } : undefined}
        initial={{ items: initial.items, pageInfo: { nextCursor: initial.nextCursor, total: initial.total } }}
        label={board.title}
        empty={
          made
            ? "Nothing made yet. Select a frame on a canvas and press Save to Made."
            : board.origin === "user"
              ? "Nothing saved here yet. Open an item and press S to save it."
              : "This board is empty."
        }
      />
    </>
  );
}
