// @vitest-environment node
import type { ItemSummary } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { fold, haystack } from "@/library/server/filters";

// Synthetic summary: only the fields haystack() reads.
const summary = (over: Partial<ItemSummary> = {}) => ({
  title: "Café Noir", summary: "Crème", source: "Alpha", kind: "image", packetType: "brand",
  tags: ["Motion"], typefaces: ["Élan"], ...over,
}) as unknown as ItemSummary;

describe("haystack", () => {
  it("folds the same fields as before the cache", () => {
    const s = summary();
    expect(haystack(s)).toBe(fold("Café Noir Crème Alpha image brand Motion Élan"));
    expect(haystack(s)).toBe("cafe noir creme alpha image brand motion elan");
  });

  it("returns the same text on repeated calls and handles missing optional fields", () => {
    const s = summary({ summary: undefined, packetType: undefined });
    expect(haystack(s)).toBe(haystack(s));
    expect(haystack(s)).toBe("cafe noir  alpha image  motion elan");
  });

  it("gives a rebuilt summary its own text", () => {
    const before = summary(), after = summary({ title: "Glass", tags: ["UI"] });
    expect(haystack(before)).toContain("cafe noir");
    expect(haystack(after)).toContain("glass");
    expect(haystack(after)).not.toContain("cafe noir");
    expect(haystack(before)).toContain("cafe noir");
  });
});
