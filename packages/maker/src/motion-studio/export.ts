/** Files that work outside the app: one HTML page, or one React component. Both carry the player that made the preview. */
import type { MotionStudioSpec } from "@stash/schema";
import { compileMotion, copyOf, memberCounts, motionAssets, motionCss, motionScope, motionTree, renderMotion, type MotionAssetKind, type MotionAssetNeed, type MotionTree } from "./compile";
import { isAnimatedImage } from "./animated";
import { partsWithin, readMotionMarkup } from "./markup";
import { licenceKey, motionFonts } from "./fonts";
import { pageAround } from "./page";
import { oneLine } from "./runtime";
import { RUNTIME_LINE_TS, RUNTIME_SPLIT_TS, RUNTIME_TS } from "./runtime.generated";

export interface MotionAssetFile { bytes: Uint8Array; mime: string }
/** The files of a piece by key: `motionAssets`, the files of `motionFonts`, and the licence text of each of those fonts (`licenceKey`). */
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

interface Packed { layout: MotionExport["layout"]; urls: Record<string, string>; media: MotionExport["files"]; notes: string[]; /** Printed in the file itself when the fonts are in it. */ licence: string }
/** `times` is how often the address of a file is written out. */
function pack(spec: MotionStudioSpec, files: MotionAssetFiles, limit: number, dir: string, urlBase: string, times: (key: string) => number = () => 1): Packed {
  const have: (Omit<MotionAssetNeed, "media"> & MotionAssetFile & { name: string })[] = [], notes: string[] = [], names = new Set<string>(), fonts = motionFonts(spec);
  for (const need of [...motionAssets(spec), ...fonts.map((f) => ({ key: f.key, kind: "font" as const, label: f.label }))]) {
    const file = Object.hasOwn(files, need.key) ? files[need.key] : undefined;
    if (!file) { notes.push(need.kind === "font" ? `The font "${need.label}" is not included, because its file was not supplied. Another font is shown in its place.` : `Slot "${need.label}" is empty, because its file was not supplied.`); continue; }
    const mime = file.mime.toLowerCase().split(";")[0]!.trim(), ext = TYPES[need.kind][mime];
    if (!ext) throw new Error(`"${need.label}" is ${mime || "of no known type"}; ${need.kind} files can be ${Object.values(TYPES[need.kind]).join(", ")}`);
    if (need.kind === "image" && isAnimatedImage(file.bytes)) throw new Error(`"${need.label}" is an animated picture, which runs on its own clock and would not follow the piece; save it as MP4 or WebM and use a video slot`);
    // Most disks take "Photo" and "photo" for one name.
    const base = need.key.replaceAll(":", "-");
    let name = `${base}.${ext}`;
    for (let i = 2; names.has(name.toLowerCase()); i++) name = `${base}-${i}.${ext}`;
    names.add(name.toLowerCase());
    have.push({ ...need, bytes: file.bytes, mime, name });
  }
  const layout = have.reduce((n, f) => n + f.bytes.length * times(f.key), 0) > limit ? "folder" : "file";
  for (const s of spec.slots) if (s.kind !== "text" && !s.media) notes.push(`Slot "${s.label ?? s.id}" is empty.`);
  for (const r of spec.report.reused) notes.push(`"${r.slot}" is taken from the reference, not made new (${r.what}). Replace it, or make sure you may use it.`);
  if (have.some((f) => f.key.startsWith("font:"))) notes.push("Font files are included. Check that their licence allows it.");
  const used = [...new Set(fonts.filter((f) => have.some((h) => h.key === f.key)).map((f) => f.font))], licences = used.map((font) => {
    const file = files[licenceKey(font)];
    if (!file) throw new Error(`${font.family} may only be passed on together with its licence, and the licence was not supplied`);
    return { name: `LICENSE-${font.family.replace(/[^A-Za-z0-9]+/g, "-")}.txt`, content: new TextDecoder().decode(file.bytes) };
  });
  used.forEach((f, i) => notes.push(`The font ${f.family} is included under the ${f.licence}. ${layout === "file" ? "The licence is at the top of the file" : `The licence is ${licences[i]!.name}, beside the font`}; keep them together. Only the scripts the piece uses now are included.`));
  const licence = layout === "file" ? licences.map((l) => l.content.trim()).join("\n\n") : "";
  if (/\*\/|-->|--!>/.test(licence)) throw new Error("the text of a font licence would end the comment it stands in");
  return { layout, notes, licence, urls: Object.fromEntries(have.map((f) => [f.key, layout === "file" ? `data:${f.mime};base64,${base64(f.bytes)}` : `${urlBase}${f.name}`])), media: layout === "file" ? [] : [...have.map((f) => ({ path: `${dir}${f.name}`, content: f.bytes })), ...licences.map((l) => ({ path: `${dir}${l.name}`, content: l.content }))] };
}
const soundSlot = (spec: MotionStudioSpec) => spec.slots.find((s) => s.kind === "audio");

/** One page that runs from disk and asks the network for nothing. */
export function exportMotionHtml(spec: MotionStudioSpec, files: MotionAssetFiles = {}, options: { inlineBytes?: number } = {}): MotionExport {
  const shown = [...readMotionMarkup(spec.html).markup.parts.values()].map(({ el }) => `slot:${el.slot}`);
  const p = pack(spec, files, options.inlineBytes ?? MOTION_EXPORT_LIMITS.htmlInlineBytes, "media/", "media/", (key) => Math.max(1, shown.filter((k) => k === key).length)), r = renderMotion(spec, p.urls), slot = soundSlot(spec), sound = slot !== undefined && p.urls[`slot:${slot.id}`] !== undefined;
  const html = pageAround(r, {
    title: spec.title ?? "Motion", sources: p.layout === "file" ? "data:" : "'self' file:", options: { interactive: true, scaleToFit: true },
    css: `html,body{margin:0}body{min-height:100vh;display:grid;place-content:center;justify-items:center;grid-template-columns:minmax(0,1fr)}${sound ? "body>button{margin:12px;padding:8px 14px;font:14px system-ui,sans-serif;cursor:pointer}@media (prefers-reduced-motion:reduce){body>button{display:none}}" : ""}`,
    ...(sound ? { after: '<button type="button" aria-pressed="false">Turn sound on</button>\n' } : {}),
    script: sound
      ? `const sound = document.querySelector("body > button");
const show = (on) => { sound.setAttribute("aria-pressed", String(on)); sound.textContent = on ? "Turn sound off" : "Turn sound on"; };
sound.addEventListener("click", () => { const on = sound.getAttribute("aria-pressed") !== "true"; show(on); player.setMuted(!on); if (on && !player.playing()) player.play({ fromMs: 0 }); });
window.addEventListener("soundblocked", () => show(false));`
      : "",
  });
  if (sound) p.notes.push("Sound starts off. Browsers allow it only after the visitor clicks, so the page has a button for it. With reduced motion the piece is a still, without sound or button.");
  return { layout: p.layout, files: [{ path: "index.html", content: p.licence ? html.replace("<html", () => `<!--\n${p.licence}\n-->\n<html`) : html }, ...p.media], notes: p.notes };
}

// React

const words = (s: string) => s.split(/[^A-Za-z0-9]+/).filter(Boolean);
const upper = (s: string) => s.slice(0, 1).toUpperCase() + s.slice(1);
const TAKEN = ["key", "ref", "children", "className", "style", "muted", "onSoundBlocked"];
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
  const name = new RegExp(`\\b${wish}\\b`).test(`${RUNTIME_TS} ${RUNTIME_LINE_TS} ${RUNTIME_SPLIT_TS} Split CSS DOC React`) ? `${wish}Piece` : wish;
  const slug = name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase(), base = (options.mediaUrl ?? `/motion/${slug}/`).replace(/\/?$/, "/");
  const p = pack(spec, files, options.inlineBytes ?? MOTION_EXPORT_LIMITS.reactInlineBytes, `public/motion/${slug}/`, base);
  const { markup } = readMotionMarkup(spec.html), scope = motionScope(spec), { scope: _scope, ...doc } = compileMotion(spec, markup, scope), sound = soundSlot(spec);

  // A name that every object has, such as valueOf, would find that and never be empty.
  const taken = new Set(TAKEN), prop = (id: string, end = "") => { const [head = "slot", ...rest] = words(id); const raw = head.slice(0, 1).toLowerCase() + head.slice(1) + rest.map(upper).join("") + end; let out = raw; for (let i = 2; taken.has(out) || out in {}; i++) out = `${raw}${i}`; taken.add(out); return out; };
  const shown = new Set([...markup.parts.values()].flatMap(({ el }) => (el.slot === undefined ? [] : [el.slot])));
  const types: string[] = [], text = new Map<string, string>(), media = new Map<string, { src: string; alt?: string }>(), deps: string[] = [];
  const field = (key: string, about: string) => types.push(`  /** ${comment(about)} */\n  ${key}?: string;`);
  const values: string[] = [];
  /** Slots that are hidden while a picture of the original already shows them, with the names of the pictures that do. */
  const behind = new Map<string, Set<string>>();
  for (const [id, hidden] of Object.entries(doc.covered ?? {})) for (const part of hidden) {
    const info = markup.parts.get(part), of = spec.slots.find((s) => s.id === id)?.label ?? id;
    for (const p of info ? partsWithin(info.el) : []) { const slot = markup.parts.get(p)?.el.slot; if (slot !== undefined) behind.set(slot, (behind.get(slot) ?? new Set()).add(of)); }
  }
  const waits = (slot: string, what: string) => { const of = [...(behind.get(slot) ?? [])]; return of.length ? `. Shows once the media of ${of.map((n) => `"${n}"`).join(" and ")} is replaced, because the original's ${what} in it` : ""; };
  for (const s of spec.slots) {
    if (s.kind !== "audio" && !shown.has(s.id)) continue;
    const label = s.label ?? s.id, value = (key: string, fallback: unknown) => { values.push(`    ${key}: props.${key} ?? ${lit(fallback)},`); deps.push(`content.${key}`); };
    if (s.kind === "text") { const key = prop(s.id); text.set(s.id, key); field(key, `${label}${waits(s.id, "words are")}`); value(key, copyOf(spec, { tag: "span", slot: s.id, attrs: [], children: [] })); continue; }
    const src = prop(s.id, "Src"), url = p.urls[`slot:${s.id}`];
    field(src, `${label}: address of ${s.kind === "audio" ? "a sound" : s.kind === "image" ? "an image" : "a video"} file${waits(s.id, "is")}`);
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
      const key = n.slot === undefined ? undefined : text.get(n.slot), value = key === undefined ? lit(n.lines ? n.text : oneLine(n.text)) : n.lines ? `content.${key}` : `oneLine(content.${key})`;
      return n.split ? `${pad}<Split part=${lit(n.split.part)} by=${lit(n.split.by)} text={${value}} />` : `${pad}{${value}}`;
    }
    const open = `${pad}<${n.tag}${n.attrs.map(attr).join("")}`, inside = n.children.map((c) => print(c, `${pad}  `)).filter(Boolean);
    return n.tag === "br" ? `${open} />` : inside.length ? `${open}>\n${inside.join("\n")}\n${pad}</${n.tag}>` : `${open} />`;
  };
  const tree = motionTree(spec, markup, { ...doc, scope }), copies = (n: MotionTree): Extract<MotionTree, { kind: "copy" }>[] => (n.kind === "copy" ? [n] : n.kind === "el" ? n.children.flatMap(copies) : []), said = tree.flatMap(copies);
  const split = said.some((n) => n.split), line = split || said.some((n) => n.slot !== undefined && !n.lines);
  const body = tree.map((n) => print(n, "        ")).join("\n");
  const counts = Object.keys(memberCounts(spec, markup)).map((part) => { const slot = markup.parts.get(part)?.el.slot, key = slot === undefined ? undefined : text.get(slot); return `${lit(part)}: countMembers(${key ? `content.${key}` : lit(copyOf(spec, markup.parts.get(part)!.el))}, ${lit(spec.splits?.[part]?.by)})`; });
  const swapped = [...new Set([...Object.keys(doc.crops), ...Object.keys(doc.covered ?? {})])].flatMap((id) => { const own = media.get(id); return own ? [`props.${own.src} !== undefined ? ${lit(id)} : ""`] : []; });
  const audio = sound ? media.get(sound.id) : undefined, soundLine = audio ? `\n      {content.${audio.src} ? <audio data-media=${lit(sound!.id)} src={content.${audio.src}} preload="auto" /> : null}` : "";

  // The server's page is seen before the script runs, so the piece has to fit a narrow place without it. The player sets the same scale itself.
  const fitCss = `${scope}{container-type:inline-size}\n${scope} .sm-stage{transform:scale(min(1,tan(atan2(100cqw,${spec.width}px))))}`;

  const file = `"use client";
${p.licence ? `\n/*\n${p.licence}\n*/\n` : ""}
import { useEffect, useId, useLayoutEffect, useMemo, useRef } from "react";

export interface ${name}Props {
${types.join("\n")}
}

const CSS = ${lit(`${motionCss(spec, markup, p.urls, scope)}\n${fitCss}`)};

const DOC: Omit<MotionDoc, "scope"> = ${lit(doc)};

const useBrowserLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function ${name}(props: ${name}Props) {
  const id = useId(), root = useRef<HTMLDivElement>(null), player = useRef<MotionHandle | null>(null);
${values.length ? `  const content = {\n${values.join("\n")}\n  };\n` : ""}  // A crop belongs to the picture it was made for, and so do the parts that can be seen in it.
  const swapped = [${swapped.join(", ")}].join(" ");
  const doc = useMemo<MotionDoc>(() => ({ ...DOC, scope: \`[data-motion="\${id}"]\`, crops: Object.fromEntries(Object.entries(DOC.crops).map(([slot, rule]) => [slot, swapped.split(" ").includes(slot) ? { fit: rule.fit, crop: { x: 0, y: 0, width: 1, height: 1 } } : rule]))${doc.covered ? `, covered: Object.fromEntries(Object.entries(DOC.covered ?? {}).filter(([slot]) => !swapped.split(" ").includes(slot)))` : ""} }), [id, swapped]);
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

${split ? SPLIT_TSX : ""}// The player. It is the same code that ran the preview.

${RUNTIME_TS}${line ? `\n${RUNTIME_LINE_TS}` : ""}${split || counts.length ? `\n${RUNTIME_SPLIT_TS}` : ""}
`;
  if (p.layout === "folder") p.notes.push(`Put the public folder in your project, so that the media is served from ${base}.`);
  if (audio) p.notes.push("Sound starts off. Set muted to false from a click; browsers refuse sound before the visitor has acted.");
  if (split) p.notes.push("Split text needs Intl.Segmenter on the server and in the browser, so that both number the letters alike: Node 16, Chrome 87, Safari 14.1, Firefox 125 or later.");
  return { layout: p.layout, files: [{ path: `${name}.tsx`, content: file }, ...p.media], notes: p.notes };
}
