import { getStore as scopedStore } from "@stash/data";
import { pageStoreScope } from "@/lib/auth/page-context";
import type { Metadata } from "next";
import { getLibrary, getStore } from "@stash/data";
import { NewBoardForm } from "@/library/BoardActions";
import { BoardTiles } from "@/library/BoardTile";
import { boardCard, madeBoard } from "@/library/server/catalog";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Boards" };

export default async function BoardsPage() {
  const storeScope = await pageStoreScope();
  const mine = getStore(storeScope).listBoards().filter((b) => !b.parentId).map(b=>boardCard(b, getStore(storeScope)));
  const library = [madeBoard(scopedStore(storeScope)), ...getLibrary().boards()].map(b=>boardCard(b, getStore(storeScope)));
  return (
    <div className="space-y-12 pt-6">
      <section aria-labelledby="my-boards" className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 id="my-boards" className="text-4xl text-white">Your boards</h1>
          <NewBoardForm />
        </div>
        {mine.length ? (
          <BoardTiles boards={mine} label="Your boards" />
        ) : (
          <p className="text-sm text-muted-foreground">No boards yet. Save items to a board of your own; library boards are read-only.</p>
        )}
      </section>
      <section aria-labelledby="library-boards" className="space-y-5">
        <h2 id="library-boards" className="text-xl text-gray-500">
          Library <span className="text-muted-foreground">· {library.length} boards</span>
        </h2>
        <BoardTiles boards={library} label="Library boards" />
      </section>
    </div>
  );
}
