// @vitest-environment node
import { spawn, spawnSync } from "node:child_process";
import { constants as bufferConstants } from "node:buffer";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  journalLine, journalSeal, listRunJournals, MAX_JOURNAL_BYTES, noteRecoveryAttempt, openRunJournal, readRunJournal, scanJournalChanges, setJournalAside,
  type JournalHeaderInput,
} from "@/agent-server/recovery/journal";
import { breakJournal, canBreakJournal, legacyLine, nextFragment, nextLine } from "./run-restart-helpers";

const root = mkdtempSync(join(tmpdir(), "stash-run-journal-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(root, `j${++n}`);
const runId = () => `r_${randomBytes(16).toString("hex")}`;
const CONTROL = 1024 * 1024;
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
    expect([journal.change(changes[0]!, "Created board \"Mood\""), journal.change(changes[1]!), journal.change(changes[2]!, "Updated board \"Mood\"")]).toEqual([1, 2, 3]);
    journal.child(4242); journal.child(4243, "proc:98765"); journal.child(4244, "bad\nstart");
    expect(JSON.stringify(changes[1]).length).toBeGreaterThan(1024 * 1024);
    const read = readRunJournal(journal.path)!;
    expect(read).toEqual({
      header: { v: 3, t: "run", ...h, start: null }, replyId: "m_reply", children: [{ pid: 4242, start: null }, { pid: 4243, start: "proc:98765" }, { pid: 4244, start: null }], receipt: null, ended: false, attempts: 0, torn: false, damaged: false, uncertain: false, retracted: [],
      changes: [{ n: 1, change: changes[0], label: "Created board \"Mood\"" }, { n: 2, change: changes[1] }, { n: 3, change: changes[2], label: "Updated board \"Mood\"" }],
    });
    // Byte-identical to what the receipt store would store for the same change.
    expect(read.changes.map((c) => JSON.stringify(c.change))).toEqual(changes.map((c) => JSON.stringify(c)));
    journal.receipt("rc_x", 3);
    expect(readRunJournal(journal.path)?.receipt).toEqual({ receiptId: "rc_x", changes: 3 });
    journal.discard();
    expect(existsSync(journal.path)).toBe(false);
    expect(journal.change({ action: "late" })).toBe("failed"); // after the end: refused, no throw, no file
    expect([existsSync(journal.path), journal.room]).toEqual([false, 0]);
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

  it("drops a cut-off tail (even one that parses), stops at a damaged line and counts recovery attempts", () => {
    const dir = fresh(), journal = openRunJournal(dir, header());
    journal.change({ action: "create_board", boardId: "b_1" });
    journal.change({ action: "create_board", boardId: "b_2" });
    appendFileSync(journal.path, '{"t":"change","n":3,"change":{"action":"create_bo');
    expect(readRunJournal(journal.path)).toMatchObject({ torn: true, changes: [{ change: { boardId: "b_1" } }, { change: { boardId: "b_2" } }] });
    // A cut-off line that could be a change leaves the journal uncertain. Attempts are counted beside it, so its
    // bytes stay exactly as they are.
    expect(readRunJournal(journal.path)).toMatchObject({ uncertain: true, damaged: false, attempts: 0 });
    const before = readFileSync(journal.path);
    noteRecoveryAttempt(journal.path); noteRecoveryAttempt(journal.path);
    expect([readFileSync(journal.path).equals(before), readRunJournal(journal.path)!.attempts]).toEqual([true, 2]);
    expect(readFileSync(`${journal.path}.attempts`, "utf8")).toBe("..");
    // Once a newline makes it a whole line that does not read, the journal is damaged: still uncertain.
    appendFileSync(journal.path, "\n");
    expect(readRunJournal(journal.path)).toMatchObject({ torn: true, damaged: true, uncertain: true, attempts: 2, changes: [{}, {}] });

    // A last line without its newline was cut off mid-write, so its change was never confirmed: it is left out even
    // though it parses. A gap in the sequence ends the read.
    const other = openRunJournal(dir, header());
    other.change({ action: "a" });
    appendFileSync(other.path, nextLine(other.path, { t: "change", n: 2, change: { action: "b" } }));
    expect(readRunJournal(other.path)).toMatchObject({ torn: true, changes: [{ change: { action: "a" } }] });
    appendFileSync(other.path, "\n");
    appendFileSync(other.path, `${nextLine(other.path, { t: "change", n: 9, change: { action: "skipped" } })}\n`);
    appendFileSync(other.path, `${nextLine(other.path, { t: "change", n: 3, change: { action: "after gap" } })}\n`);
    expect(readRunJournal(other.path)).toMatchObject({ torn: true, changes: [{ change: { action: "a" } }, { change: { action: "b" } }] });

    expect(listRunJournals(dir).sort()).toEqual([journal.path, other.path].sort());
    const aside = setJournalAside(journal.path);
    // The attempt count goes with it.
    expect([existsSync(aside), existsSync(`${journal.path}.attempts`), listRunJournals(dir)]).toEqual([true, false, [other.path]]);
    writeFileSync(join(dir, "notes.txt"), "not a journal");
    expect(listRunJournals(dir)).toEqual([other.path]);
  });

  it("caps journals below the longest string Node can read back; a bigger file is never read, and holds the upload sweep back (Astra blocker 2 on 8f4ef28)", () => {
    expect(MAX_JOURNAL_BYTES).toBeLessThan(bufferConstants.MAX_STRING_LENGTH);
    const dir = fresh(), journal = openRunJournal(dir, header({ workspaceId: "ws_big" }));
    journal.change({ action: "delete_item", path: "uploads/big.png" });
    journal.keep();
    expect(scanJournalChanges(dir, "ws_big")).toEqual([{ action: "delete_item", path: "uploads/big.png" }]);
    // One byte over the cap it is not read at all. What it names, whose it is and which database it belongs to are
    // unknown, so the scan refuses for every workspace and the sweep keeps every upload: never skipped as not ours.
    truncateSync(journal.path, MAX_JOURNAL_BYTES + 1); // sparse: no real disk use
    expect(readRunJournal(journal.path)).toBeNull();
    for (const ws of [undefined, "ws_big", "ws_other"]) expect(() => scanJournalChanges(dir, ws, "stash.db")).toThrow(/cannot be inspected/);
    setJournalAside(journal.path);
    expect(() => scanJournalChanges(dir)).toThrow(/cannot be inspected/);
    // So does anything named as a journal that is not a plain file.
    rmSync(`${journal.path}.failed`); mkdirSync(journal.path);
    expect(() => scanJournalChanges(dir)).toThrow(/cannot be inspected/);
    rmSync(journal.path, { recursive: true });
    expect(scanJournalChanges(dir)).toEqual([]);
  });

  it("returns null for a file whose header is not a journal header", () => {
    const dir = fresh(), journal = openRunJournal(dir, header());
    writeFileSync(journal.path, `${JSON.stringify({ v: 2, t: "run" })}\n`);
    expect(readRunJournal(journal.path)).toBeNull();
    writeFileSync(journal.path, "");
    expect(readRunJournal(journal.path)).toBeNull();
  });

  it("refuses a change that is not JSON and keeps going", () => {
    const warn = vi.fn(), journal = openRunJournal(fresh(), header(), warn);
    const cyclic: Record<string, unknown> = { action: "loop" }; cyclic.self = cyclic;
    expect([journal.change(cyclic), journal.change({ action: "big", n: 1n } as never), journal.change({ action: "after" })]).toEqual(["invalid", "invalid", 1]);
    expect([journal.failed, warn.mock.calls, readRunJournal(journal.path)?.changes]).toEqual([false, [], [{ n: 1, change: { action: "after" } }]]);
    journal.discard();
  });

  it.skipIf(!canBreakJournal)("after a write error it keeps nothing of that change, refuses every later one and warns once", () => {
    const warn = vi.fn(), dir = fresh(), journal = openRunJournal(dir, header(), warn), first = journal.path;
    expect(journal.change({ action: "create_board", boardId: "b_1" })).toBe(1);
    const before = readFileSync(journal.path, "utf8");
    breakJournal(journal.path);
    expect(journal.change({ action: "create_board", boardId: "b_2" })).toBe("failed");
    expect(journal.change({ action: "create_board", boardId: "b_3" })).toBe("failed");
    journal.receipt("rc_x", 1); journal.reply("m_late");
    // The failed write could not be cut back (this stand-in descriptor cannot be truncated). Nothing is written after a
    // failure, so any bytes it left would be a torn last line, which readers drop: the file stays where recovery reads
    // it, with the change that was whole.
    expect([journal.failed, journal.room, journal.path, existsSync(first)]).toEqual([true, 0, first, true]);
    expect(warn.mock.calls).toEqual([["run journal write failed"]]);
    expect([readFileSync(journal.path, "utf8"), listRunJournals(dir), scanJournalChanges(dir)]).toEqual([before, [first], [{ action: "create_board", boardId: "b_1" }]]);
    expect(readRunJournal(journal.path)?.changes).toEqual([{ n: 1, change: { action: "create_board", boardId: "b_1" } }]);
    journal.keep(); // nothing more is written, and closing the broken descriptor does not throw
    expect(readFileSync(journal.path, "utf8")).toBe(before);
    journal.discard();
  });

  it.skipIf(!canBreakJournal)("a retract that cannot be written keeps a change that may hold a commit mark away from recovery", async () => {
    const warn = vi.fn(), dir = fresh(), journal = openRunJournal(dir, header(), warn);
    expect(journal.change({ action: "create_board", boardId: "b_1" })).toBe(1);
    breakJournal(journal.path);
    await new Promise((r) => setImmediate(r)); // the batched flush fails: the journal is failed, nothing cut yet
    expect([journal.failed, listRunJournals(dir)]).toEqual([true, [journal.path]]);
    journal.retract(1);
    expect([journal.path.endsWith(".failed"), listRunJournals(dir)]).toEqual([true, []]);
    expect(warn.mock.calls.at(-1)).toEqual(["run journal set aside: a change whose write did not happen could not be taken back"]);
    journal.discard();
    expect(existsSync(journal.path)).toBe(false);
  });

  it.skipIf(!canBreakJournal)("a retract that cannot be written leaves the journal where recovery reads it when the change has no commit mark", async () => {
    const warn = vi.fn(), dir = fresh(), journal = openRunJournal(dir, header(), warn);
    expect([journal.change({ action: "create_board", boardId: "b_1" }), journal.change({ action: "create_board", boardId: "b_2" })]).toEqual([1, 2]);
    breakJournal(journal.path);
    await new Promise((r) => setImmediate(r));
    // Change 2's write rolled back with its mark, so recovery leaves it out by the missing mark; change 1 stays recoverable.
    journal.retract(2, false);
    expect([journal.path.endsWith(".failed"), listRunJournals(dir), warn.mock.calls]).toEqual([false, [journal.path], [["run journal flush failed"]]]);
    expect(readRunJournal(journal.path)?.changes.map((c) => c.n)).toEqual([1, 2]);
    journal.discard();
  });

  it.skipIf(process.platform !== "linux")("on a full disk a cut-off write is truncated away and a retract cuts its change back off", () => {
    const dir = fresh(), h = header();
    const module = pathToFileURL(fileURLToPath(new URL("../../src/agent-server/recovery/journal.ts", import.meta.url))).href;
    const code = `const j = await import(${JSON.stringify(module)});
      const warns = [], journal = j.openRunJournal(process.argv[1], JSON.parse(process.argv[2]), (w) => warns.push(w));
      const results = [];
      for (let i = 1; i <= 50; i++) { const r = journal.change({ action: "create_board", boardId: "b_" + i, pad: "x".repeat(1500) }); results.push(r); if (r === "failed") break; }
      const last = results.filter((r) => typeof r === "number").at(-1);
      journal.retract(last, true, false); // counted (a kept change) but holding no commit mark: it may be cut back off
      process.stdout.write(JSON.stringify({ results, last, warns, path: journal.path }));`;
    // 16 KiB file size limit: the change that crosses it is written in part, then refused (Node ignores SIGXFSZ).
    const out = spawnSync("bash", ["-c", `ulimit -f 16; exec "$0" --input-type=module -e "$CODE" "$1" "$2"`, process.execPath, dir, JSON.stringify(h)],
      { env: { ...process.env, CODE: code }, encoding: "utf8" });
    expect(out.status).toBe(0);
    const { results, last, warns, path } = JSON.parse(out.stdout) as { results: Array<number | string>; last: number; warns: string[]; path: string };
    expect(results.at(-1)).toBe("failed");
    expect(last).toBeGreaterThan(2);
    expect(path).toBe(join(dir, `${h.runId}.jsonl`)); // truncated in place, not set aside
    expect(warns).toEqual(["run journal write failed"]);
    const text = readFileSync(path, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    const read = readRunJournal(path)!;
    expect([read.torn, read.changes.map((c) => c.n)]).toEqual([false, Array.from({ length: last - 1 }, (_, i) => i + 1)]);
  });

  it.skipIf(!canBreakJournal)("a failed flush to disk marks the journal failed, so later changes are refused", async () => {
    const warn = vi.fn(), journal = openRunJournal(fresh(), header(), warn);
    expect(journal.change({ action: "create_board", boardId: "b_1" })).toBe(1);
    breakJournal(journal.path); // the line is written; its batched flush runs at the end of this tick
    await new Promise((r) => setImmediate(r));
    expect([journal.failed, warn.mock.calls, journal.change({ action: "later" })]).toEqual([true, [["run journal flush failed"]], "failed"]);
    expect(readRunJournal(journal.path)?.changes).toEqual([{ n: 1, change: { action: "create_board", boardId: "b_1" } }]);
    journal.discard();
  });

  it("refuses a change that does not fit, keeps nothing of it and still takes smaller ones", () => {
    const journal = openRunJournal(fresh(), header(), undefined, { maxBytes: CONTROL + 2000 });
    const before = journal.room;
    expect(before).toBeGreaterThan(1000);
    expect(journal.change({ action: "a", pad: "x".repeat(900) })).toBe(1);
    expect(journal.room).toBeLessThan(before - 900);
    expect(journal.change({ action: "b", pad: "x".repeat(2000) })).toBe("full");
    expect(journal.change({ action: "c" })).toBe(2);
    expect(readRunJournal(journal.path)?.changes.map((c) => [c.n, c.change.action])).toEqual([[1, "a"], [2, "c"]]);
    expect(journal.failed).toBe(false);
    expect(MAX_JOURNAL_BYTES - CONTROL).toBeGreaterThan(500 * 1024 * 1024); // 500 changes of 1 MiB fit by default
    journal.discard();
  });

  it("a retracted change is left out on read, once, and later changes keep their numbers", () => {
    const journal = openRunJournal(fresh(), header());
    for (const id of ["b_1", "b_2", "b_3"]) journal.change({ action: "create_board", boardId: id }, `made ${id}`);
    journal.retract(2); journal.retract(2); journal.retract(9); journal.retract(0);
    expect(journal.change({ action: "create_board", boardId: "b_4" })).toBe(4);
    const read = readRunJournal(journal.path)!;
    expect([read.torn, read.changes.map((c) => [c.n, c.change.boardId, c.label])]).toEqual([false, [[1, "b_1", "made b_1"], [3, "b_3", "made b_3"], [4, "b_4", undefined]]]);
    expect(readFileSync(journal.path, "utf8").match(/"t":"retract"/g)).toHaveLength(1);
    // A retract of a change that is not there is damage: the read stops at it.
    appendFileSync(journal.path, `${nextLine(journal.path, { t: "retract", n: 2 })}\n`);
    appendFileSync(journal.path, `${nextLine(journal.path, { t: "change", n: 5, change: { action: "after" } })}\n`);
    expect(readRunJournal(journal.path)).toMatchObject({ torn: true, changes: [{ n: 1 }, { n: 3 }, { n: 4 }] });
    journal.discard();
  });

  it("scans every change line of pending and set-aside journals for the upload sweep, by workspace", () => {
    const dir = fresh();
    expect(scanJournalChanges(dir)).toEqual([]);
    const a = openRunJournal(dir, header({ workspaceId: "ws_a" })), b = openRunJournal(dir, header({ workspaceId: "ws_b" }));
    a.change({ action: "delete_item", media: { root: "store", path: "uploads/a1.png" } });
    a.change({ action: "delete_item", media: { root: "store", path: "uploads/a2.png" } });
    a.retract(2);
    b.change({ action: "delete_item", media: { root: "store", path: "uploads/b1.png" } });
    b.keep(); setJournalAside(b.path);
    appendFileSync(a.path, nextFragment(a.path, '{"t":"child","pid":12')); // cut off, and certainly no change: it names nothing
    // A header that is not a journal header names no workspace: the file counts for every workspace.
    writeFileSync(join(dir, `r_${"c".repeat(32)}.jsonl`), `${legacyLine({ v: 1, t: "run" })}\n${legacyLine({ t: "change", n: 1, change: { action: "orphan", path: "uploads/c1.png" } })}\n`);
    writeFileSync(join(dir, "notes.txt"), '{"t":"change","n":1,"change":{"action":"ignored"}}\n');
    const paths = (ws?: string) => scanJournalChanges(dir, ws).map((c) => JSON.stringify(c).match(/uploads\/\w+\.png/)?.[0]).sort();
    expect(paths()).toEqual(["uploads/a1.png", "uploads/a2.png", "uploads/b1.png", "uploads/c1.png"]);
    expect(paths("ws_a")).toEqual(["uploads/a1.png", "uploads/a2.png", "uploads/c1.png"]);
    expect(paths("ws_b")).toEqual(["uploads/b1.png", "uploads/c1.png"]);

    // A cut-off last line that may be a change line holds the sweep even when it stops before its payload began: it may
    // be all that is left of a committed change, whose media are then unknown (Astra blocker 2 on 2906c9b). Only one
    // whose lead links it to the last whole line, and that can be no change line, names nothing.
    for (const [cut, holds] of [
      [(p: string) => nextFragment(p, '{"t":"change","n":2,'), true], [(p: string) => nextFragment(p, '{"t":"c'), true],
      [(p: string) => nextFragment(p, "{"), true], [(p: string) => nextFragment(p, '{"t":"change","n":2,"change":{"action":"delete_item"'), true],
      [() => '{"p":"00000000","t":"end"', true], [() => '{"t":"change","n":2,', true], [() => '{"t":"end"', true],
      [(p: string) => nextFragment(p, '{"t":"end"'), false], [(p: string) => nextFragment(p, '{"t":"child","pid":1'), false],
    ] as const) {
      const k = openRunJournal(dir, header({ workspaceId: "ws_cut" }));
      k.change({ action: "delete_item", media: { root: "store", path: "uploads/k1.png" } });
      const tail = cut(k.path);
      appendFileSync(k.path, tail);
      if (holds) expect(() => scanJournalChanges(dir, "ws_cut"), tail).toThrow(/cannot be read/);
      else expect(paths("ws_cut")).toEqual(["uploads/c1.png", "uploads/k1.png"]);
      k.discard();
    }

    // A line that cannot be read but may carry a change payload (cut off inside it, or damaged) names unknown media:
    // the scan refuses for every workspace that journal counts for, so the sweep keeps their uploads. Others still read.
    appendFileSync(a.path, '\n{"t":"change","n":4,"change":{"action":"delete_item","media":{"root":"store","path":"uploads/a4');
    expect(() => scanJournalChanges(dir, "ws_a")).toThrow(/cannot be read/);
    expect(() => scanJournalChanges(dir)).toThrow(/cannot be read/);
    expect(paths("ws_b")).toEqual(["uploads/b1.png", "uploads/c1.png"]);
    appendFileSync(`${b.path}.failed`, '{"t":"change","n":2,"change":{"act\n');
    expect(() => scanJournalChanges(dir, "ws_b")).toThrow(/cannot be read/);
    // So does a change line whose payload is not an object, and a line that is not a journal line at all.
    const d2 = fresh(), e = openRunJournal(d2, header({ workspaceId: "ws_e" }));
    appendFileSync(e.path, `${nextLine(e.path, { t: "change", n: 1, change: "uploads/e1.png" })}\n`);
    expect(() => scanJournalChanges(d2, "ws_e")).toThrow(/cannot be read/);
    const f = openRunJournal(d2, header({ workspaceId: "ws_f" }));
    appendFileSync(f.path, `x${nextLine(f.path, { t: "change", n: 1, change: { path: "uploads/f1.png" } })}\n`);
    expect(() => scanJournalChanges(d2, "ws_f")).toThrow(/cannot be read/);
    e.discard(); f.discard();
    // A whole line is judged by all of it, not by how it starts: two lines run together (a lost newline) can hide a
    // change behind a child line; a line of a type this server never writes may be a damaged change.
    for (const line of [
      (path: string) => { const child = nextLine(path, { t: "child", pid: 5 }); return `${child}${journalLine({ t: "change", n: 1, change: { path: "uploads/g1.png" } }, journalSeal(`${child}\n`))}`; },
      (path: string) => nextLine(path, { t: "chnage", n: 1, change: { path: "uploads/g2.png" } }),
      () => '{"t":"reply","replyId":"m_1"',
      () => "[1,2]",
    ]) {
      const g = openRunJournal(d2, header({ workspaceId: "ws_g" }));
      appendFileSync(g.path, `${line(g.path)}\n`);
      expect(() => scanJournalChanges(d2, "ws_g")).toThrow(/cannot be read/);
      g.discard();
    }
    // So does a whole header line that does not read: its workspace is unknown, so it refuses for every workspace.
    const broken = join(d2, `r_${"d".repeat(32)}.jsonl`);
    writeFileSync(broken, '{"v":1,"t":"run" broken\n');
    expect(() => scanJournalChanges(d2, "ws_other")).toThrow(/cannot be read/);
    rmSync(broken);
    expect(scanJournalChanges(d2)).toEqual([]);
    chmodSync(dir, 0o755);
    expect(() => scanJournalChanges(dir)).toThrow(/unsafe/);
    chmodSync(dir, 0o700);
    a.discard();
  });

  it("a writer killed with SIGKILL mid-run leaves an exact, readable prefix of what it wrote", async () => {
    const dir = fresh(), h = header({ pid: 4242 });
    const module = pathToFileURL(fileURLToPath(new URL("../../src/agent-server/recovery/journal.ts", import.meta.url))).href;
    const code = `const j = await import(${JSON.stringify(module)});
      const journal = j.openRunJournal(process.argv[1], JSON.parse(process.argv[2]));
      for (let i = 1; i <= 40000; i++) journal.change({ action: "create_board", boardId: "b_" + i, pad: "x".repeat(8192) }, "board " + i);
      setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, dir, JSON.stringify(h)], { stdio: "ignore" });
    const path = join(dir, `${h.runId}.jsonl`);
    try {
      await vi.waitFor(() => expect(existsSync(path) && statSync(path).size > 1024 * 1024).toBe(true), { timeout: 20_000, interval: 5 });
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
    } finally { child.kill("SIGKILL"); }
    const read = readRunJournal(path)!;
    expect(read.header).toEqual({ v: 3, t: "run", ...h, start: null });
    expect(read.changes.length).toBeGreaterThan(100);
    expect(read.changes.length).toBeLessThan(40000); // the kill landed while it was still writing
    read.changes.forEach((c, i) => expect(c).toEqual({ n: i + 1, change: { action: "create_board", boardId: `b_${i + 1}`, pad: "x".repeat(8192) }, label: `board ${i + 1}` }));
    // Every whole line the process wrote before it died is read back; a cut-off tail is the only thing left out.
    const wholeLines = readFileSync(path, "utf8").split("\n").length - 1;
    expect(read.changes.length - (wholeLines - 1)).toBeGreaterThanOrEqual(0);
    expect(read.changes.length - (wholeLines - 1)).toBeLessThanOrEqual(1);
  }, 30_000);
});
