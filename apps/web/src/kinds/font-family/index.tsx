"use client";
import { useId, useState } from "react";
import type { FontFamilyItem } from "@stash/schema";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { cn } from "@/lib/cn";
import { Chip, chipToggleCls, DetailShell, KindCard, MediaImage, MetaList, Section, sheetDetail, SheetShell, viewNumber, viewRecord, viewString, viewWriter } from "../shared/ui";
import { FontFaces, fontStack } from "./font-face";

interface TesterState { text: string; size: number; weight: number; style: "normal" | "italic"; axes: Record<string, number>; }
const DEFAULT_SAMPLE = "Sphinx of black quartz, judge my vow";

function defaultTester(item: FontFamilyItem): TesterState {
  const p = item.payload, wght = p.axes.find((a) => a.tag === "wght");
  return { text: p.sampleText ?? DEFAULT_SAMPLE, size: 64, weight: wght?.default ?? (p.weights.includes(400) ? 400 : (p.weights[0] ?? 400)), style: "normal", axes: Object.fromEntries(p.axes.map((a) => [a.tag, a.default])) };
}

function Specimen({ item, state, testId, className }: { item: FontFamilyItem; state: TesterState; testId: string; className?: string }) {
  const parts = Object.entries(state.axes).filter(([tag, v]) => /^[A-Za-z0-9]{4}$/.test(tag) && Number.isFinite(v)).map(([tag, v]) => `"${tag}" ${v}`);
  return (
    <p data-testid={testId} className={cn("break-words text-white", className)} style={{ fontFamily: fontStack(item), fontSize: state.size, lineHeight: 1.1, fontWeight: state.weight, fontStyle: state.style, fontVariationSettings: parts.length ? parts.join(", ") : undefined }}>
      {state.text || item.payload.family}
    </p>
  );
}

function Slider({ id, testId, label, unit = "", min, max, step, value, onChange }: { id: string; testId: string; label: string; unit?: string; min: number; max: number; step: number; value: number; onChange: (v: number) => void }) {
  return (
    <label htmlFor={id} className="block space-y-1 text-xs text-muted-foreground">
      <span className="flex justify-between"><span>{label}</span><span className="font-mono text-gray-300">{value}{unit}</span></span>
      <input id={id} data-testid={testId} type="range" min={min} max={max} step={step} value={value} onChange={(e) => { const v = Number(e.target.value); if (Number.isFinite(v)) onChange(v); }} className="block w-full accent-white" />
    </label>
  );
}

function TesterControls({ item, state, onChange, testIdPrefix = "font" }: { item: FontFamilyItem; state: TesterState; onChange: (patch: Partial<TesterState>) => void; testIdPrefix?: string }) {
  const p = item.payload, id = useId(), italic = p.styles.includes("italic") || p.files.some((f) => f.style === "italic");
  return (
    <div className="space-y-4">
      <label htmlFor={`${id}-text`} className="block space-y-1 text-xs text-muted-foreground">
        <span>Sample text</span>
        <input id={`${id}-text`} data-testid={`${testIdPrefix}-sample-text`} value={state.text} onChange={(e) => onChange({ text: e.target.value })} className="block h-9 w-full rounded-md border border-input bg-gray-950 px-3 text-sm text-white" />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <Slider id={`${id}-size`} testId={`${testIdPrefix}-size`} label="Size" unit="px" min={8} max={200} step={1} value={state.size} onChange={(v) => onChange({ size: v })} />
        {p.axes.map((a) => (
          <Slider key={a.tag} id={`${id}-axis-${a.tag}`} testId={`${testIdPrefix}-axis-${a.tag}`} label={`Axis ${a.tag}`} min={a.min} max={a.max} step={a.max - a.min > 10 ? 1 : 0.1} value={state.axes[a.tag] ?? a.default} onChange={(v) => { const axes = { ...state.axes, [a.tag]: v }; onChange(a.tag === "wght" ? { axes, weight: v } : { axes }); }} />
        ))}
      </div>
      {p.weights.length > 0 && (
        <div role="group" aria-label="Weight" className="flex flex-wrap gap-1.5">
          {p.weights.map((w) => <button key={w} type="button" data-testid={`${testIdPrefix}-weight-${w}`} aria-label={`Weight ${w}`} aria-pressed={state.weight === w} onClick={() => onChange(p.axes.some((a) => a.tag === "wght") ? { weight: w, axes: { ...state.axes, wght: w } } : { weight: w })} className={chipToggleCls(state.weight === w)}>{w}</button>)}
        </div>
      )}
      {italic && (
        <div role="group" aria-label="Style" className="flex gap-1.5">
          {(["normal", "italic"] as const).map((s) => <button key={s} type="button" data-testid={`${testIdPrefix}-style-${s}`} aria-label={`Style ${s}`} aria-pressed={state.style === s} onClick={() => onChange({ style: s })} className={chipToggleCls(state.style === s)}>{s === "normal" ? "Roman" : "Italic"}</button>)}
        </div>
      )}
    </div>
  );
}

export const FontFamilyCard = ({ summary, size, inView }: CardProps) =>
  <KindCard summary={summary} size={size} inView={inView} label="Font family" chip="Font" meta={summary.tags.slice(0, 3).join(" · ") || null} textChildren={<p aria-hidden className="text-7xl text-white">Aa</p>} />;

export function FontFamilyDetail({ item }: DetailProps<"font-family">) {
  const p = item.payload, [state, setState] = useState<TesterState>(() => defaultTester(item));
  return (
    <DetailShell kind="font-family" title={p.family} summary={item.summary} label="Font family">
      <FontFaces item={item} />
      <Section title="Type tester" testId="font-tester">
        <div className="overflow-hidden rounded-grid bg-gray-900 p-6"><Specimen item={item} state={state} testId="font-specimen" /></div>
        {!p.files.length && <p data-testid="font-no-files" className="text-xs text-muted-foreground">No font files on disk for this family. The tester uses a system fallback; see the specimens below.</p>}
        <TesterControls item={item} state={state} onChange={(next) => setState((s) => ({ ...s, ...next }))} testIdPrefix="font" />
      </Section>
      {p.weights.length > 0 && (
        <Section title="Weights" testId="font-weights">
          <ul className="space-y-1">{p.weights.map((w) => <li key={w} className="flex items-baseline gap-4"><span className="w-10 font-mono text-xs text-muted-foreground">{w}</span><Specimen item={item} state={{ ...state, size: 28, weight: w, axes: { ...state.axes, ...(state.axes.wght != null ? { wght: w } : {}) }, text: p.family }} testId={`font-weight-row-${w}`} className="truncate" /></li>)}</ul>
        </Section>
      )}
      <MetaList testId="font-meta" rows={[["Classification", p.classification], ["Designer", p.designer], ["Licence", p.licence], ["Styles", p.styles.join(", ")], ["Variable", p.variable ? "Yes" : "No"], ["Files", p.files.length ? p.files.map((f) => f.label).join(", ") : null]]} />
      {p.pairsWith.length > 0 && <Section title="Pairs with" testId="font-pairs"><div className="flex flex-wrap gap-2">{p.pairsWith.map((pair, i) => <Chip key={`${pair.family}-${i}`} testId={`font-pair-${i}`}>{pair.family}{pair.role && <span className="ml-1.5 text-muted-foreground">{pair.role}</span>}</Chip>)}</div></Section>}
      {p.specimens.length > 0 && <Section title="Specimens" testId="font-specimens"><div className="grid gap-4 md:grid-cols-2">{p.specimens.map((s, i) => <MediaImage key={i} media={s} alt={`${p.family} specimen ${i + 1}`} className="w-full" />)}</div></Section>}
    </DetailShell>
  );
}

export function FontFamilySheet({ item, node, screenWidth, onViewChange }: SheetProps<"font-family">) {
  const detail = sheetDetail(screenWidth), set = viewWriter("font-family", onViewChange), base = defaultTester(item);
  const style = viewString(node, "viewFontStyle", base.style);
  const state: TesterState = { text: viewString(node, "viewSampleText", base.text || DEFAULT_SAMPLE), size: viewNumber(node, "viewFontSize", detail === "full" ? 40 : 24), weight: viewNumber(node, "viewFontWeight", base.weight), style: style === "italic" ? "italic" : "normal", axes: { ...base.axes, ...viewRecord(node, "viewAxes") } };
  const onChange = (next: Partial<TesterState>) => {
    if (next.text !== undefined) set("viewSampleText", next.text);
    if (next.size !== undefined) set("viewFontSize", next.size);
    if (next.weight !== undefined) set("viewFontWeight", next.weight);
    if (next.style !== undefined) set("viewFontStyle", next.style);
    if (next.axes !== undefined) set("viewAxes", next.axes);
  };
  return (
    <SheetShell kind="font-family" title={item.payload.family} detail={detail}>
      <FontFaces item={item} />
      <Specimen item={item} state={detail === "tiny" ? { ...state, text: "Aa", size: Math.min(state.size, 48) } : state} testId="font-sheet-specimen" className="min-h-0 overflow-hidden" />
      {detail === "full" && <TesterControls item={item} state={state} onChange={onChange} testIdPrefix="font-sheet" />}
    </SheetShell>
  );
}
