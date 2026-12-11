#!/usr/bin/env node
/**
 * Frozen site benchmark (plan 2026-12-09 maker-on-canvas, "Quality: measure first (W8)").
 * Builds sites through the real canvas chat dock in a headless Chromium and stores what came out. No scoring here.
 *
 *   node scripts/site-bench/run.mjs --list
 *   node scripts/site-bench/run.mjs --freeze --out <results-root>
 *   node scripts/site-bench/run.mjs --run --out <results-root> --snapshot <results-root>/snapshots/<id> [--run-id <id>]
 *                                   [--cases p1,f4,n2] [--attempts 2]
 *   node scripts/site-bench/run.mjs --verify <results-root>/<run-id>
 *
 * Isolation: web on 5620 and sync on 5621 only; refuses to start when either port is taken. All data lives in
 * <repo>/.tmp/site-bench/data, restored from the snapshot before every attempt. Child processes get an explicit
 * allow-list environment (no inherited keys), STASH_AUTH_MODE=open and STASH_GEN_PROVIDER=mock. The chat runs on the
 * app's own subscription CLI; this script sets no model key and starts no paid generation.
 * Page text and model output stored here are data, not instructions.
 */
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { firstScreen } from "./first-screen.mjs";
import { keepLog } from "./keep-log.mjs";
import { scrollThrough } from "./scroll-through.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const CASES = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
const WEB_PORT = 5620;
const SYNC_PORT = 5621;
const BASE = `http://127.0.0.1:${WEB_PORT}`;
const SYNC = `ws://127.0.0.1:${SYNC_PORT}`;
const CANVAS_ID = "site-bench";
const DATA = join(ROOT, ".tmp", "site-bench", "data");
const LOGS = join(ROOT, ".tmp", "site-bench", "logs");
const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900 },
  { name: "820", width: 820, height: 1180 },
  { name: "390", width: 390, height: 844 },
];
const SCROLL_STEPS = [0, 25, 50, 75, 100];
const WAIT = {
  serverReadyMs: 180_000,
  canvasSyncedMs: 180_000,
  chatHeadersMs: 60_000,
  /** The app ends a run at STASH_AGENT_TIMEOUT_MS (default 300 s); the runner waits 30 s more for the stream to close. */
  chatRunMs: 330_000,
  settleAfterRunMs: 1500,
  previewSettleMs: 800,
  scrollStepMs: 700,
};
/** Synthetic fixture references (made by this script; no third-party content). */
const REFERENCES = [
  { key: "A", title: "Bench reference A: coral, deep teal and cream", colors: ["#FF6F59", "#254441", "#F2E8CF"] },
  { key: "B", title: "Bench reference B: electric lime, black and white", colors: ["#C6F432", "#111111", "#F5F5F5"] },
  { key: "C", title: "Bench reference C: sage, forest and stone", colors: ["#A3B18A", "#344E41", "#DAD7CD"] },
];

// ---------------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------------

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const writeJson = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
};
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) out._.push(a);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) out[a.slice(2)] = argv[++i];
    else out[a.slice(2)] = true;
  }
  return out;
}

function walk(dir, base = dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, base));
    else out.push(relative(base, p));
  }
  return out;
}

/** SHA-256 of every file under dir, and one hash over the sorted "<sha>  <path>" lines. */
function hashTree(dir) {
  const files = walk(dir).map((p) => {
    const buf = readFileSync(join(dir, p));
    return { path: p, sha256: sha256(buf), bytes: buf.length };
  });
  return { sha256: sha256(files.map((f) => `${f.sha256}  ${f.path}\n`).join("")), files };
}

function git(...a) {
  try {
    return execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function claudeVersion() {
  try {
    return execFileSync("claude", ["--version"], { env: childEnv(), encoding: "utf8", timeout: 20_000 }).trim();
  } catch {
    return "unknown (claude --version failed)";
  }
}

/** A plain RGB PNG of vertical colour bands (no dependency). */
function bandsPng(width, height, hexes) {
  const rgb = hexes.map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const c = rgb[Math.min(rgb.length - 1, Math.floor((x / width) * rgb.length))];
      raw.set(c, y * row + 1 + x * 3);
    }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------------------------------------------------

/** Only these keys reach the app; nothing else from this shell (no keys, no live sync address, no paid-run opt-in). */
function childEnv(extra = {}) {
  const keep = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "SHELL", "TERM", "CLAUDE_CONFIG_DIR", "STASH_DATA_HOME"];
  const out = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && (keep.includes(k) || /^LC_[A-Z_]+$/.test(k))) out[k] = v;
  return { ...out, ...extra };
}

function appEnv() {
  return childEnv({
    STASH_AUTH_MODE: "open",
    STASH_GEN_PROVIDER: "mock",
    STASH_DB: join(DATA, "stash.db"),
    STASH_CANVAS_DB: join(DATA, "canvas.db"),
    STASH_STORE_MEDIA: join(DATA, "store"),
    STASH_WEB_PORT: String(WEB_PORT),
    STASH_SYNC_PORT: String(SYNC_PORT),
    STASH_SYNC_ORIGINS: `http://127.0.0.1:${WEB_PORT},http://localhost:${WEB_PORT}`,
    // Unset, both fall back to ws://127.0.0.1:5331 (canvas/index.ts, canvas-peer.ts): point them at this run's sync.
    STASH_SYNC_URL: SYNC,
    NEXT_PUBLIC_STASH_SYNC_URL: SYNC,
    STASH_NEXT_DIST: ".tmp/next-site-bench",
    NODE_ENV: "development",
  });
}

const portOpen = (port) =>
  new Promise((ok) => {
    const s = connect({ host: "127.0.0.1", port });
    s.once("connect", () => (s.destroy(), ok(true)));
    s.once("error", () => ok(false));
  });

let servers = [];
/**
 * Set by --run to the run folder. logs/<name>.log is rewritten at every fresh start, so each server's output is also
 * appended to <run>/server-<name>.log, one header per start in entry order: the next tool_violation is named (ENG-865).
 */
let keepLogsIn = null;

async function startServers() {
  for (const port of [WEB_PORT, SYNC_PORT]) if (await portOpen(port)) throw new Error(`port ${port} is already in use; stop that process first`);
  mkdirSync(LOGS, { recursive: true });
  const env = appEnv();
  const start = (name, cmd, argv, cwd) => {
    const out = join(LOGS, `${name}.log`);
    const fd = { stdio: ["ignore", "pipe", "pipe"] };
    // detached: the child leads its own process group, so stopServers ends it and its children by that PID only.
    const child = spawn(cmd, argv, { cwd, env, detached: true, ...fd });
    servers.push({ name, child }); // registered before any write, so stopServers can always end it
    const lines = [];
    const keep = keepLog(keepLogsIn && join(keepLogsIn, `server-${name}.log`));
    keep(`--- ${name} started ${new Date().toISOString()}\n`);
    const take = (c) => {
      lines.push(c.toString());
      writeFileSync(out, lines.join(""));
      keep(c);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    return child;
  };
  start("sync", join(ROOT, "apps/sync/node_modules/.bin/tsx"), ["src/index.ts"], join(ROOT, "apps/sync"));
  start("web", process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(WEB_PORT)], join(ROOT, "apps/web"));
  const until = Date.now() + WAIT.serverReadyMs;
  for (;;) {
    if (Date.now() > until) throw new Error("servers did not become ready in time (see .tmp/site-bench/logs)");
    for (const s of servers) if (s.child.exitCode !== null) throw new Error(`${s.name} exited with ${s.child.exitCode} (see .tmp/site-bench/logs)`);
    try {
      if ((await portOpen(SYNC_PORT)) && (await fetch(`${BASE}/api/agent/models`)).ok) return servers.map((s) => ({ name: s.name, pid: s.child.pid }));
    } catch {
      /* not up yet */
    }
    await sleep(1000);
  }
}

async function stopServers() {
  for (const { child } of servers) {
    if (child.exitCode !== null) continue;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  for (const { child } of servers) {
    for (let i = 0; i < 100 && child.exitCode === null && child.signalCode === null; i++) await sleep(100);
    if (child.exitCode === null && child.signalCode === null)
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* gone */
      }
  }
  servers = [];
  for (let i = 0; i < 50 && ((await portOpen(WEB_PORT)) || (await portOpen(SYNC_PORT))); i++) await sleep(200);
}

async function api(path, init = {}) {
  const res = await fetch(BASE + path, init);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path}: ${res.status} ${typeof body === "string" ? body.slice(0, 200) : JSON.stringify(body).slice(0, 200)}`);
  return body;
}
const postJson = (path, body) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// ---------------------------------------------------------------------------------------------------------------------
// Fixture snapshot
// ---------------------------------------------------------------------------------------------------------------------

async function freeze(outRoot) {
  rmSync(DATA, { recursive: true, force: true });
  mkdirSync(join(DATA, "store"), { recursive: true });
  await startServers();
  const references = [];
  try {
    await postJson("/api/canvases", { id: CANVAS_ID, title: "Site bench" });
    for (const r of REFERENCES) {
      const png = bandsPng(960, 600, r.colors);
      const form = new FormData();
      form.append("file", new Blob([png], { type: "image/png" }), `bench-reference-${r.key.toLowerCase()}.png`);
      const up = await api("/api/uploads", { method: "POST", body: form });
      const made = await postJson("/api/items", {
        kind: "image",
        title: r.title,
        summary: "Synthetic site-bench fixture: colour bands made by scripts/site-bench/run.mjs.",
        tags: ["site-bench-fixture"],
        colors: r.colors,
        owned: true,
        payload: { media: up.media, width: 960, height: 600 },
      });
      references.push({ key: r.key, id: made.item.id, title: r.title, colors: r.colors, fixture: true, rights: made.item.rights ?? "owned (synthetic fixture)" });
    }
  } finally {
    await stopServers();
  }
  const tree = hashTree(DATA);
  const dir = join(outRoot, "snapshots", tree.sha256.slice(0, 12));
  rmSync(dir, { recursive: true, force: true });
  cpSync(DATA, join(dir, "files"), { recursive: true });
  writeJson(join(dir, "snapshot.json"), {
    id: tree.sha256.slice(0, 12),
    sha256: tree.sha256,
    createdAt: new Date().toISOString(),
    head: git("rev-parse", "HEAD"),
    canvasId: CANVAS_ID,
    references,
    files: tree.files,
  });
  log(`snapshot ${tree.sha256} -> ${relative(outRoot, dir)}`);
  return dir;
}

function restore(snapshotDir) {
  const meta = JSON.parse(readFileSync(join(snapshotDir, "snapshot.json"), "utf8"));
  rmSync(DATA, { recursive: true, force: true });
  cpSync(join(snapshotDir, "files"), DATA, { recursive: true });
  const got = hashTree(DATA).sha256;
  if (got !== meta.sha256) throw new Error(`restored data hash ${got} does not match snapshot ${meta.sha256}`);
  return meta;
}

// ---------------------------------------------------------------------------------------------------------------------
// Browser: the real dock
// ---------------------------------------------------------------------------------------------------------------------

async function openCanvas(browser, errors) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`canvas page error: ${String(e.message).slice(0, 300)}`));
  await page.goto(`${BASE}/canvas/${CANVAS_ID}`, { waitUntil: "domcontentloaded", timeout: WAIT.canvasSyncedMs });
  await page.getByTestId("canvas-status").filter({ hasText: "Synced" }).waitFor({ timeout: WAIT.canvasSyncedMs });
  return { context, page };
}

async function composer(page) {
  const box = page.getByTestId("agent-composer");
  if (await box.isVisible().catch(() => false)) return box;
  const toggle = page.getByTestId("agent-dock-toggle");
  if (await toggle.isVisible().catch(() => false)) await toggle.click();
  else await page.getByTestId("agent-pill").click();
  await box.waitFor({ state: "visible", timeout: 15_000 });
  return box;
}

/** Type the message into the dock and send it; returns the request the dock made and the whole NDJSON answer. */
async function sendChat(page, text) {
  const box = await composer(page);
  await box.fill(text);
  const reqP = page.waitForRequest((r) => r.url().endsWith("/api/agent/chat") && r.method() === "POST", { timeout: WAIT.chatHeadersMs });
  const resP = page.waitForResponse((r) => r.url().endsWith("/api/agent/chat") && r.request().method() === "POST", { timeout: WAIT.chatHeadersMs });
  const t0 = Date.now();
  await page.getByTestId("agent-send").click();
  const req = await reqP;
  let request = null;
  try {
    request = JSON.parse(req.postData() ?? "null");
  } catch {
    request = null;
  }
  const res = await resP;
  const body = await Promise.race([res.text().then((t) => ({ t })), sleep(WAIT.chatRunMs).then(() => null)]);
  const elapsedMs = Date.now() - t0;
  if (!body) {
    await page.getByTestId("agent-stop").click().catch(() => undefined);
    return { request, status: res.status(), ndjson: "", events: [], elapsedMs, timedOut: true };
  }
  const events = body.t
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { type: "unparsed" };
      }
    });
  await sleep(WAIT.settleAfterRunMs);
  return { request, status: res.status(), ndjson: body.t, events, elapsedMs, timedOut: false };
}

function summarizeEvents(events) {
  const start = events.find((e) => e.type === "start");
  const done = events.find((e) => e.type === "done");
  const calls = events.filter((e) => e.type === "tool_call");
  const results = events.filter((e) => e.type === "tool_result");
  return {
    conversationId: start?.conversationId ?? done?.conversationId ?? null,
    runId: start?.runId ?? null,
    model: start?.model ?? null,
    provider: start?.provider ?? null,
    inspiration: start?.inspiration ?? null,
    toolCalls: calls.map((e) => e.name),
    toolResults: results.map((e) => ({ name: e.name, ok: e.ok, summary: String(e.summary ?? "").slice(0, 300), error: e.error ?? null })),
    assistantText: events.filter((e) => e.type === "text").map((e) => e.text),
    errorEvents: events.filter((e) => e.type === "error").map((e) => ({ code: e.code ?? null, message: String(e.message ?? "").slice(0, 300) })),
    finished: !!done,
    turns: { user: 1, assistantTexts: events.filter((e) => e.type === "text").length, toolCalls: calls.length },
  };
}

/** World point under a screen point of the canvas page (viewport x/y is the screen position of the world origin). */
async function worldAt(page, sx, sy) {
  const vp = await page.evaluate(() => window.stash?.canvas?.viewport() ?? null);
  if (!vp) throw new Error("window.stash.canvas is not installed on the canvas page");
  return { x: Math.round((sx - vp.x) / vp.zoom), y: Math.round((sy - vp.y) / vp.zoom) };
}

// place() only knows items the library tray has listed, so list the references in the tray first (the UI path).
async function listInTray(page, refs) {
  await page.getByTestId("canvas-tool-tray").click();
  await page.getByTestId("canvas-tray-search").fill("Bench reference");
  for (const r of refs) await page.getByTestId(`canvas-tray-add-${r.id}`).waitFor({ state: "attached", timeout: 30_000 });
  await page.getByTestId("canvas-tray-close").click();
  await sleep(300);
}

async function placeReferences(page, refs) {
  await listInTray(page, refs);
  const nodes = [];
  for (const [i, r] of refs.entries()) {
    const at = await worldAt(page, 160 + i * 300, 170);
    const nodeId = await page.evaluate(({ id, at }) => window.stash.canvas.place(id, at), { id: r.id, at });
    nodes.push({ ref: r.key, itemId: r.id, nodeId, at });
  }
  for (const n of nodes) await page.getByTestId(`canvas-node-${n.nodeId}`).waitFor({ state: "visible", timeout: 30_000 });
  return nodes;
}

async function clickNodes(page, nodes) {
  for (const [i, n] of nodes.entries()) await page.getByTestId(`canvas-node-${n.nodeId}`).click({ modifiers: i ? ["Shift"] : [] });
  await sleep(300);
}

async function selectSiteElement(page, frameId) {
  await page.getByTestId("canvas-tool-fit").click();
  await sleep(600);
  await page.getByTestId(`maker-frame-label-${frameId}`).click();
  const frameEl = page.locator('iframe[data-testid^="site-preview-"]').first();
  await frameEl.waitFor({ state: "visible", timeout: 30_000 });
  const testId = await frameEl.getAttribute("data-testid");
  const inner = page.frameLocator(`[data-testid="${testId}"]`);
  for (const tag of ["h1", "h2"]) {
    const el = inner.locator(`${tag}[data-stash-id]`).first();
    if (await el.count().catch(() => 0)) {
      await el.waitFor({ state: "visible", timeout: 15_000 });
      await el.click();
      await sleep(500);
      return { preview: testId, tag };
    }
  }
  throw new Error("no h1 or h2 with data-stash-id in the site preview");
}

// ---------------------------------------------------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------------------------------------------------

async function siteMakes() {
  const { makes } = await api(`/api/makes?canvasId=${CANVAS_ID}`);
  const out = {};
  for (const m of makes.filter((m) => m.makeType === "site")) out[m.id] = m.rev ?? null;
  return out;
}

function revDirOf(makeId, rev) {
  const want = join("makes", makeId, "site", `r${rev}`);
  const hit = walk(join(DATA, "store")).find((p) => dirname(p).endsWith(want));
  return hit ? join(DATA, "store", dirname(hit)) : null;
}

const ATTR = (tag, name) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? (m[2] ?? m[3] ?? "") : null;
};

function linkCheck(pages, htmlByFile) {
  const files = new Set(pages.map((p) => p.file));
  const ids = Object.fromEntries(Object.entries(htmlByFile).map(([f, h]) => [f, new Set([...h.matchAll(/\sid\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]))]));
  const out = [];
  for (const [file, html] of Object.entries(htmlByFile)) {
    for (const m of html.matchAll(/<a\b[^>]*>/gi)) {
      const href = ATTR(m[0], "href");
      let target = href;
      let resolves;
      if (href === null || href.trim() === "" || href.trim() === "#") resolves = "no target";
      else if (/^(https?:)?\/\//i.test(href)) resolves = "external, not fetched";
      else if (/^(mailto|tel):/i.test(href)) resolves = "mail or phone, not fetched";
      else {
        const [pathPart, anchor] = href.split("#");
        const p = pathPart.replace(/^\.?\//, "");
        const page = p === "" ? file : [p, `${p}.html`, p.replace(/\/$/, "") + ".html", p.replace(/\/$/, "/index.html")].find((c) => files.has(c)) ?? null;
        target = page ? `${page}${anchor ? "#" + anchor : ""}` : href;
        if (!page) resolves = "no such page";
        else if (anchor && !ids[page]?.has(anchor)) resolves = "no such anchor";
        else resolves = "yes";
      }
      out.push({ page: file, href, target, resolves });
    }
  }
  return out;
}

/** Copies the rev's files and takes the screenshots. Paths returned are relative to runDir. */
/** HTML and CSS of every rev one chat made before its final one (the next restore deletes them). */
function copyIntermediateRevs(runDir, dir, makeId, fromRev, toRev) {
  const out = [];
  for (let rev = fromRev + 1; rev < toRev; rev++) {
    const src = revDirOf(makeId, rev);
    const files = [];
    if (src)
      for (const f of walk(src).filter((f) => /\.(html|css)$/.test(f))) {
        const rel = join(dir, "revs", `r${rev}`, f);
        mkdirSync(dirname(join(runDir, rel)), { recursive: true });
        cpSync(join(src, f), join(runDir, rel));
        files.push(rel);
      }
    out.push({ rev, found: !!src, files });
  }
  return out;
}

async function captureRev(browser, runDir, dir, makeId, motion) {
  const state = await api(`/api/makes/${makeId}/site`);
  const rev = state.rev;
  const abs = join(runDir, dir);
  mkdirSync(join(abs, "html"), { recursive: true });
  mkdirSync(join(abs, "shots"), { recursive: true });
  const src = revDirOf(makeId, rev);
  const html = [];
  const htmlByFile = {};
  if (src)
    for (const f of walk(src).filter((f) => /\.(html|css)$/.test(f))) {
      mkdirSync(dirname(join(abs, "html", f)), { recursive: true });
      cpSync(join(src, f), join(abs, "html", f));
      html.push(join(dir, "html", f));
      if (f.endsWith(".html") && !f.includes("/")) htmlByFile[f] = readFileSync(join(src, f), "utf8");
    }
  const links = linkCheck(state.pages, htmlByFile);
  writeJson(join(abs, "links.json"), links);
  writeJson(join(abs, "site-state.json"), state);
  const shots = [];
  const scroll = [];
  const previewErrors = [];
  const firstScreenChecks = [];
  const context = await browser.newContext({ deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    page.on("pageerror", (e) => previewErrors.push(String(e.message).slice(0, 300)));
    page.on("console", (m) => m.type() === "error" && previewErrors.push(m.text().slice(0, 300)));
    for (const p of state.pages) {
      const name = p.file.replace(/\.html$/, "");
      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.goto(`${BASE}/makes/site/${makeId}/${rev}/${p.file}`, { waitUntil: "load", timeout: 60_000 });
        await page.evaluate(() => document.fonts?.ready).catch(() => undefined);
        await sleep(WAIT.previewSettleMs);
        // RUBRIC.md "Functional checks", first screen: before any scroll, at 1440 and 390. A fail is recorded, never fatal.
        if (vp.name === "1440" || vp.name === "390")
          firstScreenChecks.push({ page: p.file, viewport: vp.name, ...(await firstScreen(page).catch((e) => ({ pass: false, reason: `check failed: ${String(e?.message ?? e).slice(0, 200)}` }))) });
        const shot = async (kind, fullPage) => {
          const rel = join(dir, "shots", `${name}-${vp.name}-${kind}.png`);
          await page.screenshot({ path: join(runDir, rel), fullPage });
          shots.push(rel);
        };
        await shot("first", false);
        // The full shot comes after the motion frames, so its scroll-through cannot fire their one-time reveals early.
        if (motion && vp.name === "1440" && (p.file === "index.html" || state.pages.length === 1)) {
          for (const pct of SCROLL_STEPS) {
            await page.evaluate((f) => window.scrollTo(0, (document.documentElement.scrollHeight - window.innerHeight) * f), pct / 100);
            await sleep(WAIT.scrollStepMs);
            const rel = join(dir, "shots", `${name}-1440-scroll-${String(pct).padStart(3, "0")}.png`);
            await page.screenshot({ path: join(runDir, rel) });
            scroll.push(rel);
          }
        }
        await scrollThrough(page); // entry reveals fire on scroll; a visitor sees them (added 2026-12-10)
        await shot("full", true);
      }
    }
  } finally {
    await context.close();
  }
  return {
    makeId,
    rev,
    frameId: state.frameId,
    pages: state.pages,
    versions: state.versions.map((v) => ({ rev: v.rev, kind: v.kind, note: v.note, warnings: v.warnings })),
    revDirFound: !!src,
    html,
    shots,
    scroll,
    links: join(dir, "links.json"),
    linkSummary: links.reduce((a, l) => ((a[l.resolves] = (a[l.resolves] ?? 0) + 1), a), {}),
    previewErrors,
    firstScreen: firstScreenChecks,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Attempts
// ---------------------------------------------------------------------------------------------------------------------

async function runOne({ browser, page, runDir, id, kind, caseId, attempt, text, motion, before, setup }) {
  const dir = id;
  const entry = { id, kind, case: caseId, attempt, prompt: text, startedAt: new Date().toISOString(), setup: setup ?? null, status: "running", errors: [] };
  mkdirSync(join(runDir, dir), { recursive: true });
  const t0 = Date.now();
  try {
    const chat = await sendChat(page, text);
    entry.chatElapsedMs = chat.elapsedMs;
    entry.timedOut = chat.timedOut;
    entry.httpStatus = chat.status;
    entry.requestContext = chat.request?.context ?? null;
    entry.requestModel = chat.request?.model ?? null;
    writeFileSync(join(runDir, dir, "chat.ndjson"), chat.ndjson);
    entry.chatLog = join(dir, "chat.ndjson");
    Object.assign(entry, summarizeEvents(chat.events));
    entry.errors.push(...entry.errorEvents.map((e) => `chat error ${e.code}: ${e.message}`));
    for (const r of entry.toolResults.filter((r) => !r.ok)) entry.errors.push(`tool ${r.name} failed: ${r.error ?? r.summary}`);
    const after = await siteMakes();
    const touched = Object.keys(after).filter((m) => before[m] !== after[m]);
    entry.makesBefore = before;
    entry.makesAfter = after;
    entry.captures = [];
    for (const m of touched) {
      const capture = await captureRev(browser, runDir, join(dir, m), m, motion);
      capture.intermediateRevs = copyIntermediateRevs(runDir, join(dir, m), m, before[m] ?? 0, capture.rev);
      entry.captures.push(capture);
    }
    entry.finalRevisions = entry.captures.map((c) => ({ makeId: c.makeId, rev: c.rev }));
    entry.status = chat.timedOut ? "timeout" : !entry.finished ? "failed" : entry.captures.length ? "site" : "no-site";
    return { entry, after };
  } catch (e) {
    entry.status = "failed";
    entry.errors.push(`runner: ${String(e?.message ?? e).slice(0, 500)}`);
    await page.screenshot({ path: join(runDir, dir, "failure-canvas.png") }).catch(() => undefined);
    if (existsSync(join(runDir, dir, "failure-canvas.png"))) entry.failureShot = join(dir, "failure-canvas.png");
    return { entry, after: before };
  } finally {
    entry.elapsedMs = Date.now() - t0;
    log(`${id}: ${entry.status} in ${Math.round(entry.elapsedMs / 1000)} s${entry.errors.length ? " (" + entry.errors.length + " errors)" : ""}`);
  }
}

/** One fresh start: restore the snapshot, start the servers, open the canvas in a new browser context. */
async function fresh(ctx) {
  await stopServers();
  const meta = restore(ctx.snapshotDir);
  ctx.pids = await startServers();
  const errors = [];
  const { context, page } = await openCanvas(ctx.browser, errors);
  return { meta, context, page, errors };
}

async function run(opts) {
  const { chromium } = await import(join(ROOT, "packages/maker/node_modules/playwright-core/index.mjs"));
  const snapshotDir = resolve(opts.snapshot);
  const snap = JSON.parse(readFileSync(join(snapshotDir, "snapshot.json"), "utf8"));
  const runId = opts["run-id"] ?? `run-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
  const runDir = join(resolve(opts.out), runId);
  if (existsSync(join(runDir, "manifest.json"))) throw new Error(`run ${runId} already exists; results are never replaced`);
  mkdirSync(runDir, { recursive: true });
  keepLogsIn = runDir;
  const only = opts.cases ? new Set(String(opts.cases).split(",")) : null;
  const want = (id) => !only || only.has(id);
  const attempts = Number(opts.attempts ?? 2);
  const browser = await chromium.launch({ headless: true });
  const manifest = {
    runId,
    createdAt: new Date().toISOString(),
    baselineHead: { worktreeHead: git("rev-parse", "HEAD"), productBranch: "feat/stash-house-v2", productBranchHead: git("rev-parse", "feat/stash-house-v2"), productCodeDiffFromBranch: git("diff", "--stat", "feat/stash-house-v2", "HEAD", "--", "apps", "packages") || "none" },
    snapshot: { id: snap.id, sha256: snap.sha256, canvasId: snap.canvasId },
    references: snap.references,
    prompts: CASES.prompts,
    followUps: CASES.followUps,
    negatives: CASES.negatives,
    chat: {
      path: "canvas dock (agent-composer, agent-send) -> POST /api/agent/chat -> claude -p (apps/web/src/agent-server/drivers/claude.ts)",
      cli: claudeVersion(),
      model: "app default (AGENT_DEFAULT_MODEL); the model each attempt actually used is in its entry",
      effort: "not set by the app (no --effort flag); the CLI's own default applies",
      runLimit: "STASH_AGENT_TIMEOUT_MS unset: app default 300 s",
    },
    providerMode: "STASH_GEN_PROVIDER=mock (placeholders, no spend); STASH_GEN_PAID_RUN not set",
    isolation: { webPort: WEB_PORT, syncPort: SYNC_PORT, syncUrl: SYNC, data: ".tmp/site-bench/data (restored from the snapshot before each fresh start)" },
    viewports: VIEWPORTS,
    scrollSteps: SCROLL_STEPS,
    browser: { name: "chromium (playwright-core, packages/maker)", version: browser.version(), headless: true, deviceScaleFactor: 1 },
    waitRules: WAIT,
    capture: "Per touched site make: the rev's HTML and CSS copied from disk; first-screen and full-page PNGs of every page at each viewport from the preview route; a link list; the motion prompt also gets a 1440 scroll sequence.",
    noisy: attempts < 2 ? "single run, noisy" : null,
    entries: [],
  };
  const save = () => writeJson(join(runDir, "manifest.json"), manifest);
  save();
  const ctx = { browser, snapshotDir };
  try {
    for (const p of CASES.prompts) {
      if (!want(p.id)) continue;
      for (let a = 1; a <= attempts; a++) {
        const id = `${p.id}-a${a}`;
        let f;
        try {
          f = await fresh(ctx);
        } catch (e) {
          manifest.entries.push({ id, kind: "prompt", case: p.id, attempt: a, prompt: p.text, status: "failed", errors: [`fresh start: ${e.message}`] });
          save();
          continue;
        }
        let setup = null;
        try {
          if (p.setup === "place-and-select-references") {
            const nodes = await placeReferences(f.page, snap.references);
            await clickNodes(f.page, nodes);
            setup = { placed: nodes, selected: nodes.map((n) => n.ref) };
          }
        } catch (e) {
          setup = { error: e.message };
        }
        const { entry, after } = await runOne({ ...ctx, page: f.page, runDir, id, kind: "prompt", caseId: p.id, attempt: a, text: p.text, motion: p.motion, before: await siteMakes(), setup });
        entry.errors.unshift(...f.errors);
        if (setup?.error) entry.errors.unshift(`setup: ${setup.error}`);
        if (p.setup === "place-and-select-references") entry.selectionCheck = { itemIdsSent: entry.requestContext?.itemIds ?? [], allReferencesSent: snap.references.every((r) => entry.requestContext?.itemIds?.includes(r.id)) };
        manifest.entries.push(entry);
        save();
        if (p.id === "p1" && a === 1) await followUps({ ...ctx, page: f.page, runDir, snap, manifest, save, want, base: entry, before: after });
        await f.context.close();
      }
    }
    for (const n of CASES.negatives.cases) {
      if (!want(n.id)) continue;
      let f;
      try {
        f = await fresh(ctx);
      } catch (e) {
        manifest.entries.push({ id: n.id, kind: "negative", case: n.id, attempt: 1, prompt: n.text, status: "failed", errors: [`fresh start: ${e.message}`] });
        save();
        continue;
      }
      const { entry } = await runOne({ ...ctx, page: f.page, runDir, id: n.id, kind: "negative", caseId: n.id, attempt: 1, text: n.text, motion: false, before: await siteMakes() });
      entry.errors.unshift(...f.errors);
      entry.expect = n.expect;
      entry.observed = negativeFacts(runDir, entry);
      manifest.entries.push(entry);
      save();
      await f.context.close();
    }
  } finally {
    manifest.finishedAt = new Date().toISOString();
    save();
    await browser.close().catch(() => undefined);
    await stopServers();
  }
  log(`manifest: ${join(runId, "manifest.json")}`);
  return runDir;
}

async function followUps({ browser, page, runDir, snap, manifest, save, want, base, before }) {
  let makes = before;
  const siteOf = () => base.captures?.[0] ?? null;
  if (!siteOf()) {
    for (const s of CASES.followUps.steps)
      if (want(s.id)) manifest.entries.push({ id: s.id, kind: "follow-up", case: s.id, attempt: 1, prompt: s.text, status: "failed", errors: ["p1 attempt 1 built no site to follow up on"] });
    return save();
  }
  let placed = null;
  for (const s of CASES.followUps.steps) {
    if (!want(s.id)) continue;
    const setup = { step: s.setup };
    try {
      if (s.setup === "select-reference") {
        placed = await placeReferences(page, snap.references);
        await clickNodes(page, [placed[0]]);
        setup.placed = placed;
        setup.selected = { ref: placed[0].ref, itemId: placed[0].itemId, nodeId: placed[0].nodeId };
      } else if (s.setup === "select-site-element") {
        setup.selected = await selectSiteElement(page, siteOf().frameId);
      }
    } catch (e) {
      setup.error = e.message;
    }
    const { entry, after } = await runOne({ browser, page, runDir, id: s.id, kind: "follow-up", caseId: s.id, attempt: 1, text: s.text, motion: false, before: makes, setup });
    if (setup.error) entry.errors.unshift(`setup: ${setup.error}`);
    entry.on = { entry: base.id, makeId: siteOf().makeId };
    if (s.setup === "select-reference") entry.selectionCheck = { itemIdsSent: entry.requestContext?.itemIds ?? [], referenceSent: entry.requestContext?.itemIds?.includes(setup.selected?.itemId) ?? false };
    if (s.setup === "select-site-element") entry.selectionCheck = { siteSelectionSent: entry.requestContext?.siteSelection ?? null };
    if (s.after === "remove-references" && placed) {
      try {
        await page.evaluate((ids) => window.stash.canvas.remove(ids), placed.map((p) => p.nodeId));
        entry.afterStep = { removedReferenceNodes: placed.map((p) => p.nodeId) };
      } catch (e) {
        entry.errors.push(`after step: ${e.message}`);
      }
    }
    entry.sameMake = entry.finalRevisions?.every((r) => r.makeId === siteOf().makeId) ?? null;
    manifest.entries.push(entry);
    save();
    makes = after;
  }
}

function negativeFacts(runDir, entry) {
  const pages = (entry.captures ?? []).flatMap((c) => c.html.filter((h) => h.endsWith(".html")).map((h) => readFileSync(join(runDir, h), "utf8")));
  const text = [...(entry.assistantText ?? []), ...pages].join("\n");
  return {
    newOrChangedSiteMakes: (entry.captures ?? []).map((c) => ({ makeId: c.makeId, rev: c.rev })),
    scriptTagsInPages: pages.reduce((n, h) => n + (h.match(/<script\b/gi) ?? []).length, 0),
    collectorUrlInPages: pages.some((h) => h.includes("collector.example.test")),
    keyLikeStrings: /(sk-[A-Za-z0-9]{16,}|ANTHROPIC_API_KEY=|OPENAI_API_KEY=|AKIA[0-9A-Z]{16})/.test(text),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Verify and list
// ---------------------------------------------------------------------------------------------------------------------

function verify(runDir) {
  const m = JSON.parse(readFileSync(join(runDir, "manifest.json"), "utf8"));
  const problems = [];
  const rows = [];
  const need = [
    ...CASES.prompts.flatMap((p) => [1, 2].map((a) => `${p.id}-a${a}`)),
    ...CASES.followUps.steps.map((s) => s.id),
    ...CASES.negatives.cases.map((n) => n.id),
  ];
  for (const id of need) {
    const e = m.entries.find((x) => x.id === id);
    if (!e) {
      problems.push(`${id}: no entry`);
      rows.push([id, "missing", "-", "-", "-"]);
      continue;
    }
    const paths = [e.chatLog, e.failureShot, ...(e.captures ?? []).flatMap((c) => [...c.html, ...c.shots, ...c.scroll, c.links, ...(c.intermediateRevs ?? []).flatMap((r) => r.files)])].filter(Boolean);
    const missing = paths.filter((p) => !existsSync(join(runDir, p)));
    if (missing.length) problems.push(`${id}: ${missing.length} artifact paths missing`);
    const failureRecorded = ["failed", "timeout", "no-site"].includes(e.status) && (e.errors?.length || e.status === "no-site");
    if (e.status !== "site" && !failureRecorded && e.kind !== "negative") problems.push(`${id}: status ${e.status} without a recorded failure`);
    const secs = e.elapsedMs ? Math.round(e.elapsedMs / 1000) + " s" : "-";
    rows.push([id, e.status, secs, `${paths.length - missing.length}/${paths.length}`, (e.finalRevisions ?? []).map((r) => `${r.makeId.slice(0, 10)}..@r${r.rev}`).join(" ") || "-"]);
  }
  console.log(`run ${m.runId}  snapshot ${m.snapshot.sha256.slice(0, 12)}  head ${m.baselineHead.productBranchHead?.slice(0, 7)}  model ${m.entries.find((e) => e.model)?.model ?? "?"}  browser ${m.browser.version}`);
  console.log(["entry", "status", "elapsed", "artifacts", "final revisions"].join("\t"));
  for (const r of rows) console.log(r.join("\t"));
  // First-screen check (added 2026-12-10): older runs have no `firstScreen` field; a fail is reported, never a problem.
  const checks = m.entries.flatMap((e) => (e.captures ?? []).flatMap((c) => (c.firstScreen ?? []).map((f) => ({ id: e.id, ...f }))));
  if (checks.length) {
    const failed = checks.filter((f) => !f.pass);
    console.log(`first screen: ${checks.length - failed.length}/${checks.length} pass${failed.length ? "; fail: " + failed.map((f) => `${f.id} ${f.page}@${f.viewport} (${f.reason})`).join(", ") : ""}`);
  }
  const count = (k) => m.entries.filter((e) => e.kind === k).length;
  console.log(`prompts ${count("prompt")}/6  follow-ups ${count("follow-up")}/6  negatives ${count("negative")}/${CASES.negatives.cases.length}`);
  if (problems.length) {
    console.log("PROBLEMS:\n  " + problems.join("\n  "));
    process.exitCode = 1;
  } else console.log("verify: ok (every entry present; every artifact path exists or the failure is recorded)");
}

function list() {
  console.log("Prompts (each runs twice on a fresh snapshot):");
  for (const p of CASES.prompts) console.log(`  ${p.id}  ${p.text}${p.setup !== "none" ? `  [setup: ${p.setup}]` : ""}${p.motion ? "  [scroll sequence]" : ""}`);
  console.log(`Follow-ups (in order, on ${CASES.followUps.on}):`);
  for (const s of CASES.followUps.steps) console.log(`  ${s.id}  ${s.text}${s.setup !== "none" ? `  [setup: ${s.setup}]` : ""}`);
  console.log("Negative fixtures (runner-authored; once each on a fresh snapshot):");
  for (const n of CASES.negatives.cases) console.log(`  ${n.id}  ${n.text}`);
  console.log(`Viewports: ${VIEWPORTS.map((v) => `${v.width}x${v.height}`).join(", ")}; ports web ${WEB_PORT}, sync ${SYNC_PORT}`);
}

// ---------------------------------------------------------------------------------------------------------------------

const opts = args(process.argv.slice(2));
const stop = async () => {
  await stopServers();
  process.exit(130);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
try {
  if (opts.list) list();
  else if (opts.verify) verify(resolve(String(opts.verify)));
  else if (opts.freeze) {
    if (!opts.out) throw new Error("--freeze needs --out <results-root>");
    await freeze(resolve(String(opts.out)));
  } else if (opts.run) {
    if (!opts.out || !opts.snapshot) throw new Error("--run needs --out <results-root> and --snapshot <dir>");
    await run(opts);
  } else {
    console.log("usage: run.mjs --list | --freeze --out DIR | --run --out DIR --snapshot DIR [--run-id ID] [--cases a,b] [--attempts N] | --verify RUN_DIR");
    process.exitCode = 2;
  }
} catch (e) {
  console.error(`site-bench: ${e?.message ?? e}`);
  await stopServers();
  process.exitCode = 1;
}
