// A model whose posed shape cannot be worked out (its file refused when skinned) is reported as such, not as lettering.
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/glb/index.ts", async (orig) => ({ ...(await orig<typeof import("../src/glb/index.ts")>()), posedBounds: () => null }));

const { expectedReadback, planExport, readbackQuery, verifyReadback } = await import("../src/export/index.ts");
const { cleanScene } = await import("./fixtures/clean.ts");

describe("a model with no computable posed shape", () => {
  it("says the shape could not be worked out, and never holds the model to a letter height", () => {
    const base = cleanScene();
    const bytes = Object.fromEntries(Object.values(base.assets).map((a) => [a.profile.digest, a.bytes]));
    const p = planExport(base.input, bytes);
    if (!p.ok) throw new Error(p.message);
    const q = readbackQuery(p.plan);
    const problems = verifyReadback(base.input, p.plan, q, expectedReadback(base.input, p.plan, q)).join(" | ");
    expect(problems).toMatch(/the drawn shape of Ava could not be worked out from its model at 3 of the checked frames/);
    expect(problems).not.toMatch(/Ava is .* mm (tall|wide)/);
  });
});
