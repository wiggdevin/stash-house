"use client";
/**
 * The campaign surface's closed OpenUI library (slice 2C): one root component, `CampaignBrief`, the live panel that
 * holds a campaign brief and updates the ad frames it was pinned to. Its parts are the spec's components: brief fields,
 * PickSlot, StylePicker, TemplateChips per format with a FrameChip, the hand-edit warnings and UpdateAds. Same look as
 * the chat library's panels and the 2B sheet: an 11px "what made this" label, gray-950 fields, an off-white pill as the
 * one primary action, 44px targets at ≤640px. Every write goes through the host as one intent.
 */
import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang";
import { usePanelErrors } from "@/genui/PanelBoundary";
import { AD_TEMPLATES } from "@stash/maker/ad";
import { AlertTriangle, ChevronDown, Crosshair, Loader2 } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { REDUCED, RISE } from "@/agent-ui/dock/motion";
import { PANEL_BUTTON, PANEL_LABEL } from "../panel-ui";
import { CampaignContext, type CampaignChoice, type CampaignHost } from "./host";
import { CAMPAIGN_TEMPLATES, campaignBriefProps, campaignLibraryId, type CampaignTemplate } from "./source";

const button = PANEL_BUTTON;
const field = "w-full min-w-0 rounded-lg border border-gray-800 bg-gray-950 px-3 py-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 max-sm:min-h-11 disabled:opacity-50";
const label = "flex min-w-0 flex-col gap-1 text-[11px] leading-4 text-gray-400";
const group = "text-[11px] leading-4 text-gray-400";

const TEMPLATE_LABEL: Record<CampaignTemplate, string> = { auto: "Auto", ...(Object.fromEntries(AD_TEMPLATES.map((t) => [t.id, t.label])) as Record<Exclude<CampaignTemplate, "auto">, string>) };

/** The selected chip's fill: rises in on the RISE spring; opacity only under reduced motion. */
export function chipMotion(reduced: boolean) {
  return reduced
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0, transition: REDUCED }, transition: REDUCED }
    : { initial: { opacity: 0, scale: 0.86 }, animate: { opacity: 1, scale: 1 }, exit: { opacity: 0, transition: { duration: 0.1, ease: "linear" as const } }, transition: { scale: RISE, opacity: { duration: 0.1, ease: "linear" as const } } };
}

/** The update result line: rises 4px on the RISE spring; opacity only under reduced motion. */
export function statusMotion(reduced: boolean) {
  return reduced
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: REDUCED }
    : { initial: { opacity: 0, y: 4 }, animate: { opacity: 1, y: 0 }, transition: { y: RISE, opacity: { duration: 0.12, ease: "linear" as const } } };
}

/** A brief text field: edits stay local and are written once, on blur or Enter (one state write, one undo step). */
function BriefField({ name, text, max, required, multiline, disabled, onCommit }: { name: string; text: string; max: number; required?: boolean; multiline?: boolean; disabled: boolean; onCommit(v: string): void }) {
  const [draft, setDraft] = useState(text);
  const focused = useRef(false);
  /** The text when the field took focus (or was last committed): only a change from it is written (audit 2026-12-15). */
  const opened = useRef(text);
  useEffect(() => {
    if (!focused.current) setDraft(text);
  }, [text]);
  const empty = required && !draft.trim();
  const commit = () => {
    const v = draft.trim();
    if (empty || v === opened.current || v === text) return;
    opened.current = v;
    onCommit(v);
  };
  const props = {
    "data-testid": `campaign-${name.toLowerCase()}`,
    className: field + (multiline ? " resize-none" : ""),
    value: draft,
    maxLength: max,
    disabled,
    "aria-invalid": empty || undefined,
    onFocus: () => {
      focused.current = true;
      opened.current = text;
    },
    onBlur: () => {
      focused.current = false;
      // Not typed in: show the current text (a peer may have changed it meanwhile) instead of writing the old one back.
      if (draft.trim() === opened.current) setDraft(text);
      else commit();
    },
    onChange: (e: { target: { value: string } }) => setDraft(e.target.value),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        commit();
      }
    },
  };
  return (
    <label className={label}>
      {name}
      {multiline ? <textarea rows={2} {...props} /> : <input type="text" {...props} />}
      {empty ? <span className="text-[#fca5a5]">Write a headline.</span> : null}
    </label>
  );
}

function Select({ testId, name, value, choices, disabled, onChange }: { testId: string; name: string; value: string; choices: CampaignChoice[]; disabled: boolean; onChange(v: string): void }) {
  return (
    <label className={label}>
      {name}
      <span className="relative block">
        <select data-testid={testId} className={field + " appearance-none truncate py-1.5 pr-8"} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
          {choices.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
        <ChevronDown aria-hidden data-testid={`${testId}-chevron`} className="pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-gray-400" />
      </span>
    </label>
  );
}

/** PickSlot: the Background (one of the canvas picks or none) and the Components (toggles over the picks). */
function PickSlot({ host, disabled }: { host: CampaignHost; disabled: boolean }) {
  const s = host.state;
  return (
    <div className="grid gap-2">
      <Select
        testId="campaign-background"
        name="Background"
        value={s.backgroundItemId ?? ""}
        choices={[{ value: "", label: "None" }, ...host.backgrounds]}
        disabled={disabled}
        onChange={(v) => host.act("campaign.setPicks", { backgroundItemId: v || null })}
      />
      <div className="grid gap-1">
        <span className={group}>Components</span>
        {host.components.length ? (
          <ul className="flex flex-wrap gap-1.5">
            {host.components.map((c) => {
              const on = s.componentItemIds.includes(c.value);
              return (
                <li key={c.value}>
                  <button
                    type="button"
                    aria-pressed={on}
                    disabled={disabled}
                    onClick={() => host.act("campaign.setPicks", { componentItemIds: on ? s.componentItemIds.filter((x) => x !== c.value) : [...s.componentItemIds, c.value].slice(0, 6) })}
                    className={"min-h-8 max-w-40 truncate rounded-full px-3 text-[11px] ring-1 transition-colors duration-100 max-sm:min-h-11 disabled:opacity-50 " + (on ? "bg-gray-800 text-white ring-gray-600" : "text-gray-300 ring-gray-800 hover:bg-white/[.04]")}
                  >
                    {c.label}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-[11px] leading-4 text-gray-500">Pick components on the canvas to add them.</p>
        )}
      </div>
    </div>
  );
}

/** One row of TemplateChips: a radio group over auto and the four layouts, with the FrameChip that shows the frame. */
function FormatRow({ host, row, disabled }: { host: CampaignHost; row: CampaignHost["rows"][number]; disabled: boolean }) {
  const reduced = !!useReducedMotion();
  const id = useId();
  const off = disabled || row.gone || row.locked;
  return (
    <li data-testid={`campaign-format-${row.index}`} data-gone={row.gone || undefined} className="grid gap-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          data-testid={`campaign-frame-chip-${row.index}`}
          disabled={row.gone}
          onClick={() => host.act("campaign.focus", { index: row.index })}
          aria-label={row.gone ? `${row.label} was deleted` : `Show ${row.label} on the canvas`}
          className="inline-flex min-h-8 min-w-0 items-center gap-1.5 rounded-full border border-gray-800 px-2.5 text-[11px] leading-4 text-gray-200 hover:bg-white/[.04] disabled:cursor-default disabled:text-gray-500 disabled:line-through max-sm:min-h-11"
        >
          <Crosshair aria-hidden className="size-3 shrink-0" />
          <span id={id} className="truncate">
            {row.label}
          </span>
        </button>
        {row.gone ? <span className="text-[11px] text-gray-500">Deleted</span> : row.locked ? <span className="text-[11px] text-gray-500">Locked</span> : null}
      </div>
      <div role="radiogroup" aria-labelledby={id} className="flex flex-wrap gap-1">
        {CAMPAIGN_TEMPLATES.map((t) => {
          const on = row.template === t;
          return (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={on}
              data-testid={`campaign-template-${row.index}-${t}`}
              disabled={off}
              onClick={() => !on && host.act("campaign.setTemplate", { index: row.index, template: t })}
              className={"relative min-h-8 rounded-full px-2.5 text-[11px] leading-4 ring-1 ring-gray-800 transition-colors duration-100 max-sm:min-h-11 max-sm:min-w-11 disabled:cursor-not-allowed disabled:opacity-50 " + (on ? "text-[#0e0e0e]" : "text-gray-300 hover:bg-white/[.04]")}
            >
              <AnimatePresence initial={false}>
                {on ? <motion.span key="on" data-testid="campaign-chip-fill" aria-hidden className="absolute inset-0 rounded-full bg-[#fdfdfd]" {...chipMotion(reduced)} /> : null}
              </AnimatePresence>
              <span className="relative">{TEMPLATE_LABEL[t]}</span>
            </button>
          );
        })}
      </div>
    </li>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-2 border-t border-gray-800 pt-3" aria-label={title}>
      <h4 className={group}>{title}</h4>
      {children}
    </section>
  );
}

/**
 * The brief as a chat turn shows it (slice 2x): its copy and how many ads it names, read only. Editing and Update live
 * on the pinned panel, which knows the frames; the chat never shows their ids.
 */
function CampaignPreview({ props }: { props: { name: string; frameIds: string[]; headline: string; subline: string; cta: string } }) {
  const n = props.frameIds.length;
  return (
    <div data-testid="campaign-preview" className="grid gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <h3 data-testid="genui-made-by" className={PANEL_LABEL + " min-w-0 flex-1 truncate"}>
          Campaign · <span className="text-gray-200">{props.name}</span>
        </h3>
        <span data-testid="campaign-chip" className="shrink-0 rounded-full border border-gray-800 px-2 py-0.5 text-[11px] leading-4 text-gray-300">
          {n === 1 ? "1 ad" : `${n} ads`}
        </span>
      </div>
      <p className="text-sm text-white">{props.headline}</p>
      {props.subline ? <p className="text-xs text-gray-300">{props.subline}</p> : null}
      {props.cta ? <p className="text-xs text-gray-400">CTA · {props.cta}</p> : null}
      <p className="text-xs text-muted-foreground">Pin it beside its ads to edit the brief and update every ad.</p>
    </div>
  );
}

const CampaignBrief = defineComponent({
  name: "CampaignBrief",
  description: "A campaign brief pinned beside its ad frames: edit the copy, picks, style and layout per format, then update every ad in place.",
  props: campaignBriefProps,
  component: function CampaignBriefPanel({ props }) {
    const host = useContext(CampaignContext);
    const reduced = !!useReducedMotion();
    if (!host) return <CampaignPreview props={props} />;
    const s = host.state;
    const off = !!host.blocked || host.busy;
    return (
      <div data-testid="campaign-panel" className="grid gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <h3 data-testid="genui-made-by" className="min-w-0 flex-1 truncate text-[11px] leading-4 font-normal text-gray-400">
            Campaign · <span className="text-gray-200">{s.name || props.name}</span>
          </h3>
          <span data-testid="campaign-chip" className="max-w-[55%] shrink-0 truncate rounded-full border border-gray-800 px-2 py-0.5 text-[11px] leading-4 text-gray-300">
            {host.chip}
          </span>
        </div>
        <div className="grid gap-2">
          <BriefField name="Headline" text={s.headline} max={200} required disabled={off} onCommit={(v) => host.act("campaign.setBrief", { headline: v })} />
          <BriefField name="Subline" text={s.subline} max={400} multiline disabled={off} onCommit={(v) => host.act("campaign.setBrief", { subline: v })} />
          <BriefField name="CTA" text={s.cta} max={60} disabled={off} onCommit={(v) => host.act("campaign.setBrief", { cta: v })} />
        </div>
        <Section title="Picks">
          <PickSlot host={host} disabled={off} />
        </Section>
        <Section title="Style">
          <div className="grid grid-cols-2 gap-2">
            <Select testId="campaign-colours" name="Colours" value={s.colors} choices={host.colours} disabled={off} onChange={(v) => host.act("campaign.setStyle", { colors: v })} />
            <Select testId="campaign-font" name="Font" value={s.fontItemId} choices={host.fonts} disabled={off} onChange={(v) => host.act("campaign.setStyle", { fontItemId: v })} />
          </div>
        </Section>
        <Section title="Layout per format">
          <ul className="grid gap-3">
            {host.rows.map((r) => (
              <FormatRow key={r.index} host={host} row={r} disabled={off} />
            ))}
          </ul>
        </Section>
        {host.warnings.length ? (
          <ul data-testid="campaign-warnings" role="status" className="grid gap-1 rounded-lg border border-gray-800 bg-gray-950 px-3 py-2 text-[11px] leading-4 text-gray-200">
            {host.warnings.map((w) => (
              <li key={w} className="flex gap-1.5">
                <AlertTriangle aria-hidden className="mt-px size-3 shrink-0 text-[#fcd34d]" />
                {w}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="grid gap-2 border-t border-gray-800 pt-3">
          <button
            type="button"
            data-testid="campaign-update"
            className={button + " inline-flex items-center justify-center gap-2 aria-disabled:cursor-wait aria-disabled:opacity-70"}
            // Not `disabled` while busy: a disabled button drops focus to the page, and Cmd+Z would miss the canvas.
            disabled={!!host.blocked || !host.canUpdate}
            aria-disabled={host.busy || undefined}
            aria-busy={host.busy || undefined}
            onClick={() => !host.busy && host.act("campaign.update", {})}
          >
            {host.busy ? <Loader2 aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" /> : null}
            {host.updateLabel}
          </button>
          <div className="min-h-4" aria-live="polite">
            {host.blocked ? (
              <p data-testid="campaign-status" className="text-xs text-muted-foreground">
                {host.blocked}
              </p>
            ) : host.status ? (
              <motion.p
                key={host.status.seq}
                data-testid="campaign-status"
                data-tone={host.status.tone}
                role={host.status.tone === "error" ? "alert" : "status"}
                className={"text-xs " + (host.status.tone === "error" ? "text-[#fca5a5]" : "text-muted-foreground")}
                {...statusMotion(reduced)}
              >
                {host.status.text}
              </motion.p>
            ) : null}
          </div>
        </div>
      </div>
    );
  },
});

const library = createLibrary({ id: campaignLibraryId, components: [CampaignBrief] });

/** `program` must come from `campaignProgram`. A pinned brief never streams. */
export default function CampaignRenderer({ program, live = false }: { program: string; live?: boolean }) {
  const onError = usePanelErrors();
  return <Renderer library={library} response={program} isStreaming={live} publishObservability={false} onError={onError} />;
}
