/** The files of the open fonts that are installed with the app, for the preview, the MP4 and the exports. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "@stash/data";
import { licenceKey, motionFonts, type MotionAssetFiles, type MotionFont } from "@stash/maker/motion-studio";
import type { MotionStudioSpec } from "@stash/schema";

const inPackage = (font: MotionFont, ...path: string[]): string => join(/*turbopackIgnore: true*/ repoRoot(), "apps", "web", "node_modules", ...font.package.split("/"), ...path);

export interface FontFile { key: string; label: string; file: string; mime: "font/woff2" }
/** Without its package a font is left out, and the piece falls back to the next one in its stack. */
export const fontFiles = (spec: MotionStudioSpec): FontFile[] =>
  motionFonts(spec).flatMap((need) => {
    const file = inPackage(need.font, "files", need.file);
    if (existsSync(file)) return [{ key: need.key, label: need.label, file, mime: "font/woff2" as const }];
    console.error("[motion] a font file is not installed:", need.file);
    return [];
  });

const licences = (spec: MotionStudioSpec): MotionAssetFiles =>
  Object.fromEntries([...new Set(motionFonts(spec).map((n) => n.font))].flatMap((f) => { const file = inPackage(f, f.licenceFile); return existsSync(file) ? [[licenceKey(f), { bytes: readFileSync(file), mime: "text/plain" }]] : []; }));
export const fontAssets = (spec: MotionStudioSpec): MotionAssetFiles => ({ ...Object.fromEntries(fontFiles(spec).map((f) => [f.key, { bytes: readFileSync(f.file), mime: f.mime }])), ...licences(spec) });

/** As `data:` addresses. The preview frame has an origin of its own, and a browser asks the server's leave before it lets such a page use a font. */
const known = new Map<string, string>();
export const fontUrls = (spec: MotionStudioSpec): Record<string, string> =>
  Object.fromEntries(fontFiles(spec).map((f) => {
    let url = known.get(f.file);
    if (!url) known.set(f.file, (url = `data:${f.mime};base64,${readFileSync(f.file).toString("base64")}`));
    return [f.key, url];
  }));
