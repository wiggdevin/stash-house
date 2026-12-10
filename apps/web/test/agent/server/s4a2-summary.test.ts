// @vitest-environment node
/**
 * S4a-2 fix W5 (lead seam ruling): the stored tool_result summary of build_site and change_site carries the tool's
 * warnings, bounded (at most 3, each cut to 120 characters, the addition at most 400 characters, plain text), before
 * the make mark, so lastMakeIdOf and the chat line (here and in release 0a2d9c8) still read it.
 */
import { describe, expect, it } from "vitest";
import { tempStore } from "./helpers";

tempStore("s4a2-summary");
const { summarize } = await import("@/agent-server/runner");
const { lastMakeIdOf } = await import("@/agent-server/last-built");
const { toolSummaryText } = await import("@/agent-ui/thread");
const { UNTRUSTED_PREFIX } = await import("@stash/agent/tools");

const MAKE = "m_" + "c".repeat(32);
const raw = (warnings: string[]) => `${UNTRUSTED_PREFIX}\n${JSON.stringify({ makeId: MAKE, rev: 2, warnings })}`;
const ev = (name: string, summary: string) => ({ role: "assistant", events: [{ type: "tool_result", name, ok: true, summary }] }) as never;

describe("S4a-2 fix W5: warnings in the build_site and change_site summary", () => {
  it("no warnings: the summary is unchanged", () => {
    for (const name of ["build_site", "change_site"] as const) expect(summarize(name, raw([]))).toBe(`site rev 2, make ${MAKE}`);
  });

  it("one to three warnings are listed, whitespace flattened, before the make mark", () => {
    const s = summarize("change_site", raw(["palette closely matches reference it_a (#ff6f59, #254441); derive it", "line\nbreak"]));
    expect(s).toBe(`site rev 2; warnings: palette closely matches reference it_a (#ff6f59, #254441); derive it | line break, make ${MAKE}`);
    expect(lastMakeIdOf([ev("change_site", s)])).toBe(MAKE);
    expect(toolSummaryText({ name: "change_site", summary: s, error: undefined, items: undefined } as never)).toBe("site rev 2; warnings: palette closely matches reference it_a (#ff6f59, #254441); derive it | line break");
  });

  it("the bound: at most 3 warnings, each at most 120 characters, the addition at most 400, plus (+N more)", () => {
    const long = Array.from({ length: 6 }, (_, i) => `${i}`.repeat(300));
    const s = summarize("build_site", raw(long));
    const addition = s.slice("site rev 2".length, s.length - `, make ${MAKE}`.length);
    expect(addition).toBe(`; warnings: ${"0".repeat(120)} | ${"1".repeat(120)} | ${"2".repeat(120)} (+3 more)`);
    expect(addition.length).toBeLessThanOrEqual(400);
    expect(lastMakeIdOf([ev("build_site", s)])).toBe(MAKE);
  });

  it("fix 2 NIT: a result without a make id gets no warnings, so warning text never yields a make id", () => {
    const s = summarize("build_site", `${UNTRUSTED_PREFIX}\n${JSON.stringify({ rev: 2, warnings: [`note, make ${MAKE}`] })}`);
    expect(s).toBe("site rev 2");
    expect(lastMakeIdOf([ev("build_site", s)])).toBeNull();
  });

  it("other site tools keep the plain summary", () => {
    expect(summarize("edit_site", raw(["w"]))).toBe(`site rev 2, make ${MAKE}`);
  });
});
