"use client";
import { appPath, type Board } from "@stash/schema";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { cn } from "@/lib/cn";
import { Button, Field, focusRing } from "@/ui";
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
    if (!text.trim() || action.isPending) return;
    setError(undefined);
    action.mutate(text.trim(), { onError: e => setError(e.message) });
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

export const boardInput = cn("min-h-control w-full min-w-0 flex-1 rounded-row border border-white/10 bg-field px-3 text-base text-white placeholder:text-muted-foreground max-sm:min-h-11 pointer-coarse:min-h-11", focusRing);

export function NewBoardForm({ className }: { className?: string }) {
  const router = useRouter(), invalidate = useInvalidateLibrary(), [title, setTitle] = useState(""), [error, setError] = useState<string | null>(null);
  const create = useLatestMutation((t: string) => api.createBoard({ title: t }), (b) => { setTitle(""); invalidate(); router.push(appPath(`/b/${encodeURIComponent(b.id)}`)); });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim() || create.isPending) return;
    setError(null);
    create.mutate(title.trim(), { onError: err => setError(err.message) });
  };
  return (
    <form className={cn("flex flex-wrap items-center gap-float", className)} onSubmit={submit}>
      <input data-testid="boards-new-title" aria-label="New board name" placeholder="New board" value={title} onChange={(e) => setTitle(e.target.value)} className={boardInput} />
      <Button type="submit" data-testid="boards-new-submit" disabled={!title.trim() || create.isPending}>Create</Button>
      {error && <p role="alert" className="basis-full text-sm break-words text-destructive">{error}</p>}
    </form>
  );
}
