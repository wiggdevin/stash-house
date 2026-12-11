// @vitest-environment node
/** ENG-865 review WARN 3: the benchmark's kept server log never throws into the runner (scripts/site-bench/keep-log.mjs). */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script without types
import { keepLog } from "../../../../../scripts/site-bench/keep-log.mjs";

describe("keepLog", () => {
  it("appends while it can", () => {
    const path = join(mkdtempSync(join(tmpdir(), "keep-log-")), "server-web.log");
    const keep = keepLog(path);
    keep("--- web started\n");
    keep(Buffer.from("[agent] tool call rejected name=Bash\n"));
    expect(readFileSync(path, "utf8")).toBe("--- web started\n[agent] tool call rejected name=Bash\n");
  });

  it("a failed write does not throw: it stops writing that log and says so once", () => {
    const notes: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "keep-log-"));
    const keep = keepLog(dir /* a directory: every append fails */, (m: string) => notes.push(m));
    expect(() => keep("one\n")).not.toThrow();
    expect(() => keep("two\n")).not.toThrow();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^site-bench: stopped keeping .* \(EISDIR\)\n$/);
  });

  it("a note that cannot be written does not throw either", () => {
    const dir = mkdtempSync(join(tmpdir(), "keep-log-"));
    const keep = keepLog(dir, () => {
      throw new Error("stderr closed");
    });
    expect(() => keep("one\n")).not.toThrow();
    expect(() => keep("two\n")).not.toThrow();
  });

  it("does nothing when no run folder is set", () => {
    const notes: string[] = [];
    const keep = keepLog(null, (m: string) => notes.push(m));
    expect(() => keep("x")).not.toThrow();
    expect(notes).toEqual([]);
  });
});
