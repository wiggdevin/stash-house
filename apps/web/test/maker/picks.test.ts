/** Tray picks seam (integrator): picks are per canvas, de-duplicated, capped, validated and re-roled. */
import { PICKS_MAX } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { addPick, clearPicks, getPicks, removePick, setPickRole } from "@/maker/picks";

describe("picks", () => {
  it("keeps one pick per item and part, per canvas", () => {
    clearPicks("c1");
    addPick("c1", { itemId: "a", role: "background" });
    addPick("c1", { itemId: "a", role: "component" });
    addPick("c1", { itemId: "a", part: "p1", role: "component" });
    expect(getPicks("c1")).toEqual([{ itemId: "a", role: "component" }, { itemId: "a", part: "p1", role: "component" }]);
    expect(getPicks("c2")).toEqual([]);
    setPickRole("c1", { itemId: "a", role: "component" }, "background");
    expect(getPicks("c1")[0]!.role).toBe("background");
    removePick("c1", { itemId: "a", part: "p1", role: "component" });
    expect(getPicks("c1")).toHaveLength(1);
  });

  it("caps at PICKS_MAX and refuses a bad role", () => {
    clearPicks("c3");
    for (let i = 0; i < PICKS_MAX + 5; i++) addPick("c3", { itemId: `i${i}`, role: "component" });
    expect(getPicks("c3")).toHaveLength(PICKS_MAX);
    expect(getPicks("c3")[0]!.itemId).toBe("i5");
    expect(() => addPick("c3", { itemId: "x", role: "hero" as never })).toThrow();
  });
});
