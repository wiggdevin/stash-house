"use client";
import { appPath, type Board } from "@stash/schema";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button, Field } from "@/ui";
import { Panel } from "./Panel";
import { api } from "./api-client";
import { useInvalidateLibrary, useLatestMutation } from "./queries";

export function BoardActionForm({ board, mode, close }: { board: Board; mode: "rename" | "sub"; close: () => void }) {
  const router = useRouter(), invalidate = useInvalidateLibrary();
  const [text, setText] = useState(""), [error, setError] = useState<string>();
  const done = () => { close(); invalidate(); router.refresh(); };
  const rename = useLatestMutation((title: string) => api.updateBoard(board.id, { title }), done);
  const sub = useLatestMutation((title: string) => api.createBoard({ title, parentId: board.id }), done);
  const action = mode === "rename" ? rename : sub;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim() && !action.isPending) action.mutate(text.trim(), { onError: e => setError(e.message) });
  };
  return (
    <Panel title={mode === "rename" ? "Rename board" : "New sub-board"} close={close} busy={action.isPending}>
      <form onSubmit={submit} className="space-y-stack" data-testid="board-action-form">
        <Field data-autofocus data-testid="board-action-input" label={mode === "rename" ? "Board name" : "Sub-board name"}
          placeholder={mode === "rename" ? board.title : "Sub-board name"} value={text} error={error} onChange={e => setText(e.target.value)} />
        <div className="flex justify-end gap-float">
          <Button variant="quiet" disabled={action.isPending} onClick={close}>Cancel</Button>
          <Button type="submit" data-testid="board-action-submit" disabled={action.isPending}>{mode === "rename" ? "Rename" : "Create"}</Button>
        </div>
      </form>
    </Panel>
  );
}

export function NewBoardForm() {
  const router = useRouter(), invalidate = useInvalidateLibrary(), [title, setTitle] = useState(""), [error, setError] = useState<string | null>(null);
  const create = useLatestMutation((t: string) => api.createBoard({ title: t }), (b) => { setTitle(""); invalidate(); router.push(appPath(`/b/${encodeURIComponent(b.id)}`)); });
  return (
    <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (title.trim() && !create.isPending) create.mutate(title.trim(), { onError: (err) => setError(err.message) }); }}>
      <input data-testid="boards-new-title" aria-label="New board name" placeholder="New board" value={title} onChange={(e) => setTitle(e.target.value)} className="h-11 w-44 rounded-full border border-input bg-gray-900 px-4 text-sm text-white placeholder:text-muted-foreground focus:outline-none" />
      <button type="submit" data-testid="boards-new-submit" disabled={!title.trim() || create.isPending} className="h-11 rounded-full bg-white px-4 text-sm font-medium text-black disabled:cursor-not-allowed disabled:bg-gray-800 disabled:text-gray-400">Create</button>
      {error && <span role="alert" className="text-xs text-destructive">{error}</span>}
    </form>
  );
}
