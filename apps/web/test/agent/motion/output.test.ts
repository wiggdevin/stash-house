// @vitest-environment node
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { followFile, outputReader } from "@/agent-server/motion/output";
import { endGroups } from "@/agent-server/motion/processes";
import { sweepMotionLeftovers } from "@/agent-server/motion/state";
import { sleep } from "../server/helpers";
import { MAX_LINE } from "@/agent-server/motion/runner";
import { removeTemps, specOf, temp } from "./kit";

afterEach(removeTemps);
function reader(maxLine = 1000, maxTotal = 1000) { const lines: string[] = [], over: string[] = []; return { lines, over, ...outputReader({ maxLine, maxTotal, line: (t) => lines.push(t), over: (w) => over.push(w) }) }; }

describe("CLI output", () => {
  it("joins lines and characters cut between chunks, and gives the last one without a line end", () => {
    const r = reader(), all = Buffer.from("one \u6e2c\u5b9a\ntwo\n\nlast");
    for (const b of all) r.feed(Buffer.from([b]));
    r.end(); r.end();
    expect([r.lines, r.over]).toEqual([["one \u6e2c\u5b9a", "two", "", "last"], []]);
  });
  it("counts bytes, and never hands over a line past its limit", () => {
    const wide = "\u6e2c".repeat(4); // 12 bytes, 4 characters
    const fits = reader(12); fits.feed(Buffer.from(`${wide}\n`)); expect([fits.lines, fits.over]).toEqual([[wide], []]);
    for (const chunks of [[`${wide}x\nnext\n`], [wide, "x\nnext\n"]]) { const r = reader(12); for (const c of chunks) r.feed(Buffer.from(c)); r.end(); expect([r.lines, r.over]).toEqual([[], ["line"]]); }
    const total = reader(100, 12); total.feed(Buffer.from(`${wide}`)); total.feed(Buffer.from("\n")); expect([total.lines, total.over]).toEqual([[], ["output"]]);
  });
  it("takes the largest spec on one line, however the CLI writes its characters", () => {
    const ascii = (s: string) => s.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`), input = { baseRevision: 0, spec: specOf() }, quotes = { baseRevision: 0, spec: specOf() };
    // Quotes are two bytes in the spec's own JSON and four once that JSON is a string inside another.
    for (const s of quotes.spec.slots as { value: string }[]) s.value = s.value.replace(/\u6e2c\u6e2c/g, '"""');
    for (const spec of [input, quotes]) for (const args of [spec, JSON.stringify(spec)]) {
      const line = ascii(JSON.stringify({ type: "item.completed", item: { type: "mcp_tool_call", tool: "motion_submit_spec", arguments: args } })), r = reader(MAX_LINE, MAX_LINE);
      r.feed(Buffer.from(`${line}\n`)); expect([r.lines.length, r.over], `${line.length} of ${MAX_LINE}`).toEqual([1, []]);
    }
  });
  it("follows a file as it grows, reads the rest at the end, and reports a file it cannot read", async () => {
    const f = join(temp(), "out"), r = reader(); writeFileSync(f, "a\n");
    let failed = 0;
    const end = followFile(openSync(f, "r"), r.feed, () => false, () => failed++, 10);
    await sleep(60); expect(r.lines).toEqual(["a"]);
    appendFileSync(f, "b\nc\n"); end(); end(); expect([r.lines, failed]).toEqual([["a", "b", "c"], 0]);
    const folder = openSync(temp(), "r"); followFile(folder, r.feed, () => false, () => failed++, 10);
    await sleep(60); expect(failed).toBe(1); expect(() => closeSync(folder)).toThrow();
  });
});

describe("ending process groups", () => {
  it("reports what outlives KILL, and returns only once it is gone", async () => {
    const none = 2 ** 30, late: number[] = []; let there = true, over = false; // a number no process can have
    const ending = endGroups(() => (there ? [none] : []), () => true, 0, (n) => late.push(n)).then((killed) => { over = true; return killed; });
    await sleep(3300); expect([late, over]).toEqual([[1], false]);
    there = false; expect(await ending).toBe(true);
    expect(await endGroups(() => [], () => true, 0, () => late.push(0))).toBe(false); expect(late).toEqual([1]);
  }, 10_000);
});

describe("leftovers of a stopped server", () => {
  it("removes run files and homes only, and never follows the Keychain link", () => {
    const root = temp(), outside = temp(), id = `mr_${"a".repeat(32)}`, uuid = "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b", codex = join(root, "deepseek", "codex-home"), home = join(root, "gemini", "agy", id), chat = join(root, "gemini", "agy", "c_other");
    for (const d of [codex, join(home, "Library"), chat]) mkdirSync(d, { recursive: true });
    writeFileSync(join(outside, "login.keychain-db"), "keep"); symlinkSync(outside, join(home, "Library", "Keychains"));
    for (const f of [`out-${uuid}.jsonl`, `rules-${uuid}.md`, "config.toml", "catalog.json"]) writeFileSync(join(codex, f), "x");
    writeFileSync(join(root, "deepseek", `pids-${id}`), "1\n"); symlinkSync(outside, join(root, "linked"));
    sweepMotionLeftovers(root);
    expect([existsSync(home), existsSync(chat), readdirSync(codex).sort(), readdirSync(join(root, "deepseek")), readdirSync(outside)]).toEqual([false, true, ["catalog.json", "config.toml"], ["codex-home"], ["login.keychain-db"]]);
    sweepMotionLeftovers(join(root, "missing"));
  });
});
