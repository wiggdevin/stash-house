"use client";
import { appPath, NearColorSchema, unscopedPath } from "@stash/schema";
import { ImageOff, ImagePlus, Loader2, MessageCircle, X } from "lucide-react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Composer, type ComposerProps } from "@/agent-ui/dock/Composer";
import { motionProps, panelMotion } from "@/agent-ui/dock/motion";
import { Picture, uploadPicture } from "@/agent-ui/dock/Pictures";
import { CONVERT_ACCEPT, needsConvert, readablePicture } from "./convert-picture";
import { Button, IconButton, Row, Shortcut, Surface } from "@/ui";
import { hasOpenTrap } from "./focus-trap";
import { useHotkey } from "./hotkeys";
import { RecentSearches, useSearchHistory } from "./pills/RecentSearches";
import { searchColour, SearchIcon } from "./SearchIcon";
import { showToast } from "./Toast";

export { searchColour };

export function searchPath(params: string, text: string, id?: string, colour = searchColour(text)) {
  const p = new URLSearchParams(params);
  // A colour combined with a text query is an independent tray filter.
  if (id || !p.get("q")) p.delete("nearColor");
  p.delete("q"); p.delete("cursor"); p.delete("imageQueryId");
  if (colour) p.set("nearColor", colour);
  else {
    if (id) p.set("imageQueryId", id);
    if (text.trim()) p.set("q", text.trim());
  }
  return appPath("/search" + (p.size ? "?" + p.toString().replaceAll("+", "%20") : ""));
}

export interface SearchMode {
  chat: boolean; agent: boolean; hidden: boolean;
  openSearch: () => void; ask: (text: string, file?: File) => void;
}

// Stay mounted as the thread opens. The same composer owns focus and the dock owns the draft.
export function SearchBar({ mode, ...props }: ComposerProps & { mode: SearchMode }) {
  const { inputRef: input, value: draft, setValue: setDraft, reduced } = props;
  const router = useRouter(), searching = unscopedPath(usePathname() ?? "/") === "/search";
  const params = useSearchParams(), url = searching ? params.toString() : "";
  const near = NearColorSchema.safeParse(params.get("nearColor")).data;
  const urlQ = searching ? params.get("q") || (near ? "#" + near : "") : "";
  // Only unsent edits can transfer back to chat. Remember the draft they
  // started from so a newer or separate chat draft always wins.
  const [query, setQuery] = useState<{ text: string; editingDraft?: string }>();
  const q = query?.text ?? (draft || urlQ);
  const imageId = searching ? params.get("imageQueryId") ?? undefined : undefined;
  const [focused, focus] = useState(false), [drag, setDrag] = useState(false), [index, select] = useState(-1);
  const [expiredId, setExpired] = useState<string>();
  const [picture, setPicture] = useState<{ file: File; id?: string; error?: string }>();
  const picker = useRef<HTMLInputElement>(null), panel = useRef<HTMLDivElement>(null), composing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), controller = useRef<AbortController | null>(null);
  const enabled = !mode.chat && !mode.hidden;
  const history = useSearchHistory(enabled && focused && !q.trim() && !imageId && !picture);
  const state = useRef({ q, url });
  state.current = { q, url };
  const previousUrlQ = useRef(urlQ);
  useLayoutEffect(() => {
    const changed = previousUrlQ.current !== urlQ;
    previousUrlQ.current = urlQ;
    if (mode.chat && query) {
      if (query.editingDraft === draft && query.text && query.text !== urlQ) setDraft(query.text);
      setQuery(undefined);
    } else if (!mode.chat && changed && document.activeElement !== input.current) {
      clearTimeout(timer.current);
      setQuery({ text: urlQ });
    }
  }, [urlQ, input, mode.chat, query, draft, setDraft]);
  useLayoutEffect(() => () => clearTimeout(timer.current), [searching, enabled]);
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (!enabled) {
      focus(false); setDrag(false);
      if (controller.current && !picture?.id) { controller.current.abort(); setPicture(undefined); }
    }
  }, [enabled, picture?.id]);
  useEffect(() => {
    if (picture?.id === imageId && imageId) controller.current = null;
    if (picture?.id && !controller.current && imageId !== picture.id) setPicture(undefined);
  }, [imageId, picture]);

  const activate = () => {
    if (mode.hidden || hasOpenTrap()) return;
    if (mode.chat) mode.openSearch();
    input.current?.focus({ preventScroll: true });
    input.current?.select();
    focus(true); select(-1);
  };
  useHotkey("/", activate, "global", !mode.hidden);
  useEffect(() => {
    const pick = () => { if (enabled) picker.current?.click(); };
    const expired = (e: Event) => setExpired((e as CustomEvent<string>).detail);
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !hasOpenTrap() && !mode.hidden) { e.preventDefault(); activate(); }
      if (e.key === "Escape") {
        setDrag(false);
        if (focused && !composing.current && e.target instanceof HTMLElement && e.target !== input.current && input.current?.form?.contains(e.target)) {
          e.preventDefault(); focus(false); select(-1); clearTimeout(timer.current);
          e.target.blur();
        }
      }
    };
    window.addEventListener("stash:pick-picture", pick);
    window.addEventListener("stash:expired-picture", expired);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("stash:pick-picture", pick);
      window.removeEventListener("stash:expired-picture", expired);
    };
  });

  const navigate = (path: string, submitted = false) => {
    if (searching) router.replace(path, { scroll: false });
    else if (submitted) router.push(path);
    else router.push(path, { scroll: false });
  };
  const removePicture = () => {
    controller.current?.abort(); controller.current = null; setPicture(undefined);
  };
  const suggest = (text: string) => {
    clearTimeout(timer.current);
    const editingDraft = query ? query.editingDraft ?? "" : draft;
    setQuery({ text, editingDraft }); select(-1); focus(true);
    if (searching && !composing.current) timer.current = setTimeout(() => {
      if (searchColour(text)) removePicture();
      navigate(searchPath(url, text, picture?.id ?? imageId));
    }, 250);
  };
  const dismiss = () => {
    clearTimeout(timer.current); focus(false); select(-1);
    input.current?.blur();
  };
  const go = (text: string, colour = searchColour(text)) => {
    dismiss();
    if (colour) removePicture();
    const value = colour ? "#" + colour : text.trim();
    setQuery({ text: value });
    if (value) history.record(value);
    navigate(searchPath(url, value, picture?.id ?? imageId, colour), true);
  };
  const find = async (files: File[]) => {
    if (files.length !== 1) { showToast({ message: "Choose one picture to search." }); return; }
    const picked = files[0]!;
    clearTimeout(timer.current); controller.current?.abort();
    const c = new AbortController(); controller.current = c;
    if (searchColour(q)) setQuery({ text: "" });
    setPicture({ file: picked }); select(-1);
    input.current?.focus();
    try {
      const shown = await readablePicture(picked, c.signal), id = await uploadPicture(shown, false, c.signal);
      if (c.signal.aborted) return;
      clearTimeout(timer.current);
      setPicture({ file: shown, id });
      setQuery({ text: state.current.q });
      navigate(searchPath(state.current.url, state.current.q, id));
    } catch (e) {
      if (!c.signal.aborted) setPicture({ file: picked, error: e instanceof Error && !(e instanceof TypeError) ? e.message : "Check your connection and try again." });
    }
  };
  useEffect(() => {
    if (!enabled) return;
    const outside = (e: Event) => !hasOpenTrap() && !(e.target instanceof Element && e.target.closest('[role="dialog"], [data-testid="item-modal"]'));
    const over = (e: DragEvent) => {
      if (e.defaultPrevented || !outside(e) || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault(); setDrag(true);
    };
    const end = () => setDrag(false);
    const leave = (e: DragEvent) => { if (!e.relatedTarget) end(); };
    const drop = (e: DragEvent) => {
      end();
      if (e.defaultPrevented || !outside(e) || !e.dataTransfer?.files.length) return;
      e.preventDefault(); void find(Array.from(e.dataTransfer.files));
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

  const file = picture && (!picture.id || picture.id === imageId || controller.current) ? picture.file : undefined, colour = searchColour(q);
  const canAsk = mode.agent && !props.busy && (!imageId || !!file);
  const ask = () => {
    if (!canAsk) return;
    clearTimeout(timer.current); focus(false); select(-1);
    setQuery(undefined);
    mode.ask(q, file);
  };
  const text = q.trim(), hasQuery = !!(text || file || imageId);
  // A picture that is uploading or failed cannot be searched yet.
  const searchable = !!(text || (file ? picture?.id : imageId));
  const rows: { label: string; icon: ReactNode; run: () => void }[] = [];
  if (colour) rows.push({ label: "Colour #" + colour, icon: <SearchIcon colour={colour} />, run: () => go(q) });
  if (hasQuery) {
    if (searchable) rows.push({ label: text ? `Search “${text}”` : "Search by picture", icon: <SearchIcon />, run: () => go(q, "") });
    if (canAsk) rows.push({ label: text ? `Ask “${text}”` : "Ask about this picture", icon: <SearchIcon icon={MessageCircle} />, run: ask });
  }
  const count = hasQuery ? rows.length : history.rows.length;
  const active = !focused || index >= count ? -1 : index;
  const selected = searchable ? Math.max(0, active) : active;
  const submit = () => {
    if (hasQuery) rows[selected]?.run();
    else if (history.rows[selected]) go(history.rows[selected]);
    else go("");
  };
  useEffect(() => {
    if (focused && index >= 0) panel.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [focused, index]);
  if (mode.chat) return <Composer {...props} />;
  const askShortcut = /Mac/.test(navigator.platform) ? "Meta+Enter" : "Control+Enter";
  return <Composer {...props} value={q} pictures={undefined} setValue={suggest} onSend={submit} placeholder={mode.agent ? "Search or ask" : "Search"} search={{
    onBlur: e => { if (!e.currentTarget.contains(e.relatedTarget)) { focus(false); select(-1); } },
    field: {
      role: "searchbox", name: "q", maxLength: 500, autoComplete: "off", enterKeyHint: "search",
      onFocus: () => focus(true),
      onCompositionStart: () => { composing.current = true; clearTimeout(timer.current); },
      onCompositionEnd: e => { composing.current = false; suggest(e.currentTarget.value); },
      onKeyDown: e => {
        if (e.key === "Escape") { e.preventDefault(); dismiss(); }
        if (e.key === "Enter") { e.preventDefault(); if (e.metaKey || e.ctrlKey) ask(); else submit(); }
        if (count && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
          e.preventDefault();
          select(e.key === "ArrowDown" ? (selected + 1) % count : selected <= 0 ? count - 1 : selected - 1);
        }
      },
    },
    before: file || imageId ? <Button variant="quiet" size="lg" aria-label="Remove search picture" className="relative size-11 p-1" onClick={() => {
      clearTimeout(timer.current); removePicture();
      if (searching && (imageId || picture?.id)) navigate(searchPath(url, q));
      input.current?.focus();
    }}>{file && !picture?.error && (!imageId || imageId !== expiredId) ? needsConvert(file) ? <Loader2 className="size-5 motion-safe:animate-spin" aria-hidden /> : <Picture file={file} className="size-8 rounded-row object-cover" /> : <ImageOff className="size-5 text-destructive" aria-hidden />}<X className="absolute top-1 right-0 size-4 rounded-control bg-gray-950" /></Button>
      : <SearchIcon leading colour={colour} />,
    after: <>
      {q && <IconButton size="lg" label="Clear search" icon={X} onClick={() => {
        clearTimeout(timer.current); setQuery({ text: "" }); select(-1);
        if (searching) navigate(searchPath(url, "", picture?.id ?? imageId));
        input.current?.focus();
      }} />}
      <input hidden aria-label="Choose search picture" data-testid="search-file" type="file" accept={`image/*,${CONVERT_ACCEPT}`} ref={picker} onChange={e => { if (e.target.files?.length) void find(Array.from(e.target.files)); e.target.value = ""; }} />
      <IconButton size="lg" label="Search by image" icon={ImagePlus} onClick={() => picker.current?.click()} />
    </>,
    panel: <>
      <span aria-live="polite" className="sr-only">{focused && (rows[selected]?.label ?? history.rows[selected])}</span>
      <AnimatePresence>
        {focused && (!!count || !!file) && <motion.div ref={panel} {...motionProps(panelMotion(reduced))} style={{ originX: 0.5, originY: 1 }}
          onPointerDown={e => e.preventDefault()} className="absolute inset-x-0 bottom-full z-10 mb-float">
          <SuggestionPanel>
            {picture && <p role={picture.error ? "alert" : "status"} className="px-3 py-2 text-xs text-muted-foreground">{picture.error ?? (picture.id ? "Picture isn’t saved to your library." : "Uploading…")}</p>}
            {hasQuery ? rows.map((row, i) => <Row key={i} aria-keyshortcuts={row.run === ask ? askShortcut : undefined} aria-current={selected === i || undefined} className="group aria-current:bg-white/10" onClick={row.run}>
              {row.icon}<span className="min-w-0 flex-1 truncate">{row.label}</span>
              {row.run === ask && <Shortcut shortcut={askShortcut} className="text-xs group-hover:text-foreground group-aria-current:text-foreground max-sm:hidden" />}
            </Row>) : <RecentSearches rows={history.rows} clear={history.clear} active={selected} onPick={value => go(value)} />}
          </SuggestionPanel>
        </motion.div>}
      </AnimatePresence>
      {drag && createPortal(<div className="fixed inset-0 z-[100] grid place-items-center bg-page/95 p-6 text-white backdrop-blur-md">
        <p role="status">Find similar · This picture won’t be saved to your library.</p>
      </div>, document.body)}
    </>,
  }} />;
}

function SuggestionPanel({ children }: { children: ReactNode }) {
  const present = useIsPresent();
  return <Surface variant="glass" inert={!present || undefined} aria-hidden={!present || undefined}
    className="search-suggestions max-h-[42dvh] overflow-y-auto overscroll-contain p-2">{children}</Surface>;
}
