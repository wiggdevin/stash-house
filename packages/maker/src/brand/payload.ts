/** The design-kit payload of a saved brand kit (DesignKitPayloadSchema, variant "collection"). */
import { DesignKitPayloadSchema, type BrandKitSpec } from "@stash/schema";
import { z } from "zod";
import { colorTokens } from "./text";
import { typeRamp } from "./type";

export type DesignKitPayload = z.infer<typeof DesignKitPayloadSchema>;

export function brandKitPayload(spec: BrandKitSpec): DesignKitPayload {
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
    film: null,
    chapters: [],
  });
}
