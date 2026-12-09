import { describe, expect, it } from "vitest";
import { mimeFor } from "../src/media";

describe("mimeFor", () => {
  it("serves brand-kit text files as text and never raw SVG", () => {
    expect(mimeFor("makes/m_x/DESIGN.md")).toBe("text/markdown; charset=utf-8");
    expect(mimeFor("makes/m_x/tokens.css")).toBe("text/plain; charset=utf-8");
    expect(mimeFor("logo.svg")).toBeNull();
  });
});
