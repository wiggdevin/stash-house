// @vitest-environment node
// Recovery acts only on a journal whose evidence is certain. A line it cannot read may be a kept change (the only proof
// of a canvas write), a retract, or a change naming media: such a journal is never replayed or deleted, and what it may
// name stays on disk. Process identity on macOS is read so that it cannot be ambiguous.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AgentContext } from "@stash/schema";
import type { JournalHeaderInput } from "@/agent-server/recovery/journal";
import type { LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { PNG_1X1 } from "../library/_helpers";
import { tempStore } from "../agent/server/helpers";
import { clearRunLeftovers, legacyJournal, legacyLine, lineStart, lineWith, nextFragment, nextLine } from "./run-restart-helpers";

const dir = tempStore("run-recovery-evidence");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const recovery = await import("@/agent-server/recovery");
const { journalLine, MAX_JOURNAL_BYTES, openRunJournal, readRunJournal, setJournalAside } = await import("@/agent-server/recovery/journal");
const {
  agentChangeMarks, clearAgentChangeMarks, deleteUploads, getIdentityStore, getStore, holdChangeMedia, markAgentChange, MEDIA_HOLD_TTL_MS, ReceiptStore,
  saveUpload, setPendingAgentChanges, sweepWorkspaceUploads, uploadExists,
} = await import("@stash/data");

const CTX: AgentContext = { surface: "library", selectedNodeIds: [], itemIds: [] };
afterEach(() => {
  vi.restoreAllMocks();
  clearRunLeftovers(recovery.journalRoot());
});
afterAll(async () => { setPendingAgentChanges(null); await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

function conversation(title: string) {
  const scope = fixtureScope(), agent = agentStore(scope), c = agent.createConversation("library", title);
  const user = agent.appendMessage({ conversationId: c.id, role: "user", text: "do it", context: CTX });
  return { scope, agent, id: c.id, user };
}
/** A journal an earlier server left: another boot id, a writer that is gone. */
function leftJournal(c: ReturnType<typeof conversation>, over: Partial<JournalHeaderInput> = {}) {
  const runId = `r_${randomBytes(16).toString("hex")}`;
  const journal = openRunJournal(recovery.journalRoot(), {
    runId, boot: randomBytes(16).toString("hex"), pid: 2 ** 22 + 23, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 600_000,
    workspaceId: c.scope.workspaceId, userId: c.scope.userId, scope: "library", conversationId: c.id, userMessageId: c.user.id,
    store: recovery.storeName(), ...over,
  });
  return { runId, journal };
}
const receiptOf = (c: ReturnType<typeof conversation>, runId: string) => new ReceiptStore(getStore(c.scope)).get(recovery.receiptIdFor(runId));
const quiet = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
/** A kept canvas removal: it counts on a receipt without a mark, for the receipt's reader to settle against the canvas. */
const kept = (id: string) => ({ v: 2, kind: "canvas", action: "remove_nodes", canvasId: "cv_1", nodeIds: [id], clocks: { "4242": 3 } });
/** The whole line of `text` that holds `marker` (never the header), without its newline. */
const lineOf = (text: string, marker: string) => { expect(lineStart(text, marker)).toBeGreaterThan(0); return lineWith(text, marker); };
/** Drops the file's last newline, as an interrupted write leaves the last line. */
const cutLastNewline = (path: string) => { const text = readFileSync(path, "utf8"); writeFileSync(path, text.slice(0, -1)); return text.slice(0, -1); };
/** A person settles a journal recovery would not: removes the file (wherever it is) and clears the run's marks. */
const forget = (c: ReturnType<typeof conversation>, runId: string, path: string) => {
  for (const p of [path, `${path}.failed`]) rmSync(p, { force: true });
  clearAgentChangeMarks(getStore(c.scope), runId);
};

/** Runs every pass recovery gives an uncertain journal, checking it is never replayed or changed, then set aside. */
function failsClosed(c: ReturnType<typeof conversation>, runId: string, path: string, marks: number[]) {
  const bytes = readFileSync(path, "utf8");
  for (const attempt of [1, 2, 3]) {
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [runId] });
    expect([receiptOf(c, runId), [...agentChangeMarks(getStore(c.scope), runId)]]).toEqual([null, marks]);
    if (attempt < 3) expect([readFileSync(path, "utf8"), readRunJournal(path)!.attempts]).toEqual([bytes, attempt]);
  }
  expect([existsSync(path), readFileSync(`${path}.failed`, "utf8")]).toEqual([false, bytes]);
}

describe("an uncertain journal is never replayed or deleted", () => {
  it("a malformed line before a kept, unmarked removal keeps the only evidence of that removal", () => {
    const c = conversation("Malformed before kept"), { runId, journal } = leftJournal(c);
    quiet();
    appendFileSync(journal.path, '{"t":"child","pid":"oops"}\n'); // a whole line that does not read
    expect(journal.change(kept("n_1"), "Removed 1 node", true)).toBe(1);
    expect(readRunJournal(journal.path)).toMatchObject({ damaged: true, uncertain: true, changes: [] });
    // Before: the read stopped at the damage, saw no change and no mark, and deleted the file.
    failsClosed(c, runId, journal.path, []);
    expect(readFileSync(`${journal.path}.failed`, "utf8")).toContain('"keep":true');
    rmSync(`${journal.path}.failed`);
  });

  it("a kept removal whose line lost its newline is kept, not dropped as a cut-off write", () => {
    const c = conversation("Kept cut off"), { runId, journal } = leftJournal(c);
    quiet();
    expect(journal.change(kept("n_2"), "Removed 1 node", true)).toBe(1);
    cutLastNewline(journal.path);
    expect(readRunJournal(journal.path)).toMatchObject({ torn: true, damaged: false, uncertain: true, changes: [] });
    failsClosed(c, runId, journal.path, []);
    rmSync(`${journal.path}.failed`);
  });

  it("a cut-off retract of a cancelled kept removal never puts that removal back on a receipt", () => {
    const c = conversation("Retract cut off"), { runId, journal } = leftJournal(c);
    quiet();
    expect(journal.change(kept("n_3"), "Removed 1 node", true)).toBe(1);
    expect(journal.retract(1, true)).toBe("done");
    cutLastNewline(journal.path);
    // Without its newline the retract is not read, so the kept removal would count again.
    expect(readRunJournal(journal.path)).toMatchObject({ uncertain: true, changes: [{ n: 1, keep: true }], retracted: [] });
    failsClosed(c, runId, journal.path, []);
    rmSync(`${journal.path}.failed`);
  });

  it("an upload that an unreadable change line may name is not swept while that journal is there", () => {
    const c = conversation("Unreadable media"), store = getStore(c.scope), { journal } = leftJournal(c);
    setPendingAgentChanges(null);
    recovery.registerPendingRunChanges();
    const named = saveUpload(PNG_1X1, store).path, loose = saveUpload(PNG_1X1, store).path;
    // The change line was damaged on disk after its payload began: what it names cannot be read.
    appendFileSync(journal.path, `{"t":"change","n":1,"change":{"action":"delete_item","media":{"root":"store","path":"${named}"}x\n`);
    journal.keep();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(deleteUploads([named, loose], store)).toBe(0);
    expect([uploadExists(named, store), uploadExists(loose, store)]).toEqual([true, true]);
    // Once a person removes the file, the sweep goes on as usual.
    rmSync(journal.path);
    expect(deleteUploads([named, loose], store)).toBe(2);
    setPendingAgentChanges(null);
  });
});

describe("a whole line that is blank or not UTF-8 is damage, never read as something else (Astra case 4)", () => {
  it("a blank line where a retract was keeps the removal it took back off every receipt, and the file byte for byte", () => {
    const c = conversation("Blank retract"), { runId, journal } = leftJournal(c);
    quiet();
    expect(journal.change({ action: "create_board", boardId: "b_blank" }, "Created board")).toBe(1);
    markAgentChange(getStore(c.scope), runId, 1);
    expect(journal.change(kept("n_blank"), "Removed 1 node", true)).toBe(2);
    expect(journal.retract(2, true, false)).toBe("done");
    journal.keep();
    // The retract line's text is gone and its newline is left: a blank whole line, which this server never writes.
    const text = readFileSync(journal.path, "utf8");
    const retract = `${lineOf(text, '"t":"retract","n":2,')}\n`;
    expect(text).toContain(retract);
    writeFileSync(journal.path, text.replace(retract, "\n"));
    // Before: the blank line was skipped, the read was certain, and the removal went back on the receipt.
    expect(readRunJournal(journal.path)).toMatchObject({ damaged: true, uncertain: true });
    failsClosed(c, runId, journal.path, [1]);
    rmSync(`${journal.path}.failed`);
  });

  it("invalid UTF-8 in a committed change is never read as a replacement character, never replayed, and kept byte for byte", () => {
    const c = conversation("Bad UTF-8"), { runId, journal } = leftJournal(c), ws = c.scope.workspaceId;
    quiet();
    expect(journal.change({ action: "create_board", boardId: "b_ABC" }, "ABC")).toBe(1);
    markAgentChange(getStore(c.scope), runId, 1);
    journal.keep();
    expect(() => recovery.pendingRunChanges(ws)).not.toThrow();
    const bytes = readFileSync(journal.path), at = bytes.indexOf("b_ABC");
    bytes[at + 2] = 0xff; // the "A" becomes a byte that is never UTF-8
    writeFileSync(journal.path, bytes);
    // Before: read as "b_\uFFFDBC", stored so on the receipt, and the journal holding the original bytes was deleted.
    expect(readRunJournal(journal.path)).toMatchObject({ damaged: true, uncertain: true, changes: [] });
    expect(() => recovery.pendingRunChanges(ws)).toThrow(/cannot be read/);
    for (const attempt of [1, 2, 3]) {
      expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [runId] });
      expect([receiptOf(c, runId), [...agentChangeMarks(getStore(c.scope), runId)]]).toEqual([null, [1]]);
      if (attempt < 3) expect(readFileSync(journal.path).equals(bytes)).toBe(true);
    }
    expect([existsSync(journal.path), readFileSync(`${journal.path}.failed`).equals(bytes)]).toEqual([false, true]);
    // Set aside, it still holds the upload sweep back: what that line names is unknown.
    expect(() => recovery.pendingRunChanges(ws)).toThrow(/cannot be read/);
    rmSync(`${journal.path}.failed`);
  });

  it("reads valid UTF-8 exactly, and a change cut off inside a character is only a cut-off line", () => {
    const c = conversation("Valid UTF-8"), { runId, journal } = leftJournal(c);
    quiet();
    const change = { action: "create_board", boardId: "b_cafe", title: "Café ☕ 𝄞" };
    expect(journal.change(change, "Café ☕")).toBe(1);
    markAgentChange(getStore(c.scope), runId, 1);
    expect(readRunJournal(journal.path)).toMatchObject({ torn: false, uncertain: false, changes: [{ n: 1, change, label: "Café ☕" }] });
    expect(journal.change({ action: "create_board", boardId: "b_cut", title: "☕☕" })).toBe(2);
    const bytes = readFileSync(journal.path);
    writeFileSync(journal.path, bytes.subarray(0, bytes.lastIndexOf(0xe2) + 1)); // stops after the first byte of a "☕"
    expect(readRunJournal(journal.path)).toMatchObject({ torn: true, damaged: false, uncertain: true, changes: [{ n: 1, change }] });
    journal.discard();
  });
});

describe("a certain journal with a cut-off harmless line stays retryable, its bytes untouched", () => {
  it("a whole marked change plus a cut-off child line survives one failed attempt and is recovered on the retry", () => {
    const c = conversation("Child cut off"), store = getStore(c.scope), { runId, journal } = leftJournal(c);
    const warn = quiet();
    expect(journal.change({ action: "create_board", boardId: "b_child_cut" }, "Created board")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.child(4_000_001, "proc:boot:1");
    const bytes = cutLastNewline(journal.path);
    expect(readRunJournal(journal.path)).toMatchObject({ torn: true, damaged: false, uncertain: false, changes: [{ n: 1 }], children: [] });
    // A failure that counts: storage trouble (a full store) is retried without counting.
    vi.spyOn(ReceiptStore.prototype, "record").mockImplementationOnce(() => { throw new Error("receipt rejected"); });

    // Before: counting the attempt could not be done after the cut-off line, so the file was set aside at once.
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [runId] });
    expect([existsSync(journal.path), readFileSync(journal.path, "utf8"), readRunJournal(journal.path)!.attempts]).toEqual([true, bytes, 1]);
    expect([receiptOf(c, runId), [...agentChangeMarks(store, runId)]]).toEqual([null, [1]]);
    expect(warn.mock.calls.at(-1)).toEqual(["[agent] run recovery failed; retried on the next start"]);

    vi.restoreAllMocks();
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
    expect([receiptOf(c, runId)?.summary, [...agentChangeMarks(store, runId)], existsSync(journal.path), existsSync(`${journal.path}.attempts`)])
      .toEqual(["Created board", [], false, false]);
  });

  it("only cut-off child, reply, receipt and end lines are harmless; change, retract and unknown starts are not", () => {
    const c = conversation("Tails");
    const certain = (tail: string | ((path: string) => string)) => {
      const { journal } = leftJournal(c);
      journal.keep();
      appendFileSync(journal.path, typeof tail === "string" ? tail : tail(journal.path));
      const read = readRunJournal(journal.path)!;
      rmSync(journal.path);
      return !read.uncertain;
    };
    // A cut-off line as the writer leaves it: its lead links it to the last whole line, then the start of its fields.
    const cut = (partial: string) => (path: string) => nextFragment(path, partial);
    // A whole line that lost its newline, sealed and chained as the writer would have written it next.
    const end = (path: string) => nextLine(path, { t: "end" }), child = (path: string) => nextLine(path, { t: "child", pid: 12 });
    expect([...['{"t":"child","pid":12', '{"t":"chi', '{"t":"reply","replyId":"m_', '{"t":"rec', '{"t":"receipt","rec', '{"t":"e'].map(cut), end, child, (p: string) => child(p).slice(0, -4)].map(certain))
      .toEqual([true, true, true, true, true, true, true, true, true]);
    expect([...['{"t":"change","n":1', '{"t":"c', '{"t":"re', '{"t":"', "{"].map(cut), (p: string) => nextLine(p, { t: "retract", n: 1 }), (p: string) => cut("{")(p).slice(0, -1), "garbage"].map(certain))
      .toEqual([false, false, false, false, false, false, false, false]);
    // A cut-off line whose lead does not link it to the last whole line, or that has none, cannot be placed: a whole
    // line before it may be missing (a retract, say), so even a harmless type leaves the journal uncertain.
    expect(['{"t":"child","pid":12', '{"t":"end"', '{"p":"00000000","t":"end"', '{"p":"","t":"child","pid":12', (p: string) => cut('{"t":"end"')(p).replace(/"p":"(.)/, (_, h: string) => `"p":"${h === "0" ? "1" : "0"}`)].map(certain))
      .toEqual([false, false, false, false, false]);
    // A whole line that lost only its newline is read by its checksum: one that parses without it was changed on disk
    // (no prefix of a sealed line is JSON), so even a harmless type may have been a retract. So is one sealed alone,
    // not chained to the line before it: a line between them is missing.
    const resealed = (path: string) => end(path).replace(/"c":"(.)/, (_, h: string) => `"c":"${h === "0" ? "1" : "0"}`); // one checksum digit changed
    expect(['{"t":"end"}', '{"t":"child","pid":12}', cut('{"t":"end"}'), resealed, journalLine({ t: "end" }), journalLine({ t: "child", pid: 12 })].map(certain))
      .toEqual([false, false, false, false, false, false]);
    // A tail is judged by all of it, not by how it starts: a harmless start followed by more (two lines run together,
    // a closed line with text after it, a control character) may hide a change or a retract.
    expect(['{"t":"child","pid":1}{"t":"retract","n":1', '{"t":"end"}{"t":"change","n":2', '{"t":"end"}x', '{"t":"child","pid":1\u0000'].map(cut)
      .map(certain)).toEqual([false, false, false, false]);
  });
});

describe("a cut-off last line that is not whole UTF-8 is a cut-off line, never no line (Astra blocker 2 on 297c2e0)", () => {
  for (const tail of [[0xe2], [0xe2, 0x82]]) {
    const hex = Buffer.from(tail).toString("hex");
    it(`a cancelled kept removal whose retract was cut off to ${hex} never goes back on a receipt, and the bytes are kept`, () => {
      const c = conversation(`Tail ${hex}`), store = getStore(c.scope), { runId, journal } = leftJournal(c), ws = c.scope.workspaceId;
      quiet();
      expect(journal.change({ action: "create_board", boardId: `b_tail_${hex}` }, "Created board")).toBe(1);
      markAgentChange(store, runId, 1);
      expect(journal.change(kept(`n_tail_${hex}`), "Removed 1 node", true)).toBe(2);
      expect(journal.retract(2, true, false)).toBe("done");
      journal.keep();
      // The write of the retract stopped after its first byte or two, and nothing after it reached the file.
      const whole = readFileSync(journal.path), mark = whole.indexOf('"t":"retract","n":2,');
      expect(mark).toBeGreaterThan(0);
      const at = whole.lastIndexOf(0x0a, mark) + 1;
      const bytes = Buffer.concat([whole.subarray(0, at), Buffer.from(tail)]);
      writeFileSync(journal.path, bytes);
      // Before: a streaming decode read the bytes as "", so the file seemed to end in a newline: certain, and the
      // cancelled removal counted again.
      expect(readRunJournal(journal.path)).toMatchObject({ torn: true, damaged: false, uncertain: true, changes: [{ n: 1 }, { n: 2, keep: true }], retracted: [] });
      // What it may hold is unknown, so it holds the upload sweep back.
      expect(() => recovery.pendingRunChanges(ws)).toThrow(/cannot be read/);
      for (const attempt of [1, 2, 3]) {
        expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [runId] });
        expect([receiptOf(c, runId), [...agentChangeMarks(store, runId)]]).toEqual([null, [1]]);
        if (attempt < 3) expect([readFileSync(journal.path).equals(bytes), readRunJournal(journal.path)!.attempts]).toEqual([true, attempt]);
      }
      expect([existsSync(journal.path), readFileSync(`${journal.path}.failed`).equals(bytes)]).toEqual([false, true]);
      expect(() => recovery.pendingRunChanges(ws)).toThrow(/cannot be read/);
      rmSync(`${journal.path}.failed`);
    });
  }
});

describe("a journal is acted on only when its header is its file's own and every line reads as written (Astra blocker 3 on 297c2e0)", () => {
  /** The run id with its last hex digit changed: another valid id. */
  const otherRun = (id: string) => `${id.slice(0, -1)}${id.endsWith("0") ? "1" : "0"}`;
  /** A whole line with its checksum taken off, as JSON. */
  const unsealed = (line: string) => { const o = JSON.parse(line) as Record<string, unknown>; delete o.p; delete o.c; return o; };
  function deleting(c: ReturnType<typeof conversation>) {
    const store = getStore(c.scope), { runId, journal } = leftJournal(c);
    setPendingAgentChanges(null);
    recovery.registerPendingRunChanges();
    const media = saveUpload(PNG_1X1, store).path;
    const change = { action: "delete_item", itemId: `i_${runId.slice(2, 10)}`, media: { root: "store", path: media } };
    expect(journal.change(change, "Deleted 1 item")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.keep();
    const text = readFileSync(journal.path, "utf8"), nl = text.indexOf("\n");
    return { store, runId, journal, media, change, head: text.slice(0, nl), rest: text.slice(nl) };
  }

  for (const how of ["changed in place", "changed and sealed again"] as const) {
    it(`a header whose run id differs from its file name by one hex digit (${how}) does nothing, is set aside byte for byte, and keeps its media`, () => {
      const c = conversation(`Header ${how}`), { store, runId, journal, media, head, rest } = deleting(c);
      const warn = quiet(), other = otherRun(runId);
      const forged = how === "changed in place" ? head.replace(runId, other) : journalLine({ ...unsealed(head), runId: other });
      expect(forged).not.toBe(head);
      const bytes = `${forged}${rest}`;
      writeFileSync(journal.path, bytes);
      expect(readRunJournal(journal.path)).toBeNull();
      // Before: recovered as the other run, its journal deleted, the real run's mark left behind and the upload free.
      const report = recovery.recoverInterruptedRuns();
      expect([report.recovered, report.failed, report.stopped]).toEqual([[], [], 0]);
      expect(warn.mock.calls.at(-1)).toEqual(["[agent] run journal unreadable; set aside"]);
      expect([receiptOf(c, runId), receiptOf(c, other), [...agentChangeMarks(store, runId)], [...agentChangeMarks(store, other)]]).toEqual([null, null, [1], []]);
      expect([existsSync(journal.path), readFileSync(`${journal.path}.failed`, "utf8")]).toEqual([false, bytes]);
      // Whose the file is cannot be told, so it holds the upload sweep back for every workspace. Sealed again, the
      // header no longer chains to the lines after it, so those cannot be read either.
      expect(() => recovery.pendingRunChanges("ws_other")).toThrow(/cannot be read/);
      expect([deleteUploads([media], store), uploadExists(media, store)]).toEqual([0, true]);
      rmSync(`${journal.path}.failed`);
      setPendingAgentChanges(null);
    });
  }

  it("a header whose workspace was changed on disk is unreadable, so the real workspace's upload stays held", () => {
    const c = conversation("Header workspace"), { store, runId, journal, media, head, rest } = deleting(c);
    quiet();
    const ws = c.scope.workspaceId, forged = head.replace(`"workspaceId":"${ws}"`, '"workspaceId":"ws_elsewhere"');
    expect(forged).not.toBe(head);
    writeFileSync(journal.path, `${forged}${rest}`);
    // Before: read as the other workspace's, so the scan for the real one passed over it and the upload could go.
    expect(readRunJournal(journal.path)).toBeNull();
    expect(() => recovery.pendingRunChanges(ws)).toThrow(/cannot be read/);
    expect([deleteUploads([media], store), uploadExists(media, store)]).toEqual([0, true]);
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [] });
    expect([receiptOf(c, runId), [...agentChangeMarks(store, runId)], existsSync(`${journal.path}.failed`)]).toEqual([null, [1], true]);
    rmSync(`${journal.path}.failed`);
    setPendingAgentChanges(null);
  });

  it("a change or retract line changed on disk is damage: never replayed, never read as the other change", () => {
    const c = conversation("Line changed"), store = getStore(c.scope), { runId, journal } = leftJournal(c);
    quiet();
    expect(journal.change({ action: "create_board", boardId: "b_abc" }, "Created board")).toBe(1);
    markAgentChange(store, runId, 1);
    expect(journal.change(kept("n_line"), "Removed 1 node", true)).toBe(2);
    expect(journal.retract(2, true, false)).toBe("done");
    journal.keep();
    const text = readFileSync(journal.path, "utf8");
    // One character of the first change, then the number its retract names: each line still JSON, its checksum not.
    const retract = lineOf(text, '"t":"retract","n":2,');
    const edits: Array<[string, string]> = [['"boardId":"b_abc"', '"boardId":"b_abd"'], [retract, retract.replace('"n":2', '"n":1')]];
    for (const [from, to] of edits) {
      expect(text).toContain(from);
      writeFileSync(journal.path, text.replace(from, to));
      expect(readRunJournal(journal.path)).toMatchObject({ damaged: true, uncertain: true });
    }
    writeFileSync(journal.path, text.replace('"boardId":"b_abc"', '"boardId":"b_abd"'));
    expect(readRunJournal(journal.path)).toMatchObject({ changes: [] });
    failsClosed(c, runId, journal.path, [1]);
    expect(readFileSync(`${journal.path}.failed`, "utf8")).toContain("b_abd");
    rmSync(`${journal.path}.failed`);
  });
});

describe("a journal that cannot be inspected keeps its uploads (Astra blocker 2 on 8f4ef28)", () => {
  it("one byte over the cap, it is never skipped as not ours: the upload it names stays, its mark stays, and no receipt is stored", () => {
    const c = conversation("Over the cap"), store = getStore(c.scope), { runId, journal } = leftJournal(c), ws = c.scope.workspaceId;
    setPendingAgentChanges(null);
    recovery.registerPendingRunChanges();
    const media = saveUpload(PNG_1X1, store).path, loose = saveUpload(PNG_1X1, store).path;
    expect(journal.change({ action: "delete_item", itemId: "i_cap", media: { root: "store", path: media } }, "Deleted 1 item")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.keep();
    expect(recovery.pendingRunChanges(ws)).toHaveLength(1);
    truncateSync(journal.path, MAX_JOURNAL_BYTES + 1); // sparse: no real disk use
    const warn = quiet();
    // Before: skipped as not this server's journal, so nothing held the upload and the sweep deleted it.
    for (const scan of [ws, "ws_other", undefined]) expect(() => recovery.pendingRunChanges(scan)).toThrow(/cannot be inspected/);
    expect([deleteUploads([media, loose], store), uploadExists(media, store), uploadExists(loose, store)]).toEqual([0, true, true]);
    // Recovery cannot read it either: it is set aside, never deleted, its mark kept, no receipt; still holding the sweep.
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [] });
    expect(warn.mock.calls.at(-1)).toEqual(["[agent] run journal unreadable; set aside"]);
    expect([existsSync(journal.path), existsSync(`${journal.path}.failed`), [...agentChangeMarks(store, runId)], receiptOf(c, runId)]).toEqual([false, true, [1], null]);
    expect([deleteUploads([media], store), uploadExists(media, store)]).toEqual([0, true]);
    // Once a person removes the file and clears the run's marks, the sweep goes on as usual.
    forget(c, runId, journal.path);
    expect(deleteUploads([media, loose], store)).toBe(2);
    setPendingAgentChanges(null);
  });
});

describe("version 1 journals that earlier builds wrote are still read (Astra warning on 8f4ef28)", () => {
  /** The same run as an earlier build wrote it: a removal kept, then taken back, after a committed board. */
  const v1Lines = (c: ReturnType<typeof conversation>, runId: string) => [
    { v: 1, t: "run", runId, boot: randomBytes(16).toString("hex"), pid: 2 ** 22 + 25, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 600_000,
      workspaceId: c.scope.workspaceId, userId: c.scope.userId, scope: "library", conversationId: c.id, userMessageId: c.user.id, store: recovery.storeName() },
    { t: "change", n: 1, change: { action: "create_board", boardId: `b_${runId.slice(2, 10)}` }, label: "Created board" },
    { t: "change", n: 2, change: kept(`n_${runId.slice(2, 10)}`), label: "Removed 1 node", keep: true },
    { t: "retract", n: 2 },
    { t: "end" },
  ];
  // Plain JSON lines (297c2e0), and each line sealed on its own (8f4ef28).
  const forms = { plain: (line: Record<string, unknown>) => JSON.stringify(line), "sealed line by line": (line: Record<string, unknown>) => legacyLine(line) };
  for (const [form, write] of Object.entries(forms)) {
    it(`a ${form} version 1 journal is recovered as written: the board on the receipt, the removal it took back left off`, () => {
      const c = conversation(`Version 1 ${form}`), store = getStore(c.scope), runId = `r_${randomBytes(16).toString("hex")}`;
      const path = `${recovery.journalRoot()}/${runId}.jsonl`;
      writeFileSync(path, `${v1Lines(c, runId).map(write).join("\n")}\n`, { mode: 0o600 });
      markAgentChange(store, runId, 1);
      expect(readRunJournal(path)).toMatchObject({ header: { v: 1, runId }, changes: [{ n: 1 }], retracted: [2], ended: true, uncertain: false });
      // Before: the version 2 reader did not know the header, so the journal was set aside and nothing recovered.
      expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
      expect([receiptOf(c, runId)?.changes, [...agentChangeMarks(store, runId)], existsSync(path), existsSync(`${path}.failed`)])
        .toEqual([[{ action: "create_board", boardId: `b_${runId.slice(2, 10)}` }], [], false, false]);
    });
  }

  // Devin's warning B on d41e07c: a version 1 line stands alone, so a retract whose number was changed reads as well
  // as the real one. One that takes back a change still holding its commit mark contradicts the store: never settled.
  for (const [form, write] of Object.entries(forms)) {
    it(`a ${form} version 1 retract of a change that still holds its commit mark is set aside, the mark and the change kept`, () => {
      const c = conversation(`Version 1 contradiction ${form}`), store = getStore(c.scope), runId = `r_${randomBytes(16).toString("hex")}`;
      const path = `${recovery.journalRoot()}/${runId}.jsonl`;
      quiet();
      const lines = v1Lines(c, runId).map((line) => (line.t === "retract" ? { ...line, n: 1 } : line));
      writeFileSync(path, `${lines.map(write).join("\n")}\n`, { mode: 0o600 });
      markAgentChange(store, runId, 1);
      expect(readRunJournal(path)).toMatchObject({ header: { v: 1 }, changes: [{ n: 2, keep: true }], retracted: [1], uncertain: false });
      // Before: change 1 left the receipt, the kept removal took its place, and change 1's mark was cleared for good.
      failsClosed(c, runId, path, [1]);
    });
  }

  it("a version 1 line changed on disk is still damage where its form can tell: a sealed line's checksum, a seal where none was written", () => {
    const c = conversation("Version 1 damage"), runId = `r_${randomBytes(16).toString("hex")}`, path = `${recovery.journalRoot()}/${runId}.jsonl`;
    const sealed = v1Lines(c, runId).map((line) => legacyLine(line));
    writeFileSync(path, `${sealed.map((l, i) => (i === 1 ? l.replace('"Created board"', '"Created boarD"') : l)).join("\n")}\n`, { mode: 0o600 });
    expect(readRunJournal(path)).toMatchObject({ damaged: true, uncertain: true, changes: [] });
    // A plain journal never carried a seal: a sealed line in one was not written by that build.
    const plain = v1Lines(c, runId).map((line) => JSON.stringify(line));
    writeFileSync(path, `${plain.map((l, i) => (i === 3 ? sealed[3] : l)).join("\n")}\n`, { mode: 0o600 });
    expect(readRunJournal(path)).toMatchObject({ damaged: true, uncertain: true, retracted: [] });
    rmSync(path);
  });
});

describe("a whole line missing between sealed lines is damage (Astra warning on 8f4ef28)", () => {
  it("a retract line deleted whole, newline and all, never puts the removal it took back on a receipt", () => {
    const c = conversation("Retract deleted"), { runId, journal } = leftJournal(c);
    quiet();
    expect(journal.change({ action: "create_board", boardId: "b_gap" }, "Created board")).toBe(1);
    markAgentChange(getStore(c.scope), runId, 1);
    expect(journal.change(kept("n_gap"), "Removed 1 node", true)).toBe(2);
    expect(journal.retract(2, true, false)).toBe("done");
    journal.keep();
    const text = readFileSync(journal.path, "utf8"), retract = `${lineOf(text, '"t":"retract","n":2,')}\n`;
    writeFileSync(journal.path, text.replace(retract, ""));
    // Before: each line was sealed on its own, so every line left still read; the removal counted again.
    expect(readRunJournal(journal.path)).toMatchObject({ damaged: true, uncertain: true, changes: [{ n: 1 }, { n: 2, keep: true }], retracted: [] });
    failsClosed(c, runId, journal.path, [1]);
    rmSync(`${journal.path}.failed`);
  });

  it("so is a change line deleted whole, and two lines that swapped places", () => {
    const c = conversation("Lines moved"), { journal } = leftJournal(c);
    for (const id of ["b_1", "b_2", "b_3"]) journal.change({ action: "create_board", boardId: id }, "Created board");
    journal.keep();
    const lines = readFileSync(journal.path, "utf8").split("\n");
    writeFileSync(journal.path, [lines[0], lines[1], lines[3], lines[4], ""].join("\n"));
    expect(readRunJournal(journal.path)).toMatchObject({ damaged: true, uncertain: true, changes: [{ n: 1 }] });
    writeFileSync(journal.path, [lines[0], lines[2], lines[1], lines[3], lines[4], ""].join("\n"));
    expect(readRunJournal(journal.path)).toMatchObject({ damaged: true, uncertain: true, changes: [] });
    rmSync(journal.path);
  });
});

describe("a cut-off line that may be a committed change holds the upload it may name (Astra blocker 2 on 2906c9b)", () => {
  /** A deleted item's committed change, its media an upload the sweep would otherwise free. */
  function deletion(c: ReturnType<typeof conversation>) {
    const store = getStore(c.scope), { runId, journal } = leftJournal(c);
    setPendingAgentChanges(null);
    recovery.registerPendingRunChanges();
    const media = saveUpload(PNG_1X1, store).path, loose = saveUpload(PNG_1X1, store).path;
    expect(journal.change({ action: "delete_item", itemId: `i_${runId.slice(2, 10)}`, media: { root: "store", path: media } }, "Deleted 1 item")).toBe(1);
    markAgentChange(store, runId, 1);
    return { store, runId, journal, media, loose };
  }
  // Where the write of the change line stopped: right after its lead, after its type and number, inside its payload.
  const cuts = { "after its lead": '{"p":"', "at its number": '"n":1,', "inside its payload": '"action":"del' };
  for (const [where, upTo] of Object.entries(cuts)) {
    it(`a committed change cut off ${where}: never replayed, its mark kept, and its upload never swept`, () => {
      const c = conversation(`Change cut ${where}`), { store, runId, journal, media, loose } = deletion(c), ws = c.scope.workspaceId;
      quiet();
      const text = readFileSync(journal.path, "utf8"), at = lineStart(text, '"t":"change","n":1,');
      const bytes = text.slice(0, where === "after its lead" ? text.indexOf(",", at) + 1 : text.indexOf(upTo, at) + upTo.length);
      writeFileSync(journal.path, bytes);
      expect(readRunJournal(journal.path)).toMatchObject({ torn: true, damaged: false, uncertain: true, changes: [] });
      // Before: recovery refused the journal, but the scan read the fragment as naming nothing (it opens no payload),
      // so the sweep deleted the upload while change 1's mark said its write had committed.
      expect(() => recovery.pendingRunChanges(ws)).toThrow(/cannot be read/);
      expect([deleteUploads([media, loose], store), uploadExists(media, store), uploadExists(loose, store)]).toEqual([0, true, true]);
      failsClosed(c, runId, journal.path, [1]);
      expect([deleteUploads([media], store), uploadExists(media, store), receiptOf(c, runId)]).toEqual([0, true, null]);
      // Once a person removes the file and clears the run's marks, the sweep goes on as usual.
      forget(c, runId, journal.path);
      expect(deleteUploads([media, loose], store)).toBe(2);
      setPendingAgentChanges(null);
    });
  }

  it("a version 2 journal, whose cut-off line cannot be placed, holds its uploads whatever the line starts with", () => {
    const c = conversation("Version 2 cut"), store = getStore(c.scope), runId = `r_${randomBytes(16).toString("hex")}`, ws = c.scope.workspaceId;
    const path = `${recovery.journalRoot()}/${runId}.jsonl`;
    setPendingAgentChanges(null);
    recovery.registerPendingRunChanges();
    const media = saveUpload(PNG_1X1, store).path;
    const lines = legacyJournal([
      { v: 2, t: "run", runId, boot: randomBytes(16).toString("hex"), pid: 2 ** 22 + 27, start: null, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 600_000,
        workspaceId: ws, userId: c.scope.userId, scope: "library", conversationId: c.id, userMessageId: c.user.id, store: recovery.storeName() },
      { t: "change", n: 1, change: { action: "create_board", boardId: `b_${runId.slice(2, 10)}` }, label: "Created board" },
    ]);
    quiet();
    for (const tail of ['{"t":"change","n":2,', '{"t":"end"', '{"t":"child","pid":12']) {
      writeFileSync(path, `${lines.join("\n")}\n${tail}`, { mode: 0o600 });
      expect(readRunJournal(path), tail).toMatchObject({ header: { v: 2 }, uncertain: true, changes: [{ n: 1 }] });
      expect(() => recovery.pendingRunChanges(ws), tail).toThrow(/cannot be read/);
      expect([deleteUploads([media], store), uploadExists(media, store)]).toEqual([0, true]);
    }
    // Whole, the same version 2 journal is read and recovered as written.
    writeFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
    markAgentChange(store, runId, 1);
    expect(readRunJournal(path)).toMatchObject({ header: { v: 2, runId }, changes: [{ n: 1 }], uncertain: false });
    expect(recovery.pendingRunChanges(ws)).toHaveLength(1);
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
    expect([receiptOf(c, runId)?.summary, existsSync(path)]).toEqual(["Created board", false]);
    setPendingAgentChanges(null);
  });
});

describe("a commit mark whose change line is gone holds the upload sweep back (Devin's blocker 1 on d41e07c)", () => {
  it("a committed deletion cut off the file exactly at the newline before its line: its upload outlives the media hold, set aside or not", () => {
    const c = conversation("Clean cut before change"), store = getStore(c.scope), ws = c.scope.workspaceId, { runId, journal } = leftJournal(c);
    setPendingAgentChanges(null);
    recovery.registerPendingRunChanges();
    const media = saveUpload(PNG_1X1, store).path, loose = saveUpload(PNG_1X1, store).path;
    // The deletion as a route commits it: the upload held in the write's own transaction, the line journaled, the mark.
    const change = store.transaction(() => holdChangeMedia(store, { action: "delete_item", itemId: `i_${runId.slice(2, 10)}`, media: { root: "store", path: media } }));
    expect(change.mediaHoldId).toMatch(/^mh_/);
    expect(journal.change(change, "Deleted 1 item")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.keep();
    // Everything from the change line on is lost, at a line boundary: what is left is a whole journal that reads as certain.
    const text = readFileSync(journal.path, "utf8");
    writeFileSync(journal.path, text.slice(0, lineStart(text, '"t":"change","n":1,')));
    expect(readRunJournal(journal.path)).toMatchObject({ torn: false, damaged: false, uncertain: false, changes: [] });
    quiet();
    // Past the 30-day hold and the sweep's one-day grace for a fresh upload.
    const later = Date.now() + MEDIA_HOLD_TTL_MS + 2 * 86_400_000;
    const swept = () => sweepWorkspaceUploads(getIdentityStore(), later).filter((g) => g.startsWith(`${ws}/`));
    const held = () => {
      expect(() => recovery.pendingRunChanges(ws)).toThrow(/change 1 of agent run r_[0-9a-f]+ has no journal line/);
      expect(() => recovery.pendingRunChanges()).toThrow(/has no journal line/);
      expect([deleteUploads([media, loose], store), swept(), uploadExists(media, store), uploadExists(loose, store)]).toEqual([0, [], true, true]);
    };
    // Before: the scan read the clean prefix as naming nothing, so once the hold ran out the sweep deleted the upload
    // while change 1's mark still said its write had committed.
    held();
    // Recovery waits on the missing line, then sets the file aside, its mark kept; set aside, it still holds the sweep.
    failsClosed(c, runId, journal.path, [1]);
    held();
    // Once a person removes the file and clears the run's marks, the sweep goes on as usual.
    forget(c, runId, journal.path);
    expect(recovery.pendingRunChanges(ws)).toEqual([]);
    expect(swept()).toEqual(expect.arrayContaining([`${ws}/${media}`, `${ws}/${loose}`]));
    expect([uploadExists(media, store), uploadExists(loose, store)]).toEqual([false, false]);
    setPendingAgentChanges(null);
  });

  it("a set-aside journal still answers for its run's marks: a marked change whose line is there holds nothing back", () => {
    const c = conversation("Aside and whole"), store = getStore(c.scope), ws = c.scope.workspaceId, { runId, journal } = leftJournal(c);
    const board = { action: "create_board", boardId: `b_${runId.slice(2, 10)}` };
    expect(journal.change(board, "Created board")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.keep();
    setJournalAside(journal.path);
    expect([existsSync(`${journal.path}.failed`), recovery.pendingRunChanges(ws), recovery.pendingRunChanges()]).toEqual([true, [board], [board]]);
  });

  it("only a mark whose line is in neither its journal nor its live run holds the sweep, and only that of its own workspace", () => {
    const c = conversation("Marks and lines"), store = getStore(c.scope), ws = c.scope.workspaceId, { runId, journal } = leftJournal(c);
    const board = { action: "create_board", boardId: `b_${runId.slice(2, 10)}` }, lost = { action: "create_board", boardId: `b_${runId.slice(10, 18)}` };
    expect(journal.change(board, "Created board")).toBe(1);
    markAgentChange(store, runId, 1);
    // A marked change whose whole line is in the journal holds nothing back.
    expect(recovery.pendingRunChanges(ws)).toEqual([board]);
    expect(journal.change(lost, "Created board")).toBe(2);
    markAgentChange(store, runId, 2);
    const text = readFileSync(journal.path, "utf8");
    writeFileSync(journal.path, text.slice(0, lineStart(text, '"t":"change","n":2,')));
    expect(readRunJournal(journal.path)).toMatchObject({ uncertain: false, changes: [{ n: 1 }] });
    // Change 2's line is lost at a line boundary: the sweep of its workspace, and of every workspace, is held; that of
    // another workspace is not.
    expect(() => recovery.pendingRunChanges(ws)).toThrow(`committed change 2 of agent run ${runId} has no journal line`);
    expect(() => recovery.pendingRunChanges()).toThrow(`committed change 2 of agent run ${runId}`);
    expect(recovery.pendingRunChanges("ws_other")).toEqual([]);
    // A run still live in this process holds change 2 in memory: its line is not lost, and what it names is held from there.
    const run: LiveRun = {
      runId, scope: "library", agentName: "chat", conversationId: c.id, storeScope: c.scope,
      allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push: () => undefined,
      changes: [board, lost], changeMeta: [{ change: board, n: 1, labelled: true }, { change: lost, n: 2, labelled: true }],
    };
    agentGlobals().runs.set(runId, run);
    try { expect(recovery.pendingRunChanges(ws)).toEqual([board, lost, board]); }
    finally { agentGlobals().runs.delete(runId); }
    // Gone from memory, the mark again names a write nobody can read.
    expect(() => recovery.pendingRunChanges(ws)).toThrow(/change 2 of agent run/);
    journal.discard();
  });

  // How a journal can lose its run whole: cut inside its header or to nothing, or gone (a file that never reached the
  // disk, since creating one flushes no folder, or one a person removed).
  const losses: Array<[string, number | null]> = [["to zero bytes", 0], ["to its first 15 bytes", 15], ["away whole", null]];
  for (const [how, cut] of losses) {
    it(`a committed deletion whose journal is cut ${how}: recovered or not, its upload outlives the media hold while mark 1 stands (Devin's blocker on d6c5213)`, () => {
      const c = conversation(`Journal cut ${how}`), store = getStore(c.scope), ws = c.scope.workspaceId, { runId, journal } = leftJournal(c);
      setPendingAgentChanges(null);
      recovery.registerPendingRunChanges();
      const media = saveUpload(PNG_1X1, store).path, loose = saveUpload(PNG_1X1, store).path;
      const change = store.transaction(() => holdChangeMedia(store, { action: "delete_item", itemId: `i_${runId.slice(2, 10)}`, media: { root: "store", path: media } }));
      expect(journal.change(change, "Deleted 1 item")).toBe(1);
      markAgentChange(store, runId, 1);
      journal.keep();
      if (cut === null) rmSync(journal.path); else truncateSync(journal.path, cut);
      quiet();
      const day = 86_400_000, start = Date.now();
      const swept = (at: number) => sweepWorkspaceUploads(getIdentityStore(), at).filter((g) => g.startsWith(`${ws}/`));
      const held = () => {
        expect(() => recovery.pendingRunChanges(ws)).toThrow(`committed change 1 of agent run ${runId} has no journal line`);
        expect(() => recovery.pendingRunChanges()).toThrow(`committed change 1 of agent run ${runId} has no journal line`);
        for (const days of [32, 33]) expect(swept(start + days * day)).toEqual([]);
        expect([deleteUploads([media, loose], store), uploadExists(media, store), uploadExists(loose, store)]).toEqual([0, true, true]);
      };
      // Before: the scan took the empty or cut header for no run at all and the check read marks only for runs whose
      // header it read, so the sweep after the media hold deleted the upload while mark 1 said its write had committed.
      held();
      // Recovery has no run to finish: past the header's grace a cut header is set aside, and an absent file is nothing.
      expect(recovery.recoverInterruptedRuns(start + recovery.HEADER_GRACE_MS + 1)).toMatchObject({ recovered: [], failed: [] });
      expect([existsSync(journal.path), existsSync(`${journal.path}.failed`), receiptOf(c, runId), [...agentChangeMarks(store, runId)]])
        .toEqual([false, cut !== null, null, [1]]);
      held();
      // Once a person settles it (the file gone, the run's marks cleared), the sweep goes on as usual.
      forget(c, runId, journal.path);
      expect(recovery.pendingRunChanges(ws)).toEqual([]);
      expect(swept(start + 32 * day)).toEqual(expect.arrayContaining([`${ws}/${media}`, `${ws}/${loose}`]));
      setPendingAgentChanges(null);
    });
  }

  it("a mark is held only by a line of its own workspace's run: a journal or live run of that id elsewhere holds nothing (Devin's nit on da6534a)", () => {
    const c = conversation("Same run, other workspace"), store = getStore(c.scope), ws = c.scope.workspaceId, elsewhere = "ws_elsewhere_nit";
    const { runId, journal } = leftJournal(c, { workspaceId: elsewhere });
    const board = { action: "create_board", boardId: `b_${runId.slice(2, 10)}` };
    expect(journal.change(board, "Created board")).toBe(1);
    journal.keep();
    // The mark is this workspace's; the only line 1 of that run id is in a journal of another workspace.
    markAgentChange(store, runId, 1);
    // Before: the check matched by run id alone, so the sweep of every workspace took the other workspace's line for it.
    expect(() => recovery.pendingRunChanges()).toThrow(`committed change 1 of agent run ${runId} has no journal line`);
    expect(() => recovery.pendingRunChanges(ws)).toThrow(`committed change 1 of agent run ${runId} has no journal line`);
    expect(recovery.pendingRunChanges(elsewhere)).toEqual([board]);
    // The same for a live run of that id in the other workspace.
    rmSync(journal.path);
    const run: LiveRun = {
      runId, scope: "library", agentName: "chat", conversationId: c.id, storeScope: { ...c.scope, workspaceId: elsewhere },
      allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push: () => undefined,
      changes: [board], changeMeta: [{ change: board, n: 1, labelled: true }],
    };
    agentGlobals().runs.set(runId, run);
    try { expect(() => recovery.pendingRunChanges()).toThrow(`committed change 1 of agent run ${runId} has no journal line`); }
    finally { agentGlobals().runs.delete(runId); }
  });

  it("a member who left, with a journal of no changes and no marks, never holds the workspace's sweep back (Devin's warning B on d6c5213)", () => {
    const c = conversation("Member left"), store = getStore(c.scope), ws = c.scope.workspaceId, left = `u_left_${randomBytes(6).toString("hex")}`;
    const db = getIdentityStore().db;
    db.prepare("INSERT INTO users(id,created_at) VALUES (?,0)").run(left);
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,status,joined_at,updated_at) VALUES (?,?,'member','left',0,0)").run(ws, left);
    const { runId, journal } = leftJournal(c, { userId: left });
    journal.keep();
    setPendingAgentChanges(null);
    recovery.registerPendingRunChanges();
    quiet();
    const day = 86_400_000, start = Date.now(), first = saveUpload(PNG_1X1, store).path;
    // Before: the run's marks were read as the member who left, which the store refuses, so the sweep skipped the
    // workspace on every pass, for good.
    expect(recovery.pendingRunChanges(ws)).toEqual([]);
    expect(sweepWorkspaceUploads(getIdentityStore(), start + 32 * day)).toContain(`${ws}/${first}`);
    const second = saveUpload(PNG_1X1, store).path;
    expect(sweepWorkspaceUploads(getIdentityStore(), start + 33 * day)).toContain(`${ws}/${second}`);
    // A mark of that run without its line still holds the workspace back, whoever the run's member was.
    db.prepare("INSERT INTO agent_change_marks (workspace_id, run_id, n, created_at) VALUES (?, ?, 1, ?)").run(ws, runId, new Date().toISOString());
    expect(() => recovery.pendingRunChanges(ws)).toThrow(`committed change 1 of agent run ${runId} has no journal line`);
    setPendingAgentChanges(null);
  });
});

describe("a whole retract removed before a cut-off last line is found (Astra warning on 2906c9b)", () => {
  it("the cut-off end line's lead names the retract, so the removal it took back never returns", () => {
    const c = conversation("Retract before cut end"), { runId, journal } = leftJournal(c);
    quiet();
    expect(journal.change({ action: "create_board", boardId: "b_w1" }, "Created board")).toBe(1);
    markAgentChange(getStore(c.scope), runId, 1);
    expect(journal.change(kept("n_w1"), "Removed 1 node", true)).toBe(2);
    expect(journal.retract(2, true, false)).toBe("done");
    journal.keep();
    const text = readFileSync(journal.path, "utf8"), retract = `${lineOf(text, '"t":"retract","n":2,')}\n`, end = lineStart(text, '"t":"end"', "last");
    // The retract line taken out whole, and the end line cut off mid-write: every whole line left still chains.
    for (const keepOfEnd of [10, 30, text.length - 1 - end]) {
      const bytes = `${text.slice(0, end).replace(retract, "")}${text.slice(end, end + keepOfEnd)}`;
      writeFileSync(journal.path, bytes);
      // Before: the end fragment ({"t":"end") could not be checked against the line before it, was read as harmless,
      // and the cancelled removal went back on the receipt.
      expect(readRunJournal(journal.path), bytes.slice(-40)).toMatchObject({ damaged: false, uncertain: true, changes: [{ n: 1 }, { n: 2, keep: true }], retracted: [] });
    }
    failsClosed(c, runId, journal.path, [1]);
    expect(readFileSync(`${journal.path}.failed`, "utf8")).not.toContain('"t":"retract"');
    rmSync(`${journal.path}.failed`);
  });
});

describe("macOS process identity", () => {
  // Two processes that started an hour apart in the hour Los Angeles repeats when the clock goes back.
  const starts = [Date.UTC(2026, 10, 1, 8, 30), Date.UTC(2026, 10, 1, 9, 30)];
  const lstart = (at: number, timeZone: string) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", year: "numeric", hourCycle: "h23" })
      .formatToParts(at).map((x) => [x.type, x.value]));
    return `${p.weekday} ${p.month} ${String(p.day).padStart(2, " ")} ${p.hour}:${p.minute}:${p.second} ${p.year}\n`;
  };
  /** A stand-in for ps on a Mac whose local zone is Los Angeles: it honours TZ as ps does. Nothing is run or signalled. */
  const fakePs = (at: number, seen: NodeJS.ProcessEnv[] = []): import("@/agent-server/recovery").ProcessProbe => (command, args, env) => {
    seen.push(env);
    expect([command, args]).toEqual(["ps", ["-o", "lstart=", "-p", "4321"]]);
    return { status: 0, stdout: lstart(at, env.TZ === "UTC0" ? "UTC" : "America/Los_Angeles") };
  };

  it("reads the start in UTC and the C locale, so the repeated local hour cannot make two processes match", () => {
    // The local clock reads the same for both: that alone would be ambiguous.
    expect(lstart(starts[0]!, "America/Los_Angeles")).toBe(lstart(starts[1]!, "America/Los_Angeles"));
    const seen: NodeJS.ProcessEnv[] = [];
    const [a, b] = starts.map((at) => recovery.processStartTime(4321, "darwin", fakePs(at, seen)));
    expect(seen.map((e) => [e.TZ, e.LC_ALL, e.LANG])).toEqual([["UTC0", "C", "C"], ["UTC0", "C", "C"]]);
    const boot = recovery.osBootId();
    expect([a, b]).toEqual([`ps-utc:${boot}:Sun Nov 1 08:30:00 2026`, `ps-utc:${boot}:Sun Nov 1 09:30:00 2026`]);
    expect(a).not.toBe(b);
  });

  it("names the boot by its session UUID, which a stepped clock leaves alone, and falls back to the boot time", () => {
    const sysctl = (answers: Record<string, string | null>, seen: string[] = []): import("@/agent-server/recovery").ProcessProbe => (command, args, env) => {
      expect([command, args[0], env.LC_ALL]).toEqual(["sysctl", "-n", "C"]);
      seen.push(args[1]!);
      const out = answers[args[1]!];
      return out === null || out === undefined ? { status: 1, stdout: "" } : { status: 0, stdout: out };
    };
    const uuid = "6C3B0E5A-1D2F-4B0C-9E8A-0123456789AB", seen: string[] = [];
    // The clock was stepped between two reads: the boot time moved, the session did not.
    const a = recovery.readOsBootId("darwin", sysctl({ "kern.bootsessionuuid": `${uuid}\n`, "kern.boottime": "{ sec = 1798761600, usec = 5 } Thu Jan  1 00:00:00 2027\n" }, seen));
    const b = recovery.readOsBootId("darwin", sysctl({ "kern.bootsessionuuid": `${uuid}\n`, "kern.boottime": "{ sec = 1798761660, usec = 5 } Thu Jan  1 00:01:00 2027\n" }));
    expect([a, b, seen]).toEqual([`session:${uuid.toLowerCase()}`, `session:${uuid.toLowerCase()}`, ["kern.bootsessionuuid"]]);
    // No session UUID (an older system, or another BSD): the boot time, to the microsecond.
    expect(recovery.readOsBootId("freebsd", sysctl({ "kern.bootsessionuuid": null, "kern.boottime": "{ sec = 1798761600, usec = 123456 } Thu Jan  1 00:00:00 2027\n" })))
      .toBe("boottime:1798761600.123456");
    expect(recovery.readOsBootId("darwin", sysctl({ "kern.bootsessionuuid": "not-a-uuid", "kern.boottime": "garbled" }))).toBeNull();
    expect(recovery.readOsBootId("darwin", () => { throw new Error("spawn failed"); })).toBeNull();
  });

  it("anything not in the exact form, or a ps that fails, is not an identity, so the process is left alone", () => {
    const answer = (status: number | null, stdout: string): import("@/agent-server/recovery").ProcessProbe => () => ({ status, stdout });
    expect([
      recovery.processStartTime(4321, "darwin", answer(0, "dim.  1 nov. 01:30:00 2026\n")),
      recovery.processStartTime(4321, "darwin", answer(0, "Sun Nov  1 01:30:00 PST 2026\n")),
      recovery.processStartTime(4321, "darwin", answer(0, "")),
      recovery.processStartTime(4321, "darwin", answer(1, "Sun Nov  1 08:30:00 2026\n")),
      recovery.processStartTime(4321, "darwin", () => { throw new Error("spawn failed"); }),
    ]).toEqual([null, null, null, null, null]);
    // A start recorded by the earlier local-time form never equals a UTC one, so such a process is never stopped.
    const recorded = `ps:${recovery.osBootId()}:Sun Nov 1 01:30:00 2026`;
    expect(recovery.processStartTime(4321, "darwin", fakePs(starts[0]!))).not.toBe(recorded);
  });
});
