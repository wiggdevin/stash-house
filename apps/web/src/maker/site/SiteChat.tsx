"use client";
import { AGENT_MESSAGE_MAX, type AgentContext, type SiteEdit, type SitePreviewRegionMessage, type SiteState } from "@stash/schema";
import { useQueryClient } from "@tanstack/react-query";
import { MousePointerClick, Pencil, Scan, X } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { ModelPicker, ThreadBody, ThreadHeader, useChatController } from "@/agent-ui/ChatPanel";
import { codePointLength, Composer } from "@/agent-ui/dock/Composer";
import { usePictures } from "@/agent-ui/dock/Pictures";
import { getSession, resetSession, sendBlocked, sendTarget, startChat, stopChat, toggleAgentAutonomy, useAgentAutonomy } from "@/agent-ui/store";
import { Button, IconButton } from "@/ui";
import { Inspector } from "./Inspector";
import { sectionLabel, tagLabel, type SiteSelection } from "./outline";
import type { SiteSelectionContext } from "./selection-store";
import { siteKey } from "./useSite";

export type SiteDeviceId = "desktop" | "tablet" | "phone";

export type SitePickedTarget =
  | { kind: "element"; device: SiteDeviceId; selection: SiteSelection }
  | { kind: "region"; device: SiteDeviceId; region: SitePreviewRegionMessage };

const DEVICE_LABEL: Record<SiteDeviceId, string> = { desktop: "Desktop", tablet: "Tablet", phone: "Phone" };

const SITE_SUGGESTIONS = [
  "Soften the transition between these sections",
  "Tighten the spacing and typography on phone",
  "Make the hero feel bolder and cleaner",
];

function formatAreaSections(sections: readonly string[], shared?: readonly ("header" | "footer")[]): string {
  const parts = [
    ...(shared ?? []).map((s) => (s === "header" ? "Header" : "Footer")),
    ...sections.map(sectionLabel),
  ];
  if (parts.length === 0) return "Selected area";
  if (parts.length === 1) return `Area in ${parts[0]}`;
  if (parts.length === 2) return `${parts[0]} → ${parts[1]}`;
  return `${parts[0]} → ${parts[parts.length - 1]} (${parts.length} sections)`;
}

export function pickSummaryText(pick: SitePickedTarget): string {
  if (pick.kind === "region") {
    const label = formatAreaSections(pick.region.sections, pick.region.shared);
    return `${DEVICE_LABEL[pick.device]} · ${label}`;
  }
  const base = tagLabel(pick.selection.tag);
  const loc = pick.selection.section
    ? ` in ${sectionLabel(pick.selection.section)}`
    : pick.selection.shared
      ? ` in ${pick.selection.shared === "header" ? "Header" : "Footer"}`
      : "";
  const snippet = pick.selection.text?.trim() || pick.selection.alt?.trim() || "";
  return snippet ? `${DEVICE_LABEL[pick.device]} · ${base}: ${snippet.slice(0, 80)}` : `${DEVICE_LABEL[pick.device]} · ${base}${loc}`;
}

export function buildSiteSelectionContext(
  makeId: string,
  rev: number,
  page: string,
  pick: SitePickedTarget,
): SiteSelectionContext {
  if (pick.kind === "region") {
    const { rect, viewport, sections, shared, elements } = pick.region;
    return {
      makeId,
      rev,
      page,
      ...(elements[0]?.stashId ? { stashId: elements[0].stashId } : {}),
      tag: "region",
      text: pickSummaryText(pick).slice(0, 500),
      device: pick.device,
      ...(sections[0] ? { section: sections[0] } : {}),
      ...(shared?.[0] ? { shared: shared[0] } : {}),
      region: {
        x: Math.max(0, Math.round(rect.x)),
        y: Math.max(0, Math.round(rect.y)),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
        viewportWidth: Math.max(1, Math.round(viewport.width)),
        viewportHeight: Math.max(1, Math.round(viewport.height)),
        scrollY: Math.max(0, Math.round(viewport.scrollY)),
        sections: sections.slice(0, 20),
        ...(shared?.length ? { shared } : {}),
        elements: elements.slice(0, 16).map((el) => ({
          stashId: el.stashId,
          tag: el.tag,
          text: (el.text ?? "").slice(0, 120),
          ...(el.section ? { section: el.section } : {}),
        })),
      },
    };
  }
  const { selection, device } = pick;
  return {
    makeId,
    rev,
    page,
    stashId: selection.stashId,
    tag: selection.tag,
    text: (selection.text ?? selection.alt ?? "").slice(0, 500),
    device,
    ...(selection.section ? { section: selection.section } : {}),
    ...(selection.shared ? { shared: selection.shared } : {}),
  };
}

function PickChip({ pick, page, busy, applying, onApply, onClear }: {
  pick: SitePickedTarget;
  page: string;
  busy: boolean;
  applying: boolean;
  onApply: (edits: SiteEdit[]) => Promise<void>;
  onClear: () => void;
}) {
  const [quickEdit, setQuickEdit] = useState(false);
  const pickKey = pick.kind === "element" ? pick.selection.stashId : `${pick.device}:${pick.region.rect.x}:${pick.region.rect.y}:${pick.region.rect.width}:${pick.region.rect.height}`;
  useEffect(() => { setQuickEdit(false); }, [pickKey]);

  const canQuickEdit = pick.kind === "element" && (pick.selection.editable || pick.selection.tag === "a" || pick.selection.tag === "img");
  const title = pick.kind === "region"
    ? `${DEVICE_LABEL[pick.device]} · ${formatAreaSections(pick.region.sections, pick.region.shared)}`
    : `${DEVICE_LABEL[pick.device]} · ${tagLabel(pick.selection.tag)}${
        pick.selection.section
          ? ` in ${sectionLabel(pick.selection.section)}`
          : pick.selection.shared
            ? ` in ${pick.selection.shared === "header" ? "Header" : "Footer"}`
            : ""
      }`;
  const detail = pick.kind === "region"
    ? `${Math.round(pick.region.rect.width)} × ${Math.round(pick.region.rect.height)} area${
        pick.region.elements.length ? ` · ${pick.region.elements.length} ${pick.region.elements.length === 1 ? "element" : "elements"}` : ""
      }`
    : pick.selection.text?.trim()
      ? `“${pick.selection.text.trim()}”`
      : pick.selection.alt?.trim()
        ? `Alt: ${pick.selection.alt.trim()}`
        : "Pointing the agent at this part of the page";

  return (
    <div className="flex flex-col gap-2 rounded-card bg-raised px-3 py-2 inner-rim" data-testid="site-chat-selection">
      <div className="flex items-start gap-2">
        {pick.kind === "region"
          ? <Scan className="mt-0.5 size-4 shrink-0 text-white" aria-hidden />
          : <MousePointerClick className="mt-0.5 size-4 shrink-0 text-white" aria-hidden />}
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium text-white">{title}</p>
          <p className="truncate text-xs text-muted-foreground">{detail}</p>
        </div>
        {canQuickEdit && (
          <Button
            size="sm"
            variant="quiet"
            icon={Pencil}
            onClick={() => setQuickEdit((v) => !v)}
            aria-expanded={quickEdit}
            className="shrink-0"
            data-testid="site-chat-quick-edit"
          >
            {quickEdit ? "Hide" : "Edit"}
          </Button>
        )}
        <IconButton label="Clear selection" icon={X} onClick={onClear} data-testid="site-chat-selection-clear" />
      </div>
      {quickEdit && pick.kind === "element" && (
        <div className="border-t border-border pt-2">
          <Inspector
            key={pick.selection.stashId}
            selection={pick.selection}
            page={page}
            busy={busy}
            applying={applying}
            onApply={(edits) => void onApply(edits)}
            onClear={() => setQuickEdit(false)}
          />
        </div>
      )}
    </div>
  );
}

export function SiteChat({ makeId, state, page, pick, onClearPick, onApplyEdit, siteBusy, applyingEdit, inputRef }: {
  makeId: string;
  state: SiteState;
  page: { path: string; title: string } | null;
  pick: SitePickedTarget | null;
  onClearPick: () => void;
  onApplyEdit: (edits: SiteEdit[]) => Promise<void>;
  siteBusy: boolean;
  applyingEdit: boolean;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const scope = useMemo(() => ({ type: "canvas" as const, canvasId: state.canvasId }), [state.canvasId]);
  const { authorityKey } = useAgentCapabilities();
  const autonomous = useAgentAutonomy(authorityKey);
  const ctl = useChatController(scope, true);
  const pictures = usePictures();
  const reduced = useReducedMotion() ?? false;
  const qc = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const liveDraft = useRef(ctl.draft);
  liveDraft.current = ctl.draft;
  const latestPick = useRef(pick);
  latestPick.current = pick;

  const { session } = ctl;
  const busy = session.busy;
  const blocked = Boolean(sendBlocked(session));

  const buildContext = useCallback((): AgentContext => {
    const siteSelection = pick && state.rev > 0 && page
      ? buildSiteSelectionContext(makeId, state.rev, page.path, pick)
      : undefined;
    return {
      surface: "canvas",
      selectedNodeIds: [state.frameId],
      itemIds: [],
      route: `/makes/site/${makeId}`,
      activeCanvasId: state.canvasId,
      activeMakeId: makeId,
      ...(siteSelection ? { siteSelection } : {}),
    };
  }, [makeId, page, pick, state.canvasId, state.frameId, state.rev]);

  const send = useCallback((text = ctl.draft, continuing = false) => {
    const attach = text === ctl.draft;
    if ((attach && pictures.blocked) || (!text.trim() && !(attach && pictures.ready.length)) || codePointLength(text) > AGENT_MESSAGE_MAX || busy || blocked) return;
    const target = sendTarget(scope);
    if (attach && pictures.ready.length) target.pictures = pictures.ready;
    const sentPick = pick;
    const run = startChat(scope, text, buildContext(), { ...target, autonomous: authorityKey === null ? autonomous : undefined });
    if (!run) {
      setNotice("Could not send right now. Try again.");
      return;
    }
    if (target.pictures?.length) pictures.sent(target.pictures.map((p) => p.id));
    setNotice(null);
    if (!continuing) ctl.setDraft((d) => (d === text ? "" : d));
    ctl.setView("thread");
    void run.then(({ end, withdraw, notice: n, refused }) => {
      if (refused && target.pictures?.length) pictures.refused(target.pictures);
      if (end === "ended") {
        void qc.invalidateQueries({ queryKey: siteKey(makeId) });
        if (sentPick && latestPick.current === sentPick) onClearPick();
        return;
      }
      const back = !liveDraft.current.trim();
      if (back && !pictures.hasDraft()) {
        withdraw();
        ctl.setDraft(text);
        if (target.pictures?.length) pictures.add(target.pictures.map((p) => p.file));
      }
      if (end === "invalid") return setNotice(n ?? "Check your message and try again.");
      setNotice(end === "busy" ? "This canvas is answering in another tab." : "That chat was deleted in another tab. Start a new chat to continue.");
    });
  }, [authorityKey, autonomous, blocked, buildContext, busy, ctl, makeId, onClearPick, pick, pictures, qc, scope]);

  const onNew = useCallback(() => {
    setNotice(null);
    resetSession(scope);
    ctl.setView("thread");
    inputRef.current?.focus();
  }, [ctl, inputRef, scope]);

  const onStop = useCallback(() => { stopChat(scope); }, [scope]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="site-chat">
      <div className="border-b border-border">
        <ThreadHeader
          scope={scope}
          title={state.title || "Site"}
          ctl={ctl}
          onNew={onNew}
          autonomy={authorityKey === null ? { on: autonomous, toggle: toggleAgentAutonomy } : undefined}
        />
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <ThreadBody
          scope={scope}
          ctl={ctl}
          suggestions={SITE_SUGGESTIONS}
          onSend={(text, continuing) => send(text, continuing)}
          reduced={reduced}
        />
      </div>

      <div className="flex shrink-0 flex-col gap-2 border-t border-border p-3">
        {(notice || ctl.notice) && (
          <p role="alert" className="text-xs text-destructive" data-testid="site-chat-notice">{notice || ctl.notice}</p>
        )}
        {pick ? (
          <PickChip
            pick={pick}
            page={page?.path ?? "index"}
            busy={siteBusy}
            applying={applyingEdit}
            onApply={onApplyEdit}
            onClear={() => {
              onClearPick();
              inputRef.current?.focus({ preventScroll: true });
            }}
          />
        ) : (
          <p className="px-1 text-xs text-muted-foreground" data-testid="site-chat-hint">
            Click any part or drag across an area on the preview to refer to it.
          </p>
        )}
        <div className="flex min-w-0 rounded-panel bg-raised inner-rim">
          <Composer
            model={<ModelPicker scope={scope} ctl={ctl} />}
            pictures={pictures}
            value={ctl.draft}
            setValue={ctl.setDraft}
            busy={busy}
            blocked={blocked}
            placeholder={pick ? "What should change here…" : "Ask to change this page…"}
            inputRef={inputRef}
            onSend={() => send()}
            onStop={onStop}
            onEmptyBackspace={() => { if (pick) onClearPick(); }}
            onRecall={() => { if (ctl.lastSent) ctl.setDraft(ctl.lastSent); }}
            reduced={reduced}
          />
        </div>
      </div>
    </div>
  );
}
