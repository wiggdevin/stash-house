"use client";
import { ListFilter } from "lucide-react";
import { useState } from "react";
import Link from "@/lib/auth/scoped-link";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { compactCount } from "./format";
import type { BoardCard } from "./types";

export function BoardTile({ board }: { board: BoardCard }) {
  const [failedCover, setFailedCover] = useState<string | null>(null);
  return (
    <Link href={`/b/${encodeURIComponent(board.id)}`} data-testid="board-tile" data-board-id={board.id} aria-label={`${board.title}, ${board.itemCount} ${board.itemCount === 1 ? "item" : "items"}`} className="group block">
      <span className="block aspect-[4/3] overflow-hidden rounded-grid bg-placeholder">
        {board.coverUrl && board.coverUrl !== failedCover && (
          <ScopedImg src={board.coverUrl} ref={(img) => { if (img?.complete && !img.naturalWidth) setFailedCover(board.coverUrl); }} onError={() => setFailedCover(board.coverUrl)} alt="" loading="lazy" className="size-full object-cover transition-transform duration-over-long ease-out group-hover:scale-[1.02]" />
        )}
      </span>
      <span className="mt-2 flex items-baseline justify-between gap-2">
        {board.kind === "smart" && <ListFilter aria-label="Smart board" className="size-4 shrink-0 self-center text-gray-400" />}
        <span className="min-w-0 flex-1 truncate text-sm2 text-white">{board.title}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{compactCount(board.itemCount)}</span>
      </span>
    </Link>
  );
}

export function BoardTiles({ boards, label }: { boards: BoardCard[]; label: string }) {
  return (
    <ul aria-label={label} className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-6">
      {boards.map((b) => <li key={b.id}><BoardTile board={b} /></li>)}
    </ul>
  );
}
