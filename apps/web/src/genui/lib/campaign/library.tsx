"use client";
import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { AD_TEMPLATES } from "@stash/maker/ad";
import { AlertTriangle, ChevronDown, Crosshair, Loader2 } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { PANEL_BUTTON, PanelHead, PanelRenderer, PanelStatus, scaleMotion, statusMotion } from "../panel-ui";
import { CampaignContext, type CampaignChoice, type CampaignHost } from "./host";
import { CAMPAIGN_TEMPLATES, campaignBriefProps, campaignLibraryId, type CampaignTemplate } from "./source";

export { statusMotion };
export const chipMotion = (reduced: boolean) => scaleMotion(reduced, 0.86);

const FIELD = "w-full min-w-0 rounded-lg border border-gray-800 bg-gray-950 px-3 py-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 max-sm:min-h-11 disabled:opacity-50";
const LABEL = "flex min-w-0 flex-col gap-1 text-[11px] leading-4 text-gray-400";
const TEMPLATE_LABEL: Record<CampaignTemplate, string> = { auto: "Auto", ...(Object.fromEntries(AD_TEMPLATES.map((t) => [t.id, t.label])) as Record<Exclude<CampaignTemplate, "auto">, string>) };

function BriefField({ name, text, max, required, multiline, disabled, onCommit }: { name: string; text: string; max: number; required?: boolean; multiline?: boolean; disabled: boolean; onCommit(v: string): void }) {
  const [draft, setDraft] = useState(text), focused = useRef(false), opened = useRef(text);
  useEffect(() => { if (!focused.current) setDraft(text); }, [text]);
  const empty = required && !draft.trim();
  const commit = () => { const v = draft.trim(); if (!empty && v !== opened.current && v !== text) { opened.current = v; onCommit(v); } };
  const p = {
    "data-testid": `campaign-${name.toLowerCase()}`, className: FIELD + (multiline ? " resize-none" : ""), value: draft, maxLength: max, disabled, "aria-invalid": empty || undefined,
    onFocus: () => { focused.current = true; opened.current = text; },
    onBlur: () => { focused.current = false; if (draft.trim() === opened.current) setDraft(text); else commit(); },
    onChange: (e: { target: { value: string } }) => setDraft(e.target.value),
    onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commit(); } },
  };
  return <label className={LABEL}>{name}{multiline ? <textarea rows={2} {...p} /> : <input type="text" {...p} />}{empty && <span className="text-[#fca5a5]">Write a headline.</span>}</label>;
}

const Select = ({ testId, name, value, choices, disabled, onChange }: { testId: string; name: string; value: string; choices: CampaignChoice[]; disabled: boolean; onChange(v: string): void }) => (
  <label className={LABEL}>
    {name}
    <span className="relative block">
      <select data-testid={testId} className={FIELD + " appearance-none truncate py-1.5 pr-8"} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>{choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</select>
      <ChevronDown aria-hidden data-testid={`${testId}-chevron`} className="pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-gray-400" />
    </span>
  </label>
);

function FormatRow({ host, row, disabled }: { host: CampaignHost; row: CampaignHost["rows"][number]; disabled: boolean }) {
  const reduced = !!useReducedMotion(), id = useId(), off = disabled || row.gone || row.locked;
  return (
    <li data-testid={`campaign-format-${row.index}`} data-gone={row.gone || undefined} className="grid gap-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <button type="button" data-testid={`campaign-frame-chip-${row.index}`} disabled={row.gone} onClick={() => host.act("campaign.focus", { index: row.index })} aria-label={row.gone ? `${row.label} was deleted` : `Show ${row.label} on the canvas`} className="inline-flex min-h-8 min-w-0 items-center gap-1.5 rounded-full border border-gray-800 px-2.5 text-[11px] leading-4 text-gray-200 hover:bg-white/[.04] disabled:cursor-default disabled:text-gray-500 disabled:line-through max-sm:min-h-11">
          <Crosshair aria-hidden className="size-3 shrink-0" /><span id={id} className="truncate">{row.label}</span>
        </button>
        {(row.gone || row.locked) && <span className="text-[11px] text-gray-500">{row.gone ? "Deleted" : "Locked"}</span>}
      </div>
      <div role="radiogroup" aria-labelledby={id} className="flex flex-wrap gap-1">
        {CAMPAIGN_TEMPLATES.map((t) => {
          const on = row.template === t;
          return (
            <button key={t} type="button" role="radio" aria-checked={on} data-testid={`campaign-template-${row.index}-${t}`} disabled={off} onClick={() => !on && host.act("campaign.setTemplate", { index: row.index, template: t })} className={"relative min-h-8 rounded-full px-2.5 text-[11px] leading-4 ring-1 ring-gray-800 transition-colors duration-100 max-sm:min-h-11 max-sm:min-w-11 disabled:cursor-not-allowed disabled:opacity-50 " + (on ? "text-[#0e0e0e]" : "text-gray-300 hover:bg-white/[.04]")}>
              <AnimatePresence initial={false}>{on && <motion.span key="on" data-testid="campaign-chip-fill" aria-hidden className="absolute inset-0 rounded-full bg-[#fdfdfd]" {...chipMotion(reduced)} />}</AnimatePresence>
              <span className="relative">{TEMPLATE_LABEL[t]}</span>
            </button>
          );
        })}
      </div>
    </li>
  );
}

const Section = ({ title, children }: { title: string; children: ReactNode }) => <section className="grid gap-2 border-t border-gray-800 pt-3" aria-label={title}><h4 className="text-[11px] leading-4 text-gray-400">{title}</h4>{children}</section>;

const CampaignBrief = defineComponent({
  name: "CampaignBrief", description: "A campaign brief pinned beside its ad frames: edit the copy, picks, style and layout per format, then update every ad in place.", props: campaignBriefProps,
  component: function CampaignBriefPanel({ props }) {
    const host = useContext(CampaignContext);
    if (!host) {
      const n = props.frameIds.length;
      return (
        <div data-testid="campaign-preview" className="grid gap-2">
          <PanelHead kind="Campaign" title={props.name} chip={n === 1 ? "1 ad" : `${n} ads`} chipTestId="campaign-chip" />
          <p className="text-sm text-white">{props.headline}</p>
          {props.subline && <p className="text-xs text-gray-300">{props.subline}</p>}
          {props.cta && <p className="text-xs text-gray-400">CTA · {props.cta}</p>}
          <p className="text-xs text-muted-foreground">Pin it beside its ads to edit the brief and update every ad.</p>
        </div>
      );
    }
    const s = host.state, off = !!host.blocked || host.busy;
    return (
      <div data-testid="campaign-panel" className="grid gap-3">
        <PanelHead kind="Campaign" title={s.name || props.name} chip={host.chip} chipTestId="campaign-chip" chipClassName="max-w-[55%] truncate" />
        <div className="grid gap-2">
          <BriefField name="Headline" text={s.headline} max={200} required disabled={off} onCommit={(v) => host.act("campaign.setBrief", { headline: v })} />
          <BriefField name="Subline" text={s.subline} max={400} multiline disabled={off} onCommit={(v) => host.act("campaign.setBrief", { subline: v })} />
          <BriefField name="CTA" text={s.cta} max={60} disabled={off} onCommit={(v) => host.act("campaign.setBrief", { cta: v })} />
        </div>
        <Section title="Picks">
          <div className="grid gap-2">
            <Select testId="campaign-background" name="Background" value={s.backgroundItemId ?? ""} choices={[{ value: "", label: "None" }, ...host.backgrounds]} disabled={off} onChange={(v) => host.act("campaign.setPicks", { backgroundItemId: v || null })} />
            <div className="grid gap-1">
              <span className="text-[11px] leading-4 text-gray-400">Components</span>
              {host.components.length ? (
                <ul className="flex flex-wrap gap-1.5">
                  {host.components.map((c) => {
                    const on = s.componentItemIds.includes(c.value);
                    return <li key={c.value}><button type="button" aria-pressed={on} disabled={off} onClick={() => host.act("campaign.setPicks", { componentItemIds: on ? s.componentItemIds.filter((x) => x !== c.value) : [...s.componentItemIds, c.value].slice(0, 6) })} className={"min-h-8 max-w-40 truncate rounded-full px-3 text-[11px] ring-1 transition-colors duration-100 max-sm:min-h-11 disabled:opacity-50 " + (on ? "bg-gray-800 text-white ring-gray-600" : "text-gray-300 ring-gray-800 hover:bg-white/[.04]")}>{c.label}</button></li>;
                  })}
                </ul>
              ) : <p className="text-[11px] leading-4 text-gray-500">Pick components on the canvas to add them.</p>}
            </div>
          </div>
        </Section>
        <Section title="Style">
          <div className="grid grid-cols-2 gap-2">
            <Select testId="campaign-colours" name="Colours" value={s.colors} choices={host.colours} disabled={off} onChange={(v) => host.act("campaign.setStyle", { colors: v })} />
            <Select testId="campaign-font" name="Font" value={s.fontItemId} choices={host.fonts} disabled={off} onChange={(v) => host.act("campaign.setStyle", { fontItemId: v })} />
          </div>
        </Section>
        <Section title="Layout per format"><ul className="grid gap-3">{host.rows.map((r) => <FormatRow key={r.index} host={host} row={r} disabled={off} />)}</ul></Section>
        {host.warnings.length > 0 && (
          <ul data-testid="campaign-warnings" role="status" className="grid gap-1 rounded-lg border border-gray-800 bg-gray-950 px-3 py-2 text-[11px] leading-4 text-gray-200">
            {host.warnings.map((w) => <li key={w} className="flex gap-1.5"><AlertTriangle aria-hidden className="mt-px size-3 shrink-0 text-[#fcd34d]" />{w}</li>)}
          </ul>
        )}
        <div className="grid gap-2 border-t border-gray-800 pt-3">
          <button type="button" data-testid="campaign-update" className={PANEL_BUTTON + " inline-flex items-center justify-center gap-2 aria-disabled:cursor-wait aria-disabled:opacity-70"} disabled={!!host.blocked || !host.canUpdate} aria-disabled={host.busy || undefined} aria-busy={host.busy || undefined} onClick={() => !host.busy && host.act("campaign.update", {})}>
            {host.busy && <Loader2 aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" />}{host.updateLabel}
          </button>
          <PanelStatus status={host.status} blocked={host.blocked} testId="campaign-status" />
        </div>
      </div>
    );
  },
});

const library = createLibrary({ id: campaignLibraryId, components: [CampaignBrief] });
export default function CampaignRenderer({ program, live = false }: { program: string; live?: boolean }) { return <PanelRenderer library={library} program={program} live={live} />; }
