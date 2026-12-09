"use client";
import { useState } from "react";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { CardShell, Chip, DetailShell, MediaImage, MetaList, PosterTile, Section, SheetShell, TextTile } from "../shared/ui";
import { sheetDetail, viewNumber, viewRecord, viewString, viewWriter } from "../shared/view";
import { FontFaces } from "./font-face";
import { DEFAULT_SAMPLE, defaultTester, Specimen, TesterControls, type TesterState } from "./tester";

/** Card: the specimen image (summary only; the font file loads on the detail and sheet). */
export function FontFamilyCard({ summary, size, inView }: CardProps) {
  if (!summary.cover) {
    return (
      <CardShell summary={summary}>
        <TextTile summary={summary} size={size} label="Font family" meta={summary.tags.slice(0, 3).join(" · ") || null}>
          <p aria-hidden className="text-7xl text-white">Aa</p>
        </TextTile>
      </CardShell>
    );
  }
  return (
    <CardShell summary={summary}>
      <PosterTile summary={summary} inView={inView} chip="Font" playable="none" />
    </CardShell>
  );
}

export function FontFamilyDetail({ item }: DetailProps<"font-family">) {
  const p = item.payload;
  const [state, setState] = useState<TesterState>(() => defaultTester(item));
  const patch = (next: Partial<TesterState>) => setState((s) => ({ ...s, ...next }));
  return (
    <DetailShell kind="font-family" title={p.family} summary={item.summary} label="Font family">
      <FontFaces item={item} />
      <Section title="Type tester" testId="font-tester">
        <div className="overflow-hidden rounded-grid bg-gray-900 p-6">
          <Specimen item={item} state={state} testId="font-specimen" />
        </div>
        {p.files.length === 0 ? (
          <p data-testid="font-no-files" className="text-xs text-muted-foreground">
            No font files on disk for this family. The tester uses a system fallback; see the specimens below.
          </p>
        ) : null}
        <TesterControls item={item} state={state} onChange={patch} testIdPrefix="font" />
      </Section>
      {p.weights.length > 0 ? (
        <Section title="Weights" testId="font-weights">
          <ul className="space-y-1">
            {p.weights.map((w) => (
              <li key={w} className="flex items-baseline gap-4">
                <span className="w-10 font-mono text-xs text-muted-foreground">{w}</span>
                <Specimen item={item} state={{ ...state, size: 28, weight: w, axes: { ...state.axes, ...(state.axes.wght != null ? { wght: w } : {}) }, text: p.family }} testId={`font-weight-row-${w}`} className="truncate" />
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      <MetaList
        testId="font-meta"
        rows={[
          ["Classification", p.classification],
          ["Designer", p.designer],
          ["Licence", p.licence],
          ["Styles", p.styles.join(", ")],
          ["Variable", p.variable ? "Yes" : "No"],
          ["Files", p.files.length ? p.files.map((f) => f.label).join(", ") : null],
        ]}
      />
      {p.pairsWith.length > 0 ? (
        <Section title="Pairs with" testId="font-pairs">
          <div className="flex flex-wrap gap-2">
            {p.pairsWith.map((pair, i) => (
              <Chip key={`${pair.family}-${i}`} testId={`font-pair-${i}`}>
                {pair.family}
                {pair.role ? <span className="ml-1.5 text-muted-foreground">{pair.role}</span> : null}
              </Chip>
            ))}
          </div>
        </Section>
      ) : null}
      {p.specimens.length > 0 ? (
        <Section title="Specimens" testId="font-specimens">
          <div className="grid gap-4 md:grid-cols-2">
            {p.specimens.map((s, i) => (
              <MediaImage key={i} media={s} alt={`${p.family} specimen ${i + 1}`} className="w-full" />
            ))}
          </div>
        </Section>
      ) : null}
    </DetailShell>
  );
}

/** Sheet: live tester. View keys: viewSampleText, viewFontSize, viewFontWeight, viewFontStyle, viewAxes (whole map). */
export function FontFamilySheet({ item, node, screenWidth, onViewChange }: SheetProps<"font-family">) {
  const detail = sheetDetail(screenWidth);
  const set = viewWriter("font-family", onViewChange);
  const base = defaultTester(item);
  const style = viewString(node, "viewFontStyle", base.style);
  const state: TesterState = {
    text: viewString(node, "viewSampleText", base.text || DEFAULT_SAMPLE),
    size: viewNumber(node, "viewFontSize", detail === "full" ? 40 : 24),
    weight: viewNumber(node, "viewFontWeight", base.weight),
    style: style === "italic" ? "italic" : "normal",
    axes: { ...base.axes, ...viewRecord(node, "viewAxes") },
  };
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
      <Specimen
        item={item}
        state={detail === "tiny" ? { ...state, text: "Aa", size: Math.min(state.size, 48) } : state}
        testId="font-sheet-specimen"
        className="min-h-0 overflow-hidden"
      />
      {detail === "full" ? <TesterControls item={item} state={state} onChange={onChange} testIdPrefix="font-sheet" /> : null}
    </SheetShell>
  );
}
