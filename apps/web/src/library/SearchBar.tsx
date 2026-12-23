"use client";
import { appPath, unscopedPath } from "@stash/schema";
import { AlertCircle, ImageOff, ImagePlus, Loader2, MessageCircle, Search, X } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { askWith, Picture, uploadPicture } from "@/agent-ui/dock/Pictures";
import { IconButton } from "@/ui";
import { hasOpenTrap } from "./focus-trap";
import { useHotkey } from "./hotkeys";
import { RecentSearches, useRecordSearch } from "./pills/RecentSearches";
import { showToast } from "./Toast";

export function searchPath(params: string, text: string, id?: string) {
  const p = new URLSearchParams(params);
  p.delete("q"); p.delete("cursor"); p.delete("imageQueryId");
  if (id) { p.set("imageQueryId", id); p.delete("nearColor"); }
  if (text.trim()) p.set("q", text.trim());
  return appPath("/search" + (p.size ? "?" + p.toString().replaceAll("+", "%20") : ""));
}

export function SearchBar() {
  const router = useRouter(), searching = unscopedPath(usePathname() ?? "/") === "/search";
  const params = useSearchParams(), url = searching ? params.toString() : "", urlQ = searching ? params.get("q") ?? "" : "";
  const imageId = searching ? params.get("imageQueryId") ?? undefined : undefined;
  const [q, setQ] = useState(urlQ), [focused, focus] = useState(false), [drag, setDrag] = useState(false);
  const [expiredId, setExpired] = useState<string>();
  const [picture, setPicture] = useState<{ file: File; id?: string; error?: string }>();
  const input = useRef<HTMLInputElement>(null), picker = useRef<HTMLInputElement>(null), record = useRecordSearch();
  const askButton = useRef<HTMLButtonElement>(null), composing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), controller = useRef<AbortController | null>(null);
  const { agent } = useAgentCapabilities();
  const file = picture && (!picture.id || picture.id === imageId || controller.current) ? picture.file : undefined;
  const state = useRef({ q, url, imageId });
  state.current = { q, url, imageId };
  useEffect(() => { if (document.activeElement !== input.current) setQ(urlQ); }, [urlQ]);
  useEffect(() => () => { clearTimeout(timer.current); controller.current?.abort(); }, []);
  useHotkey("/", () => input.current?.focus());
  useEffect(() => {
    const pick = () => picker.current?.click();
    const expired = (e: Event) => setExpired((e as CustomEvent<string>).detail);
    window.addEventListener("stash:pick-picture", pick);
    window.addEventListener("stash:expired-picture", expired);
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !hasOpenTrap()) { e.preventDefault(); input.current?.focus(); input.current?.select(); }
      if (e.key === "Escape") setDrag(false);
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("stash:pick-picture", pick);
      window.removeEventListener("stash:expired-picture", expired);
    };
  }, []);
  const navigate = (path: string) => {
    if (searching) router.replace(path, { scroll: false });
    else router.push(path, { scroll: false });
  };
  const suggest = (text: string) => {
    clearTimeout(timer.current);
    setQ(text);
    if (!composing.current) timer.current = setTimeout(() => navigate(searchPath(url, text, picture?.id ?? imageId)), 250);
  };
  const go = (text: string) => {
    clearTimeout(timer.current);
    if (text.trim()) record.mutate(text.trim());
    input.current?.blur(); focus(false);
    const path = searchPath(url, text, picture?.id ?? imageId);
    if (searching) router.replace(path, { scroll: false });
    else router.push(path);
  };
  const ask = (files: File[]) => {
    clearTimeout(timer.current);
    if (!agent || !askWith({ text: q, files })) { showToast({ message: "Chat isn’t available here." }); return; }
    if (picture && !picture.id) { controller.current?.abort(); setPicture(undefined); }
    focus(false);
  };
  const find = async (files: File[]) => {
    if (files.length !== 1) { showToast({ message: "Choose one picture to search." }); return; }
    const picked = files[0]!;
    clearTimeout(timer.current); controller.current?.abort();
    const c = new AbortController(); controller.current = c;
    setPicture({ file: picked });
    try {
      const id = await uploadPicture(picked, false, c.signal);
      if (c.signal.aborted) return;
      clearTimeout(timer.current);
      setPicture({ file: picked, id });
      navigate(searchPath(state.current.url, state.current.q, id));
    } catch (e) {
      if (!c.signal.aborted) setPicture({ file: picked, error: e instanceof Error && !(e instanceof TypeError) ? e.message : "Check your connection and try again." });
    }
  };
  useEffect(() => {
    if (picture?.id && picture.id === imageId) controller.current = null;
    if (picture?.id && !controller.current && imageId !== picture.id) setPicture(undefined);
  }, [imageId, picture]);
  useEffect(() => {
    const outside = (e: Event) => !hasOpenTrap() && !(e.target instanceof Element && e.target.closest('[data-agent-dock-root], [role="dialog"], [data-testid="item-modal"]'));
    const over = (e: DragEvent) => {
      if (e.defaultPrevented || !outside(e) || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault(); setDrag(true);
    };
    const end = () => setDrag(false);
    const leave = (e: DragEvent) => { if (!e.relatedTarget) end(); };
    const drop = (e: DragEvent) => {
      end();
      if (e.defaultPrevented || !outside(e) || !e.dataTransfer?.files.length) return;
      e.preventDefault();
      const files = Array.from(e.dataTransfer.files);
      if (e.target instanceof Element && e.target.closest("[data-ask-drop]")) ask(files);
      else void find(files);
    };
    const paste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || !outside(e) || !e.clipboardData?.files.length) return;
      if (e.target !== input.current && e.target instanceof Element && e.target.closest("input,textarea,[contenteditable]")) return;
      e.preventDefault(); void find(Array.from(e.clipboardData.files));
    };
    window.addEventListener("dragover", over); window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop); window.addEventListener("dragend", end); window.addEventListener("paste", paste);
    return () => {
      window.removeEventListener("dragover", over); window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop); window.removeEventListener("dragend", end); window.removeEventListener("paste", paste);
    };
  });
  const canAsk = agent && (!imageId || !!file);
  return (
    <form role="search" onSubmit={e => { e.preventDefault(); if (!composing.current) go(q); }} className="relative min-w-0 flex-1"
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) focus(false); }}>
      <div className="flex h-11 items-center gap-1 rounded-full border border-white/10 bg-white/5 pr-1 pl-3 focus-within:border-white/40">
        {file || imageId ? <button type="button" aria-label="Remove search picture" title="Picture isn’t saved to your library" className="relative grid size-11 shrink-0 place-items-center" onClick={() => {
          clearTimeout(timer.current); controller.current?.abort(); controller.current = null; setPicture(undefined);
          if (imageId || picture?.id) router.replace(searchPath(url, q));
          input.current?.focus();
        }}>{file && !picture?.error && (!imageId || imageId !== expiredId) ? <Picture file={file} className="size-8 rounded-lg object-cover" /> : <ImageOff className="size-5 text-destructive" aria-hidden />}<X className="absolute top-1 right-0 size-4 rounded-full bg-gray-950" /></button> : <Search aria-hidden className="size-4 shrink-0 text-gray-400 max-sm:hidden" />}
        <input ref={input} aria-label="Search the library" type="search" name="q" data-testid="nav-search" value={q} maxLength={500}
          onChange={e => suggest(e.target.value)}
          onCompositionStart={() => { composing.current = true; clearTimeout(timer.current); }}
          onCompositionEnd={e => { composing.current = false; suggest(e.currentTarget.value); }}
          onFocus={() => focus(true)} onKeyDown={e => {
            if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Escape") { e.preventDefault(); e.currentTarget.blur(); }
            if (e.key === "ArrowDown" && canAsk) { e.preventDefault(); askButton.current?.focus(); }
            if (e.key === "Enter" && e.shiftKey && canAsk) { e.preventDefault(); ask(file ? [file] : []); }
          }} placeholder="Search" autoComplete="off" className="min-w-0 flex-1 bg-transparent text-sm text-white placeholder:text-gray-400 focus:outline-none max-sm:text-base [&::-webkit-search-cancel-button]:hidden" />
        {q && <IconButton label="Clear search" icon={X} onClick={() => {
          clearTimeout(timer.current);
          setQ("");
          if (searching) navigate(searchPath(url, "", picture?.id ?? imageId));
          input.current?.focus();
        }} />}
        <input hidden type="file" accept="image/*" ref={picker} onChange={e => { if (e.target.files?.length) void find(Array.from(e.target.files)); e.target.value = ""; }} />
        <button type="button" aria-label="Search by image" title="Search by image" className="grid size-11 shrink-0 place-items-center rounded-full text-gray-300 hover:text-white" onClick={() => picker.current?.click()}><ImagePlus className="size-5" aria-hidden /></button>
      </div>
      {(focused || picture?.error || picture && !picture.id) && <div className="search-suggestions absolute top-full right-0 z-40 mt-3 w-full min-w-64 rounded-2xl border border-border bg-gray-950 p-1.5 text-sm text-white shadow-xl max-sm:-right-12 max-sm:w-[calc(100vw-3rem)]">
        {(file || imageId) && <p role={picture?.error ? "alert" : "status"} className="px-3 py-2 text-xs text-muted-foreground">{picture?.error ? <><AlertCircle aria-hidden className="mr-1 inline size-4 text-destructive" />{picture.error}</> : (picture && !picture.id ? <><Loader2 aria-hidden className="mr-1 inline size-4 motion-safe:animate-spin" />Uploading…</> : "Picture isn’t saved to your library.")}</p>}
        {focused && canAsk && <button ref={askButton} type="button" onKeyDown={e => { if (e.key === "ArrowUp") { e.preventDefault(); input.current?.focus(); } }} onPointerDown={e => e.preventDefault()} onClick={() => ask(file ? [file] : [])} className="flex min-h-11 w-full items-center gap-2 rounded-xl px-3 hover:bg-white/5"><MessageCircle aria-hidden className="size-4" />Ask<span className="flex-1 truncate text-left text-gray-400">{q}</span><kbd className="text-xs text-muted-foreground">Shift+Enter</kbd></button>}
        <RecentSearches open={focused} filter={q} onPick={r => { setQ(r); go(r); }} />
      </div>}
      {drag && createPortal(<div className="fixed inset-0 z-[100] flex flex-col items-center justify-center gap-5 bg-page/95 p-6 text-white backdrop-blur-md">
        <div className="flex size-full max-h-96 max-w-4xl flex-col gap-4 sm:flex-row">
          <div className="grid flex-1 place-items-center rounded-[28px] border border-white/20 bg-gray-900 text-xl hover:border-white">Find similar</div>
          {agent && <div data-ask-drop className="grid flex-1 place-items-center rounded-[28px] border border-white/20 bg-gray-900 text-xl hover:border-white">Ask about this</div>}
        </div><p role="status">This picture won’t be saved to your library.</p>
      </div>, document.body)}
    </form>
  );
}
