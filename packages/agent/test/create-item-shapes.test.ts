import { describe, expect, it } from "vitest";
import { CREATABLE_KINDS, CreateItemInputSchema } from "@stash/schema";
import { descriptions } from "../src/workspace-tools";

/** The payload shapes the tool's text shows, one per line as `kind {json}`. */
const shown = new Map(descriptions.create_item.split("\n").flatMap((line) => {
  const m = /^([a-z-]+) (\{.*\})$/.exec(line);
  return m ? [[m[1]!, JSON.parse(m[2]!) as Record<string, unknown>] as const] : [];
}));

describe("create_item says what each kind's payload holds", () => {
  it("shows one payload for every kind it can make, and no other kind", () => {
    expect([...shown.keys()].sort()).toEqual([...CREATABLE_KINDS].sort());
    expect(descriptions.create_item).not.toMatch(/\bnote\b/);
  });

  it.each(CREATABLE_KINDS)("the %s payload it shows is one the library accepts", (kind) => {
    const payload = shown.get(kind);
    const parsed = CreateItemInputSchema.safeParse({ kind, title: "A title", payload });
    expect(parsed.success ? null : parsed.error.issues).toBeNull();
  });
});
