/** Whole pages around the player: the one the capture tool drives, and the one people download. */
import type { MotionStudioSpec } from "@stash/schema";
import { escText } from "../site/nodes";
import { renderMotion, type MotionAssetUrls, type MotionRender } from "./compile";
import type { MotionOptions } from "./runtime";
import { RUNTIME_JS } from "./runtime.generated";

/** What `motionPage` puts on `window.__motion`. */
export interface MotionPageApi { ready(): Promise<void>; /** `of` is the place of an interaction in the spec: the piece at rest with that one at this time. */ seek(ms: number, of?: number): Promise<void>; durationMs: number; only(partIds: readonly string[] | null): void }

const scriptJson = (value: unknown): string => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export function pageAround(r: MotionRender, o: { title: string; sources: string; css: string; options: Pick<MotionOptions, "interactive" | "reducedMotion" | "scaleToFit">; after?: string; script: string }): string {
  const csp = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src ${o.sources}; media-src ${o.sources}; font-src ${o.sources}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>${escText(o.title)}</title>
<style>
${o.css}
${r.css}
</style>
</head>
<body>
<div class="${r.className}">${r.html}</div>
${o.after ?? ""}<script>
${RUNTIME_JS}const player = StashMotion.mountMotion(document.querySelector(".${r.className}"), ${scriptJson(r.doc)}, { ...${scriptJson(o.options)}, onSoundBlocked: () => window.dispatchEvent(new Event("soundblocked")) });
${o.script}
</script>
</body>
</html>
`;
}

/**
 * A page that shows the piece at its own size in the top left corner and waits at 0. `window.__motion` drives it (see
 * `MotionPageApi`). It has no sound and ignores the reduced motion setting. Media may come from data:, blob: or the
 * origins in `mediaOrigins`; nothing else can load.
 * With `interactive` it runs its interactions instead, as a visitor's copy does, and follows that setting.
 * A server at such an origin must answer byte range requests for video, and send Access-Control-Allow-Origin for fonts;
 * otherwise `seek` or `ready` rejects and says so. data: and blob: addresses need neither.
 */
export function motionPage(spec: MotionStudioSpec, assets: MotionAssetUrls, options: { mediaOrigins?: readonly string[]; interactive?: boolean } = {}): string {
  const origins = (options.mediaOrigins ?? []).map((o) => { if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o)) throw new Error(`"${o}" is not an origin; use the form https://example.com`); return o; });
  const r = renderMotion(spec, assets, { sound: false });
  return pageAround(r, {
    title: spec.title ?? "Motion", sources: ["data:", "blob:", ...origins].join(" "), css: `html,body{margin:0;background:transparent}body>.${r.className}{width:${spec.width}px}`,
    options: options.interactive ? { interactive: true } : { interactive: false, reducedMotion: "ignore" }, script: "window.__motion = { ready: () => player.ready(), seek: (ms, of) => player.seek(ms, of), durationMs: player.durationMs, only: (ids) => player.only(ids) };",
  });
}
