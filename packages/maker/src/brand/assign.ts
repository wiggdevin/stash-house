/** Brand palette roles from candidate colours (kitRoles), plus the leftover colours as secondary and accents. */
import type { BrandRole, BrandSwatch } from "@stash/schema";
import { contrast, parseHex, toHex } from "../color";
import { kitRoles, saturation, type RoleSwatch } from "./roles";

const NAMES: Record<BrandRole, string> = {
  background: "Background",
  surface: "Surface",
  text: "Text",
  muted: "Muted",
  primary: "Primary",
  secondary: "Secondary",
  accent: "Accent",
  border: "Border",
};
export const roleName = (role: BrandRole) => NAMES[role];

const norm = (hex: string) => toHex(parseHex(hex.slice(0, 7)));

/** Every role once (background, surface, text, muted, border, primary), then secondary and accents; ≤ 12. */
export function assignRoles(candidates: readonly RoleSwatch[]): BrandSwatch[] {
  const r = kitRoles(candidates);
  const all = [...new Set(candidates.flatMap((c) => (/^#[0-9a-f]{6}/i.test(c.hex) ? [norm(c.hex)] : [])))];
  // The primary fills buttons on the ground: a tagged accent that disappears there (under 3:1) gives way to the most
  // saturated colour that stands out, else the text colour.
  const stands = (h: string) => contrast(h, r.canvas) >= 3;
  const primary =
    r.accent && stands(r.accent)
      ? r.accent
      : (all.filter((h) => h !== r.canvas && h !== r.ink && stands(h) && saturation(h) > 0.25).sort((a, b) => saturation(b) - saturation(a))[0] ?? r.ink);
  const used = new Set([r.canvas, r.surface, r.ink, r.secondaryInk, r.rule, primary]);
  const rest = all.filter((h) => !used.has(h)).sort((a, b) => saturation(b) - saturation(a));
  const out: BrandSwatch[] = [
    { name: NAMES.background, hex: r.canvas, role: "background" },
    { name: NAMES.surface, hex: r.surface, role: "surface" },
    { name: NAMES.text, hex: r.ink, role: "text" },
    { name: NAMES.muted, hex: r.secondaryInk, role: "muted" },
    { name: NAMES.border, hex: r.rule, role: "border" },
    { name: NAMES.primary, hex: primary, role: "primary" },
  ];
  rest.slice(0, 6).forEach((hex, i) => {
    const role: BrandRole = i === 0 ? "secondary" : "accent";
    out.push({ name: i === 0 ? NAMES.secondary : i === 1 ? NAMES.accent : `${NAMES.accent} ${i}`, hex, role });
  });
  return out;
}

/** The first swatch of a role (background, text, ...), else a fallback. */
export function roleHex(palette: readonly BrandSwatch[], role: BrandRole, fallback: string): string {
  return palette.find((s) => s.role === role)?.hex ?? fallback;
}
