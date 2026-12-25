/** Files that work outside the app: one HTML page, or one React component. Both carry the player that made the preview. */
import type { MotionStudioSpec } from "@stash/schema";
import { compileMotion, copyOf, memberCounts, motionAssets, motionCss, motionScope, motionTree, renderMotion, type MotionAssetKind, type MotionAssetNeed, type MotionTree } from "./compile";
import { readMotionMarkup } from "./markup";
import { pageAround } from "./page";
import { oneLine } from "./runtime";
import { RUNTIME_SPLIT_TS, RUNTIME_TS } from "./runtime.generated";

export interface MotionAssetFile { bytes: Uint8Array; mime: string }
/** The files of a piece by asset key; see `motionAssets`. */
export type MotionAssetFiles = Readonly<Record<string, MotionAssetFile>>;
export interface MotionExport {
  /** `file`: everything is in one file. `folder`: the media sits beside it, because it is over the inline limit. */
  layout: "file" | "folder";
  /** The first file is the page or the component. */
  files: { path: string; content: string | Uint8Array }[];
  /** What the person using the files should know. */
  notes: string[];
}
/** Media up to this many bytes in all is written into the file itself. */
export const MOTION_EXPORT_LIMITS = { htmlInlineBytes: 10 * 1024 * 1024, reactInlineBytes: 1024 * 1024 } as const;

const TYPES: Record<MotionAssetKind, Record<string, string>> = {
  image: { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/avif": "avif", "image/gif": "gif" },
  video: { "video/mp4": "mp4", "video/webm": "webm" },
  audio: { "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/wav": "wav", "audio/ogg": "ogg", "audio/webm": "weba" },
  font: { "font/woff2": "woff2", "font/woff": "woff", "font/ttf": "ttf", "font/otf": "otf" },
};

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

interface Packed { layout: MotionExport["layout"]; urls: Record<string, string>; media: MotionExport["files"]; notes: string[] }
function pack(spec: MotionStudioSpec, files: MotionAssetFiles, limit: number, dir: string, urlBase: string): Packed {
  const have: (MotionAssetNeed & MotionAssetFile & { name: string })[] = [], notes: string[] = [];
  for (const need of motionAssets(spec)) {
    const file = Object.hasOwn(files, need.key) ? files[need.key] : undefined;
    if (!file) { notes.push(`${need.kind === "font" ? "Font" : "Slot"} "${need.label}" is empty, because its file was not supplied.`); continue; }
    const mime = file.mime.toLowerCase().split(";")[0]!.trim(), ext = TYPES[need.kind][mime];
    if (!ext) throw new Error(`"${need.label}" is ${mime || "of no known type"}; ${need.kind} files can be ${Object.values(TYPES[need.kind]).join(", ")}`);
    have.push({ ...need, bytes: file.bytes, mime, name: `${need.key.replaceAll(":", "-")}.${ext}` });
  }
  const layout = have.reduce((n, f) => n + f.bytes.length, 0) > limit ? "folder" : "file";
  for (const s of spec.slots) if (s.kind !== "text" && !s.media) notes.push(`Slot "${s.label ?? s.id}" is empty.`);
  for (const r of spec.report.reused) notes.push(`"${r.slot}" is taken from the reference, not made new (${r.what}). Replace it, or make sure you may use it.`);
  if (have.some((f) => f.kind === "font")) notes.push("Font files are included. Check that their licence allows it.");
  return { layout, notes, urls: Object.fromEntries(have.map((f) => [f.key, layout === "file" ? `data:${f.mime};base64,${base64(f.bytes)}` : `${urlBase}${f.name}`])), media: layout === "file" ? [] : have.map((f) => ({ path: `${dir}${f.name}`, content: f.bytes })) };
}
const soundSlot = (spec: MotionStudioSpec) => spec.slots.find((s) => s.kind === "audio" && s.media);

/** One page that runs from disk and asks the network for nothing. */
export function exportMotionHtml(spec: MotionStudioSpec, files: MotionAssetFiles = {}, options: { inlineBytes?: number } = {}): MotionExport {
  const p = pack(spec, files, options.inlineBytes ?? MOTION_EXPORT_LIMITS.htmlInlineBytes, "media/", "media/"), r = renderMotion(spec, p.urls), slot = soundSlot(spec), sound = slot !== undefined && p.urls[`slot:${slot.id}`] !== undefined;
  const html = pageAround(r, {
    title: spec.title ?? "Motion", sources: p.layout === "file" ? "data:" : "'self' file:", options: { interactive: true, scaleToFit: true },
    css: `html,body{margin:0}body{min-height:100vh;display:grid;place-content:center;justify-items:center;grid-template-columns:minmax(0,1fr)}${sound ? "body>button{margin:12px;padding:8px 14px;font:14px system-ui,sans-serif;cursor:pointer}" : ""}`,
    ...(sound ? { after: '<button type="button" aria-pressed="false">Turn sound on</button>\n' } : {}),
    script: sound
      ? `const sound = document.querySelector("body > button");
const show = (on) => { sound.setAttribute("aria-pressed", String(on)); sound.textContent = on ? "Turn sound off" : "Turn sound on"; };
sound.addEventListener("click", () => { const on = sound.getAttribute("aria-pressed") !== "true"; show(on); player.setMuted(!on); if (on && !player.playing()) player.play({ fromMs: 0 }); });
window.addEventListener("soundblocked", () => show(false));`
      : "",
  });
  if (sound) p.notes.push("Sound starts off. Browsers allow it only after the visitor clicks, so the page has a button for it.");
  return { layout: p.layout, files: [{ path: "index.html", content: html }, ...p.media], notes: p.notes };
}

// React

const words = (s: string) => s.split(/[^A-Za-z0-9]+/).filter(Boolean);
const upper = (s: string) => s.slice(0, 1).toUpperCase() + s.slice(1);
const TAKEN = ["key", "ref", "children", "className", "style", "muted", "onSoundBlocked", "constructor", "toString"];
const lit = (v: unknown) => JSON.stringify(v).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
const comment = (s: string) => oneLine(s).replaceAll("*/", "* /");

/** Left out of a piece that splits no text, so that projects which refuse unused code accept the file. */
const SPLIT_TSX = `function Split({ part, by, text }: { part: string; by: string; text: string }) {
  return (
    <>
      <span className="sm-say">{oneLine(text)}</span>
      <span aria-hidden="true">
        {splitCopy(text, by).map((word, i) => word === "\\n" ? <br key={i} /> : word === " " ? " " : (
          <span key={i} className="sm-word">{word.map(([unit, n]) => <span key={n} data-part={\`\${part}.\${n}\`}>{unit}</span>)}</span>
        ))}
      </span>
    </>
  );
}

`;

/**
 * One typed component file. Each slot is an optional prop whose default is what the piece shows now. It needs React 18
 * or later and nothing else, renders on the server, and cleans up when it is removed.
 */
export function exportMotionReact(spec: MotionStudioSpec, files: MotionAssetFiles = {}, options: { name?: string; inlineBytes?: number; /** Where the media folder is served from. Default `/motion/<name>/`. */ mediaUrl?: string } = {}): MotionExport {
  const wish = upper(words(options.name ?? spec.title ?? "").map(upper).join("").replace(/^\d+/, "")) || "Motion";
  // Never the name of something the file itself uses.
  const name = new RegExp(`\\b${wish}\\b`).test(`${RUNTIME_TS} ${RUNTIME_SPLIT_TS} Split CSS DOC React`) ? `${wish}Piece` : wish;
  const slug = name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase(), base = (options.mediaUrl ?? `/motion/${slug}/`).replace(/\/?$/, "/");
  const p = pack(spec, files, options.inlineBytes ?? MOTION_EXPORT_LIMITS.reactInlineBytes, `public/motion/${slug}/`, base);
  const { markup } = readMotionMarkup(spec.html), scope = motionScope(spec), { scope: _scope, ...doc } = compileMotion(spec, markup, scope), sound = soundSlot(spec);

  const taken = new Set(TAKEN), prop = (id: string, end = "") => { const [head = "slot", ...rest] = words(id); const raw = head.slice(0, 1).toLowerCase() + head.slice(1) + rest.map(upper).join("") + end; let out = raw; for (let i = 2; taken.has(out); i++) out = `${raw}${i}`; taken.add(out); return out; };
  const shown = new Set([...markup.parts.values()].flatMap(({ el }) => (el.slot === undefined ? [] : [el.slot])));
  const types: string[] = [], text = new Map<string, string>(), media = new Map<string, { src: string; alt?: string }>(), deps: string[] = [];
  const field = (key: string, about: string) => types.push(`  /** ${comment(about)} */\n  ${key}?: string;`);
  const values: string[] = [];
  for (const s of spec.slots) {
    if (s.kind !== "audio" && !shown.has(s.id)) continue;
    const label = s.label ?? s.id, value = (key: string, fallback: unknown) => { values.push(`    ${key}: props.${key} ?? ${lit(fallback)},`); deps.push(`content.${key}`); };
    if (s.kind === "text") { const key = prop(s.id); text.set(s.id, key); field(key, label); value(key, copyOf(spec, { tag: "span", slot: s.id, attrs: [], children: [] })); continue; }
    const src = prop(s.id, "Src"), url = p.urls[`slot:${s.id}`];
    field(src, `${label}: address of ${s.kind === "audio" ? "a sound" : s.kind === "image" ? "an image" : "a video"} file`);
    value(src, url ?? "");
    if (s.kind === "audio") { media.set(s.id, { src }); continue; }
    const alt = prop(s.id, "Alt"); media.set(s.id, { src, alt }); field(alt, `${label}: what it shows, for people who cannot see it`); value(alt, s.alt);
  }
  if (sound) types.push("  /** Sound starts off. Set to false from a click: browsers refuse sound before the visitor has acted. */\n  muted?: boolean;", "  /** Called when the browser refused to play sound. */\n  onSoundBlocked?: () => void;");
  types.push("  className?: string;");

  const attr = ([k, v]: [string, string]) => ` ${k === "class" ? "className" : k}={${lit(v)}}`;
  const print = (n: MotionTree, pad: string): string => {
    if (n.kind === "text") return `${pad}{${lit(n.text)}}`;
    if (n.kind === "media") {
      const own = media.get(n.slot.id);
      if (!own) return "";
      const at = `data-media=${lit(n.slot.id)} src={content.${own.src}}`;
      return `${pad}{content.${own.src} ? ${n.slot.kind === "image" ? `<img ${at} alt={content.${own.alt}} />` : `<video ${at} aria-label={content.${own.alt}} muted playsInline preload="auto" />`} : null}`;
    }
    if (n.kind === "copy") {
      const key = n.slot === undefined ? undefined : text.get(n.slot), value = key ? `content.${key}` : lit(n.text);
      return n.split ? `${pad}<Split part=${lit(n.split.part)} by=${lit(n.split.by)} text={${n.lines ? value : `oneLine(${value})`}} />` : `${pad}{${n.lines ? value : `oneLine(${value})`}}`;
    }
    const open = `${pad}<${n.tag}${n.attrs.map(attr).join("")}`, inside = n.children.map((c) => print(c, `${pad}  `)).filter(Boolean);
    return n.tag === "br" ? `${open} />` : inside.length ? `${open}>\n${inside.join("\n")}\n${pad}</${n.tag}>` : `${open} />`;
  };
  const body = motionTree(spec, markup).map((n) => print(n, "        ")).join("\n");
  const counts = Object.keys(memberCounts(spec, markup)).map((part) => { const slot = markup.parts.get(part)?.el.slot, key = slot === undefined ? undefined : text.get(slot); return `${lit(part)}: countMembers(${key ? `content.${key}` : lit(copyOf(spec, markup.parts.get(part)!.el))}, ${lit(spec.splits?.[part]?.by)})`; });
  const swapped = Object.keys(doc.crops).flatMap((id) => { const own = media.get(id); return own ? [`props.${own.src} !== undefined ? ${lit(id)} : ""`] : []; });
  const audio = sound ? media.get(sound.id) : undefined, soundLine = audio ? `\n      {content.${audio.src} ? <audio data-media=${lit(sound!.id)} src={content.${audio.src}} preload="auto" /> : null}` : "";

  const file = `"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef } from "react";

export interface ${name}Props {
${types.join("\n")}
}

const CSS = ${lit(motionCss(spec, markup, p.urls, scope))};

const DOC: Omit<MotionDoc, "scope"> = ${lit(doc)};

const useBrowserLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function ${name}(props: ${name}Props) {
  const id = useId(), root = useRef<HTMLDivElement>(null), player = useRef<MotionHandle | null>(null);
  const content = {
${values.join("\n")}
  };
  // A crop belongs to the picture it was made for.
  const swapped = [${swapped.join(", ")}].join(" ");
  const doc = useMemo<MotionDoc>(() => ({ ...DOC, scope: \`[data-motion="\${id}"]\`, crops: Object.fromEntries(Object.entries(DOC.crops).map(([slot, rule]) => [slot, swapped.split(" ").includes(slot) ? { fit: rule.fit, crop: { x: 0, y: 0, width: 1, height: 1 } } : rule])) }), [id, swapped]);
${audio ? "  const blocked = useRef(props.onSoundBlocked);\n  useEffect(() => { blocked.current = props.onSoundBlocked; });\n" : ""}  useBrowserLayoutEffect(() => {
    if (!root.current) return;
    const handle = mountMotion(root.current, doc, { interactive: true, scaleToFit: true${audio ? ", onSoundBlocked: () => blocked.current?.()" : ""} });
    player.current = handle;
    return () => { handle.destroy(); player.current = null; };
  }, [doc]);
${deps.length ? `  useBrowserLayoutEffect(() => { player.current?.refresh(); }, [${deps.join(", ")}]);\n` : ""}${audio ? "  useEffect(() => { player.current?.setMuted(props.muted ?? true); }, [doc, props.muted]);\n" : ""}  return (
    <div ref={root} data-motion={id} className={props.className ? \`${scope.slice(1)} \${props.className}\` : ${lit(scope.slice(1))}}>
      <style dangerouslySetInnerHTML={{ __html: CSS }} />
      <style dangerouslySetInnerHTML={{ __html: firstFrameCss(doc, { ${counts.join(", ")} }) }} />
      <div className="sm-stage">
${body}
      </div>${soundLine}
    </div>
  );
}

${body.includes("<Split ") ? SPLIT_TSX : ""}// The player. It is the same code that ran the preview.

${RUNTIME_TS}${counts.length ? `\n${RUNTIME_SPLIT_TS}` : ""}
`;
  if (p.layout === "folder") p.notes.push(`Put the public folder in your project, so that the media is served from ${base}.`);
  if (audio) p.notes.push("Sound starts off. Set muted to false from a click; browsers refuse sound before the visitor has acted.");
  return { layout: p.layout, files: [{ path: `${name}.tsx`, content: file }, ...p.media], notes: p.notes };
}
