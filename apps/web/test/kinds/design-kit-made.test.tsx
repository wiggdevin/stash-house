/** Design-kit detail specimen (owner: Maker-C): themed by the kit's roles; a made kit shows its ramp and voice. */
import { brandKitPayload, deriveBrandKit } from "@stash/maker/brand";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { KIND_RENDERERS } from "@/kinds/registry";
import { FIXTURES } from "./helpers";

afterEach(cleanup);
const Detail = KIND_RENDERERS["design-kit"].Detail;

describe("design-kit specimen", () => {
  it("draws a made brand kit on its own ground with its ramp, voice and radius", () => {
    const spec = { ...deriveBrandKit({ name: "Dune", sources: [], palette: ["#f4efe6", "#1b1712", "#c2703d"] }).spec, radius: 4, voice: ["Calm", "Warm"] };
    const item = { ...FIXTURES["design-kit"], title: "Dune", payload: brandKitPayload(spec) };
    render(<Detail item={item} part={null} />);
    expect(screen.getByTestId("kit-specimen-ground").getAttribute("data-canvas")).toBe("#f4efe6");
    expect(screen.getByTestId("kit-specimen-ramp").querySelectorAll("li").length).toBeGreaterThanOrEqual(5);
    expect(screen.getByTestId("kit-specimen-voice").textContent).toBe("Calm · Warm");
    expect((screen.getByTestId("kit-specimen-button") as HTMLElement).style.borderRadius).toBe("4px");
    // The existing sections stay.
    expect(screen.getByTestId("kit-palette")).toBeTruthy();
  });

  it("themes a library kit without a ramp, and skips a kit with fewer than two colours", () => {
    const base = FIXTURES["design-kit"];
    const sw = (name: string, hex: string, role: string | null) => ({ name, hex, role, usage: null });
    const lib = { ...base, payload: { ...base.payload, spec: null, palette: [sw("Paper", "#fafafa", "background"), sw("Ink", "#111111", "text"), sw("Signal", "#2255ff", "accent")] } };
    render(<Detail item={lib} part={null} />);
    expect(screen.getByTestId("kit-specimen-ground").getAttribute("data-canvas")).toBe("#fafafa");
    expect(screen.getByTestId("kit-specimen")).toBeTruthy();
    expect(screen.queryByTestId("kit-specimen-ramp")).toBeNull();
    cleanup();
    const bare = { ...FIXTURES["design-kit"], payload: { ...FIXTURES["design-kit"].payload, palette: FIXTURES["design-kit"].payload.palette.slice(0, 1) } };
    render(<Detail item={bare} part={null} />);
    expect(screen.queryByTestId("kit-specimen")).toBeNull();
  });
});
