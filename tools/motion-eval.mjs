#!/usr/bin/env node
/**
 * Measures the motion in videos, scores a render against its reference, or compares the motion of two versions of a page.
 *
 *   node tools/motion-eval.mjs measure <video or folder>... [--out <folder>]
 *   node tools/motion-eval.mjs score --reference <video> (--render <video> | --page <html> --size <WxH> --fps <n>)
 *                                    --manifest <json> [--clip <name>] [--measured <json>] [--boxes <json>]
 *                                    [--reused <json>] [--shots s1,s2] [--files <folder>] [--out <folder>]
 *   node tools/motion-eval.mjs score --reference <video> --measured <json> --spec <json> [--files <folder>] [--out <folder>]
 *   node tools/motion-eval.mjs kept --before <html> --after <html> --size <WxH> --fps <n> --parts a,b [--files <folder>]
 *                                   [--out <folder>]
 *
 * A folder means the .mp4, .mov, .webm and .m4v files directly inside it; nothing is looked for elsewhere. Without --out
 * only a summary is printed. A manifest is one ScoreManifest, or a file of several under `clips`, picked by --clip.
 * --boxes holds { reference }, a list of boxes per part name. Parts scored by box need --page: the render's own boxes are
 * taken from the page as it is rendered. --measured is what `measure` saved for the reference; what it left open keeps the
 * verdict from passing. --files is the folder of files the page asks for. With --spec
 * there is no manifest: what to score comes from --measured, and the parts of the spec are found by where they are. Its
 * files are named after what the spec calls them, with a dash for every other sign: slot-photo.png for slot:photo. The
 * fonts the app carries are taken from where they are installed.
 * `kept` never looks at a reference: it says whether a page with new content still moves as the old one did.
 * `score` and `kept` leave with 1 when the answer is no and 2 when there is none. Uses no network.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url)), TSX = join(here, "../packages/agent/node_modules/.bin/tsx");
// The engine is TypeScript with imports Node cannot follow by itself, so this runs once more under tsx.
if (!process.env.STASH_MOTION_EVAL) {
  if (!existsSync(TSX)) { console.error("run pnpm install first: tsx is missing"); process.exit(2); }
  const run = spawnSync(TSX, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, STASH_MOTION_EVAL: "1" } });
  process.exit(run.status ?? 2);
}

const VIDEO = new Set([".mp4", ".mov", ".webm", ".m4v"]), json = (path) => JSON.parse(readFileSync(resolve(path), "utf8"));
const stop = (why) => { console.error(why); process.exit(2); };
const usage = () => stop("usage: motion-eval.mjs measure <video or folder>... | score --reference <video> (--render <video> | --page <html> --size <WxH> --fps <n>) --manifest <json> | score --reference <video> --measured <json> --spec <json> | kept --before <html> --after <html> --size <WxH> --fps <n> --parts a,b; the top of this file lists the options");
let args; try { args = parseArgs({ allowPositionals: true, options: Object.fromEntries(["out", "reference", "render", "manifest", "clip", "boxes", "reused", "shots", "page", "size", "fps", "files", "measured", "spec", "before", "after", "parts"].map((k) => [k, { type: "string" }])) }); } catch (e) { stop(e.message); }
const { values: v, positionals: [command, ...inputs] } = args, engine = await import(new URL("../packages/maker/src/motion-studio/media.ts", import.meta.url).href);
const save = (name, value) => { if (!v.out) return; mkdirSync(resolve(v.out), { recursive: true }); const to = join(resolve(v.out), name); writeFileSync(to, `${JSON.stringify(value, null, 1)}\n`); console.log(`  saved ${to}`); };
const seconds = (since) => ((performance.now() - since) / 1000).toFixed(1), peak = () => `${Math.round(process.resourceUsage().maxRSS / 1024)} MB at most so far, without ffmpeg`;

const TYPES = { ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
const pageOf = (path) => ({ html: readFileSync(resolve(path), "utf8"), files: Object.fromEntries((v.files ? readdirSync(resolve(v.files)) : []).filter((f) => TYPES[extname(f).toLowerCase()]).map((f) => [f, { bytes: readFileSync(join(resolve(v.files), f)), type: TYPES[extname(f).toLowerCase()] }])) });
const frame = () => { const m = /^(\d+)x(\d+)$/.exec(v.size ?? ""), fps = Number(v.fps); if (!m || !(fps > 0)) stop("a page needs --size as 1280x720 and --fps"); return { width: Number(m[1]), height: Number(m[2]), fps }; };
const stem = (path) => basename(path, extname(path));

if (command === "measure") {
  if (!inputs.length) usage();
  const files = inputs.flatMap((i) => { const p = resolve(i); if (!existsSync(p)) stop(`not found: ${i}`); return statSync(p).isDirectory() ? readdirSync(p).filter((f) => VIDEO.has(extname(f).toLowerCase())).sort().map((f) => join(p, f)) : [p]; });
  if (!files.length) stop("no videos there"); let failed = 0; const names = new Map();
  for (const file of files) {
    const began = performance.now();
    try {
      const m = await engine.measureVideo(file);
      console.log(`${basename(file)}: ${m.shots.length} shots, ${m.links.length} links, ${seconds(began)} s, ${peak()}`);
      for (const s of m.shots) { const moves = s.parts.flatMap((p) => p.moves); console.log(`  ${s.id} ${s.startMs}-${s.endMs} ms, ${s.kind}: ${s.parts.length} parts, ${moves.length} moves (${moves.filter((x) => x.curve).length} with a curve), ${s.slots.length} slots, ${s.unmeasured.length} notes on what was not measured; ${s.strategies.map((x) => x.name).join(", ")}`); }
      const name = stem(file), n = (names.get(name) ?? 0) + 1; names.set(name, n); save(`${name}${n > 1 ? `-${n}` : ""}.measure.json`, m);
    } catch (e) { failed++; console.error(`${basename(file)}: could not be measured: ${e.message}`); }
  }
  process.exit(failed ? 2 : 0);
} else if (command === "score" && v.spec) {
  if (!v.reference || !v.measured || v.manifest || v.render || v.page || inputs.length) usage();
  try {
    const { motionAssets, motionFonts } = await import(new URL("../packages/maker/src/motion-studio/index.ts", import.meta.url).href), spec = json(v.spec), plain = (s) => s.replace(/[^a-z0-9]+/gi, "-").toLowerCase(), folder = v.files ? readdirSync(resolve(v.files)) : [], files = {};
    for (const { key } of motionAssets(spec)) { const f = folder.find((n) => TYPES[extname(n).toLowerCase()] && plain(stem(n)) === plain(key)); if (!f) stop(`no file for ${key}: put it in the --files folder as ${plain(key)} with its extension`); files[key] = { bytes: readFileSync(join(resolve(v.files), f)), mime: TYPES[extname(f).toLowerCase()] }; }
    for (const { key, font, file } of motionFonts(spec)) files[key] = { bytes: readFileSync(fileURLToPath(new URL(`../apps/web/node_modules/${font.package}/files/${file}`, import.meta.url))), mime: "font/woff2" };
    const r = await engine.scoreSpec({ reference: resolve(v.reference), measurement: engine.MeasurementSchema.parse(json(v.measured)), spec, files }), { motion, picture, corrections, more, unread, unreadMore } = r.summary, tally = (t, what) => `${t.matched} of ${t.of} ${what} match${t.notMeasured ? `, ${t.notMeasured} not measured` : ""}`;
    console.log(`${r.summary.verdict.replaceAll("_", " ")}: ${tally(motion.moves, "main moves")}; ${tally(motion.parts, "paths")}; the picture ${picture.ok ? "has no fault that measuring can tell" : picture.faults ? `is off in ${picture.faults} places` : "has to be compared by eye"}; ${unread.length + unreadMore} left unread; ${r.seconds.total} s, ${peak()}`);
    for (const line of corrections) console.log(`  ${line}`); if (more) console.log(`  and ${more} more`);
    for (const u of unread) console.log(`  not read: ${u.part ?? "the reference"}, ${u.move ?? (u.kind === "check" ? "whole path" : u.kind)}, ${u.startMs} to ${u.endMs} ms: ${u.why}`); if (unreadMore) console.log(`  and ${unreadMore} more not read`);
    for (const line of r.summary.unchecked ?? []) console.log(`  ${line}`);
    for (const l of r.leftOut) console.log(`  not scored one by one in ${l.shot}: ${l.what}, ${l.reason}`);
    save(`${stem(v.reference)}-against-${stem(v.spec)}.score.json`, r); process.exit(r.score.pass ? 0 : 1);
  } catch (e) { stop(`could not be scored: ${e.message}`); }
} else if (command === "score") {
  if (!v.reference || !v.render === !v.page || !v.manifest || inputs.length) usage();
  try {
    const all = json(v.manifest), one = Array.isArray(all.clips) ? all.clips.find((c) => String(c.clip) === v.clip) : all; if (!one) stop(v.clip ? `the manifest has no clip called ${v.clip}` : "this manifest holds several clips: name one with --clip");
    const began = performance.now(), input = { reference: resolve(v.reference), manifest: engine.ScoreManifestSchema.parse(one), ...(v.measured ? { gaps: engine.gapsOf(engine.MeasurementSchema.parse(json(v.measured))) } : {}), ...(v.boxes ? { boxes: json(v.boxes) } : {}), ...(v.reused ? { reused: json(v.reused) } : {}), ...(v.shots ? { shots: v.shots.split(",") } : {}) }, r = v.page ? await engine.scorePage({ ...input, render: { page: pageOf(v.page), ...frame() } }) : await engine.scoreVideos({ ...input, render: resolve(v.render) });
    console.log(`${r.verdict.replaceAll("_", " ")}: ${r.counts.pass} passed, ${r.counts.miss} missed, ${r.counts.unmeasured} not measured, ${r.counts.excluded} left out; ${seconds(began)} s, ${peak()}`);
    for (const line of r.instructions) console.log(`  ${line}`);
    const from = resolve(v.render ?? v.page); save(`${stem(v.reference)}-against-${basename(dirname(from))}-${stem(from)}.score.json`, r); process.exit(r.pass ? 0 : 1);
  } catch (e) { stop(`could not be scored: ${e.message}`); }
} else if (command === "kept") {
  if (!v.before || !v.after || !v.parts || inputs.length) usage();
  try {
    const r = await engine.checkMotionKept({ before: pageOf(v.before), after: pageOf(v.after), ...frame(), parts: v.parts.split(",") });
    console.log(`the motion ${r.kept ? "is kept" : "is not kept"} (${r.compared})`); for (const line of r.instructions) console.log(`  ${line}`);
    save(`${stem(v.before)}-to-${stem(v.after)}.kept.json`, r); process.exit(r.kept ? 0 : 1);
  } catch (e) { stop(`could not be compared: ${e.message}`); }
} else usage();
