// @vitest-environment node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  listRunJournals, noteRecoveryAttempt, openRunJournal, readRunJournal, setJournalAside, type JournalHeaderInput,
} from "@/agent-server/recovery/journal";

const root = mkdtempSync(join(tmpdir(), "stash-run-journal-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(root, `j${++n}`);
const runId = () => `r_${randomBytes(16).toString("hex")}`;
const header = (over: Partial<JournalHeaderInput> = {}): JournalHeaderInput => ({
  runId: runId(), boot: randomBytes(16).toString("hex"), pid: process.pid, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 60_000,
  workspaceId: "personal", userId: "u_owner", scope: "library", conversationId: `c_${"a".repeat(32)}`, userMessageId: `m_${"b".repeat(32)}`, ...over,
});

describe("run journal", () => {
  it("writes a private file, keeps every change exactly, and is deleted when the run settles", () => {
    const dir = fresh(), h = header(), journal = openRunJournal(dir, h);
    expect([statSync(dir).mode % 512, statSync(journal.path).mode % 512]).toEqual([0o700, 0o600]);
    const big = { action: "remove_canvas_nodes", canvasId: "cv_1", inverse: { nodes: Array.from({ length: 2048 }, (_, i) => ({ id: `n_${i}`, x: i * 0.5, label: "é ☃ \u2028 \"q\"", pad: "x".repeat(480) })) } };
    const changes = [{ action: "create_board", boardId: "b_1" }, big, { action: "update_board", boardId: "b_1", before: { title: "Mood", parentId: null, n: -0.25 } }];
    journal.reply("m_reply");
    journal.change(changes[0]!, "Created board \"Mood\"");
    journal.change(changes[1]!);
    journal.change(changes[2]!, "Updated board \"Mood\"");
    journal.child(4242);
    expect(JSON.stringify(changes[1]).length).toBeGreaterThan(1024 * 1024);
    const read = readRunJournal(journal.path)!;
    expect(read).toEqual({
      header: { v: 1, t: "run", ...h }, replyId: "m_reply", children: [4242], receipt: null, ended: false, attempts: 0, torn: false,
      changes: [{ change: changes[0], label: "Created board \"Mood\"" }, { change: changes[1] }, { change: changes[2], label: "Updated board \"Mood\"" }],
    });
    // Byte-identical to what the receipt store would store for the same change.
    expect(read.changes.map((c) => JSON.stringify(c.change))).toEqual(changes.map((c) => JSON.stringify(c)));
    journal.receipt("rc_x", 3);
    expect(readRunJournal(journal.path)?.receipt).toEqual({ receiptId: "rc_x", changes: 3 });
    journal.discard();
    expect(existsSync(journal.path)).toBe(false);
    journal.change({ action: "late" }); // after the end: nothing, no throw
    expect(existsSync(journal.path)).toBe(false);
  });

  it("keeps an ended journal with its end mark for the next start", () => {
    const journal = openRunJournal(fresh(), header());
    journal.change({ action: "create_board", boardId: "b_2" });
    journal.keep();
    expect(readRunJournal(journal.path)).toMatchObject({ ended: true, changes: [{ change: { action: "create_board", boardId: "b_2" } }] });
    expect(() => openRunJournal(join(journal.path, ".."), { ...header(), runId: readRunJournal(journal.path)!.header.runId })).toThrow();
  });

  it("refuses bad identities and an unsafe folder", () => {
    expect(() => openRunJournal(fresh(), header({ runId: "r_../../x" }))).toThrow(/run identity/);
    expect(() => openRunJournal(fresh(), header({ conversationId: "c\nx" }))).toThrow(/header/);
    const open = fresh(); mkdirSync(open, { mode: 0o755 }); chmodSync(open, 0o755);
    expect(() => openRunJournal(open, header())).toThrow(/unsafe/);
    expect(() => listRunJournals(open)).toThrow(/unsafe/);
    expect(listRunJournals(join(root, "missing"))).toEqual([]);
  });

  it("reads past a cut-off tail, stops at a damaged line and counts recovery attempts", () => {
    const dir = fresh(), journal = openRunJournal(dir, header());
    journal.change({ action: "create_board", boardId: "b_1" });
    journal.change({ action: "create_board", boardId: "b_2" });
    appendFileSync(journal.path, '{"t":"change","n":3,"change":{"action":"create_bo');
    expect(readRunJournal(journal.path)).toMatchObject({ torn: true, changes: [{ change: { boardId: "b_1" } }, { change: { boardId: "b_2" } }] });
    noteRecoveryAttempt(journal.path); noteRecoveryAttempt(journal.path);
    expect(readRunJournal(journal.path)).toMatchObject({ torn: true, attempts: 2, changes: [{}, {}] });

    // A whole last line without its newline is complete JSON and is kept; a gap in the sequence ends the read.
    const other = openRunJournal(dir, header());
    other.change({ action: "a" });
    appendFileSync(other.path, '{"t":"change","n":2,"change":{"action":"b"}}');
    expect(readRunJournal(other.path)?.changes.map((c) => c.change.action)).toEqual(["a", "b"]);
    appendFileSync(other.path, '\n{"t":"change","n":9,"change":{"action":"skipped"}}\n{"t":"change","n":3,"change":{"action":"after gap"}}\n');
    expect(readRunJournal(other.path)).toMatchObject({ torn: true, changes: [{ change: { action: "a" } }, { change: { action: "b" } }] });

    expect(listRunJournals(dir).sort()).toEqual([journal.path, other.path].sort());
    const aside = setJournalAside(journal.path);
    expect([existsSync(aside), listRunJournals(dir)]).toEqual([true, [other.path]]);
    writeFileSync(join(dir, "notes.txt"), "not a journal");
    expect(listRunJournals(dir)).toEqual([other.path]);
  });

  it("returns null for a file whose header is not a journal header", () => {
    const dir = fresh(), journal = openRunJournal(dir, header());
    writeFileSync(journal.path, `${JSON.stringify({ v: 2, t: "run" })}\n`);
    expect(readRunJournal(journal.path)).toBeNull();
    writeFileSync(journal.path, "");
    expect(readRunJournal(journal.path)).toBeNull();
  });

  it("stops writing after a failed write and warns once, without throwing into the run", () => {
    const warn = vi.fn(), journal = openRunJournal(fresh(), header(), warn);
    const cyclic: Record<string, unknown> = { action: "loop" }; cyclic.self = cyclic;
    journal.change(cyclic);
    journal.change({ action: "after" });
    expect([journal.failed, warn.mock.calls]).toEqual([true, [["run journal write failed"]]]);
    expect(readRunJournal(journal.path)?.changes).toEqual([]);
    journal.discard();
  });

  it("a writer killed with SIGKILL mid-run leaves an exact, readable prefix of what it wrote", async () => {
    const dir = fresh(), h = header({ pid: 4242 });
    const module = pathToFileURL(fileURLToPath(new URL("../../src/agent-server/recovery/journal.ts", import.meta.url))).href;
    const code = `const j = await import(${JSON.stringify(module)});
      const journal = j.openRunJournal(process.argv[1], JSON.parse(process.argv[2]));
      for (let i = 1; i <= 4000; i++) journal.change({ action: "create_board", boardId: "b_" + i, pad: "x".repeat(8192) }, "board " + i);
      setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, dir, JSON.stringify(h)], { stdio: "ignore" });
    const path = join(dir, `${h.runId}.jsonl`);
    try {
      await vi.waitFor(() => expect(existsSync(path) && statSync(path).size > 1024 * 1024).toBe(true), { timeout: 20_000, interval: 5 });
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
    } finally { child.kill("SIGKILL"); }
    const read = readRunJournal(path)!;
    expect(read.header).toEqual({ v: 1, t: "run", ...h });
    expect(read.changes.length).toBeGreaterThan(100);
    read.changes.forEach((c, i) => expect(c).toEqual({ change: { action: "create_board", boardId: `b_${i + 1}`, pad: "x".repeat(8192) }, label: `board ${i + 1}` }));
    // Every whole line the process wrote before it died is read back; a cut-off tail is the only thing left out.
    const wholeLines = readFileSync(path, "utf8").split("\n").length - 1;
    expect(read.changes.length - (wholeLines - 1)).toBeGreaterThanOrEqual(0);
    expect(read.changes.length - (wholeLines - 1)).toBeLessThanOrEqual(1);
  }, 30_000);
});
