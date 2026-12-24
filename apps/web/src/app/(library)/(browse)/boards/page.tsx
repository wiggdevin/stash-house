import { getLibrary, getStore } from "@stash/data";
import { headers } from "next/headers";
import { readAuthConfig } from "@/lib/auth/config";
import type { Metadata } from "next";
import { pageStoreScope } from "@/lib/auth/page-context";
import { BoardManager } from "@/library/boards/Deletions";
import { BoardTiles } from "@/library/BoardTile";
import { boardCard, madeBoard, userBoards } from "@/library/server/catalog";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Boards" };

export default async function BoardsPage() {
  const scope = await pageStoreScope(), store = getStore(scope);
  const auth = readAuthConfig();
  const activity = auth.mode === "open" && (!auth.remote?.host || (await headers()).get("host") !== auth.remote.host);
  const mine = userBoards(store).filter((b) => !b.parentId).map((b) => boardCard(b, store));
  const library = [madeBoard(store), ...getLibrary().boards()].map((b) => boardCard(b, store));
  return (
    <div className="space-y-12 pt-6">
      <section aria-labelledby="my-boards" className="space-y-5">
        <BoardManager canDelete={scope.role === "owner"} activity={activity} boards={mine} label="Your boards"
          heading={<h1 id="my-boards" className="text-3xl text-white">Your boards</h1>} />
      </section>
      <section aria-labelledby="library-boards" className="space-y-5">
        <h2 id="library-boards" className="text-sm2 font-medium text-muted-foreground">Library <span className="tabular-nums">{library.length}</span></h2>
        <BoardTiles boards={library} label="Library boards" />
      </section>
    </div>
  );
}
