import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { SITE_BUILD_MAX_BYTES, SITE_FONT_FILES_MAX } from "@stash/schema";
import { planSiteFonts, siteFontFiles, siteFontName, siteFontWeight, SiteBuildError, type PreparedFonts, type SiteBoundFonts, type SiteBuildInput, type SiteFontSource } from "./build";
import type { SiteFontFace } from "./tailwind";

const FORMAT = { ttf: "truetype", otf: "opentype", woff: "woff", woff2: "woff2" } as const;
export class FontBundleError extends Error {}
const cssFamily = (f: string) => f.replace(/[^\p{L}\p{N} _-]/gu, "").trim().toLowerCase();
const descriptor = (f: SiteFontFace) => JSON.stringify([f.style, f.weight, f.format]);

const targetFontName = (id: string, f: SiteFontSource["files"][number]) => "f-" + createHash("sha256").update(id).update("\0").update(readFileSync(f.file)).digest("hex").slice(0, 16) + "." + f.format;

interface Slot { id: string; family?: string; missing: SiteFontFace[]; ordered?: SiteFontFace[] }
interface TargetFontPlan { slots: Slot[]; defaultFamily: string; defaults: SiteFontFace[]; freshIds: string[] }

export function targetFontPlan(oldIds: readonly string[], ids: readonly string[], bound: SiteBoundFonts | undefined, mediaDir: string): TargetFontPlan {
  const onDisk = (f: SiteFontFace) => existsSync(join(mediaDir, f.src.slice(6))) && statSync(join(mediaDir, f.src.slice(6))).isFile();
  const slots = ids.map((id): Slot => {
    if (!oldIds.includes(id) || !bound) return { id, missing: [] };
    const family = bound.families[oldIds.indexOf(id)];
    if (bound.itemIds.join("\0") !== oldIds.join("\0") || bound.families.length !== oldIds.length || !family || bound.families.filter((f) => cssFamily(f) === cssFamily(family)).length !== 1 || cssFamily(family) === cssFamily(bound.defaultFamily))
      throw new FontBundleError(`cannot match the bound faces to retained font "${id}"; rebuild the site first`);
    const faces = bound.faces.filter((f) => f.family === family);
    if (!faces.length) throw new FontBundleError(`retained font "${id}" has no bound faces`);
    const missing = faces.filter((f) => !onDisk(f));
    if (missing.some((f) => faces.filter((p) => descriptor(p) === descriptor(f)).length !== 1)) throw new FontBundleError(`cannot identify the missing faces of retained font "${id}"`);
    return { id, family, missing, ordered: faces };
  });
  const defaultFamily = bound?.defaultFamily ?? "Inter Variable";
  if (bound?.families.some((f) => cssFamily(f) === cssFamily(defaultFamily)) && bound.faces.some((f) => cssFamily(f.family) === cssFamily(defaultFamily)))
    throw new FontBundleError("cannot distinguish the bound default font from an explicit family; rebuild the site first");
  const defaults = bound?.faces.filter((f) => f.family === defaultFamily && onDisk(f)) ?? [];
  return { slots, defaultFamily, defaults, freshIds: slots.filter((s) => !s.family || s.missing.length).map((s) => s.id) };
}

export function prepareTargetFonts(plan: TargetFontPlan, fresh: readonly SiteFontSource[], input: Pick<SiteBuildInput, "mediaDir" | "defaultFont" | "maxBytes">): PreparedFonts {
  const fallback = plan.defaults.length ? { fonts: { faces: plan.defaults }, copies: new Map<string, string>() } : planSiteFonts({ mediaDir: input.mediaDir, defaultFont: input.defaultFont, fonts: [] });
  const faces = [...fallback.fonts.faces], copies = new Map(fallback.copies), families: string[] = [];
  const max = input.maxBytes ?? SITE_BUILD_MAX_BYTES;
  const resolvedDefault = plan.defaults.length ? plan.defaultFamily : input.defaultFont?.family ?? plan.defaultFamily;
  let sourceBytes = 0;
  for (const slot of plan.slots) {
    const matches = fresh.filter((f) => f.itemId === slot.id), resolved = matches[0];
    if ((!slot.family || slot.missing.length) && (matches.length !== 1 || !resolved?.files.length)) throw new FontBundleError(`"${slot.id}" is not a font family with usable local files`);
    const family = slot.family ?? resolved!.family;
    if (!cssFamily(family) || families.some((f) => cssFamily(f) === cssFamily(family)) || cssFamily(family) === cssFamily(resolvedDefault) || (slot.family && resolved && resolved.family !== slot.family))
      throw new FontBundleError(`the faces of "${slot.id}" cannot be uniquely associated with its font family`);
    families.push(family);
    const missing = [...slot.missing], replacements = new Map<SiteFontFace, SiteFontFace>();
    if (resolved && (!slot.family || missing.length)) {
      const usable = resolved.files.filter((f) => existsSync(f.file) && statSync(f.file).isFile() && f.file.toLowerCase().endsWith("." + f.format));
      const files = slot.family ? usable : siteFontFiles(usable);
      if (!files.length) throw new FontBundleError(`"${slot.id}" has no usable local font files`);
      const descOf = (f: SiteFontSource["files"][number]): SiteFontFace => ({ family, src: "", format: FORMAT[f.format], style: f.style, weight: siteFontWeight(f) });
      // The stored name says which file a face came from. Without that, only the same weight, or the one variable file
      // of a site built when each was called "100 900", is a safe stand-in: a neighbouring weight never is.
      const sourceNames = new Map(files.map((f) => [f, [siteFontName(f), targetFontName(slot.id, f)]]));
      const filesFor = (m: SiteFontFace) => {
        const own = files.filter((f) => sourceNames.get(f)!.includes(m.src.slice(6)));
        if (own.length) return own;
        const exact = files.filter((f) => descriptor(descOf(f)) === descriptor(m));
        return exact.length ? exact : files.filter((f) => f.variable && descriptor({ ...descOf(f), weight: "100 900" }) === descriptor(m));
      };
      for (const f of files) {
        const face = descOf(f);
        let replace: SiteFontFace | undefined;
        if (slot.family) {
          const i = missing.findIndex((m) => filesFor(m).includes(f));
          if (i < 0) continue;
          if (filesFor(missing[i]!).length !== 1) throw new FontBundleError(`cannot identify the fresh replacement face of "${slot.id}"`);
          [replace] = missing.splice(i, 1);
          face.weight = replace!.weight;
        }
        sourceBytes += statSync(f.file).size;
        if (sourceBytes > max) throw new SiteBuildError("the site is larger than its byte limit");
        const name = targetFontName(slot.id, f);
        face.src = "media/" + name;
        if (replace) replacements.set(replace, face); else faces.push(face);
        copies.set(name, f.file);
      }
    }
    if (missing.length) throw new FontBundleError(`"${slot.id}" has missing bound faces that cannot be replaced reliably`);
    if (slot.ordered) faces.push(...slot.ordered.map((face) => replacements.get(face) ?? face));
  }
  if (faces.length > SITE_FONT_FILES_MAX) throw new SiteBuildError(`the change would use more than ${SITE_FONT_FILES_MAX} font files; choose fewer families`);
  return { fonts: { families, faces, defaultFamily: resolvedDefault, itemIds: plan.slots.map((s) => s.id) }, copies };
}
