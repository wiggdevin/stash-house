/** Ad colours: from a brand kit's roles, else a palette through kitRoles, else the app's dark ground. */
import type { AdSpec, BrandKitSpec } from "@stash/schema";
import { contrast, readableOn } from "../color";
import { roleHex } from "../brand/assign";
import { APP_DARK, APP_LIGHT, kitRoles } from "../brand/roles";

export type AdColors = AdSpec["colors"];
export const AD_DEFAULT_COLORS: AdColors = { background: APP_DARK, text: APP_LIGHT, accent: APP_LIGHT, onAccent: APP_DARK };

export function adColors(from: { brand?: BrandKitSpec | null; palette?: readonly string[] | null }): AdColors {
  if (from.brand) {
    const p = from.brand.palette;
    const background = roleHex(p, "background", APP_DARK);
    const text = roleHex(p, "text", readableOn(background));
    const accent = roleHex(p, "primary", text);
    return { background, text: contrast(text, background) >= 4.5 ? text : readableOn(background), accent, onAccent: readableOn(accent) };
  }
  if (from.palette && from.palette.length >= 2) {
    const r = kitRoles(from.palette.map((hex) => ({ hex })));
    const accent = r.accent ?? r.ink;
    return { background: r.canvas, text: r.ink, accent, onAccent: readableOn(accent) };
  }
  return AD_DEFAULT_COLORS;
}
