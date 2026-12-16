/**
 * Audit wave 3 (2026-12-15), kinds batch: a prompt's Copy filled leaves undeclared placeholders that share a name with
 * an Object.prototype key alone, a site template's Parts list names its typefaces, and the asset and part controls say
 * Select (they mark a part; nothing opens).
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { fillPrompt } from "@/kinds/prompt";
import { KIND_RENDERERS } from "@/kinds/registry";

afterEach(cleanup);

describe("fillPrompt (neon-library-kinds-r1-7)", () => {
  it("leaves {{constructor}} and {{__proto__}} unchanged when they are not declared", () => {
    const values = Object.fromEntries([["brand", "Acme"]]);
    expect(fillPrompt("{{brand}} {{constructor}} {{__proto__}} {{toString}}", values)).toBe("Acme {{constructor}} {{__proto__}} {{toString}}");
  });
  it("still fills a declared variable named like a prototype key", () => {
    expect(fillPrompt("{{constructor}}", { constructor: "Builder" })).toBe("Builder");
  });
});

describe("site-template Parts list (neon-library-kinds-r1-6)", () => {
  it("names typeface parts by the typeface, not 'Typeface N'", () => {
    const face = (name: string) => ({ name, role: null, foundry: null, licence: null, url: null, classification: null, substitute: null });
    const base = FIXTURES["site-template"];
    const item = {
      ...base,
      canvas: { ...base.canvas, parts: ["palette", "typefaces[0]", "typefaces[1]"] },
      payload: { ...base.payload, typefaces: [face("Inter Display"), face("Fraunces")] },
    } as Extract<StashItem, { kind: "site-template" }>;
    const { Detail } = KIND_RENDERERS["site-template"];
    render(<Detail item={item} part={null} onPartChange={() => undefined} />);
    const parts = screen.getByTestId("site-parts").textContent ?? "";
    expect(parts).toContain("Inter Display");
    expect(parts).toContain("Fraunces");
    expect(parts).not.toContain("Typeface 1");
  });
});

describe("design-kit asset and part controls (opus-library-kinds-r3-1)", () => {
  it("are named Select, never Open, and the chosen part is pressed", () => {
    const item = {
      ...FIXTURES["design-kit"],
      canvas: { ...FIXTURES["design-kit"].canvas, parts: ["palette", "assets[0]"] },
      assets: [
        {
          label: "Hero shot",
          role: "photo",
          kind: "image" as const,
          media: { root: "library" as const, path: "packets/x/hero.png" },
          poster: null,
          width: 100,
          height: 100,
          durationS: null,
          sourceUrl: null,
          chapterStart: null,
          tags: [],
        },
      ],
    } as Extract<StashItem, { kind: "design-kit" }>;
    const { Detail } = KIND_RENDERERS["design-kit"];
    function View() {
      const [part, setPart] = useState<string | null>(null);
      return <Detail item={item} part={part} onPartChange={setPart} />;
    }
    render(<View />);
    expect(screen.queryByRole("button", { name: /^Open\b/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Select Hero shot" }));
    expect(screen.getByRole("button", { name: "Select part Hero shot" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Select part Palette" }).getAttribute("aria-pressed")).toBe("false");
  });
});
