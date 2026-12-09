"use client";
/**
 * Kit specimen for the design-kit detail (owner: Maker-C): the kit drawn in its own colours (KitThemeLogic roles:
 * ground, ink, surface, accent with contrast fallbacks) and its own faces. A kit made in Stash House (payload.spec.kind
 * "brand-kit") also shows its type ramp, voice and corner radius. Library text is data, drawn as text only.
 */
import { contrast } from "@stash/maker/color";
import { kitRoles } from "@stash/maker/brand";
import type { StashItem } from "@stash/schema";
import { z } from "zod";
import { cssFamily } from "@/maker/node-css";
import { Section } from "../shared/ui";

type Payload = Extract<StashItem, { kind: "design-kit" }>["payload"];

/** The part of a made kit's spec the specimen draws; anything else (or a captured spec) is ignored. */
const MadeSpecSchema = z.object({
  kind: z.literal("brand-kit"),
  radius: z.number().min(0).max(64),
  ramp: z.array(z.object({ name: z.string().max(20), size: z.number().min(4).max(400), lineHeight: z.number().min(0.5).max(4), tracking: z.number().min(-1).max(2) })).max(12),
  voice: z.array(z.string().max(40)).max(8),
});
export const madeSpec = (p: Payload) => {
  const r = MadeSpecSchema.safeParse(p.spec);
  return r.success ? r.data : null;
};

const RAMP_SHOWN = ["display", "4xl", "3xl", "2xl", "xl", "lg", "base", "sm"];

export function KitSpecimen({ title, payload }: { title: string; payload: Payload }) {
  if (payload.palette.length < 2) return null;
  const roles = kitRoles(payload.palette);
  const made = madeSpec(payload);
  const face = (role: string) => payload.typefaces.find((t) => t.role === role)?.name ?? payload.typefaces[0]?.name ?? "Inter Variable";
  const display = cssFamily(face("display"));
  const text = cssFamily(face("text"));
  const radius = made?.radius ?? 12;
  const ramp = made ? RAMP_SHOWN.flatMap((n) => made.ramp.filter((r) => r.name === n)).slice(0, 6) : [];
  const accentGrade = roles.accent ? contrast(roles.accent, roles.canvas) : null;
  return (
    <Section title="Specimen" testId="kit-specimen">
      <div
        data-testid="kit-specimen-ground"
        data-canvas={roles.canvas}
        style={{ background: roles.canvas, color: roles.ink, borderRadius: 16 }}
        className="overflow-hidden p-6 shadow-[inset_0_0_0_1px_rgba(255,255,255,.06)]"
      >
        <p style={{ color: roles.secondaryInk, fontFamily: text }} className="text-[11px] font-medium tracking-[.08em] uppercase">
          {made ? "Brand kit" : "Design kit"}
        </p>
        <p style={{ fontFamily: display }} className="mt-2 line-clamp-2 text-[34px] leading-[1.05] font-bold tracking-[-.02em]">
          {title}
        </p>
        {made?.voice.length ? (
          <p data-testid="kit-specimen-voice" style={{ color: roles.secondaryInk, fontFamily: text }} className="mt-2 text-[15px]">
            {made.voice.join(" · ")}
          </p>
        ) : null}
        <div style={{ background: roles.surface, borderRadius: radius, borderColor: roles.rule }} className="mt-5 border p-4">
          <p style={{ fontFamily: text }} className="text-[15px] leading-[1.5]">
            The quick brown fox jumps over the lazy dog.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {roles.accent ? (
              <span data-testid="kit-specimen-button" style={{ background: roles.accent, color: roles.onAccent, borderRadius: radius, fontFamily: text }} className="px-4 py-2 text-[14px] font-semibold">
                Primary action
              </span>
            ) : null}
            <span style={{ color: roles.ink, borderColor: roles.rule, borderRadius: radius, fontFamily: text }} className="border px-4 py-2 text-[14px] font-medium">
              Secondary
            </span>
            {accentGrade !== null ? (
              <span style={{ color: roles.secondaryInk }} className="text-[12px] tabular-nums">
                Accent {accentGrade.toFixed(1)}:1 {roles.accentReadable ? "· text safe" : "· fill only"}
              </span>
            ) : null}
          </div>
        </div>
        {ramp.length ? (
          <ol data-testid="kit-specimen-ramp" className="mt-5 space-y-2">
            {ramp.map((r) => (
              <li key={r.name} className="flex items-baseline gap-3">
                <span style={{ color: roles.secondaryInk }} className="w-16 shrink-0 font-mono text-[11px]">
                  {r.name} {r.size}
                </span>
                <span
                  style={{ fontFamily: r.size >= 24 ? display : text, fontSize: Math.min(r.size, 56), lineHeight: r.lineHeight, letterSpacing: `${r.tracking}em`, fontWeight: r.size >= 24 ? 700 : 400 }}
                  className="min-w-0 truncate"
                >
                  Make it clear
                </span>
              </li>
            ))}
          </ol>
        ) : null}
      </div>
      {roles.canvasFallback || roles.inkFallback ? (
        <p className="mt-2 text-xs text-muted-foreground">Some kit colours fall short of 4.5:1, so the specimen uses a readable fallback.</p>
      ) : null}
    </Section>
  );
}
