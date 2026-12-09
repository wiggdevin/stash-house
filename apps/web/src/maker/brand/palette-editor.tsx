"use client";
/**
 * Brand palette editor: swatches about 29x29 r16, eight per row (DESIGN.md "Palette swatches"). Click selects a
 * swatch and copies its hex; the row under the grid edits its colour, name and role and shows its contrast against
 * the kit's ground (AA 4.5:1, AA large 3:1). Two to twelve swatches.
 */
import { BRAND_ROLES, type BrandRole, type BrandSwatch } from "@stash/schema";
import { contrast } from "@stash/maker/color";
import { roleHex, roleName } from "@stash/maker/brand";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/cn";
import { copyText } from "./download";
import { SelectField } from "./ui";

const HEX = /^#[0-9a-f]{6}$/i;
const PALETTE_MIN = 2;
const PALETTE_MAX = 12;

/** Contrast of a swatch against what it sits on: text-like roles against the ground, the ground against the text. */
export function swatchContrast(palette: readonly BrandSwatch[], s: BrandSwatch): { ratio: number; grade: "AA" | "AA large" | "Fill only" } {
  const bg = roleHex(palette, "background", "#ffffff");
  const other = s.role === "background" || s.role === "surface" ? roleHex(palette, "text", "#000000") : bg;
  const ratio = contrast(s.hex, other);
  return { ratio, grade: ratio >= 4.5 ? "AA" : ratio >= 3 ? "AA large" : "Fill only" };
}

const cleanName = (v: string) => v.replace(/[<>{}`;\\\n\r]/g, "").slice(0, 40);

export function PaletteEditor({ palette, onChange }: { palette: readonly BrandSwatch[]; onChange: (next: BrandSwatch[]) => void }) {
  const [selected, setSelected] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);
  const [draftHex, setDraftHex] = useState<string | null>(null);
  const [draftName, setDraftName] = useState<string | null>(null);
  const i = Math.min(selected, palette.length - 1);
  const s = palette[i];
  const set = (patch: Partial<BrandSwatch>) => onChange(palette.map((w, j) => (j === i ? { ...w, ...patch } : w)));
  const pick = async (j: number) => {
    setSelected(j);
    setDraftHex(null);
    setDraftName(null);
    if (await copyText(palette[j]!.hex)) {
      setCopied(palette[j]!.hex);
      setTimeout(() => setCopied((c) => (c === palette[j]!.hex ? null : c)), 1400);
    }
  };
  const aa = s ? swatchContrast(palette, s) : null;
  return (
    <div>
      <div role="listbox" aria-label="Palette swatches" data-testid="brand-palette" className="grid grid-cols-8 gap-1.5">
        {palette.map((w, j) => (
          <button
            key={`${j}-${w.hex}`}
            type="button"
            role="option"
            aria-selected={j === i}
            aria-label={`${w.name}, ${roleName(w.role)}, ${w.hex}. Click to copy`}
            data-testid={`brand-swatch-${j}`}
            onClick={() => void pick(j)}
            style={{ background: w.hex }}
            className={cn(
              "aspect-square w-full max-w-[29px] rounded-[16px] shadow-[inset_0_0_0_1px_rgba(255,255,255,.08)] transition-[transform,box-shadow] duration-200 ease-[cubic-bezier(.25,.25,0,1)] hover:scale-110 hover:shadow-lg focus-visible:outline-none",
              j === i && "ring-2 ring-[#fdfdfd] ring-offset-2 ring-offset-[#151515]",
            )}
          />
        ))}
        {palette.length < PALETTE_MAX ? (
          <button
            type="button"
            aria-label="Add a swatch"
            data-testid="brand-swatch-add"
            onClick={() => {
              onChange([...palette, { name: "Accent", hex: s?.hex ?? "#888888", role: "accent" }]);
              setSelected(palette.length);
            }}
            className="grid aspect-square w-full max-w-[29px] place-items-center rounded-[16px] border border-dashed border-[#2f2f2f] text-[#a3a3a3] transition-colors duration-100 hover:text-[#fdfdfd]"
          >
            <Plus aria-hidden className="size-3.5" />
          </button>
        ) : null}
      </div>
      <p role="status" aria-live="polite" data-testid="brand-swatch-copied" className="mt-1 h-4 text-[12px] leading-4 text-[#a3a3a3]">
        {copied ? `Copied ${copied}` : ""}
      </p>
      {s && aa ? (
        <div data-testid="brand-swatch-editor" className="mt-1 rounded-[16px] bg-white/[.04] p-2.5">
          <div className="flex items-center gap-2">
            <input
              type="color"
              aria-label={`Colour of ${s.name}`}
              data-testid="brand-swatch-color"
              value={s.hex}
              onChange={(e) => set({ hex: e.target.value.toLowerCase() })}
              className="size-[34px] shrink-0 cursor-pointer rounded-[10px] border border-[#2f2f2f] bg-transparent p-0.5"
            />
            <input
              aria-label={`Hex of ${s.name}`}
              data-testid="brand-swatch-hex"
              value={draftHex ?? s.hex}
              maxLength={7}
              spellCheck={false}
              onChange={(e) => {
                const v = e.target.value.trim();
                setDraftHex(v);
                const hex = v.startsWith("#") ? v : `#${v}`;
                if (HEX.test(hex)) set({ hex: hex.toLowerCase() });
              }}
              onBlur={() => setDraftHex(null)}
              className={cn(
                "h-[34px] w-[92px] rounded-[10px] border bg-[#0e0e0e] px-2 font-mono text-[14px] text-[#fdfdfd] focus:outline-none",
                draftHex !== null && !HEX.test(draftHex.startsWith("#") ? draftHex : `#${draftHex}`) ? "border-[#f87171]" : "border-[#2f2f2f] focus:border-[#737373]",
              )}
            />
            <input
              aria-label="Swatch name"
              data-testid="brand-swatch-name"
              value={draftName ?? s.name}
              maxLength={40}
              onChange={(e) => {
                // The box may be empty while typing; only a non-empty name is saved, and a blur restores the saved one.
                const v = cleanName(e.target.value);
                setDraftName(v);
                if (v.trim()) set({ name: v });
              }}
              onBlur={() => setDraftName(null)}
              className="h-[34px] min-w-0 flex-1 rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2 text-[14px] text-[#fdfdfd] focus:border-[#737373] focus:outline-none"
            />
            <button
              type="button"
              aria-label={`Remove ${s.name}`}
              data-testid="brand-swatch-remove"
              disabled={palette.length <= PALETTE_MIN}
              onClick={() => {
                onChange(palette.filter((_, j) => j !== i));
                setSelected(Math.max(0, i - 1));
              }}
              className="grid size-[34px] shrink-0 place-items-center rounded-full text-[#a3a3a3] transition-colors duration-100 hover:bg-white/[.06] hover:text-[#fdfdfd] disabled:opacity-30"
            >
              <Trash2 aria-hidden className="size-4" />
            </button>
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <SelectField
                testId="brand-swatch-role"
                label="Role"
                value={s.role}
                options={BRAND_ROLES.map((r) => ({ value: r, label: roleName(r as BrandRole) }))}
                onChange={(v) => set({ role: v as BrandRole })}
              />
            </div>
            <span
              data-testid="brand-swatch-aa"
              data-grade={aa.grade}
              title={s.role === "background" || s.role === "surface" ? "Contrast with the text colour" : "Contrast on the background"}
              className={cn(
                "shrink-0 rounded-full px-2 py-0.5 text-[12px] leading-4 font-medium tabular-nums",
                aa.grade === "AA" ? "bg-[#fdfdfd] text-[#0e0e0e]" : aa.grade === "AA large" ? "border border-[#2f2f2f] text-[#d4d4d4]" : "border border-[#7f1d1d] text-[#fca5a5]",
              )}
            >
              {aa.ratio.toFixed(1)}:1 {aa.grade}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
