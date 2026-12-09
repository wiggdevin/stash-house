import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GenerationPlaceholder } from "@/agent-ui/GenerationPlaceholder";
import { node } from "./layer";

const motionPref = vi.hoisted(() => ({ reduce: false }));
vi.mock("motion/react", async (orig) => ({
  ...(await orig<typeof import("motion/react")>()),
  useReducedMotion: () => motionPref.reduce,
}));

afterEach(() => {
  cleanup();
  motionPref.reduce = false;
});

describe("GenerationPlaceholder", () => {
  it.each(["initiated", "in_progress"] as const)("%s: shimmer and 'Generating'", (genStatus) => {
    render(<GenerationPlaceholder node={node("ph1", { genStatus, genJobId: "g_fedcba9876543210fedcba9876543210" })} />);
    const box = screen.getByTestId("generation-placeholder-ph1");
    expect(box.dataset.genStatus).toBe(genStatus);
    expect(box.getAttribute("role")).toBe("status");
    expect(box.getAttribute("aria-label")).toBe("Generating image");
    expect(box.textContent).toContain("Generating");
    expect(screen.getByTestId("generation-shimmer")).toBeTruthy();
    expect(screen.queryByTestId("generation-error")).toBeNull();
  });

  it("drops the shimmer when the viewer prefers reduced motion", () => {
    motionPref.reduce = true;
    render(<GenerationPlaceholder node={node("ph2", { genStatus: "in_progress" })} />);
    expect(screen.getByTestId("generation-placeholder-ph2").textContent).toContain("Generating");
    expect(screen.queryByTestId("generation-shimmer")).toBeNull();
  });

  it.each([
    ["provider_credits", "The image provider is out of credits"],
    [null, "The generation failed"],
  ] as const)("failure (%s): the error code in words, no shimmer", (genError, words) => {
    render(<GenerationPlaceholder node={node("ph3", { genStatus: "failure", genError })} />);
    const box = screen.getByTestId("generation-placeholder-ph3");
    expect(box.dataset.genStatus).toBe("failure");
    expect(screen.getByTestId("generation-error").textContent).toBe(words);
    expect(box.getAttribute("aria-label")).toBe(`Generation failed: ${words}`);
    expect(box.textContent).not.toContain("provider_credits");
    expect(screen.queryByTestId("generation-shimmer")).toBeNull();
  });
});
