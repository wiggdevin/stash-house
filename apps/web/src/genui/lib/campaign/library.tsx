"use client";
import { Button, Row, FilterChip, Field } from "@/ui";
import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { AD_TEMPLATES } from "@stash/maker/ad";
import { AlertTriangle, ChevronDown, Crosshair } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { PanelHead, PanelRenderer, PanelStatus, scaleMotion, statusMotion } from "../panel-ui";
import { CampaignContext, type CampaignChoice, type CampaignHost } from "./host";
import { CAMPAIGN_TEMPLATES, campaignBriefProps, campaignLibraryId, type CampaignTemplate } from "./source";

export { statusMotion };
export const chipMotion = (reduced: boolean) => scaleMotion(reduced, 0.86);

const TEMPLATE_LABEL: Record<CampaignTemplate, string> = { auto: "Auto", ...(Object.fromEntries(AD_TEMPLATES.map((t) => [t.id, t.label])) as Record<Exclude<CampaignTemplate, "auto">, string>) };

function BriefField({ name, text, max, required, multiline, disabled, onCommit }: { name: string; text: string; max: number; required?: boolean; multiline?: boolean; disabled: boolean; onCommit(v: string): void }) {
  const [draft, setDraft] = useState(text), focused = useRef(false), opened = useRef(text);
  useEffect(() => { if (!focused.current) setDraft(text); }, [text]);
  const empty = required && !draft.trim();
  const commit = () => { const v = draft.trim(); if (!empty && v !== opened.current && v !== text) { opened.current = v; onCommit(v); } };
  const p = {
    "data-testid": `campaign-${name.toLowerCase()}`, label: name, error: empty ? "Write a headline." : undefined, value: draft, maxLength: max, disabled, "aria-invalid": empty || undefined,
    onFocus: () => { focused.current = true; opened.current = text; },
    onBlur: () => { focused.current = false; if (draft.trim() === opened.current) setDraft(text); else commit(); },
    onChange: (e: { target: { value: string } }) => setDraft(e.target.value),
    onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commit(); } },
  };
  return multiline ? <Field as="textarea" rows={2} {...p} /> : <Field type="text" {...p} />;
}

const Select = ({ testId, name, value, choices, disabled, onChange }: { testId: string; name: string; value: string; choices: CampaignChoice[]; disabled: boolean; onChange(v: string): void }) => (
  <div className="relative">
    <Field as="select" label={name} data-testid={testId} className="appearance-none truncate pr-8" value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>
      {choices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
    </Field>
    <ChevronDown aria-hidden data-testid={`${testId}-chevron`} className="pointer-events-none absolute right-3 bottom-3 size-4" />
  </div>
);

function FormatRow({ host, row, disabled }: { host: CampaignHost; row: CampaignHost["rows"][number]; disabled: boolean }) {
  const reduced = !!useReducedMotion(), id = useId(), off = disabled || row.gone || row.locked;
  return (
    <li data-testid={`campaign-format-${row.index}`} data-gone={row.gone || undefined} className="grid gap-1.5">
      <div className="flex min-w-0 items-center gap-stack">
        <Row data-testid={`campaign-frame-chip-${row.index}`} disabled={row.gone} onClick={() => host.act("campaign.focus", { index: row.index })} aria-label={row.gone ? `${row.label} was deleted` : `Show ${row.label} on the canvas`}>
          <Crosshair aria-hidden className="size-3 shrink-0" /><span id={id} className="truncate">{row.label}</span>
        </Row>
        {(row.gone || row.locked) && <span className="text-xs text-muted-foreground">{row.gone ? "Deleted" : "Locked"}</span>}
      </div>
      <div role="radiogroup" aria-labelledby={id} className="flex flex-wrap gap-1">
        {CAMPAIGN_TEMPLATES.map((t) => {
          const on = row.template === t;
          return (
            <Button key={t} type="button" role="radio" aria-checked={on} data-testid={`campaign-template-${row.index}-${t}`} disabled={off} onClick={() => !on && host.act("campaign.setTemplate", { index: row.index, template: t })} variant={on ? "primary" : "secondary"} size="sm" className="relative">
              <AnimatePresence initial={false}>{on && <motion.span key="on" data-testid="campaign-chip-fill" aria-hidden className="absolute inset-0 rounded-control bg-white" {...chipMotion(reduced)} />}</AnimatePresence>
              <span className="relative">{TEMPLATE_LABEL[t]}</span>
            </Button>
          );
        })}
      </div>
    </li>
  );
}

const Section = ({ title, children }: { title: string; children: ReactNode }) => <section className="grid gap-stack border-t border-gray-800 pt-3" aria-label={title}><h4 className="text-xs leading-4 text-muted-foreground">{title}</h4>{children}</section>;

const CampaignBrief = defineComponent({
  name: "CampaignBrief", description: "A campaign brief pinned beside its ad frames: edit the copy, picks, style and layout per format, then update every ad in place.", props: campaignBriefProps,
  component: function CampaignBriefPanel({ props }) {
    const host = useContext(CampaignContext);
    if (!host) {
      const n = props.frameIds.length;
      return (
        <div data-testid="campaign-preview" className="grid gap-stack">
          <PanelHead kind="Campaign" title={props.name} chip={n === 1 ? "1 ad" : `${n} ads`} chipTestId="campaign-chip" />
          <p className="text-sm text-white">{props.headline}</p>
          {props.subline && <p className="text-xs text-gray-300">{props.subline}</p>}
          {props.cta && <p className="text-xs text-muted-foreground">CTA · {props.cta}</p>}
          <p className="text-xs text-muted-foreground">Pin it beside its ads to edit the brief and update every ad.</p>
        </div>
      );
    }
    const s = host.state, off = !!host.blocked || host.busy;
    return (
      <div data-testid="campaign-panel" className="grid gap-stack">
        <PanelHead kind="Campaign" title={s.name || props.name} chip={host.chip} chipTestId="campaign-chip" chipClassName="max-w-[55%] truncate" />
        <div className="grid gap-stack">
          <BriefField name="Headline" text={s.headline} max={200} required disabled={off} onCommit={(v) => host.act("campaign.setBrief", { headline: v })} />
          <BriefField name="Subline" text={s.subline} max={400} multiline disabled={off} onCommit={(v) => host.act("campaign.setBrief", { subline: v })} />
          <BriefField name="CTA" text={s.cta} max={60} disabled={off} onCommit={(v) => host.act("campaign.setBrief", { cta: v })} />
        </div>
        <Section title="Picks">
          <div className="grid gap-stack">
            <Select testId="campaign-background" name="Background" value={s.backgroundItemId ?? ""} choices={[{ value: "", label: "None" }, ...host.backgrounds]} disabled={off} onChange={(v) => host.act("campaign.setPicks", { backgroundItemId: v || null })} />
            <div className="grid gap-1">
              <span className="text-xs leading-4 text-muted-foreground">Components</span>
              {host.components.length ? (
                <ul className="flex flex-wrap gap-1.5">
                  {host.components.map((c) => {
                    const on = s.componentItemIds.includes(c.value);
                    return <li key={c.value}><FilterChip selected={on} disabled={off} onClick={() => host.act("campaign.setPicks", { componentItemIds: on ? s.componentItemIds.filter((x) => x !== c.value) : [...s.componentItemIds, c.value].slice(0, 6) })} className="max-w-40 truncate">{c.label}</FilterChip></li>;
                  })}
                </ul>
              ) : <p className="text-xs leading-4 text-muted-foreground">Pick components on the canvas to add them.</p>}
            </div>
          </div>
        </Section>
        <Section title="Style">
          <div className="grid grid-cols-2 gap-stack">
            <Select testId="campaign-colours" name="Colours" value={s.colors} choices={host.colours} disabled={off} onChange={(v) => host.act("campaign.setStyle", { colors: v })} />
            <Select testId="campaign-font" name="Font" value={s.fontItemId} choices={host.fonts} disabled={off} onChange={(v) => host.act("campaign.setStyle", { fontItemId: v })} />
          </div>
        </Section>
        <Section title="Layout per format"><ul className="grid gap-stack">{host.rows.map((r) => <FormatRow key={r.index} host={host} row={r} disabled={off} />)}</ul></Section>
        {host.warnings.length > 0 && (
          <ul data-testid="campaign-warnings" role="status" className="grid gap-1 rounded-row border border-gray-800 bg-gray-950 px-3 py-2 text-xs leading-4 text-gray-200">
            {host.warnings.map((w) => <li key={w} className="flex gap-1.5"><AlertTriangle aria-hidden className="mt-px size-3 shrink-0 text-foreground" />{w}</li>)}
          </ul>
        )}
        <div className="grid gap-stack border-t border-gray-800 pt-3">
          <Button type="button" data-testid="campaign-update" busy={host.busy} disabled={!!host.blocked || !host.canUpdate} aria-disabled={host.busy || undefined} aria-busy={host.busy || undefined} onClick={() => !host.busy && host.act("campaign.update", {})}>
            {host.updateLabel}
          </Button>
          <PanelStatus status={host.status} blocked={host.blocked} testId="campaign-status" />
        </div>
      </div>
    );
  },
});

const library = createLibrary({ id: campaignLibraryId, components: [CampaignBrief] });
export default function CampaignRenderer({ program, live = false }: { program: string; live?: boolean }) { return <PanelRenderer library={library} program={program} live={live} />; }
