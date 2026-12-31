"use client";
import { ListFilter } from "lucide-react";
import { useState } from "react";
import Link from "@/lib/auth/scoped-link";
import { PreviewImg } from "@/lib/preview-img";
import { compactCount } from "./format";
import type { BoardCard } from "./types";

/** `eager`: a tile on the first screen, whose cover should not wait for layout to be asked for. */
export function BoardTile({ board, eager }: { board: BoardCard; eager?: boolean }) {
  const [failedCover, setFailedCover] = useState<string | null>(null);
  return (
    <Link href={`/b/${encodeURIComponent(board.id)}`} data-testid="board-tile" data-board-id={board.id} aria-label={`${board.title}, ${board.itemCount} ${board.itemCount === 1 ? "item" : "items"}${board.kind === "smart" ? ", smart board" : ""}`} className="group block">
      <span className="block aspect-[4/3] overflow-hidden rounded-grid bg-placeholder">
        {board.coverUrl && board.coverUrl !== failedCover && (
          <PreviewImg src={board.coverUrl} sizes="(min-width: 1280px) 17vw, (min-width: 1024px) 20vw, (min-width: 640px) 33vw, 50vw" fallbackWidth={320} onFail={() => setFailedCover(board.coverUrl)} alt="" loading={eager ? "eager" : "lazy"} decoding="async" className="size-full object-cover transition-transform duration-over-long ease-out group-hover:scale-[1.02]" />
        )}
      </span>
      <span className="mt-2 flex items-baseline justify-between gap-2">
        {board.kind === "smart" && <ListFilter aria-hidden className="size-4 shrink-0 self-center text-muted-foreground" />}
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
