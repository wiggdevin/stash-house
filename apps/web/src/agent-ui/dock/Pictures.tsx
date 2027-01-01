"use client";
import { Button, IconButton } from "@/ui";
import { appPath } from "@stash/schema";
import { CONVERT_ACCEPT, needsConvert, readablePicture } from "@/library/convert-picture";
import { AlertCircle, ImageOff, Loader2, Paperclip, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export function Picture({ file, className }: { file: File; className: string }) {
  const [url, set] = useState(""), [broken, fail] = useState("");
  useEffect(() => {
    const src = URL.createObjectURL(file);
    set(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  if (!url) return <span className={className} />;
  return broken !== url ? <img onError={() => fail(url)} src={url} alt={file.name} className={className} /> : <ImageOff aria-label="Picture unavailable" className="m-auto size-5 text-destructive" />;
}

export async function uploadPicture(file: File, chat: boolean, signal?: AbortSignal): Promise<string> {
  const body = new FormData();
  body.set("file", await readablePicture(file, signal));
  const response = await fetch(chat ? appPath("/api/agent/attachments") : appPath("/api/image-queries"), { method: "POST", body, signal });
  if (response.status === 413) throw Error("This picture is too large.");
  if ([401,403].includes(response.status)) throw Error("You don’t have access to add pictures.");
  if ([400,415,422].includes(response.status)) throw Error("Can’t read this picture. It may be damaged or unsupported.");
  if (!response.ok) throw Error("Couldn’t upload. Try again.");
  const data = await response.json();
  const id = chat ? data.attachmentId : data.imageQueryId;
  if (typeof id !== "string") throw Error("Couldn’t upload. Try again.");
  return id;
}

/** `file` is what was picked, `shown` the readable copy of it when it had to be converted. */
type Pending = { file: File; shown?: File; key: number; id?: string; error?: string };
export type ChatPicture = { file: File; shown?: File; id: string };
const discard = (id: string) => void fetch(appPath(`/api/agent/attachments/${encodeURIComponent(id)}`), { method: "DELETE" }).catch(() => {});
export type DraftInput = { text: string; files: File[]; canvasId?: string };
export const askWith = (detail: DraftInput) => !window.dispatchEvent(new CustomEvent("stash:ask-draft", { detail, cancelable: true }));

export function usePictures() {
  const [entries, set] = useState<Pending[]>([]), [warning, warn] = useState("");
  const current = useRef<Pending[]>([]), seq = useRef(0);
  // Stops the conversion of a picture that is no longer attached: conversions run one at a time, so the next one waits for it.
  const converting = useRef(new Map<number, AbortController>());
  const update = (next: Pending[]) => { current.current = next; set(next); };
  useEffect(() => () => {
    for (const p of current.current) if (p.id) discard(p.id);
    for (const c of converting.current.values()) c.abort();
    current.current = [];
  }, []);
  const remove = (p: Pending) => {
    if (p.id) discard(p.id);
    converting.current.get(p.key)?.abort();
    update(current.current.filter(x => x.key !== p.key)); warn("");
  };
  const uploadEntry = (p: Pending) => {
    const finish = (next: Pending) => {
      if (current.current.some(x => x.key === p.key)) update(current.current.map(x => x.key === p.key ? next : x));
      else if (next.id) discard(next.id);
    };
    const stop = new AbortController();
    converting.current.set(p.key, stop);
    // The upload is left to end: one stopped after the server stored it could not be discarded.
    void readablePicture(p.file, stop.signal).finally(() => converting.current.delete(p.key)).then(async shown => finish({ ...p, shown, id: await uploadPicture(shown, true) })).catch(e => finish({ ...p, error: e instanceof TypeError ? "Check your connection." : e.message }));
  };
  const retry = (p: Pending) => {
    if (!current.current.some(x => x.key === p.key)) return;
    converting.current.get(p.key)?.abort();
    const next: Pending = { file: p.file, key: p.key };
    update(current.current.map(x => x.key === p.key ? next : x));
    warn("");
    uploadEntry(next);
  };
  const add = (files: File[]) => {
    const fresh = files.filter(file => !current.current.some(p => p.file === file));
    const batch = fresh.slice(0, 4 - current.current.length).map(file => ({ file, key: ++seq.current }));
    warn(fresh.length > batch.length ? "Up to four pictures. Remove one to add another." : "");
    update([...current.current, ...batch]);
    for (const p of batch) uploadEntry(p);
  };
  return {
    entries, warning, add, remove, retry, hasDraft: () => current.current.length > 0,
    ready: entries.filter((p): p is Pending & ChatPicture => !!p.id),
    blocked: entries.some(p => !p.id),
    /** Which of these are still attached: one removed while a send waited must not go out with it. */
    held: (wanted: readonly ChatPicture[]) => wanted.filter(w => current.current.some(p => p.id === w.id)),
    /** A refused send: the held copies go now (one a run still holds stays, the server keeps it). */
    refused: (sent: readonly ChatPicture[]) => { for (const p of sent) discard(p.id); },
    sent: (sentIds?: readonly string[]) => {
      if (sentIds) {
        const ids = new Set(sentIds);
        update(current.current.filter(p => !(p.id && ids.has(p.id))));
      } else {
        update(current.current.filter(p => !entries.includes(p)));
      }
      warn("");
    },
  };
}

export type Pictures = ReturnType<typeof usePictures>;
export function PictureStrip({ pictures: p }: { pictures: Pictures }) {
  return <>
    <div className="flex flex-wrap gap-2 px-float pt-float empty:hidden" aria-live="polite">
      {p.entries.map(x => <div key={x.key} className="relative mb-1 grid size-14 overflow-hidden rounded-card bg-gray-800 ring-1 ring-white/15">
        {x.error ? <ImageOff aria-hidden className="m-auto size-5 text-destructive" /> : (x.shown || !needsConvert(x.file)) && <Picture file={x.shown ?? x.file} className="size-full object-cover" />}
        <IconButton icon={X} type="button" data-testid={`agent-attachment-remove-${x.key}`} label={`Remove ${x.file.name}`} onClick={() => p.remove(x)} size="lg" className="absolute top-0 right-0 items-start justify-end bg-transparent p-1 actionable:hover:bg-transparent [--control-icon-size:var(--spacing-panel)] [&>svg]:rounded-control [&>svg]:bg-surface [&>svg]:p-0.5" />
        {!x.id && !x.error && <progress aria-label={`Uploading ${x.file.name}`} className="absolute inset-x-0 bottom-0 h-2 w-full" />}
      </div>)}
    </div>
    {p.entries.some(x => !x.id && !x.error) && <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 aria-hidden className="size-4 motion-safe:animate-spin" />Uploading…</p>}
    {p.entries.map(x => x.error && <p role="alert" key={x.key} className="text-xs break-words"><AlertCircle aria-hidden className="mr-1 inline size-4 text-destructive" />{x.file.name} · {x.error} <Button size="sm" variant="quiet" type="button" data-testid={`agent-attachment-retry-${x.key}`} className="min-h-11 underline" onClick={() => p.retry(x)}>Retry</Button></p>)}
    {p.warning && <p role="alert" className="text-xs">{p.warning}</p>}
  </>;
}
export function Attach({ pictures }: { pictures: Pictures }) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <input data-testid="agent-attachment-file" aria-label="Choose pictures" hidden type="file" accept={`image/*,${CONVERT_ACCEPT}`} multiple ref={input} onChange={e => { pictures.add(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
    <IconButton icon={Paperclip} type="button" data-testid="agent-attach" label="Attach pictures" disabled={pictures.entries.length >= 4} onClick={() => input.current?.click()} size="lg" />
  </>;
}
