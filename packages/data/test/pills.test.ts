import { fixtureStore } from "./fixture-store";
import { describe, expect, it } from "vitest";
import { ITEM_KINDS, PILL_SLUG_PATTERN, PillSchema } from "@stash/schema";
import { PillError, Store, createPill, deletePill, listPills, pillBySlug, updatePill } from "../src/index";

describe("pills repository", () => {
  it("seeds All plus one pill per kind, once, in kind order", () => {
    const store = fixtureStore(":memory:");
    const first = listPills(store);
    expect(first.map((p) => p.slug)).toEqual(["all", ...ITEM_KINDS]);
    expect(first.every((p) => p.source === "builtin" && !p.hidden && PillSchema.safeParse(p).success)).toBe(true);
    expect(first.find((p) => p.slug === "image")!.filter).toEqual({ kinds: ["image"] });
    expect(listPills(store)).toEqual(first);
    store.close();
  });

  it("creates saved filters with unique valid slugs at the end of the row", () => {
    const store = fixtureStore(":memory:");
    const a = createPill(store, { label: "Warm neon!", filter: { q: "neon", colors: ["#ff8800"] } });
    const b = createPill(store, { label: "Warm neon", filter: {} });
    const c = createPill(store, { label: "Images", filter: {} });
    expect([a.slug, b.slug, c.slug]).toEqual(["warm-neon", "warm-neon-2", "images"]);
    const d = createPill(store, { label: "image", filter: {} });
    expect(d.slug).toBe("image-2"); // "image" is the built-in kind pill
    expect(PILL_SLUG_PATTERN.test(createPill(store, { label: "★★★", filter: {} }).slug)).toBe(true);
    expect(listPills(store).at(-1)!.label).toBe("★★★");
    expect(a.source).toBe("saved");
    expect(pillBySlug(store, "warm-neon")!.filter).toEqual({ q: "neon", colors: ["#ff8800"] });
    store.close();
  });

  it("moves a pill even when neighbour keys are tied (#168)", () => {
    const store = fixtureStore(":memory:");
    const pills = listPills(store);
    store.db.prepare("UPDATE pills SET position = 'a0'").run();
    const video = pills.find((p) => p.slug === "video")!;
    const all = pills.find((p) => p.slug === "all")!;
    const moved = updatePill(store, video.id, { before: all.id })!;
    expect(moved.id).toBe(video.id);
    const after = listPills(store);
    expect(after.slice(0, 2).map((p) => p.slug)).toEqual(["all", "video"]);
    expect(new Set(after.map((p) => p.position)).size).toBe(after.length);
    store.close();
  });

  it("renames, hides and moves between neighbours", () => {
    const store = fixtureStore(":memory:");
    const pills = listPills(store);
    const video = pills.find((p) => p.slug === "video")!;
    const all = pills[0]!;
    const moved = updatePill(store, video.id, { before: all.id, label: "Clips" })!;
    expect(moved.label).toBe("Clips");
    expect(listPills(store).map((p) => p.slug).slice(0, 3)).toEqual(["all", "video", "image"]);
    updatePill(store, video.id, { after: all.id });
    expect(listPills(store)[0]!.slug).toBe("video");
    updatePill(store, video.id, { before: null, after: null });
    expect(listPills(store).at(-1)!.slug).toBe("video");
    expect(updatePill(store, video.id, { hidden: true })!.hidden).toBe(true);
    expect(() => updatePill(store, all.id, { hidden: true })).toThrow(PillError);
    expect(() => updatePill(store, video.id, { before: "nope" })).toThrow(/unknown neighbour/);
    expect(() => updatePill(store, video.id, { before: all.id, after: all.id })).toThrow(/adjacent/);
    expect(updatePill(store, "missing", { label: "x" })).toBeNull();
    store.close();
  });

  it("deletes saved pills only", () => {
    const store = fixtureStore(":memory:");
    const saved = createPill(store, { label: "Mine", filter: { favorite: true } });
    const builtin = listPills(store)[1]!;
    expect(() => deletePill(store, builtin.id)).toThrow(/cannot be deleted/);
    expect(deletePill(store, saved.id)).toBe(true);
    expect(deletePill(store, saved.id)).toBe(false);
    expect(listPills(store).some((p) => p.id === saved.id)).toBe(false);
    store.close();
  });
});
