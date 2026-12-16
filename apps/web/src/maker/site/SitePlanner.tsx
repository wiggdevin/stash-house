"use client";
import { ItemDrop } from "@/maker-canvas/ItemDrop";
import { appPath } from "@stash/schema";
/**
 * The site plan (Maker-D): the sections list, references per section, palette and fonts, and the Build / Rebuild
 * section buttons. Both send one message through the canvas chat (the existing runner), so the agent looks at the
 * references with view_items and writes the page with build_site or rebuild_site_section. After the run the editor
 * reloads the site; a run that ends without a new version says so in plain words.
 * Keys: on a section's handle, Arrow Up / Down (or Alt+Arrow) move it; Delete removes it (Undo brings it back).
 * Drops: library items dragged from the tray onto a section (pointer drag via CanvasHost, or a native drag).
 */
import {
  agentModelEntry,
  ItemSummarySchema,
  ItemsPageSchema,
  FontsResponseSchema,
  MADE_BOARD_ID,
  SITE_PLAN_BRIEF_MAX,
  SITE_SECTION_TYPES,
  SITE_SECTIONS_MAX,
  type AgentScope,
  type ItemSummary,
  type Pick,
  type SitePlan,
  type SitePlanSection,
  type SiteState,
} from "@stash/schema";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ChevronDown, Copy, GripVertical, Layers, Loader2, Plus, RefreshCw, Sparkles, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { showToast } from "@/library/Toast";
import { getSession, sendChat, useChatSession } from "@/agent-ui/store";
import { TOOL_LABELS, type AssistantTurn } from "@/agent-ui/thread";
import { loadFonts, useItemTitles } from "../brand/data";
import { Group, PillChoice } from "../brand/ui";
import { usePicks } from "../picks";
import { beginItemDrop, droppedItems, ITEM_DROP_ATTR, ITEM_DROP_EVENT } from "./item-drop";
import {
  adoptBuiltSections,
  addRefs,
  addSection,
  buildMessage,
  builtWithoutRows,
  duplicateSection,
  moveSection,
  planContext,
  planProblem,
  rebuildMessage,
  removeRef,
  removeSection,
  restoreSection,
  setRefRole,
  specDescribesPages,
  typeLabel,
  updateSection,
} from "./plan";
import { STASH_ITEM_MIME } from "@/canvas/CanvasTray";
import { shownPage, useSiteBinding } from "./binding";
import { siteApi } from "./client";
import { useFramePage } from "./frame-view";
import { sectionAtPick } from "./section-at-pick";
import { useSiteSelectionEntry } from "./selection-store";
import { siteKey } from "./useSite";
import { planKey, usePlan } from "./usePlan";
import { canvasSourced } from "./versions";

const SECTION_MIME = "application/x-stash-site-section";
const field =
  "w-full rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2.5 text-[16px] leading-[22px] text-[#fdfdfd] placeholder:text-[#737373] transition-colors duration-100 focus:border-[#737373] focus:outline-none";
const icon =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-full text-gray-400 transition-colors duration-over hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:pointer-events-none disabled:opacity-40";
const ghost =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-gray-800 px-3 text-[14px] leading-5 text-gray-200 transition-colors duration-over hover:border-white/30 hover:text-white disabled:pointer-events-none disabled:opacity-50";
const primary =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-white px-3.5 text-[14px] leading-5 font-medium text-black transition-colors duration-over hover:bg-gray-200 disabled:pointer-events-none disabled:opacity-50";

/** What the running agent does now, in plain words (the newest tool line of the open turn). */
export function runLabel(turn: AssistantTurn | null, kind: "build" | "section"): string {
  const tool = turn ? [...turn.parts].reverse().find((p) => p.kind === "tool") : undefined;
  if (tool?.kind === "tool" && tool.status === "running") {
    if (tool.name === "view_items") return "Looking at the references…";
    if (tool.name === "build_site") return "Writing the page…";
    if (tool.name === "rebuild_site_section") return "Writing the section…";
    return `${TOOL_LABELS[tool.name]}…`;
  }
  return kind === "build" ? "The agent is planning the page…" : "The agent is planning the section…";
}

/** N11b: how long the row of a newly picked section keeps its highlight. */
const FLASH_MS = 1600;
/**
 * N11b: the newest pick each make's list has answered. Kept outside the component: reselecting the frame mounts the
 * list again and must not answer the same pick twice, while a pick made with the panel or the sheet closed is answered
 * once when the list shows.
 */
const ANSWERED = new Map<string, number>();
/**
 * N11c fix 1 (BLOCK 1): a stale full-build press asks again for the cached rev. SiteEditor mounts another planner when
 * the site goes from rev 0 to built, so the question is kept here per make for the next mount at that rev. Only that
 * rev-0 press writes it, and it is good for a few seconds only: a planner that goes away before the remount must not
 * leave an open question for a later visit. The next rev change or mount of a planner for the make removes it.
 */
const ASK_AGAIN = new Map<string, { rev: number; at: number }>();
const ASK_AGAIN_MS = 5000;
const askedAgain = (makeId: string, rev: number) => {
  const e = ASK_AGAIN.get(makeId);
  return !!e && e.rev === rev && rev > 0 && Date.now() - e.at < ASK_AGAIN_MS;
};

/** The nearest ancestor that scrolls up and down (overflow-y auto or scroll); never the page itself. */
function scroller(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === "auto" || o === "scroll") return p;
  }
  return null;
}

/**
 * Scrolls only the list's own scroll container so the row is in view below the pinned strip (`top` px), by the
 * nearest edge. Never the page or the canvas (no scrollIntoView: it also moves overflow-hidden ancestors), never focus.
 */
function revealRow(row: HTMLElement, top: number) {
  const box = scroller(row);
  const r = row.getBoundingClientRect();
  if (!box || (!r.width && !r.height)) return;
  const b = box.getBoundingClientRect();
  const from = b.top + top;
  const to = b.bottom - 8;
  const delta = r.top < from ? r.top - from : r.bottom > to ? Math.min(r.bottom - to, r.top - from) : 0;
  if (!delta) return;
  const reduce = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  box.scrollTo({ top: box.scrollTop + delta, behavior: reduce ? "auto" : "smooth" });
}

/** The newest assistant turn of a session, or null. */
const lastReply = (turns: readonly { role: string }[]): AssistantTurn | null =>
  ([...turns].reverse().find((t) => t.role === "assistant") as AssistantTurn | undefined) ?? null;

/** What a finished run did, in plain words: null when it made the expected new version. */
export function runOutcome(turn: AssistantTurn | null, before: number, after: number, hadRefs: boolean): { error: string | null; note: string | null } {
  if (!turn) return { error: "The agent did not answer.", note: null };
  if (turn.status === "stopped") return { error: "The run was stopped before it finished.", note: null };
  if (turn.error) return { error: `The agent could not finish: ${turn.error}`, note: null };
  if (after <= before) return { error: "The agent finished without making a new version. Its reply is in the canvas chat.", note: null };
  const looked = turn.parts.some((p) => p.kind === "tool" && p.name === "view_items" && p.status === "ok");
  return { error: null, note: hadRefs && !looked ? "The agent did not look at the references this time." : null };
}

function useFonts() {
  return useQuery({
    queryKey: ["site-plan-fonts"],
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const res = await fetch(appPath("/api/fonts"));
      if (!res.ok) throw new Error("The font list could not be loaded.");
      const parsed = FontsResponseSchema.safeParse(await res.json());
      if (!parsed.success) throw new Error("The font list could not be read.");
      // One option per font item with a local file (several files per family), named by the item title.
      const titles = new Map((await loadFonts().catch(() => [])).map((f) => [f.itemId, f.family]));
      const seen = new Map<string, string>();
      for (const f of parsed.data.fonts) if (!seen.has(f.itemId)) seen.set(f.itemId, titles.get(f.itemId) || f.family.replace(/^stash-font-(fonts-)?/, "").replace(/-/g, " "));
      return [...seen].map(([itemId, family]) => ({ itemId, family })).sort((a, b) => a.family.localeCompare(b.family));
    },
  });
}

function usePalettes(source: "library" | "made", q: string, enabled: boolean) {
  return useQuery({
    queryKey: ["site-plan-palettes", source, q],
    enabled,
    staleTime: 60_000,
    queryFn: async () => {
      const params = new URLSearchParams({ limit: "24" });
      if (source === "made") params.set("board", MADE_BOARD_ID);
      else params.set("kinds", "palette,design-kit");
      if (q.trim()) params.set("q", q.trim());
      const res = await fetch(appPath(`/api/items?${params}`));
      if (!res.ok) throw new Error("The palettes could not be loaded.");
      const parsed = ItemsPageSchema.safeParse(await res.json());
      if (!parsed.success) throw new Error("The palettes could not be read.");
      return parsed.data.items.filter((s) => s.colors.length > 0);
    },
  });
}

type SitePlannerProps = {
  makeId: string;
  state: SiteState;
  busy: boolean;
  pendingEdits: number | null;
  /** N11b: name a canvas pick here (the canvas panel). The workspace page shows no canvas, so it passes false. */
  canvasPick?: boolean;
};

export function SitePlanner(props: SitePlannerProps) {
  return <SitePlanEditor {...props} edits={usePlan(props.makeId)} />;
}

export function SitePlanEditor({ makeId, state, busy, pendingEdits, canvasPick = true, edits }: SitePlannerProps & { edits: ReturnType<typeof usePlan> }) {
  const qc = useQueryClient();
  const { query, plan, change, saving, saveError } = edits;
  const scope = useMemo<AgentScope>(() => ({ type: "canvas", canvasId: state.canvasId }), [state.canvasId]);
  const chat = useChatSession(scope);
  const picks = usePicks(state.canvasId);
  const [run, setRun] = useState<{ kind: "build" | "section"; key: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [removed, setRemoved] = useState<{ section: SitePlanSection; index: number } | null>(null);
  const [adding, setAdding] = useState(false);
  /**
   * N11c: "Build from plan" on a built site waits for this inline confirm (it replaces the whole site). Fix 1 (BLOCK 1):
   * the confirm belongs to the make and the rev it was shown for; it never carries over to another one.
   */
  const [confirm, setConfirm] = useState<{ makeId: string; rev: number } | null>(() =>
    askedAgain(makeId, state.rev) ? { makeId, rev: state.rev } : null,
  );
  const buildButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  /** N11c fix 1 (WARN 3): after "Add them", the first added row's name field takes focus. */
  const focusRow = useRef<string | null>(null);
  const adoptId = useId();
  // N11c (lead fix): the built-sections line compares the polled site with the plan, and the plan query does not poll.
  // A new site version reads the plan again, so a plan changed in another tab cannot give a wrong count or let
  // "Add them" write old rows back. It waits for a running or failed save (the change on screen stays).
  const planFor = useRef({ makeId, rev: state.rev, due: false });
  useEffect(() => {
    const p = planFor.current;
    if (p.makeId !== makeId) planFor.current = { makeId, rev: state.rev, due: false };
    else if (p.rev !== state.rev) planFor.current = { makeId, rev: state.rev, due: true };
    if (!planFor.current.due || saving || saveError) return;
    planFor.current.due = false;
    void qc.invalidateQueries({ queryKey: planKey(makeId) });
  }, [makeId, state.rev, saving, saveError, qc]);
  const builtKeys = useMemo(() => new Set(state.spec?.pages.flatMap((p) => p.sections.flatMap((s) => (s.key ? [s.key] : []))) ?? []), [state.spec]);
  const vision = agentModelEntry(chat.model).vision;
  const turn = lastReply(chat.turns);

  // N11b: a canvas pick in this site's owner frame names its section here, and the row of a new pick comes into view.
  const entry = useSiteSelectionEntry();
  const chosenPage = useFramePage(state.frameId);
  // A make that answered a definitive refusal keeps its old state in the cache: it names no pick (the frame bar's rule).
  const { gone } = useSiteBinding(canvasPick ? makeId : null);
  const at = canvasPick && !gone ? sectionAtPick({ entry, state, showing: shownPage(state, makeId, state.canvasId, state.frameId, chosenPage)?.path ?? null }) : null;
  const pickSeq = at?.seq ?? null;
  const pickKey = at?.kind === "section" ? at.key : null;
  const root = useRef<HTMLElement>(null);
  const strip = useRef<HTMLParagraphElement>(null);
  /** A pick waits here while the list has no box (panel closed, narrow sheet closed). */
  const waiting = useRef(false);
  /** Ends the short settling watch of the last reveal. */
  const settle = useRef<(() => void) | null>(null);
  const [shown, setShown] = useState(0);
  const [flash, setFlash] = useState<{ key: string; n: number } | null>(null);
  const loaded = !!plan;
  useEffect(() => {
    // Once per new pick, never on a plan save, poll or redraw. The row comes into view, or the strip when the section
    // has no row. While a field of this list has focus nothing moves. Focus never moves (that would end Interact).
    if (pickSeq === null || !loaded || pickSeq <= (ANSWERED.get(makeId) ?? 0)) return;
    const list = root.current;
    if (!list) return;
    const row = pickKey ? [...list.querySelectorAll<HTMLElement>(`[${ITEM_DROP_ATTR}]`)].find((el) => el.getAttribute(ITEM_DROP_ATTR) === pickKey) : undefined;
    const target = row ?? strip.current;
    const box = target?.getBoundingClientRect();
    if (!target || !box || (!box.width && !box.height)) {
      waiting.current = true;
      return;
    }
    waiting.current = false;
    ANSWERED.set(makeId, pickSeq);
    if (list.contains(document.activeElement)) return;
    const top = row ? (strip.current?.offsetHeight ?? 0) + 8 : 0;
    revealRow(target, top);
    if (row && pickKey) setFlash((f) => ({ key: pickKey, n: (f?.n ?? 0) + 1 }));
    // A panel that just opened is still laying out (the preview above the list grows): for a moment, a change of the
    // scroll content's size brings the same target into view again. The watch ends itself after 1.5 s (no unmount
    // cleanup: a development double mount would end it at once, and a detached target scrolls nothing).
    settle.current?.();
    const pane = scroller(target);
    if (!pane || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      // Never while a field or button of this list has focus (opening a row's details resizes the content).
      if (!list.contains(document.activeElement)) revealRow(target, top);
    });
    for (const child of pane.children) ro.observe(child);
    const t = setTimeout(() => ro.disconnect(), 1500);
    settle.current = () => (ro.disconnect(), clearTimeout(t));
  }, [pickSeq, pickKey, loaded, makeId, shown]);
  useEffect(() => {
    // The list got a box (the panel or the sheet opened): a waiting pick is answered now.
    const list = root.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (waiting.current) setShown((n) => n + 1);
    });
    ro.observe(list);
    return () => ro.disconnect();
  }, [loaded]);
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(t);
  }, [flash]);

  useEffect(() => {
    if (!removed) return;
    const t = setTimeout(() => setRemoved(null), 8000);
    return () => clearTimeout(t);
  }, [removed]);

  const send = useCallback(
    async (kind: "build" | "section", key: string | null) => {
      if (!plan) return;
      setError(null);
      setNote(null);
      if (getSession(scope).busy) return setError("The canvas chat is still answering. Wait for it, or stop it in the chat, then try again.");
      const before = qc.getQueryData<SiteState>(siteKey(makeId))?.rev ?? state.rev;
      const message =
        kind === "build" ? buildMessage(plan, { frameId: state.frameId, title: state.title }) : rebuildMessage(plan, key!, { makeId, rev: before });
      if (!message) return setError("That section is not in the plan any more.");
      const problem = planProblem(plan, message);
      if (problem) return setError(problem);
      const only = kind === "section" ? key! : undefined;
      const hadRefs = (only ? plan.sections.filter((s) => s.key === only) : plan.sections).some((s) => s.refs.length > 0);
      setRun({ kind, key });
      try {
        const end = await sendChat(scope, message, planContext(plan, state.frameId, only));
        // Refused (fix batch 2): the chat is loading or opening a thread, or the thread failed to load. Nothing was sent.
        if (end === "refused") return setError("The canvas chat is not ready. Wait for it to load, then try again.");
        // Read the site again (the run wrote through the API, not through this page).
        const after = (await qc.fetchQuery({ queryKey: siteKey(makeId), queryFn: () => siteApi.state(makeId), staleTime: 0 }).catch(() => null))?.rev ?? before;
        const out = runOutcome(lastReply(getSession(scope).turns), before, after, hadRefs);
        setError(out.error);
        setNote(out.note);
        if (!out.error) showToast({ message: `Version ${after} is live in the preview.` });
      } finally {
        setRun(null);
      }
    },
    [plan, scope, qc, makeId, state.rev, state.frameId, state.title],
  );

  // A plan build replaces the whole site, and the server refuses it over targeted changes (S3b-1 review W7).
  const build = () => void send("build", null);
  // N11c fix 1 (BLOCK 1): a new rev, another make, or targeted changes (count unknown or > 0) end an open confirm; it
  // never comes back armed when the count returns to 0.
  const blocked = pendingEdits === null || pendingEdits > 0;
  useEffect(() => {
    ASK_AGAIN.delete(makeId);
    setConfirm((c) => (c && (c.makeId !== makeId || c.rev !== state.rev) ? null : c));
  }, [makeId, state.rev]);
  useEffect(() => {
    if (blocked) setConfirm(null);
  }, [blocked]);
  const confirming = !!confirm && confirm.makeId === makeId && confirm.rev === state.rev && !blocked;
  useEffect(() => {
    if (confirming) cancelButton.current?.focus();
  }, [confirming, confirm]);
  /** The rev in the site cache at the press; the rendered rev when the cache holds none. */
  const cachedRev = () => qc.getQueryData<SiteState>(siteKey(makeId))?.rev ?? state.rev;
  /**
   * A full build is pressed (first press, or "Rebuild site"). Eligibility is checked again here, not only in the
   * markup. When the site cache moved past the rendered rev, nothing is sent: the question is asked again for the
   * fresh state (a cached rev 0 asks nothing).
   */
  const pressBuild = (go: boolean) => {
    if (!plan || locked || blocked || plan.sections.length === 0) return;
    const now = cachedRev();
    if (now !== state.rev) {
      if (now > 0 && state.rev === 0) ASK_AGAIN.set(makeId, { rev: now, at: Date.now() });
      return setConfirm(now > 0 ? { makeId, rev: now } : null);
    }
    if (state.rev === 0) return build();
    if (!go || !confirming) return setConfirm({ makeId, rev: state.rev });
    setConfirm(null);
    build();
  };
  const cancelConfirm = () => {
    setConfirm(null);
    requestAnimationFrame(() => buildButton.current?.focus());
  };
  // N11c fix 1 (WARN 3): focus moves only after the explicit "Add them" press, once the first added row is drawn.
  useEffect(() => {
    const key = focusRow.current;
    if (!key || !root.current) return;
    const field = [...root.current.querySelectorAll<HTMLInputElement>("[data-testid^='site-plan-name-']")].find((el) => el.dataset.testid === `site-plan-name-${key}`);
    if (!field) return;
    focusRow.current = null;
    field.focus();
  });

  const remove = (key: string) => {
    if (!plan) return;
    const out = removeSection(plan, key);
    if (!out.removed) return;
    setRemoved(out.removed);
    change((p) => removeSection(p, key).plan);
  };

  if (query.isPending)
    return (
      <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading the site plan" data-testid="site-plan-loading">
        <div className="h-5 w-32 animate-pulse rounded-full bg-white/5" />
        <div className="h-16 w-full animate-pulse rounded-2xl bg-white/5" />
      </div>
    );
  if (!plan)
    return (
      <div role="alert" className="flex flex-col items-start gap-2 rounded-2xl bg-white/5 p-4" data-testid="site-plan-load-error">
        <p className="text-[15px] leading-[22px] text-white">The site plan could not be loaded.</p>
        <button type="button" className={ghost} onClick={() => void query.refetch()} data-testid="site-plan-retry">
          Try again
        </button>
      </div>
    );

  const running = run !== null;
  const locked = running || busy || chat.busy;
  // N11c: built sections of page "index" with no row; one click adds them (and the built style the plan lacks). Fix 1
  // (BLOCK 2): only when the stored spec describes the shown files (not after a restore that kept another spec).
  const adopt = state.rev > 0 && specDescribesPages(state) ? builtWithoutRows(plan, state.spec) : null;
  const missing = adopt?.missing.length ?? 0;
  const addBuilt = () => {
    // Fix 1 (WARN 1): the press acts on the rendered rev only; a site cache that moved on writes nothing (the fresh
    // state draws, and the person presses again).
    if (!adopt || adopt.fit === 0 || locked || query.isFetching || cachedRev() !== state.rev) return;
    const first = adopt.missing[0]?.key ?? null;
    const spec = state.spec;
    focusRow.current = first;
    change((p) => adoptBuiltSections(p, spec));
  };
  const status = running ? runLabel(turn, run.kind) : chat.busy ? "The canvas chat is answering. Build waits for it." : saving ? "Saving the plan…" : null;

  return (
    <section ref={root} aria-label="Site plan" className="flex min-w-0 flex-col" data-testid="site-plan">
      <Group
        label="Sections"
        aside={
          <button
            type="button"
            className={icon}
            aria-label="Add a section"
            aria-expanded={adding}
            aria-controls="site-plan-add-menu"
            disabled={plan.sections.length >= SITE_SECTIONS_MAX}
            onClick={() => setAdding((v) => !v)}
            data-testid="site-plan-add"
          >
            <Plus className="size-4" aria-hidden />
          </button>
        }
      >
        {at ? (
          <p
            ref={strip}
            role="status"
            className="sticky top-0 z-[1] mb-2 flex min-w-0 flex-col rounded-[10px] border border-[#2f2f2f] bg-[#151515] px-3 py-1.5 text-[14px] leading-5 text-[#fdfdfd]"
            data-testid="site-plan-picked"
          >
            <span className="flex min-w-0 items-baseline gap-1.5">
              <span className="shrink-0 text-[#a3a3a3]">Picked:</span>
              <span className="min-w-0 truncate font-medium" data-testid="site-plan-picked-name">
                {at.kind === "shared" ? (at.part === "header" ? "Shared header" : "Shared footer") : at.name}
              </span>
            </span>
            {at.kind === "section" && !plan.sections.some((s) => s.key === at.key) ? (
              <span className="text-[13px] leading-4 text-[#a3a3a3]" data-testid="site-plan-picked-no-row">
                not in the sections list yet
              </span>
            ) : null}
          </p>
        ) : null}
        {adding ? (
          <div id="site-plan-add-menu" role="group" aria-label="Section type" className="mb-3 flex flex-wrap gap-1.5" data-testid="site-plan-add-menu">
            {SITE_SECTION_TYPES.map((t) => (
              <button
                key={t.id}
                type="button"
                className="h-6 rounded-full border border-[#2f2f2f] px-3 text-[13px] leading-4 font-medium text-[#d4d4d4] transition-colors duration-150 hover:bg-white/[.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
                onClick={() => (change((p) => addSection(p, t.id)), setAdding(false))}
                data-testid={`site-plan-add-${t.id}`}
              >
                {t.label}
              </button>
            ))}
          </div>
        ) : null}
        {/* Fix 1 (WARN 3): the count lives in a status region that stays mounted, so a count that arrives with a poll is
            announced; the button is described by it. */}
        <div
          className={adopt && missing > 0 ? "mb-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-[10px] border border-[#2f2f2f] bg-[#151515] px-3 py-2" : undefined}
          data-testid={adopt && missing > 0 ? "site-plan-adopt" : undefined}
        >
          <div role="status" aria-live="polite" className="min-w-0 flex-1 basis-[12rem]" data-testid="site-plan-adopt-status">
            {adopt && missing > 0 ? (
              <p id={adoptId} className="text-[14px] leading-5 text-[#fdfdfd]" data-testid="site-plan-adopt-text">
                {missing === 1 ? "1 built section is not in this list." : `${missing} built sections are not in this list.`}
                {adopt.fit < missing ? (
                  <span className="block text-[13px] leading-4 text-[#a3a3a3]" data-testid="site-plan-adopt-left">
                    {adopt.fit === 0
                      ? `The list is full (at most ${SITE_SECTIONS_MAX} sections).`
                      : `Only ${adopt.fit} fit (at most ${SITE_SECTIONS_MAX} sections); ${missing - adopt.fit} will be left out.`}
                  </span>
                ) : null}
              </p>
            ) : null}
          </div>
          {adopt && missing > 0 ? (
            <button
              type="button"
              className={ghost}
              disabled={locked || query.isFetching || adopt.fit === 0}
              aria-describedby={adoptId}
              onClick={addBuilt}
              data-testid="site-plan-adopt-add"
            >
              <Plus className="size-4" aria-hidden />
              {adopt.fit === 1 ? "Add it" : "Add them"}
            </button>
          ) : null}
        </div>
        {plan.sections.length === 0 && missing > 0 ? null : plan.sections.length === 0 ? (
          <p className="rounded-[16px] border border-dashed border-[#2f2f2f] p-4 text-[14px] leading-5 text-[#a3a3a3]" data-testid="site-plan-empty">
            {state.rev > 0
              ? "This site is built from your frames. To plan it by sections instead, add one with the + button."
              : "No sections yet. Add a hero, features, work, text, a quote, a call to action or a footer with the + button."}
          </p>
        ) : (
          <ol className="flex flex-col gap-2" data-testid="site-plan-sections">
            {plan.sections.map((s, i) => (
              <SectionRow
                key={s.key}
                section={s}
                index={i}
                count={plan.sections.length}
                canvasId={state.canvasId}
                picks={picks}
                built={builtKeys.has(s.key) && state.rev > 0}
                flash={flash?.key === s.key}
                locked={locked}
                rebuilding={run?.kind === "section" && run.key === s.key}
                change={change}
                onRemove={() => remove(s.key)}
                onRebuild={() => void send("section", s.key)}
              />
            ))}
          </ol>
        )}
        {removed ? (
          <div role="status" className="mt-2 flex items-center justify-between gap-2 rounded-[10px] bg-white/5 px-3 py-1.5 text-[14px] leading-5 text-gray-200" data-testid="site-plan-removed">
            {plan.sections.length >= SITE_SECTIONS_MAX ? (
              // Undo would make a 25th section, which the plan refuses: say so instead of clearing the notice.
              <span className="min-w-0">
                Deleted {removed.section.name}. The list is full (at most {SITE_SECTIONS_MAX} sections): delete one to undo.
              </span>
            ) : (
              <span className="min-w-0 truncate">Deleted {removed.section.name}.</span>
            )}
            <button
              type="button"
              className="shrink-0 text-[13px] font-medium text-white underline-offset-2 hover:underline disabled:opacity-50 disabled:hover:no-underline"
              disabled={plan.sections.length >= SITE_SECTIONS_MAX}
              onClick={() => (change((p) => restoreSection(p, removed)), setRemoved(null))}
              data-testid="site-plan-undo"
            >
              Undo
            </button>
          </div>
        ) : null}
      </Group>

      <ModePicker plan={plan} change={change} />
      <PalettePicker plan={plan} change={change} />
      <FontPicker plan={plan} change={change} />

      <div className="flex flex-col gap-2 border-t border-white/[.06] pt-3">
        {!vision ? (
          <p className="flex items-start gap-1.5 text-[13px] leading-4 text-amber-200" data-testid="site-plan-no-vision">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
            The chat model ({agentModelEntry(chat.model).label}) cannot see images, so it builds from titles only. Pick a Claude or GPT model in the chat to use the references.
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {blocked ? (
            <p className="w-full text-[13px] leading-4 text-amber-200" data-testid="site-plan-targeted">
              {pendingEdits === null ? "This site has targeted changes" : `This site has ${pendingEdits} targeted change${pendingEdits === 1 ? "" : "s"}`} since its last build. To keep them, rebuild sections one at a time
              {canvasSourced(state) ? "; to start over from the frames, use Replace from canvas on the frame." : "."}
            </p>
          ) : confirming ? (
            <div
              role="group"
              aria-label="Rebuild the whole site"
              className="flex w-full flex-col gap-2 rounded-[10px] border border-[#2f2f2f] bg-[#151515] px-3 py-2"
              onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), cancelConfirm())}
              data-testid="site-plan-build-confirm"
            >
              <p className="text-[14px] leading-5 text-[#fdfdfd]" data-testid="site-plan-build-confirm-text">
                The site is rebuilt as one page from this list. Sections not in the list, other pages and a shared header or footer are not kept.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className={primary} onClick={() => pressBuild(true)} disabled={locked || plan.sections.length === 0} data-testid="site-plan-build-confirm-go">
                  <Sparkles className="size-4" aria-hidden />
                  Rebuild site
                </button>
                <button ref={cancelButton} type="button" className={ghost} onClick={cancelConfirm} data-testid="site-plan-build-confirm-cancel">
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              ref={buildButton}
              type="button"
              className={primary}
              onClick={() => pressBuild(false)}
              disabled={locked || plan.sections.length === 0}
              data-testid="site-plan-build"
            >
              {run?.kind === "build" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Sparkles className="size-4" aria-hidden />}
              {state.rev > 0 ? "Build from plan" : "Build"}
            </button>
          )}
          <p className="min-w-0 flex-1 text-[13px] leading-4 text-muted-foreground" role="status" aria-live="polite" data-testid="site-plan-status">
            {status ?? (plan.sections.length ? `${plan.sections.length} section${plan.sections.length === 1 ? "" : "s"}` : "Add a section to build.")}
          </p>
        </div>
        {error || saveError ? (
          <p role="alert" className="flex items-start gap-1.5 text-[14px] leading-5 text-red-300" data-testid="site-plan-error">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            {error ?? saveError}
          </p>
        ) : null}
        {note ? (
          <p className="text-[13px] leading-4 text-amber-200" data-testid="site-plan-note">
            {note}
          </p>
        ) : null}
      </div>
    </section>
  );
}

type Change = (fn: (p: SitePlan) => SitePlan) => void;

function SectionRow({
  section: s,
  index,
  count,
  canvasId,
  picks,
  built,
  flash,
  locked,
  rebuilding,
  change,
  onRemove,
  onRebuild,
}: {
  section: SitePlanSection;
  index: number;
  count: number;
  canvasId: string;
  picks: readonly Pick[];
  built: boolean;
  /** N11b: the row of a newly picked section, highlighted for a moment. */
  flash: boolean;
  locked: boolean;
  rebuilding: boolean;
  change: Change;
  onRemove: () => void;
  onRebuild: () => void;
}) {
  const row = useRef<HTMLLIElement>(null);
  const handle = useRef<HTMLButtonElement>(null);
  const [over, setOver] = useState<"refs" | "move" | null>(null);
  const [name, setName] = useState(s.name);
  const [brief, setBrief] = useState(s.brief);
  const [open, setOpen] = useState(false);
  const nameId = useId();
  const titles = useItemTitles(useMemo(() => s.refs.map((r) => r.itemId), [s.refs]));
  useEffect(() => setName(s.name), [s.name]);
  useEffect(() => setBrief(s.brief), [s.brief]);

  const take = useCallback((items: readonly ItemSummary[]) => {
    if (!items.length) return;
    if (row.current) beginItemDrop(row.current);
    change((p) => addRefs(p, s.key, items.map((it) => ({ itemId: it.id, part: null, role: "component" as const }))));
  }, [change, s.key]);

  // Pointer drags from the tray arrive as ITEM_DROP_EVENT (CanvasHost.dropAt).
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const on = (e: Event) => take(droppedItems(e));
    el.addEventListener(ITEM_DROP_EVENT, on);
    return () => el.removeEventListener(ITEM_DROP_EVENT, on);
  }, [take]);

  const move = (to: number) => {
    change((p) => moveSection(p, index, to));
    requestAnimationFrame(() => handle.current?.focus());
  };
  // Escape blurs inside its own keydown, before the reset to s.name renders: the blur must not save the edit.
  const nameCancelled = useRef(false);
  const commitName = () => {
    if (nameCancelled.current) {
      nameCancelled.current = false;
      return setName(s.name);
    }
    const v = name.replace(/\s+/g, " ").trim().slice(0, 80);
    if (!v) return setName(s.name);
    if (v !== s.name) change((p) => updateSection(p, s.key, { name: v }));
  };
  const commitBrief = () => {
    const v = brief.slice(0, SITE_PLAN_BRIEF_MAX);
    if (v !== s.brief) change((p) => updateSection(p, s.key, { brief: v }));
  };

  return (
    <li
      ref={row}
      {...{ [ITEM_DROP_ATTR]: s.key }}
      data-flash={flash || undefined}
      aria-labelledby={nameId}
      onDragOver={(e) => {
        const types = e.dataTransfer.types;
        if (types.includes(STASH_ITEM_MIME)) (e.preventDefault(), setOver("refs"));
        else if (types.includes(SECTION_MIME)) (e.preventDefault(), setOver("move"));
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(null)}
      onDrop={(e) => {
        setOver(null);
        const raw = e.dataTransfer.getData(STASH_ITEM_MIME);
        if (raw) {
          e.preventDefault();
          try {
            const parsed = ItemSummarySchema.safeParse(JSON.parse(raw));
            if (parsed.success) take([parsed.data]);
          } catch {
            /* not a library item */
          }
          return;
        }
        const from = Number(e.dataTransfer.getData(SECTION_MIME));
        if (Number.isInteger(from) && e.dataTransfer.types.includes(SECTION_MIME)) (e.preventDefault(), change((p) => moveSection(p, from, index)));
      }}
      className={cn(
        "rounded-[16px] border bg-[#151515] p-2 transition-colors duration-100",
        over === "refs" || flash ? "border-white/40" : over === "move" ? "border-white/25 border-dashed" : "border-[#2f2f2f]",
        flash && "ring-2 ring-white/40",
      )}
      data-testid={`site-plan-section-${s.key}`}
    >
      <div className="flex items-center gap-1">
        <button
          ref={handle}
          type="button"
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData(SECTION_MIME, String(index));
            e.dataTransfer.effectAllowed = "move";
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" && index > 0) (e.preventDefault(), move(index - 1));
            else if (e.key === "ArrowDown" && index < count - 1) (e.preventDefault(), move(index + 1));
            else if (e.key === "Delete" || e.key === "Backspace") (e.preventDefault(), onRemove());
          }}
          className={cn(icon, "cursor-grab active:cursor-grabbing")}
          aria-label={`Move ${s.name}, section ${index + 1} of ${count}. Arrow keys move it.`}
          aria-keyshortcuts="ArrowUp ArrowDown Delete"
          data-testid={`site-plan-move-${s.key}`}
        >
          <GripVertical className="size-4" aria-hidden />
        </button>
        <input
          id={nameId}
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
          onFocus={() => void (nameCancelled.current = false)}
          onBlur={commitName}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.preventDefault(), e.currentTarget.blur());
            else if (e.key === "Escape") (e.stopPropagation(), (nameCancelled.current = true), setName(s.name), e.currentTarget.blur());
          }}
          aria-label={`Name of section ${index + 1}`}
          className={cn(field, "h-[30px] min-w-0 flex-1 px-2 text-[14px] leading-5")}
          data-testid={`site-plan-name-${s.key}`}
        />
        {/* N11c: the type of a row made from a built section is a guess from its key, so every row can change it. */}
        <select
          value={s.type}
          disabled={locked}
          onChange={(e) => {
            const type = SITE_SECTION_TYPES.find((t) => t.id === e.target.value)?.id;
            if (type && type !== s.type) change((p) => updateSection(p, s.key, { type }));
          }}
          aria-label={`Type of ${s.name}`}
          title={typeLabel(s.type)}
          className="h-[30px] w-[6.5rem] shrink-0 truncate rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-1.5 text-[13px] text-[#d4d4d4] focus:border-[#737373] focus:outline-none disabled:opacity-40"
          data-testid={`site-plan-type-${s.key}`}
        >
          {SITE_SECTION_TYPES.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className={icon}
          aria-label={`${open ? "Hide" : "Show"} details of ${s.name}`}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          data-testid={`site-plan-toggle-${s.key}`}
        >
          <ChevronDown className={cn("size-4 transition-transform duration-150", open && "rotate-180")} aria-hidden />
        </button>
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-8" aria-label={`References of ${s.name}`} role="group" data-testid={`site-plan-refs-${s.key}`}>
        {s.refs.map((r, ri) => (
          <RefChip
            key={`${r.itemId}#${r.part ?? ""}`}
            testId={`site-plan-ref-${s.key}-${ri}`}
            title={titles.get(r.itemId) ?? "…"}
            role={r.role}
            onToggle={() => change((p) => setRefRole(p, s.key, r, r.role === "background" ? "component" : "background"))}
            onRemove={() => change((p) => removeRef(p, s.key, r))}
          />
        ))}
        {s.refs.length === 0 ? <span className="text-[13px] leading-4 text-[#737373]">Drop items from the tray or the canvas here</span> : null}
        <button
          type="button"
          className="inline-flex h-6 items-center gap-1 rounded-full px-2 text-[13px] leading-4 text-[#a3a3a3] transition-colors duration-150 hover:bg-white/[.08] hover:text-white disabled:pointer-events-none disabled:opacity-40"
          disabled={picks.length === 0}
          title={picks.length ? "Add the tray picks (their roles come along)" : "Pick items in the tray first"}
          aria-label={`Add ${picks.length} tray pick${picks.length === 1 ? "" : "s"} to ${s.name}`}
          onClick={() => change((p) => addRefs(p, s.key, picks))}
          data-testid={`site-plan-from-picks-${s.key}`}
        >
          <Layers className="size-3.5" aria-hidden />
          Picks{picks.length ? ` (${picks.length})` : ""}
        </button>
      </div>

      {open ? (
        <div className="mt-2 flex flex-col gap-2 pl-8" data-testid={`site-plan-details-${s.key}`}>
          <label className="block">
            <span className="mb-1 block text-[13px] leading-4 text-[#a3a3a3]">Notes for the agent</span>
            <textarea
              value={brief}
              rows={2}
              maxLength={SITE_PLAN_BRIEF_MAX}
              placeholder="What this section says or shows"
              onChange={(e) => setBrief(e.target.value)}
              onBlur={commitBrief}
              className={cn(field, "resize-none py-1.5 text-[14px] leading-5")}
              data-testid={`site-plan-notes-${s.key}`}
            />
          </label>
          <div className="flex flex-wrap items-center gap-1">
            <button type="button" className={ghost} onClick={() => change((p) => duplicateSection(p, s.key))} disabled={count >= SITE_SECTIONS_MAX} data-testid={`site-plan-duplicate-${s.key}`}>
              <Copy className="size-4" aria-hidden />
              Duplicate
            </button>
            <button type="button" className={ghost} onClick={onRemove} data-testid={`site-plan-delete-${s.key}`}>
              <Trash2 className="size-4" aria-hidden />
              Delete
            </button>
            {built ? (
              <button type="button" className={ghost} onClick={onRebuild} disabled={locked} data-testid={`site-plan-rebuild-${s.key}`}>
                {rebuilding ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <RefreshCw className="size-4" aria-hidden />}
                Rebuild section
              </button>
            ) : null}
          </div>
          {!built ? <p className="text-[13px] leading-4 text-[#737373]">Build the site once to rebuild this section on its own.</p> : null}
        </div>
      ) : null}
    </li>
  );
}

/** A reference chip in the pick-chip look: click switches the role (Background / Component); x removes it. */
function RefChip({ testId, title, role, onToggle, onRemove }: { testId: string; title: string; role: Pick["role"]; onToggle: () => void; onRemove: () => void }) {
  const roleName = role === "background" ? "Background" : "Component";
  return (
    <span
      data-testid={testId}
      data-role={role}
      className={cn(
        "inline-flex h-8 max-w-full items-center rounded-full text-[14px] leading-5 font-medium transition-colors duration-over",
        role === "background" ? "bg-[#fdfdfd] text-[#0e0e0e]" : "border border-[#2f2f2f] text-[#d4d4d4]",
      )}
    >
      <button
        type="button"
        onClick={onToggle}
        className="min-w-0 truncate rounded-full py-1.5 pr-1 pl-3.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
        title={`${title} (${roleName}). Click to switch the role.`}
        aria-label={`${title}, ${roleName}. Switch the role`}
        data-testid={`${testId}-role`}
      >
        {title}
      </button>
      <button type="button" onClick={onRemove} aria-label={`Remove ${title}`} className="mr-1 rounded-full p-1 opacity-70 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40" data-testid={`${testId}-remove`}>
        <X className="size-3.5" aria-hidden />
      </button>
    </span>
  );
}

function Swatches({ hexes, size = "size-4" }: { hexes: readonly string[]; size?: string }) {
  return (
    <span className="flex shrink-0 items-center gap-0.5" aria-hidden>
      {hexes.slice(0, 6).map((h, i) => (
        <span key={`${h}-${i}`} className={cn(size, "rounded-full ring-1 ring-white/10")} style={{ background: h }} />
      ))}
    </span>
  );
}

const MODES = [
  { id: "static", label: "Static", hint: "A plain page: no scripts." },
  { id: "scroll", label: "Scroll", hint: "Sections pin, videos follow the scroll and text reveals as you read." },
] as const;

/** Static or scroll site (plan.mode). Scroll adds the pinned scroll runtime; the next Build uses it. */
function ModePicker({ plan, change }: { plan: SitePlan; change: Change }) {
  const mode = plan.mode ?? "static";
  return (
    <Group label="Site type">
      <div role="radiogroup" aria-label="Site type" className="flex gap-1.5" data-testid="site-plan-mode">
        {MODES.map((m) => {
          const on = m.id === mode;
          return (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={on}
              title={m.hint}
              data-testid={`site-plan-mode-${m.id}`}
              onClick={() => change((p) => ({ ...p, mode: m.id }))}
              className={cn(
                "h-6 rounded-full px-3.5 text-[13px] leading-4 font-medium transition-colors duration-150 ease-[cubic-bezier(.4,0,.2,1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 max-sm:h-11 max-sm:px-4",
                on ? "bg-[#fdfdfd]/85 text-[#0e0e0e]" : "text-[#d4d4d4] hover:bg-white/[.08]",
              )}
            >
              {m.label}
            </button>
          );
        })}
      </div>
      <p className="mt-2 text-[13px] leading-4 text-[#a3a3a3]" data-testid="site-plan-mode-hint">
        {MODES.find((m) => m.id === mode)!.hint}
      </p>
    </Group>
  );
}

function PalettePicker({ plan, change }: { plan: SitePlan; change: Change }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<"library" | "made">("library");
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q), 250);
    return () => clearTimeout(t);
  }, [q]);
  const list = usePalettes(source, debounced, open);
  const pick = (s: ItemSummary) => {
    change((p) => ({ ...p, palette: { itemId: s.id, title: s.title.slice(0, 120), hexes: s.colors.slice(0, 12) } }));
    setOpen(false);
  };
  return (
    <ItemDrop label="Site palette" onItems={([item, ...others]) => {
      if (!item?.colors.length || others.length) return "Drop one item with colours.";
      pick(item);
    }}>
      <Group
        label="Palette"
        aside={
          <button type="button" className={icon} aria-label={open ? "Close the palette list" : "Choose a palette"} aria-expanded={open} onClick={() => setOpen((v) => !v)} data-testid="site-plan-palette-open">
            <ChevronDown className={cn("size-4 transition-transform duration-150", open && "rotate-180")} aria-hidden />
          </button>
        }
      >
        {plan.palette ? (
          <div className="flex items-center gap-2" data-testid="site-plan-palette-current">
            <Swatches hexes={plan.palette.hexes} />
            <span className="min-w-0 flex-1 truncate text-[14px] leading-5 text-[#d4d4d4]">{plan.palette.title}</span>
            <button type="button" className={icon} aria-label="Clear the palette" onClick={() => change((p) => ({ ...p, palette: null }))} data-testid="site-plan-palette-clear">
              <X className="size-4" aria-hidden />
            </button>
          </div>
        ) : (
          <p className="text-[14px] leading-5 text-[#a3a3a3]" data-testid="site-plan-palette-none">
            None: the agent picks colours from the references.
          </p>
        )}
        {open ? (
          <div className="mt-2 flex flex-col gap-2" data-testid="site-plan-palette-list">
            <PillChoice
              testId="site-plan-palette-source"
              label="Palette source"
              value={source}
              options={[
                { id: "library", label: "Palettes and kits" },
                { id: "made", label: "Made" },
              ]}
              onChange={setSource}
            />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search palettes"
              aria-label="Search palettes"
              maxLength={120}
              className={cn(field, "h-[34px]")}
              data-testid="site-plan-palette-search"
            />
            {list.isPending ? (
              <p className="flex items-center gap-1.5 text-[13px] leading-4 text-[#a3a3a3]" data-testid="site-plan-palette-loading">
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
                Loading palettes…
              </p>
            ) : list.isError ? (
              <p role="alert" className="text-[13px] leading-4 text-red-300" data-testid="site-plan-palette-error">
                {list.error.message}
              </p>
            ) : list.data.length === 0 ? (
              <p className="text-[13px] leading-4 text-[#a3a3a3]" data-testid="site-plan-palette-empty">
                {source === "made" ? "Nothing on the Made board has colours yet. Save a brand kit first." : "No palette matches."}
              </p>
            ) : (
              <ul className="flex max-h-[240px] flex-col gap-0.5 overflow-y-auto overscroll-contain">
                {list.data.map((s) => (
                  <li key={s.id}>
                    <button
                      type="button"
                      onClick={() => pick(s)}
                      aria-pressed={plan.palette?.itemId === s.id}
                      className="flex h-[34px] w-full items-center gap-2 rounded-[10px] px-2 text-left text-[14px] leading-5 text-[#d4d4d4] transition-colors duration-100 hover:bg-white/[.06] aria-pressed:bg-white/[.08] aria-pressed:text-white"
                      data-testid={`site-plan-palette-${s.id}`}
                    >
                      <Swatches hexes={s.colors} size="size-3.5" />
                      <span className="min-w-0 flex-1 truncate">{s.title || "Untitled"}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </Group>
    </ItemDrop>
  );
}

function FontPicker({ plan, change }: { plan: SitePlan; change: Change }) {
  const fonts = useFonts();
  const [display = "", text = ""] = plan.fontItemIds;
  const set = (slot: 0 | 1, id: string) =>
    change((p) => {
      const next = [p.fontItemIds[0] ?? "", p.fontItemIds[1] ?? ""];
      next[slot] = id;
      // Keep the slots: a text font alone uses the display slot's default.
      const ids = next[0] ? (next[1] && next[1] !== next[0] ? [next[0], next[1]] : [next[0]]) : next[1] ? [next[1]] : [];
      return { ...p, fontItemIds: ids };
    });
  const options = [{ value: "", label: "Default (Inter)" }, ...(fonts.data ?? []).map((f) => ({ value: f.itemId, label: f.family }))];
  return (
    <Group label="Fonts">
      {fonts.isPending ? (
        <p className="flex items-center gap-1.5 text-[13px] leading-4 text-[#a3a3a3]" data-testid="site-plan-fonts-loading">
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
          Loading fonts…
        </p>
      ) : fonts.isError ? (
        <p role="alert" className="text-[13px] leading-4 text-red-300" data-testid="site-plan-fonts-error">
          {fonts.error.message}
        </p>
      ) : fonts.data.length === 0 ? (
        <p className="text-[14px] leading-5 text-[#a3a3a3]" data-testid="site-plan-fonts-empty">
          No library font has a local file, so the site uses Inter.
        </p>
      ) : (
        <>
          <FontSelect testId="site-plan-font-display" label="Headings" value={display} options={options} onChange={(v) => set(0, v)} />
          <FontSelect testId="site-plan-font-text" label="Text" value={plan.fontItemIds.length > 1 ? text : ""} options={options} onChange={(v) => set(1, v)} disabled={!display} />
        </>
      )}
    </Group>
  );
}

function FontSelect({ testId, label, value, options, onChange, disabled }: { testId: string; label: string; value: string; options: readonly { value: string; label: string }[]; onChange: (v: string) => void; disabled?: boolean }) {
  const id = useId();
  return (
    <ItemDrop label={`${label} font`} onItems={([item, ...others]) => {
      if (disabled || !item || others.length || !options.some((o) => o.value === item.id)) return "Choose an available library font.";
      onChange(item.id);
    }}>
      <label htmlFor={id} className="flex h-[34px] items-center justify-between gap-3">
        <span className="shrink-0 text-[14px] leading-5 text-[#d4d4d4]">{label}</span>
        <select
          id={id}
          data-testid={testId}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className="h-[30px] min-w-0 max-w-[190px] flex-1 truncate rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2 text-[14px] text-[#fdfdfd] focus:border-[#737373] focus:outline-none disabled:opacity-40"
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    </ItemDrop>
  );
}
