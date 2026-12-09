// Inspo catalogue scoring: query words are data, so a word that names an Object.prototype member must not reach
// the synonym table's prototype (review 1z W17).
import { describe, expect, it } from "vitest";
import { searchInspo } from "@/maker/web-refs/inspo";

describe("inspo synonyms", () => {
  for (const w of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
    it(`the word "${w}" searches like any other word`, () => {
      expect(() => searchInspo({ words: [w], tags: [] }, 6)).not.toThrow();
    });
  }
  it("twin: a real synonym still widens the match", () => {
    const shop = searchInspo({ words: ["shop"], tags: [] }, 6);
    expect(shop.hits.length).toBeGreaterThan(0);
  });
});
