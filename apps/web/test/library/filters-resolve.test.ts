/** A pill's sources and colours and the query's narrow each other (audit 2026-12-09 #104). */
import { describe, expect, it } from "vitest";
import { resolveFilter } from "@/library/server/filters";

describe("resolveFilter", () => {
  it("intersects sources instead of widening them, and an empty meeting matches nothing", () => {
    const both = resolveFilter({ sources: "savee,rebrand" } as never, { sources: ["Savee"] } as never);
    expect([...both.sources]).toEqual(["savee"]);
    const none = resolveFilter({ sources: "rebrand" } as never, { sources: ["savee"] } as never);
    expect(none.sources.size).toBeGreaterThan(0);
    expect(none.sources.has("savee") || none.sources.has("rebrand")).toBe(false);
  });
  it("keeps one side when the other is empty", () => {
    expect([...resolveFilter({ sources: "savee" } as never, null).sources]).toEqual(["savee"]);
    expect([...resolveFilter({} as never, { sources: ["Savee"] } as never).sources]).toEqual(["savee"]);
  });
});
