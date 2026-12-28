#!/usr/bin/env node
/**
 * Runs one model provider through the motion transport for real: it starts an open-mode server on temporary data, gives
 * the model a short video and paged measurements, and checks what came back and was stored. Prints one JSON result.
 *
 *   node tools/motion-transport-probe.mjs --provider claude|gpt|gemini|deepseek [--port 5460] [--keep]
 *
 * It uses the operator's own signed-in CLIs (STASH_CLAUDE_BIN, STASH_CODEX_BIN, STASH_AGY_BIN, STASH_DEEPSEEK_BIN).
 * STASH_CHROMIUM_PATH names another headless Chromium when Playwright's own is not installed.
 * The proof is in the data: the number on each frame exists only as pixels, and each measurement page has a code that
 * is nowhere else, so a spec that carries them came from a model that saw the pictures and read the pages. A pass also
 * needs every row's style, copy and both tracks with their sources, and every marker, exactly as measured.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: opt } = parseArgs({ options: { provider: { type: "string" }, port: { type: "string", default: "5460" }, keep: { type: "boolean", default: false } } });
const MODELS = { claude: "claude-opus-5-6", gpt: "gpt-6.3-astra", gemini: "gemini-4-neon-high", deepseek: "deepseek-flash" };
const model = MODELS[opt.provider], port = Number(opt.port), MIN_BYTES = 60_000, RESERVED = [5340, 5341, 5540, 5541, 5542, 5543, 5544, 5545];
if (!model || !Number.isInteger(port) || port < 1024 || port > 65535 || RESERVED.includes(port)) { console.error("usage: motion-transport-probe.mjs --provider claude|gpt|gemini|deepseek [--port n, not a live port] [--keep]"); process.exit(2); }

const root = dirname(dirname(fileURLToPath(import.meta.url))), web = join(root, "apps", "web"), temp = mkdtempSync(join(tmpdir(), "stash-motion-probe-")), base = `http://127.0.0.1:${port}`;
const say = (m) => console.error(`[probe ${opt.provider}] ${m}`), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(join(temp, "home")); mkdirSync(join(temp, "store"));
const settings = {
  STASH_AUTH_MODE: "open", STASH_GEN_PROVIDER: "mock", STASH_CI_NO_LIBRARY: "1", STASH_DATA_HOME: join(temp, "home"), STASH_DB: join(temp, "stash.db"), STASH_CANVAS_DB: join(temp, "canvas.db"), STASH_STORE_MEDIA: join(temp, "store"),
  STASH_INSIGHTS: "0", STASH_INSIGHTS_CATCHUP: "0", STASH_OLLAMA_URL: "off", STASH_WEB_PORT: String(port), STASH_SYNC_URL: "ws://127.0.0.1:9", NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:9", STASH_NEXT_DIST: ".tmp/next-motion-probe",
};
const BINS = ["STASH_CLAUDE_BIN", "STASH_CODEX_BIN", "STASH_AGY_BIN", "STASH_DEEPSEEK_BIN"];
for (const k of Object.keys(process.env)) if (/^(NEXT_PUBLIC_)?STASH_/.test(k) && !BINS.includes(k) && k !== "STASH_CHROMIUM_PATH") delete process.env[k];
Object.assign(process.env, settings);

const makerRequire = createRequire(join(root, "packages", "maker", "package.json")), agentRequire = createRequire(join(root, "packages", "agent", "package.json"));
const { register } = await import(agentRequire.resolve("tsx/esm/api"));
register();
const data = await import(join(root, "packages", "data", "src", "index.ts"));
const { resolveFfmpeg } = await import(makerRequire.resolve("@stash/maker/clip"));

const { motionModelEntry } = await import(join(root, "packages", "schema", "src", "index.ts"));

const FPS = 30, SCENES = 6, W = 960, H = 540, ROWS = 48, PER_PAGE = 8;
/** Six one-second scenes, each a big number set as HTML text. The numbers go nowhere but into the pixels. */
async function makeVideo(file) {
  const ffmpeg = resolveFfmpeg()?.ffmpeg;
  if (!ffmpeg) throw new Error("ffmpeg is not installed");
  const numbers = new Set();
  while (numbers.size < SCENES) numbers.add(String(randomInt(10_000, 100_000)));
  const { chromium } = makerRequire("playwright-core"), dir = join(temp, "frames");
  mkdirSync(dir);
  const browser = await chromium.launch({ headless: true, ...(process.env.STASH_CHROMIUM_PATH ? { executablePath: process.env.STASH_CHROMIUM_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H } });
    for (const [i, n] of [...numbers].entries()) {
      await page.setContent(`<body style="margin:0;display:grid;place-items:center;height:100vh;background:${["#ffffff", "#f3e9d8", "#dcebe4", "#e6e2f3", "#f6dfe0", "#dfe9f6"][i]};font:700 190px Helvetica,Arial,sans-serif;color:#15181c">${n}</body>`);
      await page.screenshot({ path: join(dir, `${i}.png`) });
    }
  } finally { await browser.close(); }
  execFileSync(ffmpeg, ["-v", "error", "-y", "-framerate", "1", "-i", join(dir, "%d.png"), "-vf", `fps=${FPS}`, "-t", String(SCENES), "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "18", file]);
  return [...numbers];
}

const WORDS = "the calm grid keeps every column steady while light moves across paper and glass so a reader can follow each line from left to right without losing the thread of the story or the quiet rhythm that holds these rows together through morning and evening work".split(" ");
const pick = (a) => a[randomInt(a.length)], pad = (n) => String(n).padStart(2, "0");
const copy = (length) => { let s = ""; while (s.length < length) { const w = Array.from({ length: randomInt(9, 16) }, () => pick(WORDS)).join(" "); s += `${s ? " " : ""}${w[0].toUpperCase()}${w.slice(1)}.`; } return s; };
function makeBrief() {
  const rows = Array.from({ length: ROWS }, (_, i) => ({ id: `row-${pad(i + 1)}`, left: 24 + (i % 4) * 232, top: 16 + Math.floor(i / 4) * 42, start: i * 40, text: copy(790) }));
  const pages = [], codes = [];
  for (let p = 0; p * PER_PAGE < ROWS; p++) {
    const code = `page-code-${randomBytes(4).toString("hex")}`;
    codes.push({ t: p * 1000, label: code }); // a page stays below the size at which the server would split it, so each has its own marker
    pages.push([`Marker for this page: t ${p * 1000}, label ${code}`, ...rows.slice(p * PER_PAGE, (p + 1) * PER_PAGE).map((r) => `${r.id}: left ${r.left}px, top ${r.top}px, width 220px, height 40px, font size 11px, wraps. opacity 0 at ${r.start} ms, 1 at ${r.start + 320} ms (ease-out). y 18 at ${r.start} ms, 0 at ${r.start + 420} ms (ease-out). Both measured by brightness fit, error 8 ms.\ncopy: ${r.text}`)].join("\n"));
  }
  const request = [
    "Rebuild this video as one spec, complete and in one submission.",
    `1. The measurement pages list ${ROWS} rows. For every row make a <p> with data-part set to the row's id and data-slot set to the id followed by -text, a style (position absolute, and left, top, width, height and fontSize as numbers), fit wrap, one opacity track and one y track with the measured keys and the measured source (status, method and error as the page gives them), and a text slot that holds its copy word for word.`,
    "2. Every measurement page starts with a marker. Put all of them in markers, with their exact time and label.",
    `3. The video has ${SCENES} scenes of one second. Each shows one large number, and the number is written nowhere but in the picture. Look at the frames at ${Array.from({ length: SCENES }, (_, i) => i * 1000 + 500).join(", ")} ms. For scene n make a <p> with data-part scene-n and data-slot scene-n-text, a style of your own with a width, a height and a fontSize, fit shrink, and put the digits you see in that text slot. If you cannot see the picture, write the word unseen there: a guess is worse than that.`,
    `The finished spec is larger than ${MIN_BYTES} bytes. Do not shorten, sample or summarise any row.`,
  ].join("\n");
  return { request, pages, codes, rows };
}

/** What is wrong with each row of the spec, by row id; a row that matches its measurements is not listed. */
function rowProblems(spec, rows) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b), out = {};
  for (const r of rows) {
    const style = spec?.styles?.[r.id] ?? {}, want = { position: "absolute", left: r.left, top: r.top, width: 220, height: 40, fontSize: 11 }, wrong = Object.keys(want).filter((k) => style[k] !== want[k]).map((k) => `style ${k}`);
    if (spec?.slots.find((s) => s.id === `${r.id}-text`)?.value !== r.text) wrong.push("copy");
    if (spec?.fit?.[r.id]?.mode !== "wrap") wrong.push("fit");
    for (const [prop, keys] of [["opacity", [[r.start, 0], [r.start + 320, 1]]], ["y", [[r.start, 18], [r.start + 420, 0]]]]) {
      const found = (spec?.tracks ?? []).filter((t) => t.target.part === r.id && t.prop === prop);
      // The ease of a key is how the value arrives there, so the first key's says nothing.
      if (found.length !== 1 || !same(found[0].keys.map((k) => [k.t, k.v]), keys) || found[0].keys[1]?.ease !== "ease-out") wrong.push(`track ${prop}`);
      const source = found[0]?.source;
      if (source?.status !== "measured" || !source.method || source.error?.value !== 8 || source.error.unit !== "ms") wrong.push(`source of ${prop}`);
    }
    if (wrong.length) out[r.id] = wrong;
  }
  return out;
}

const get = async (path, init) => { const r = await fetch(base + path, { ...init, headers: { "content-type": "application/json", ...init?.headers } }), body = await r.json().catch(() => null); if (!r.ok) throw new Error(`${path} answered ${r.status}: ${body?.error ?? ""}`); return body; };
let server = null, runId = null;
const stopServer = async () => {
  if (!server?.pid) return;
  const pid = server.pid, gone = new Promise((r) => server.once("exit", r)), signal = (s) => { try { process.kill(-pid, s); } catch { /* gone */ } };
  signal("SIGTERM"); await Promise.race([gone, sleep(8000)]); signal("SIGKILL"); server = null;
};
async function close() {
  if (runId) await get(`/api/motion/runs/${runId}`, { method: "DELETE" }).catch(() => undefined);
  await stopServer();
  if (opt.keep) say(`kept ${temp}`); else rmSync(temp, { recursive: true, force: true });
}
for (const s of ["SIGINT", "SIGTERM"]) process.once(s, () => { void close().finally(() => process.exit(130)); });

const result = { provider: opt.provider, model, passed: false };
try {
  if (await fetch(base).then(() => true, () => false)) throw new Error(`port ${port} is in use`);
  const log = openSync(join(temp, "server.log"), "w"), next = createRequire(join(web, "package.json")).resolve("next/dist/bin/next");
  server = spawn(process.execPath, [next, "dev", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: web, env: process.env, stdio: ["ignore", log, log], detached: true });
  say(`server starting on ${port}`);
  const readyBy = Date.now() + 180_000;
  let info = null;
  while (!info) { if (server.exitCode !== null || Date.now() > readyBy) throw new Error("the server did not start"); info = await get("/api/motion/models").catch(() => null); if (!info) await sleep(1000); }
  const entry = info.models.find((m) => m.id === model);
  if (!entry.available) throw new Error(`not available: ${entry.reason}`);

  const scope = data.ensurePersonalOwner(data.getIdentityStore()), store = new data.MotionStore(data.getStore(scope)), clip = join(temp, "clip.mp4");
  const numbers = await makeVideo(clip), brief = makeBrief(), file = data.saveUpload(readFileSync(clip), data.getStore(scope)).path;
  if (numbers.some((n) => JSON.stringify([brief.request, brief.pages, file]).includes(n))) throw new Error("a frame number leaked into the text; run the probe again");
  const project = store.createProject({ title: "Transport probe", request: brief.request, brief: brief.pages, source: { file, width: W, height: H, durationMs: SCENES * 1000, fps: FPS } });
  await get("/api/motion/call", { method: "POST", body: "{}" }).catch(() => undefined); // compiles the route before the clock starts

  ({ runId } = await get("/api/motion/runs", { method: "POST", body: JSON.stringify({ projectId: project.id, model, baseRevision: 0 }) }));
  say("run started");
  const endBy = Date.now() + motionModelEntry(model).maxMs + 60_000;
  let state = null, seen = 0;
  for (;;) {
    state = await get(`/api/motion/runs/${runId}`).catch((e) => { if (Date.now() > endBy) throw e; return state; });
    for (const c of state?.report?.calls.slice(seen) ?? []) { seen++; say(`${Math.round(c.atMs / 1000)} s ${c.tool}`); }
    // A server that started again has no live report; the stored run still says how it ended.
    if (state && (state.report ? state.report.settledAt : state.run.status !== "running")) break;
    if (Date.now() > endBy) throw new Error("the run was not over in its own time limit and a minute more");
    await sleep(1000);
  }
  runId = null;
  const { run } = state, report = state.report ?? { calls: [], callsTotal: 0, imagesOpened: 0, answer: "", missing: true }, version = store.version(project.id, store.project(project.id).revision), spec = version ? JSON.parse(version.specJson) : null;
  const slot = (id) => spec?.slots.find((s) => s.id === id)?.value ?? null, read = numbers.map((_, i) => slot(`scene-${i + 1}-text`)), counts = {};
  for (const c of report.calls) { const n = (counts[c.tool] ??= { calls: 0, failed: 0 }); n.calls++; if (c.ok === false) n.failed++; }
  const secs = (a, b) => (a && b ? Math.round((b - a) / 100) / 10 : null);
  const frames = { shown: numbers, read, right: read.filter((r, i) => r === numbers[i]).length, of: SCENES }, pages = { read: brief.codes.filter((c) => spec?.markers.some((m) => m.label === c.label && m.t === c.t)).length, of: brief.codes.length };
  const wrong = rowProblems(spec, brief.rows), rows = { exact: ROWS - Object.keys(wrong).length, of: ROWS, wrong };
  Object.assign(result, {
    status: run.status, stored: report.stored, error: report.error, lastRefused: report.lastRefused, exit: report.exit, reportMissing: report.missing === true, given: { pagesNeeded: run.pagesNeeded.length, pagesRead: run.pagesRead.length, sheets: run.framesSeen.length }, imagesSeen: frames.right === SCENES, frames, pagesRead: pages, rowsExact: rows, storedBytes: version?.bytes ?? 0, storedRevision: version?.revision ?? 0, parts: spec ? Object.keys(spec.styles).length : 0, tracks: spec?.tracks.length ?? 0,
    seconds: { total: secs(report.startedAt, report.finishedAt), prepare: secs(report.startedAt, report.launchedAt), work: secs(report.launchedAt, report.finishedAt), cleanup: secs(report.finishedAt, report.settledAt) },
    toolCalls: report.callsTotal, tools: counts, timeline: report.calls, imagesOpened: report.imagesOpened, answer: report.answer.slice(0, 400),
  });
  result.passed = run.status === "done" && !report.missing && !report.error && result.imagesSeen && pages.read === pages.of && rows.exact === ROWS && result.storedBytes >= MIN_BYTES;
  if (opt.keep) writeFileSync(join(temp, "result.json"), JSON.stringify({ ...result, spec }));
} catch (e) { result.problem = e instanceof Error ? e.message : String(e); }
await close();
console.log(JSON.stringify(result, null, 2));
process.exit(result.passed ? 0 : 1);
