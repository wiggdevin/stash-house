import { describe, expect, it } from "vitest";
import { canvasDocName, createCanvasDoc } from "../src";

describe("@stash/doc contract", () => {
  it("names docs project:<id> and creates root maps", () => {
    expect(canvasDocName("personal","abc")).toBe("workspace:personal:project:abc");
    const doc = createCanvasDoc();
    expect(doc.share.has("artboards")).toBe(true);
  });
});
