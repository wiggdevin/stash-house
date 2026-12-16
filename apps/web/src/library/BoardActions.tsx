"use client";
import { appPath } from "@stash/schema";
/** User-board actions (owner: A): rename, new sub-board (one level), delete. Library boards are read-only. */
import { FolderPlus, Pencil, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import type { Board } from "@stash/schema";
import { api } from "./api-client";
import { useInvalidateLibrary, useLatestMutation } from "./queries";

type Mode = "idle" | "rename" | "sub" | "delete";

export function BoardActions({ board, subBoardCount }: { board: Board; subBoardCount: number }) {
  const router = useRouter();
  const invalidate = useInvalidateLibrary();
  const [mode, setMode] = useState<Mode>("idle");
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const done = () => {
    setMode("idle");
    setText("");
    setError(null);
    invalidate();
    router.refresh();
  };
  const rename = useLatestMutation((title: string) => api.updateBoard(board.id, { title }), done);
  const sub = useLatestMutation((title: string) => api.createBoard({ title, parentId: board.id }), done);
  const del = useLatestMutation(
    () => api.deleteBoard(board.id),
    () => {
      invalidate();
      router.push(appPath(board.parentId ? `/b/${encodeURIComponent(board.parentId)}` : "/boards"));
    },
  );
  const onErr = { onError: (e: Error) => setError(e.message) };
  const cancel = () => {
    setMode("idle");
    setError(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    // A second submit while the first is in flight would create a second board (audit 2026-12-15).
    if (!t || rename.isPending || sub.isPending) return;
    if (mode === "rename") rename.mutate(t, onErr);
    if (mode === "sub") sub.mutate(t, onErr);
  };

  const pill = "inline-flex h-10 items-center gap-2 rounded-full bg-gray-900 px-4 text-sm text-white transition-colors duration-over hover:bg-gray-800";
  if (mode === "rename" || mode === "sub") {
    return (
      <form onSubmit={submit} className="flex items-center gap-2" data-testid="board-action-form">
        <input
          autoFocus
          data-testid="board-action-input"
          aria-label={mode === "rename" ? "Board name" : "Sub-board name"}
          placeholder={mode === "rename" ? board.title : "Sub-board name"}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            cancel();
          }}
          className="h-10 w-48 rounded-full border border-input bg-gray-900 px-4 text-sm text-white placeholder:text-muted-foreground focus:outline-none"
        />
        <button type="submit" data-testid="board-action-submit" disabled={rename.isPending || sub.isPending} className={`${pill} disabled:opacity-60`}>
          {mode === "rename" ? "Rename" : "Create"}
        </button>
        <button type="button" onClick={cancel} className="text-sm text-muted-foreground hover:text-white">
          Cancel
        </button>
        {error ? <span role="alert" className="text-xs text-destructive">{error}</span> : null}
      </form>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <button type="button" data-testid="board-rename" aria-label="Rename board" onClick={() => setMode("rename")} className={pill}>
        <Pencil aria-hidden className="size-4" />
        <span className="hidden sm:inline">Rename</span>
      </button>
      {!board.parentId ? (
        <button type="button" data-testid="board-new-sub" aria-label="New sub-board" onClick={() => setMode("sub")} className={pill}>
          <FolderPlus aria-hidden className="size-4" />
          <span className="hidden sm:inline">Sub-board</span>
        </button>
      ) : null}
      {mode === "delete" ? (
        <span
          className="flex items-center gap-2"
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            cancel();
          }}
        >
          <button
            type="button"
            autoFocus
            data-testid="board-delete-confirm"
            disabled={del.isPending}
            onClick={() => del.mutate(undefined, onErr)}
            className="inline-flex h-10 items-center rounded-full bg-destructive px-4 text-sm text-white disabled:opacity-60"
          >
            {subBoardCount === 0
              ? "Delete this board and its saves?"
              : "Delete this board, all its sub-boards and every save on these boards?"} Items stay in the library and on other boards.
          </button>
          <button
            type="button"
            data-testid="board-delete-cancel"
            onClick={cancel}
            className="text-sm text-muted-foreground hover:text-white"
          >
            Cancel
          </button>
          {error ? (
            <span role="alert" data-testid="board-action-error" className="text-xs text-destructive">
              {error}
            </span>
          ) : null}
        </span>
      ) : (
        <button type="button" data-testid="board-delete" aria-label="Delete board" onClick={() => {
            setError(null);
            setMode("delete");
          }} className={pill}>
          <Trash2 aria-hidden className="size-4" />
        </button>
      )}
    </div>
  );
}

export function NewBoardForm() {
  const router = useRouter();
  const invalidate = useInvalidateLibrary();
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const create = useLatestMutation(
    (t: string) => api.createBoard({ title: t }),
    (b) => {
      setTitle("");
      invalidate();
      router.push(appPath(`/b/${encodeURIComponent(b.id)}`));
    },
  );
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (title.trim() && !create.isPending) create.mutate(title.trim(), { onError: (err) => setError(err.message) });
      }}
    >
      <input
        data-testid="boards-new-title"
        aria-label="New board name"
        placeholder="New board"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        className="h-10 w-44 rounded-full border border-input bg-gray-900 px-4 text-sm text-white placeholder:text-muted-foreground focus:outline-none"
      />
      <button type="submit" data-testid="boards-new-submit" disabled={!title.trim() || create.isPending} className="h-10 rounded-full bg-white px-4 text-sm font-medium text-black disabled:opacity-40">
        Create
      </button>
      {error ? <span role="alert" className="text-xs text-destructive">{error}</span> : null}
    </form>
  );
}
