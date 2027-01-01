"use client";
import { ItemDrop } from "@/maker-canvas/ItemDrop";
import {
  agentModelEntry, appPath, FontsResponseSchema, ItemsPageSchema, ItemSummarySchema, MADE_BOARD_ID, SITE_PLAN_BRIEF_MAX,
  SITE_SECTION_TYPES, SITE_SECTIONS_MAX, type AgentScope, type ItemSummary, type Pick, type SitePlan, type SitePlanSection, type SiteState,
} from "@stash/schema";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ChevronDown, ChevronUp, Copy, GripVertical, Loader2, Plus, RefreshCw, Sparkles, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { showToast } from "@/library/Toast";
import { getSession, sendChat, useChatSession } from "@/agent-ui/store";
import { TOOL_LABELS, type AssistantTurn } from "@/agent-ui/thread";
import { STASH_ITEM_MIME } from "@/canvas/CanvasTray";
import { Button, Field, FilterRow, focusRing, IconButton, Row, Swatch, Tooltip } from "@/ui";
import { loadFonts, useItemTitles } from "../brand/data";
import { Group, PillChoice } from "../brand/ui";
import { usePicks } from "../picks";
import { shownPage, useSiteBinding } from "./binding";
import { siteApi } from "./client";
import { useFramePage } from "./frame-view";
import { beginItemDrop, droppedItems, ITEM_DROP_ATTR, ITEM_DROP_EVENT } from "./item-drop";
import {
  addRefs, addSection, adoptBuiltSections, buildMessage, builtWithoutRows, duplicateSection, moveSection, planContext,
  planProblem, rebuildMessage, removeRef, removeSection, restoreSection, setRefRole, specDescribesPages, updateSection,
} from "./plan";
import { sectionAtPick } from "./section-at-pick";
import { useSiteSelectionEntry } from "./selection-store";
import { planKey, usePlan } from "./usePlan";
import { siteKey } from "./useSite";
import { canvasSourced } from "./versions";

const SECTION_MIME = "application/x-stash-site-section", FLASH_MS = 1600;
const RUN_TOOL_LABELS: Record<string, string> = { view_items: "Looking at the references…", build_site: "Writing the page…", rebuild_site_section: "Writing the section…" };
const ANSWERED = new Map<string, number>(), ASK_AGAIN = new Map<string, { rev: number; at: number }>();
const MODES = [{ id: "static", label: "Static", hint: "A plain page: no scripts." }, { id: "scroll", label: "Scroll", hint: "Sections pin, videos follow the scroll and text reveals as you read." }] as const;

export function runLabel(turn: AssistantTurn | null, kind: "build" | "section"): string {
  const tool = turn ? [...turn.parts].reverse().find((p) => p.kind === "tool") : undefined;
  if (tool?.kind === "tool" && tool.status === "running") return RUN_TOOL_LABELS[tool.name] ?? `${TOOL_LABELS[tool.name]}…`;
  return kind === "build" ? "The agent is planning the page…" : "The agent is planning the section…";
}

const askedAgain = (makeId: string, rev: number) => {
  const e = ASK_AGAIN.get(makeId);
  return !!e && e.rev === rev && rev > 0 && Date.now() - e.at < 5000;
};

function scroller(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement)
    if (/^(auto|scroll)$/.test(getComputedStyle(p).overflowY)) return p;
  return null;
}

function revealRow(row: HTMLElement, top: number) {
  const box = scroller(row), r = row.getBoundingClientRect();
  if (!box || (!r.width && !r.height)) return;
  const b = box.getBoundingClientRect(), from = b.top + top, to = b.bottom - 8;
  const delta = r.top < from ? r.top - from : r.bottom > to ? Math.min(r.bottom - to, r.top - from) : 0;
  if (!delta) return;
  const reduce = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  box.scrollTo({ top: box.scrollTop + delta, behavior: reduce ? "auto" : "smooth" });
}

const lastReply = (turns: readonly { role: string }[]): AssistantTurn | null => ([...turns].reverse().find((t) => t.role === "assistant") as AssistantTurn | undefined) ?? null;

export function runOutcome(turn: AssistantTurn | null, before: number, after: number, hadRefs: boolean): { error: string | null; note: string | null } {
  if (!turn) return { error: "The agent did not answer.", note: null };
  if (turn.status === "stopped") return { error: "The run was stopped before it finished.", note: null };
  if (turn.error) return { error: `The agent could not finish: ${turn.error}`, note: null };
  if (after <= before) return { error: "The agent finished without making a new version. Its reply is in the canvas chat.", note: null };
  const looked = turn.parts.some((p) => p.kind === "tool" && p.name === "view_items" && p.status === "ok");
  return { error: null, note: hadRefs && !looked ? "The agent did not look at the references this time." : null };
}

async function fetchPlanJson<T>(url: string, schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } }, what: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`The ${what} could not be loaded.`);
  const parsed = schema.safeParse(await res.json());
  if (!parsed.success) throw new Error(`The ${what} could not be read.`);
  return parsed.data;
}

const useFonts = () => useQuery({
  queryKey: ["site-plan-fonts"], staleTime: 5 * 60_000,
  queryFn: async () => {
    const data = await fetchPlanJson(appPath("/api/fonts"), FontsResponseSchema, "font list");
    const titles = new Map((await loadFonts().catch(() => [])).map((f) => [f.itemId, f.family])), seen = new Map<string, string>();
    for (const f of data.fonts) if (!seen.has(f.itemId)) seen.set(f.itemId, titles.get(f.itemId) || f.family.replace(/^stash-font-(fonts-)?/, "").replace(/-/g, " "));
    return [...seen].map(([itemId, family]) => ({ itemId, family })).sort((a, b) => a.family.localeCompare(b.family));
  },
});

const usePalettes = (source: "library" | "made", q: string, enabled: boolean) => useQuery({
  queryKey: ["site-plan-palettes", source, q], enabled, staleTime: 60_000,
  queryFn: async () => {
    const params = new URLSearchParams({ limit: "24", ...(source === "made" ? { board: MADE_BOARD_ID } : { kinds: "palette,design-kit" }) });
    if (q.trim()) params.set("q", q.trim());
    return (await fetchPlanJson(appPath(`/api/items?${params}`), ItemsPageSchema, "palettes")).items.filter((s) => s.colors.length > 0);
  },
});

type SitePlannerProps = { makeId: string; state: SiteState; busy: boolean; pendingEdits: number | null; canvasPick?: boolean };
type Change = (fn: (p: SitePlan) => SitePlan) => void;

export const SitePlanner = (props: SitePlannerProps) => <SitePlanEditor {...props} edits={usePlan(props.makeId)} />;

export function SitePlanEditor({ makeId, state, busy, pendingEdits, canvasPick = true, edits }: SitePlannerProps & { edits: ReturnType<typeof usePlan> }) {
  const qc = useQueryClient(), { query, plan, change, saving, saveError } = edits;
  const scope = useMemo<AgentScope>(() => ({ type: "canvas", canvasId: state.canvasId }), [state.canvasId]);
  const chat = useChatSession(scope), picks = usePicks(state.canvasId), adoptId = useId();
  const [run, setRun] = useState<{ kind: "build" | "section"; key: string | null } | null>(null), [error, setError] = useState<string | null>(null), [note, setNote] = useState<string | null>(null);
  const [removed, setRemoved] = useState<{ section: SitePlanSection; index: number } | null>(null), [adding, setAdding] = useState(false), [shown, setShown] = useState(0);
  const [flash, setFlash] = useState<{ key: string; n: number } | null>(null), [confirm, setConfirm] = useState<{ makeId: string; rev: number } | null>(() => (askedAgain(makeId, state.rev) ? { makeId, rev: state.rev } : null));
  const buildButton = useRef<HTMLButtonElement>(null), cancelButton = useRef<HTMLButtonElement>(null), focusRow = useRef<string | null>(null);
  const root = useRef<HTMLElement>(null), strip = useRef<HTMLParagraphElement>(null), waiting = useRef(false), settle = useRef<(() => void) | null>(null);
  const planFor = useRef({ makeId, rev: state.rev, due: false });
  useEffect(() => {
    const p = planFor.current;
    if (p.makeId !== makeId) planFor.current = { makeId, rev: state.rev, due: false };
    else if (p.rev !== state.rev) planFor.current = { makeId, rev: state.rev, due: true };
    if (!planFor.current.due || saving || saveError) return;
    planFor.current.due = false; void qc.invalidateQueries({ queryKey: planKey(makeId) });
  }, [makeId, state.rev, saving, saveError, qc]);
  const builtKeys = useMemo(() => new Set(state.spec?.pages.flatMap((p) => p.sections.flatMap((s) => (s.key ? [s.key] : []))) ?? []), [state.spec]);
  const vision = agentModelEntry(chat.model).vision, turn = lastReply(chat.turns);
  const entry = useSiteSelectionEntry(), chosenPage = useFramePage(state.frameId), { gone } = useSiteBinding(canvasPick ? makeId : null);
  const at = canvasPick && !gone ? sectionAtPick({ entry, state, showing: shownPage(state, makeId, state.canvasId, state.frameId, chosenPage)?.path ?? null }) : null;
  const pickSeq = at?.seq ?? null, pickKey = at?.kind === "section" ? at.key : null, loaded = !!plan;
  useEffect(() => {
    if (pickSeq === null || !loaded || pickSeq <= (ANSWERED.get(makeId) ?? 0) || !root.current) return;
    const list = root.current;
    const row = pickKey ? [...list.querySelectorAll<HTMLElement>(`[${ITEM_DROP_ATTR}]`)].find((el) => el.getAttribute(ITEM_DROP_ATTR) === pickKey) : undefined;
    const target = row ?? strip.current, box = target?.getBoundingClientRect();
    if (!target || !box || (!box.width && !box.height)) { waiting.current = true; return; }
    waiting.current = false; ANSWERED.set(makeId, pickSeq);
    if (list.contains(document.activeElement)) return;
    const top = row ? (strip.current?.offsetHeight ?? 0) + 8 : 0;
    revealRow(target, top);
    if (row && pickKey) setFlash((f) => ({ key: pickKey, n: (f?.n ?? 0) + 1 }));
    settle.current?.();
    const pane = scroller(target);
    if (!pane || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => { if (!list.contains(document.activeElement)) revealRow(target, top); });
    for (const child of pane.children) ro.observe(child);
    const t = setTimeout(() => ro.disconnect(), 1500);
    settle.current = () => (ro.disconnect(), clearTimeout(t));
  }, [pickSeq, pickKey, loaded, makeId, shown]);
  useEffect(() => {
    const list = root.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => { if (waiting.current) setShown((n) => n + 1); });
    ro.observe(list); return () => ro.disconnect();
  }, [loaded]);
  useEffect(() => { if (!flash) return; const t = setTimeout(() => setFlash(null), FLASH_MS); return () => clearTimeout(t); }, [flash]);
  useEffect(() => { if (!removed) return; const t = setTimeout(() => setRemoved(null), 8000); return () => clearTimeout(t); }, [removed]);
  const send = useCallback(async (kind: "build" | "section", key: string | null) => {
    if (!plan) return;
    setError(null); setNote(null);
    if (getSession(scope).busy) return setError("The canvas chat is still answering. Wait for it, or stop it in the chat, then try again.");
    const before = qc.getQueryData<SiteState>(siteKey(makeId))?.rev ?? state.rev;
    const message = kind === "build" ? buildMessage(plan, { frameId: state.frameId, title: state.title }) : rebuildMessage(plan, key!, { makeId, rev: before });
    if (!message) return setError("That section is not in the plan any more.");
    const problem = planProblem(plan, message);
    if (problem) return setError(problem);
    const only = kind === "section" ? key! : undefined;
    const hadRefs = (only ? plan.sections.filter((s) => s.key === only) : plan.sections).some((s) => s.refs.length > 0);
    setRun({ kind, key });
    try {
      const end = await sendChat(scope, message, planContext(plan, state.frameId, only));
      if (end === "refused") return setError("The canvas chat is not ready. Wait for it to load, then try again.");
      const takeReply = (sendChat as { takeLastReply?: (s: AgentScope) => AssistantTurn | null }).takeLastReply;
      const reply = takeReply?.(scope) ?? lastReply(getSession(scope).turns);
      const after = (await qc.fetchQuery({ queryKey: siteKey(makeId), queryFn: () => siteApi.state(makeId), staleTime: 0 }).catch(() => null))?.rev ?? before;
      const out = runOutcome(reply, before, after, hadRefs);
      setError(out.error); setNote(out.note);
      if (!out.error) showToast({ message: `Version ${after} is live in the preview.` });
    } finally { setRun(null); }
  }, [plan, scope, qc, makeId, state.rev, state.frameId, state.title]);
  const blocked = pendingEdits === null || pendingEdits > 0;
  useEffect(() => { ASK_AGAIN.delete(makeId); setConfirm((c) => (c && (c.makeId !== makeId || c.rev !== state.rev) ? null : c)); }, [makeId, state.rev]);
  useEffect(() => { if (blocked) setConfirm(null); }, [blocked]);
  const confirming = !!confirm && confirm.makeId === makeId && confirm.rev === state.rev && !blocked;
  useEffect(() => { if (confirming) cancelButton.current?.focus(); }, [confirming, confirm]);
  const cachedRev = () => qc.getQueryData<SiteState>(siteKey(makeId))?.rev ?? state.rev;
  const pressBuild = (go: boolean) => {
    if (!plan || locked || blocked || !plan.sections.length) return;
    const now = cachedRev();
    if (now !== state.rev) { if (now > 0 && state.rev === 0) ASK_AGAIN.set(makeId, { rev: now, at: Date.now() }); return setConfirm(now > 0 ? { makeId, rev: now } : null); }
    if (state.rev === 0) return void send("build", null);
    if (!go || !confirming) return setConfirm({ makeId, rev: state.rev });
    setConfirm(null); void send("build", null);
  };
  const cancelConfirm = () => { setConfirm(null); requestAnimationFrame(() => buildButton.current?.focus()); };
  useEffect(() => {
    const key = focusRow.current;
    if (!key || !root.current) return;
    const input = [...root.current.querySelectorAll<HTMLInputElement>("[data-testid^='site-plan-name-']")].find((el) => el.dataset.testid === `site-plan-name-${key}`);
    if (input) { focusRow.current = null; input.focus(); }
  });
  const remove = (key: string) => { const out = plan ? removeSection(plan, key) : null; if (out?.removed) { setRemoved(out.removed); change((p) => removeSection(p, key).plan); } };
  if (query.isPending) return <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading the site plan" data-testid="site-plan-loading"><div className="h-5 w-32 rounded-control bg-white/5 motion-safe:animate-pulse" /><div className="h-16 w-full rounded-card bg-white/5 motion-safe:animate-pulse" /></div>;
  if (!plan) return <div role="alert" className="flex flex-col items-start gap-stack rounded-card bg-raised p-4" data-testid="site-plan-load-error"><p className="text-sm2 text-foreground">The site plan could not be loaded.</p><Button size="sm" variant="secondary" onClick={() => void query.refetch()} data-testid="site-plan-retry">Try again</Button></div>;
  const running = run !== null, building = run?.kind === "build", full = plan.sections.length >= SITE_SECTIONS_MAX, locked = running || busy || chat.busy;
  const adopt = state.rev > 0 && specDescribesPages(state) ? builtWithoutRows(plan, state.spec) : null, missing = adopt?.missing.length ?? 0;
  const addBuilt = () => { if (!adopt || !adopt.fit || locked || query.isFetching || cachedRev() !== state.rev) return; focusRow.current = adopt.missing[0]?.key ?? null; const spec = state.spec; change((p) => adoptBuiltSections(p, spec)); };
  const status = running ? runLabel(turn, run.kind) : chat.busy ? "The canvas chat is answering. Build waits for it." : saving ? "Saving the plan…" : null;
  return (
    <section ref={root} aria-label="Site plan" className="flex min-w-0 flex-col" data-testid="site-plan">
      <Group label="Sections" aside={<IconButton label="Add a section" icon={Plus} aria-expanded={adding} aria-controls="site-plan-add-menu" disabled={full} onClick={() => setAdding((v) => !v)} data-testid="site-plan-add" />}>
        {at && (
          <p ref={strip} role="status" className="sticky top-0 z-1 mb-2 flex min-w-0 flex-col rounded-row bg-raised px-3 py-2 text-sm text-foreground" data-testid="site-plan-picked">
            <span className="flex min-w-0 gap-1.5"><span className="shrink-0 text-muted-foreground">Picked:</span><span className="min-w-0 truncate" data-testid="site-plan-picked-name">{at.kind === "shared" ? (at.part === "header" ? "Shared header" : "Shared footer") : at.name}</span></span>
            {at.kind === "section" && !plan.sections.some((s) => s.key === at.key) && <span className="text-xs text-muted-foreground" data-testid="site-plan-picked-no-row">not in the sections list yet</span>}
          </p>
        )}
        {adding && (
          <div id="site-plan-add-menu" className="mb-2" data-testid="site-plan-add-menu">
            <FilterRow label="Section type">
              {SITE_SECTION_TYPES.map((t) => <Button key={t.id} size="sm" variant="secondary" onClick={() => (change((p) => addSection(p, t.id)), setAdding(false))} data-testid={`site-plan-add-${t.id}`}>{t.label}</Button>)}
            </FilterRow>
          </div>
        )}
        <div className={adopt && missing > 0 ? "mb-2 flex flex-wrap items-center gap-2 rounded-row bg-raised px-3 py-2" : undefined} data-testid={adopt && missing > 0 ? "site-plan-adopt" : undefined}>
          <div role="status" aria-live="polite" className="min-w-0 flex-1 basis-48" data-testid="site-plan-adopt-status">
            {adopt && missing > 0 && (
              <p id={adoptId} className="text-sm text-foreground" data-testid="site-plan-adopt-text">
                {missing === 1 ? "1 built section is not in this list." : `${missing} built sections are not in this list.`}
                {adopt.fit < missing && <span className="block text-xs text-muted-foreground" data-testid="site-plan-adopt-left">{adopt.fit === 0 ? `The list is full (at most ${SITE_SECTIONS_MAX} sections).` : `Only ${adopt.fit} fit (at most ${SITE_SECTIONS_MAX} sections); ${missing - adopt.fit} will be left out.`}</span>}
              </p>
            )}
          </div>
          {adopt && missing > 0 && <Button size="sm" variant="secondary" disabled={locked || query.isFetching || adopt.fit === 0} aria-describedby={adoptId} onClick={addBuilt} data-testid="site-plan-adopt-add">{adopt.fit === 1 ? "Add it" : "Add them"}</Button>}
        </div>
        {plan.sections.length > 0 ? (
          <ol className="flex flex-col gap-2" data-testid="site-plan-sections">
            {plan.sections.map((s, i) => <SectionRow key={s.key} section={s} index={i} count={plan.sections.length} picks={picks} built={builtKeys.has(s.key) && state.rev > 0} flash={flash?.key === s.key} locked={locked} rebuilding={run?.kind === "section" && run.key === s.key} change={change} onRemove={() => remove(s.key)} onRebuild={() => void send("section", s.key)} />)}
          </ol>
        ) : missing === 0 && (
          <p className="text-sm text-muted-foreground" data-testid="site-plan-empty">{state.rev > 0 ? "Built from your frames. Add a section to plan it here." : "No sections yet."}</p>
        )}
        {removed && (
          <div role="status" className="mt-2 flex items-center justify-between gap-2 rounded-row bg-raised py-1 pr-1 pl-3 text-sm text-foreground" data-testid="site-plan-removed">
            <span className={cn("min-w-0", !full && "truncate")}>Deleted {removed.section.name}.{full && ` The list is full (at most ${SITE_SECTIONS_MAX} sections): delete one to undo.`}</span>
            <Button size="sm" variant="quiet" disabled={full} onClick={() => (change((p) => restoreSection(p, removed)), setRemoved(null))} data-testid="site-plan-undo">Undo</Button>
          </div>
        )}
      </Group>
      <Group label="Site type">
        <PillChoice testId="site-plan-mode" label="Site type" value={plan.mode ?? "static"} options={MODES} onChange={(m) => change((p) => ({ ...p, mode: m }))} />
      </Group>
      <PalettePicker plan={plan} change={change} />
      <FontPicker plan={plan} change={change} />
      <div className="flex flex-col gap-stack border-t border-white/5 pt-3">
        {!vision && <Notice testId="site-plan-no-vision">{agentModelEntry(chat.model).label} cannot see images, so it builds from titles only. Pick a Claude or GPT model in the chat to use the references.</Notice>}
        {blocked ? (
          <Notice testId="site-plan-targeted">
            {pendingEdits === null ? "This site has targeted changes" : `This site has ${pendingEdits} targeted change${pendingEdits === 1 ? "" : "s"}`} since its last build. To keep them, rebuild sections one at a time{canvasSourced(state) ? "; to start over from the frames, use Replace from canvas on the frame." : "."}
          </Notice>
        ) : confirming && (
          <div role="group" aria-label="Rebuild the whole site" className="flex flex-col gap-stack rounded-row bg-raised p-3" onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), cancelConfirm())} data-testid="site-plan-build-confirm">
            <Notice testId="site-plan-build-confirm-text">The site is rebuilt as one page from this list. Sections not in the list, other pages and a shared header or footer will be lost.</Notice>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => pressBuild(true)} disabled={locked || !plan.sections.length} data-testid="site-plan-build-confirm-go">Rebuild site</Button>
              <Button ref={cancelButton} size="sm" variant="quiet" onClick={cancelConfirm} data-testid="site-plan-build-confirm-cancel">Cancel</Button>
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-stack">
          {!blocked && !confirming && <Button ref={buildButton} icon={Sparkles} busy={building} onClick={() => pressBuild(false)} disabled={(locked && !building) || !plan.sections.length} data-testid="site-plan-build">{state.rev > 0 ? "Build from plan" : "Build"}</Button>}
          <p className="min-w-0 flex-1 text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="site-plan-status">{status}</p>
        </div>
        {(error || saveError) && <Notice error testId="site-plan-error">{error ?? saveError}</Notice>}
        {note && <Notice testId="site-plan-note">{note}</Notice>}
      </div>
    </section>
  );
}

const Notice = ({ testId, error, children }: { testId: string; error?: boolean; children: ReactNode }) => (
  <p role={error ? "alert" : undefined} className={cn("flex items-start gap-2 text-sm", error ? "text-destructive" : "text-foreground")} data-testid={testId}><AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden /><span className="min-w-0 break-words">{children}</span></p>
);

function SectionRow({ section: s, index, count, picks, built, flash, locked, rebuilding, change, onRemove, onRebuild }: {
  section: SitePlanSection; index: number; count: number; picks: readonly Pick[]; built: boolean; flash: boolean; locked: boolean; rebuilding: boolean; change: Change; onRemove: () => void; onRebuild: () => void;
}) {
  const row = useRef<HTMLLIElement>(null), handle = useRef<HTMLButtonElement>(null), nameCancelled = useRef(false), nameId = useId();
  const [over, setOver] = useState<"refs" | "move" | null>(null), [name, setName] = useState(s.name), [brief, setBrief] = useState(s.brief), [open, setOpen] = useState(false);
  const titles = useItemTitles(useMemo(() => s.refs.map((r) => r.itemId), [s.refs]));
  useEffect(() => setName(s.name), [s.name]);
  useEffect(() => setBrief(s.brief), [s.brief]);
  const take = useCallback((items: readonly ItemSummary[]) => {
    if (!items.length) return;
    if (row.current) beginItemDrop(row.current);
    change((p) => addRefs(p, s.key, items.map((it) => ({ itemId: it.id, part: null, role: "component" as const }))));
  }, [change, s.key]);
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const on = (e: Event) => take(droppedItems(e));
    el.addEventListener(ITEM_DROP_EVENT, on); return () => el.removeEventListener(ITEM_DROP_EVENT, on);
  }, [take]);
  const move = (to: number) => { change((p) => moveSection(p, index, to)); requestAnimationFrame(() => handle.current?.focus()); };
  const commitName = () => {
    if (nameCancelled.current) { nameCancelled.current = false; return setName(s.name); }
    const v = name.replace(/\s+/g, " ").trim().slice(0, 80);
    if (!v) return setName(s.name);
    if (v !== s.name) change((p) => updateSection(p, s.key, { name: v }));
  };
  return (
    <li ref={row} {...{ [ITEM_DROP_ATTR]: s.key }} data-flash={flash || undefined} aria-labelledby={nameId} data-testid={`site-plan-section-${s.key}`}
      onDragOver={(e) => { const t = e.dataTransfer.types; if (t.includes(STASH_ITEM_MIME)) (e.preventDefault(), setOver("refs")); else if (t.includes(SECTION_MIME)) (e.preventDefault(), setOver("move")); }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(null)}
      onDrop={(e) => {
        setOver(null);
        const raw = e.dataTransfer.getData(STASH_ITEM_MIME);
        if (raw) { e.preventDefault(); try { const p = ItemSummarySchema.safeParse(JSON.parse(raw)); if (p.success) take([p.data]); } catch { /* ignore */ } return; }
        const from = Number(e.dataTransfer.getData(SECTION_MIME));
        if (Number.isInteger(from) && e.dataTransfer.types.includes(SECTION_MIME)) (e.preventDefault(), change((p) => moveSection(p, from, index)));
      }}
      className={cn("rounded-card border bg-raised p-2 transition-colors duration-100", over === "refs" || flash ? "border-white/40" : over === "move" ? "border-white/25 border-dashed" : "border-gray-800", flash && "ring-2 ring-white/40")}>
      <div className="flex items-center gap-1">
        <IconButton ref={handle} icon={GripVertical} label={`Move ${s.name}, section ${index + 1} of ${count}. Arrow keys move it.`} draggable className="cursor-grab active:cursor-grabbing" onDragStart={(e) => { e.dataTransfer.setData(SECTION_MIME, String(index)); e.dataTransfer.effectAllowed = "move"; }} onKeyDown={(e) => { if (e.key === "ArrowUp" && index > 0) (e.preventDefault(), move(index - 1)); else if (e.key === "ArrowDown" && index < count - 1) (e.preventDefault(), move(index + 1)); else if (e.key === "Delete" || e.key === "Backspace") (e.preventDefault(), onRemove()); }} aria-keyshortcuts="ArrowUp ArrowDown Delete" data-testid={`site-plan-move-${s.key}`} />
        <input id={nameId} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} onFocus={() => void (nameCancelled.current = false)} onBlur={commitName} onKeyDown={(e) => { if (e.key === "Enter") (e.preventDefault(), e.currentTarget.blur()); else if (e.key === "Escape") (e.stopPropagation(), (nameCancelled.current = true), setName(s.name), e.currentTarget.blur()); }} aria-label={`Name of section ${index + 1}`} className={cn("min-h-control-sm min-w-0 flex-1 truncate rounded-row border border-transparent bg-transparent px-2 text-sm2 text-foreground hover:bg-white/5 focus:bg-field max-sm:min-h-11 max-sm:text-base pointer-coarse:min-h-11 pointer-coarse:text-base", focusRing)} data-testid={`site-plan-name-${s.key}`} />
        <IconButton icon={open ? ChevronUp : ChevronDown} label={`${open ? "Hide" : "Show"} details of ${s.name}`} aria-expanded={open} onClick={() => setOpen((v) => !v)} data-testid={`site-plan-toggle-${s.key}`} />
      </div>
      <div className="flex min-w-0" data-testid={`site-plan-refs-${s.key}`}>
        <FilterRow label={`References of ${s.name}`}>
          {s.refs.map((r, ri) => {
            const title = titles.get(r.itemId) ?? "…", background = r.role === "background", tid = `site-plan-ref-${s.key}-${ri}`;
            const label = `${title}, ${background ? "Background" : "Component"}. Switch the role`;
            return (
              <span key={`${r.itemId}#${r.part ?? ""}`} data-testid={tid} data-role={r.role} className="flex items-center">
                <Tooltip label={label}>
                  <Button size="sm" variant={background ? "primary" : "secondary"} className="max-w-48" onClick={() => change((p) => setRefRole(p, s.key, r, background ? "component" : "background"))} aria-label={label} data-testid={`${tid}-role`}><span className="truncate">{title}</span></Button>
                </Tooltip>
                <IconButton icon={X} label={`Remove ${title}`} onClick={() => change((p) => removeRef(p, s.key, r))} data-testid={`${tid}-remove`} />
              </span>
            );
          })}
          {!s.refs.length && <span className="px-2 text-xs text-muted-foreground">Drop references here</span>}
          {picks.length > 0 && <Button size="sm" variant="quiet" aria-label={`Add ${picks.length} tray pick${picks.length === 1 ? "" : "s"} to ${s.name}`} onClick={() => change((p) => addRefs(p, s.key, picks))} data-testid={`site-plan-from-picks-${s.key}`}>Add picks ({picks.length})</Button>}
        </FilterRow>
      </div>
      {open && (
        <div className="mt-2 flex flex-col gap-stack p-1" data-testid={`site-plan-details-${s.key}`}>
          <Field as="select" label="Type" aria-label={`Type of ${s.name}`} value={s.type} disabled={locked} data-testid={`site-plan-type-${s.key}`} onChange={(e) => { const type = SITE_SECTION_TYPES.find((t) => t.id === e.target.value)?.id; if (type && type !== s.type) change((p) => updateSection(p, s.key, { type })); }}>
            {SITE_SECTION_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </Field>
          <Field as="textarea" label="Notes for the agent" value={brief} rows={2} maxLength={SITE_PLAN_BRIEF_MAX} placeholder="What this section says or shows" onChange={(e) => setBrief(e.target.value)} onBlur={() => { const v = brief.slice(0, SITE_PLAN_BRIEF_MAX); if (v !== s.brief) change((p) => updateSection(p, s.key, { brief: v })); }} className="resize-none" data-testid={`site-plan-notes-${s.key}`} />
          <div className="flex items-center gap-1">
            {built && <Button size="sm" variant="secondary" icon={RefreshCw} busy={rebuilding} onClick={onRebuild} disabled={locked && !rebuilding} data-testid={`site-plan-rebuild-${s.key}`}>Rebuild section</Button>}
            <IconButton className="ml-auto" icon={Copy} label={`Duplicate ${s.name}`} onClick={() => change((p) => duplicateSection(p, s.key))} disabled={count >= SITE_SECTIONS_MAX} data-testid={`site-plan-duplicate-${s.key}`} />
            <IconButton icon={Trash2} label={`Delete ${s.name}`} onClick={onRemove} data-testid={`site-plan-delete-${s.key}`} />
          </div>
        </div>
      )}
    </li>
  );
}

const Swatches = ({ hexes }: { hexes: readonly string[] }) => (
  <span className="flex shrink-0 -space-x-2" aria-hidden>{hexes.slice(0, 6).map((h, i) => <Swatch key={`${h}-${i}`} color={h} />)}</span>
);

const QueryStatus = ({ prefix, query, loading }: { prefix: string; query: { isPending: boolean; isError: boolean; error: Error | null }; loading: string }) =>
  query.isPending ? <p className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid={`${prefix}-loading`}><Loader2 className="size-4 motion-safe:animate-spin" aria-hidden />{loading}</p>
  : query.isError ? <p role="alert" className="text-xs text-destructive" data-testid={`${prefix}-error`}>{query.error?.message}</p> : null;

function PalettePicker({ plan, change }: { plan: SitePlan; change: Change }) {
  const [open, setOpen] = useState(false), [source, setSource] = useState<"library" | "made">("library"), [q, setQ] = useState(""), [debounced, setDebounced] = useState("");
  useEffect(() => { const t = setTimeout(() => setDebounced(q), 250); return () => clearTimeout(t); }, [q]);
  const list = usePalettes(source, debounced, open);
  const pick = (s: ItemSummary) => { change((p) => ({ ...p, palette: { itemId: s.id, title: s.title.slice(0, 120), hexes: s.colors.slice(0, 12) } })); setOpen(false); };
  return (
    <ItemDrop label="Site palette" onItems={([item, ...others]) => (!item?.colors.length || others.length ? "Drop one item with colours." : void pick(item))}>
      <Group label="Palette" aside={<IconButton icon={open ? ChevronUp : ChevronDown} label={open ? "Close the palette list" : "Choose a palette"} aria-expanded={open} onClick={() => setOpen((v) => !v)} data-testid="site-plan-palette-open" />}>
        {plan.palette ? (
          <div className="flex items-center gap-2" data-testid="site-plan-palette-current">
            <Swatches hexes={plan.palette.hexes} /><span className="min-w-0 flex-1 truncate text-sm text-foreground">{plan.palette.title}</span>
            <IconButton icon={X} label="Clear the palette" onClick={() => change((p) => ({ ...p, palette: null }))} data-testid="site-plan-palette-clear" />
          </div>
        ) : <p className="text-sm text-muted-foreground" data-testid="site-plan-palette-none">From the references</p>}
        {open && (
          <div className="mt-2 flex flex-col gap-2" data-testid="site-plan-palette-list">
            <PillChoice testId="site-plan-palette-source" label="Palette source" value={source} options={[{ id: "library", label: "Palettes and kits" }, { id: "made", label: "Made" }]} onChange={setSource} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search palettes" aria-label="Search palettes" maxLength={120} className={cn("min-h-control min-w-0 rounded-row border border-white/10 bg-field px-3 text-base text-foreground placeholder:text-muted-foreground max-sm:min-h-11 pointer-coarse:min-h-11", focusRing)} data-testid="site-plan-palette-search" />
            {list.isPending || list.isError ? <QueryStatus prefix="site-plan-palette" query={list} loading="Loading palettes…" /> : !list.data.length ? (
              <p className="text-xs text-muted-foreground" data-testid="site-plan-palette-empty">{source === "made" ? "Nothing on the Made board has colours yet. Save a brand kit first." : "No palette matches."}</p>
            ) : (
              <ul className="flex max-h-60 flex-col overflow-y-auto overscroll-contain p-1">
                {list.data.map((s) => (
                  <li key={s.id}>
                    <Row onClick={() => pick(s)} aria-pressed={plan.palette?.itemId === s.id} data-testid={`site-plan-palette-${s.id}`}>
                      <Swatches hexes={s.colors} /><span className="min-w-0 flex-1 truncate">{s.title || "Untitled"}</span>
                    </Row>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Group>
    </ItemDrop>
  );
}

function FontPicker({ plan, change }: { plan: SitePlan; change: Change }) {
  const fonts = useFonts(), [display = "", text = ""] = plan.fontItemIds;
  const set = (slot: 0 | 1, id: string) => change((p) => {
    const next = [p.fontItemIds[0] ?? "", p.fontItemIds[1] ?? ""]; next[slot] = id;
    return { ...p, fontItemIds: next[0] ? (next[1] && next[1] !== next[0] ? [next[0], next[1]] : [next[0]]) : next[1] ? [next[1]] : [] };
  });
  const options = [{ value: "", label: "Default (Inter)" }, ...(fonts.data ?? []).map((f) => ({ value: f.itemId, label: f.family }))];
  const rows = [
    { testId: "site-plan-font-display", label: "Headings", value: display, slot: 0 as const, disabled: false },
    { testId: "site-plan-font-text", label: "Text", value: plan.fontItemIds.length > 1 ? text : "", slot: 1 as const, disabled: !display },
  ];
  return (
    <Group label="Fonts">
      {fonts.isPending || fonts.isError ? <QueryStatus prefix="site-plan-fonts" query={fonts} loading="Loading fonts…" /> : !fonts.data.length ? (
        <p className="text-sm text-muted-foreground" data-testid="site-plan-fonts-empty">No library font has a local file, so the site uses Inter.</p>
      ) : (
        <div className="grid grid-cols-1 gap-stack">
          {rows.map((r) => (
            <ItemDrop key={r.slot} label={`${r.label} font`} onItems={([item, ...others]) => (r.disabled || !item || others.length || !options.some((o) => o.value === item.id) ? "Choose an available library font." : void set(r.slot, item.id))}>
              <Field as="select" label={r.label} data-testid={r.testId} value={r.value} disabled={r.disabled} onChange={(e) => set(r.slot, e.target.value)} className="w-full truncate">
                {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Field>
            </ItemDrop>
          ))}
        </div>
      )}
    </Group>
  );
}
