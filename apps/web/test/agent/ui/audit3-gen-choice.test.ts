/** Audit wave 3 (neon-agent-ui-top-r1-1): a choice that cannot be written to localStorage still holds for this page. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { storeChoice, storedChoice } from "@/agent-ui/genOptions";

afterEach(() => {
  vi.restoreAllMocks();
  storeChoice({ model: "reset", resolution: null, quality: null }); // a good write drops the page-only choice
  localStorage.clear();
});

describe("storeChoice with full storage", () => {
  it("keeps the new choice in memory when setItem throws, and the next good write replaces it", () => {
    localStorage.setItem("stash.gen.choice", JSON.stringify({ model: "old-model", resolution: null, quality: null }));
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    storeChoice({ model: "new-model", resolution: "2k", quality: null });
    expect(storedChoice()).toEqual({ model: "new-model", resolution: "2k", quality: null });
    // Stable identity for useSyncExternalStore.
    expect(storedChoice()).toBe(storedChoice());
    set.mockRestore();
    storeChoice({ model: "third-model", resolution: null, quality: null });
    expect(storedChoice()).toEqual({ model: "third-model", resolution: null, quality: null });
  });

  it("also answers from memory when getItem throws", () => {
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    storeChoice({ model: "blocked-model", resolution: null, quality: "high" });
    expect(storedChoice()).toEqual({ model: "blocked-model", resolution: null, quality: "high" });
    set.mockRestore();
  });
});
