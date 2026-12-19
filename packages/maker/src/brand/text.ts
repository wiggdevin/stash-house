import { DesignKitPayloadSchema, type BrandKitSpec } from "@stash/schema";
import { contrast, oklchCss, readableOn } from "../color";
import { roleHex, roleName } from "./roles";
import { typeRamp } from "./type";

const md = (s: string) => s.replace(/[\\`*_{}[\]()<>#+!|~-]/g, (c) => `\\${c}`).replace(/\s+/g, " ");
const cssString = (s: string) => `"${s.replace(/["\\\n\r]/g, "")}"`;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "x";
const STACK = { display: "ui-sans-serif, system-ui, sans-serif", text: "ui-sans-serif, system-ui, sans-serif", mono: "ui-monospace, SFMono-Regular, Menlo, monospace" } as const;

export function colorTokens(spec: BrandKitSpec): { token: string; hex: string; name: string }[] {
  const seen = new Map<string, number>();
  return spec.palette.map((s) => {
    const n = (seen.get(s.role) ?? 0) + 1;
    seen.set(s.role, n);
    return { token: `--color-${s.role}${n > 1 ? `-${n}` : ""}`, hex: s.hex, name: s.name };
  });
}

export function tokensCss(spec: BrandKitSpec): string {
  const lines = [`/* ${spec.name.replace(/\*\//g, "* /")}: brand tokens (Tailwind v4 @theme). Made in Stash House. */`, "@theme {"];
  for (const t of colorTokens(spec)) lines.push(`  ${t.token}: ${oklchCss(t.hex)}; /* ${t.hex} */`);
  for (const f of spec.typefaces) lines.push(`  --font-${f.role}: ${cssString(f.family)}, ${STACK[f.role]};`);
  for (const r of typeRamp(spec.baseSize, spec.scaleRatio)) {
    lines.push(`  --text-${slug(r.name)}: ${+(r.size / 16).toFixed(4)}rem;`, `  --text-${slug(r.name)}--line-height: ${r.lineHeight};`);
    if (r.tracking) lines.push(`  --text-${slug(r.name)}--letter-spacing: ${r.tracking}em;`);
  }
  lines.push(`  --radius-brand: ${spec.radius}px;`, "}", "");
  return lines.join("\n");
}

export function designMd(spec: BrandKitSpec): string {
  const bg = roleHex(spec.palette, "background", "#ffffff");
  const out = [`# ${md(spec.name)}`, "", "Brand kit made in Stash House from library items. Tokens: `tokens.css`.", "", "## Colour", "", "| Role | Name | Hex | Contrast on background | AA text |", "| --- | --- | --- | --- | --- |"];
  for (const s of spec.palette) {
    const c = contrast(s.hex, bg);
    out.push(`| ${roleName(s.role)} | ${md(s.name)} | \`${s.hex}\` | ${c.toFixed(2)}:1 | ${c >= 4.5 ? "yes" : c >= 3 ? "large only" : "no"} |`);
  }
  const primary = roleHex(spec.palette, "primary", roleHex(spec.palette, "text", "#000000"));
  out.push("", `Text on Primary: \`${readableOn(primary)}\` (${contrast(readableOn(primary), primary).toFixed(2)}:1).`, "", "## Type", "");
  for (const f of spec.typefaces) out.push(`- ${f.role[0]!.toUpperCase()}${f.role.slice(1)}: ${md(f.family)}, weights ${f.weights.join(", ")}`);
  out.push("", `Scale: base ${spec.baseSize}px, ratio ${spec.scaleRatio}.`, "", "| Step | Size | Line height | Tracking |", "| --- | --- | --- | --- |");
  for (const r of typeRamp(spec.baseSize, spec.scaleRatio).reverse()) out.push(`| ${r.name} | ${r.size}px | ${r.lineHeight} | ${r.tracking}em |`);
  out.push("", "## Shape", "", `Corner radius ${spec.radius}px.`);
  if (spec.assets.length) {
    out.push("", "## Logos and components", "");
    for (const a of spec.assets) out.push(`- ${a.role === "logo" ? "Logo" : "Component"}: ${md(a.title || a.itemId)} (\`${md(a.itemId)}\`)`);
  }
  if (spec.voice.length) out.push("", "## Voice", "", spec.voice.map(md).join(" · "));
  out.push("", "## Sources", "", spec.sourceItemIds.length ? spec.sourceItemIds.map((id) => `- \`${md(id)}\``).join("\n") : "None (palette and fonts given directly).", "");
  return out.join("\n");
}

export function brandKitPayload(spec: BrandKitSpec) {
  const ramp = typeRamp(spec.baseSize, spec.scaleRatio);
  return DesignKitPayloadSchema.parse({
    variant: "collection",
    palette: spec.palette.map((s) => ({ name: s.name, hex: s.hex, role: s.role, usage: null })),
    typefaces: spec.typefaces.map((t) => ({ name: t.family, role: t.role, foundry: null, licence: null, url: null, classification: t.role === "mono" ? "monospace" : null, substitute: null })),
    tokens: [
      ...colorTokens(spec).map((t) => ({ token: t.token, value: t.hex })),
      ...spec.typefaces.map((t) => ({ token: `--font-${t.role}`, value: t.family })),
      ...ramp.map((r) => ({ token: `--text-${r.name}`, value: `${r.size}px` })),
      { token: "--radius-brand", value: `${spec.radius}px` },
    ],
    members: [
      ...spec.assets.map((a) => ({ role: a.role, ref: { itemId: a.itemId, part: a.part }, note: null })),
      ...spec.typefaces.flatMap((t) => (t.fontItemId ? [{ role: "font", ref: { itemId: t.fontItemId, part: null }, note: `${t.role} face` }] : [])),
    ],
    spec: { kind: "brand-kit", name: spec.name, baseSize: spec.baseSize, scaleRatio: spec.scaleRatio, radius: spec.radius, ramp, voice: spec.voice },
    film: null, chapters: [],
  });
}
