// Shared by the run recovery tests (lane 3) and the cross-feature agent tests. Import it; change it only in lane 3.
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";
import { getIdentityStore } from "@stash/data";
import { journalLine, journalSeal } from "@/agent-server/recovery/journal";

const LAYER = Symbol.for("stash.agent-layer"), BOOT = Symbol.for("stash.agent-boot");
type Globals = typeof globalThis & { [LAYER]?: unknown; [BOOT]?: unknown };

export interface Restarted {
  /** The new process's data folder: STASH_DB, STASH_STORE_MEDIA and STASH_CANVAS_DB now point here. */
  dir: string;
  /** Points everything back at the crashed process's data and agent state. */
  restore(): void;
}

/**
 * Simulates a crash of the web server process followed by a restart, inside one test process.
 *
 * The store database (a consistent copy, VACUUM INTO) and the run journals are copied as they are at this instant into
 * a fresh folder, the data paths point there, and the agent layer forgets its live runs and its boot id. Runs that
 * were live keep going against the old database, so nothing they do after this point (their finish() included)
 * reaches the "restarted" one, exactly as if their process had died. Their agent CLI processes keep running and are
 * the orphans recovery has to stop. The media folder is copied; canvas documents are not.
 */
export function crashAndRestart(parent: string): Restarted {
  const from = dirname(process.env.STASH_DB!), to = mkdtempSync(join(parent, "restart-"));
  getIdentityStore().db.exec(`VACUUM INTO '${join(to, "stash.db").replaceAll("'", "''")}'`);
  const journals = join(from, "agent-run-journal");
  if (existsSync(journals)) {
    const copy = join(to, "agent-run-journal");
    cpSync(journals, copy, { recursive: true });
    chmodSync(copy, 0o700);
    for (const name of readdirSync(copy)) chmodSync(join(copy, name), 0o600);
  }
  // The store's media folder goes with it: the database names its layout.
  const media = process.env.STASH_STORE_MEDIA;
  if (media && existsSync(media)) cpSync(media, join(to, "store"), { recursive: true });
  else mkdirSync(join(to, "store"), { recursive: true });
  const g = globalThis as Globals;
  const saved = { db: process.env.STASH_DB, media: process.env.STASH_STORE_MEDIA, canvas: process.env.STASH_CANVAS_DB, layer: g[LAYER], boot: g[BOOT] };
  process.env.STASH_DB = join(to, "stash.db");
  process.env.STASH_STORE_MEDIA = join(to, "store");
  process.env.STASH_CANVAS_DB = join(to, "canvas.db");
  Reflect.deleteProperty(g, LAYER); Reflect.deleteProperty(g, BOOT);
  let restored = false;
  return {
    dir: to,
    restore() {
      if (restored) return;
      restored = true;
      process.env.STASH_DB = saved.db; process.env.STASH_STORE_MEDIA = saved.media; process.env.STASH_CANVAS_DB = saved.canvas;
      g[LAYER] = saved.layer; g[BOOT] = saved.boot;
    },
  };
}

/**
 * A stand-in for the Claude CLI that follows a script embedded in the user's message as SCRIPT{...}SCRIPT:
 *   steps: [{ text } | { call, id, input? } | { result: id, content, error? }], then either answer or hold (never ends).
 * Every launch appends { runId, stdin } to recovery-fake.jsonl in the agent work folder. Point STASH_CLAUDE_BIN at it.
 */
export function writeScriptedCli(dir: string): string {
  const path = join(dir, "scripted-cli.mjs");
  writeFileSync(path, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const stash = JSON.parse(process.argv[process.argv.indexOf("--mcp-config") + 1]).mcpServers.stash;
const tools = stash.env.STASH_AGENT_TOOLS.split(",").filter(Boolean), session = randomUUID();
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { stdin += d; });
process.stdin.on("end", () => {
  appendFileSync("recovery-fake.jsonl", JSON.stringify({ runId: stash.env.STASH_AGENT_RUN, stdin }) + "\\n");
  const message = stdin.slice(stdin.lastIndexOf("the user's message: "));
  const script = JSON.parse(/SCRIPT(.*?)SCRIPT/s.exec(message)?.[1] ?? "{}");
  out({ type: "system", subtype: "init", session_id: session, tools: tools.map((t) => "mcp__stash__" + t), mcp_servers: [{ name: "stash", status: "connected" }] });
  for (const s of script.steps ?? []) {
    if (s.text !== undefined) out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: s.text } } });
    if (s.call !== undefined) out({ type: "assistant", message: { content: [{ type: "tool_use", id: s.id, name: "mcp__stash__" + s.call, input: s.input ?? {} }] } });
    if (s.result !== undefined) out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: s.result, ...(s.error ? { is_error: true } : {}), content: s.content ?? "" }] } });
  }
  if (script.hold) { setInterval(() => {}, 1000); return; }
  const answer = script.answer ?? "Done.";
  out({ type: "assistant", message: { content: [{ type: "text", text: answer }] } });
  out({ type: "result", subtype: "success", is_error: false, result: answer, session_id: session });
});
`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

/** The user message that makes writeScriptedCli follow `script`. */
export const scripted = (text: string, script: Record<string, unknown>) => `${text} SCRIPT${JSON.stringify(script)}SCRIPT`;

/**
 * `line` as the journal's writer would append it to the file at `path` now: sealed, its seal chained to the file's last
 * whole line. Without the newline, so a test can also leave it cut off.
 */
export const nextLine = (path: string, line: Record<string, unknown>): string => journalLine(line, journalSeal(readFileSync(path, "utf8")));

/**
 * A cut-off line as the journal's writer would leave it at the end of the file at `path` now: `partial` (how the line
 * goes on, starting with its own "{", such as '{"t":"child","pid":12') after the lead that links it to the file's last
 * whole line, as journal version 3 writes every line.
 */
export const nextFragment = (path: string, partial: string): string => {
  if (!partial.startsWith("{")) throw new Error("a fragment starts with {");
  return `{"p":"${journalSeal(readFileSync(path, "utf8"))}",${partial.slice(1)}`;
};

/**
 * A line as an earlier build of the server wrote it, without its newline: the JSON text of `line` with its seal added
 * as its last field, "c", the CRC-32 of `prev` and that text. Version 2 chains `prev` to the seal of the line before;
 * version 1, sealed line by line, always passes "". (journalLine writes version 3, which starts with a link too.)
 */
export function legacyLine(line: Record<string, unknown>, prev = ""): string {
  const text = JSON.stringify(line);
  return `${text.slice(0, -1)},"c":"${crc32(`${prev}${text}`).toString(16).padStart(8, "0")}"}`;
}
/** A whole version 2 journal's lines, each chained to the seal of the line before it. */
export function legacyJournal(lines: Record<string, unknown>[]): string[] {
  let prev = "";
  return lines.map((line) => { const text = legacyLine(line, prev); prev = /"c":"([0-9a-f]{8})"\}$/.exec(text)![1]!; return text; });
}

/**
 * Where the line holding `marker` (such as '"t":"end"' or '"t":"retract","n":2,') starts in a journal's text: just
 * after the newline before it. Throws when no line holds it.
 */
export function lineStart(text: string, marker: string, from: "first" | "last" = "first"): number {
  const at = from === "first" ? text.indexOf(marker) : text.lastIndexOf(marker);
  if (at < 0) throw new Error(`no journal line holds ${marker}`);
  return text.lastIndexOf("\n", at) + 1;
}
/** The whole line holding `marker`, without its newline. */
export function lineWith(text: string, marker: string): string {
  const at = lineStart(text, marker), end = text.indexOf("\n", at);
  return text.slice(at, end < 0 ? undefined : end);
}

/**
 * What a crash does to a run journal that this test process still holds open: the writer's descriptor goes away. The
 * file keeps its bytes and its name, but becomes a new file (a copy renamed over it), so no descriptor of this process
 * holds it any more and recovery reads its writer as gone. A write the "crashed" run still makes goes to the old,
 * unlinked file, as a dead process's would go nowhere. Does nothing when there is no file at `path`.
 */
export function detachJournal(path: string): void {
  if (!existsSync(path)) return;
  const copy = join(dirname(path), `detach-${randomBytes(8).toString("hex")}.tmp`);
  writeFileSync(copy, readFileSync(path), { mode: 0o600, flag: "wx" });
  renameSync(copy, path);
}

/**
 * Clears what recovery tests leave on purpose, between tests that share one workspace: every file in the journal
 * folder (set aside or not) and every commit mark. A mark whose line is gone holds the workspace's upload sweep back
 * (pendingRunChanges), so one test's kept mark must not reach the next.
 */
export function clearRunLeftovers(journalRoot: string): void {
  if (existsSync(journalRoot)) for (const name of readdirSync(journalRoot)) rmSync(join(journalRoot, name), { force: true, recursive: true });
  const db = getIdentityStore().db;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_change_marks'").get()) db.exec("DELETE FROM agent_change_marks");
}

const PROC_FD = "/proc/self/fd";
/** Whether breakJournal can run here (it needs /proc, so Linux). Use it with it.skipIf. */
export const canBreakJournal = existsSync(PROC_FD);
/**
 * Makes a live run journal's next write (and its pending flush) fail the way a disk error would, without a test seam
 * in the journal: its file descriptor is swapped for a read-only one on /dev/null. The number stays taken, so the
 * journal's own close later closes only the stand-in. Pass the journal's path (LiveRun.journal.path).
 */
export function breakJournal(path: string): void {
  const fd = readdirSync(PROC_FD).map(Number).find((fd) => { try { return readlinkSync(`${PROC_FD}/${fd}`) === path; } catch { return false; } });
  if (fd === undefined) throw new Error("journal descriptor not found");
  closeSync(fd);
  const extra: number[] = [];
  for (let next = openSync("/dev/null", "r"); next !== fd; next = openSync("/dev/null", "r")) extra.push(next); // lowest free number first
  extra.forEach((x) => closeSync(x));
}
