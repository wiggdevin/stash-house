/**
 * Review round 2 (use-brand-kit.ts:129): a Rebuild whose derive is stored on the make but whose layout fails must not
 * let Save write the frame's old kit against the new rev. The doc builder's `applySlotPlan` refuses a locked frame
 * (slot-plan.ts:53); this file's `applyPlan` does the same, so the test holds with or without that change.
 */
import { LOCAL, createCanvasDoc, createFrame, getFrame, setLocked } from "@stash/doc";
import { brandKitPlan, deriveBrandKit } from "@stash/maker/brand";
import type { BrandKitSpec } from "@stash/schema";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layoutKit } from "@/maker/brand/use-brand-kit";
import { Panel as BrandPanel } from "@/maker/panels/brand-kit";
import { clearPicks } from "@/maker/picks";
import { mockFetch, type Call } from "./helpers";

vi.mock("@/maker/brand/apply", async (load) => {
  const real = await load<typeof import("@/maker/brand/apply")>();
  const { getFrame: frameOf } = await import("@stash/doc");
  return {
    ...real,
    applyPlan: (...args: Parameters<typeof real.applyPlan>) => {
      if (frameOf(args[0], args[1])?.locked) throw new Error("The frame is locked. Unlock it first.");
      return real.applyPlan(...args);
    },
  };
});

const CANVAS = "c-brand-rebuild";
const now = new Date().toISOString();

afterEach(() => {
  cleanup();
  clearPicks(CANVAS);
  vi.unstubAllGlobals();
});

const writes = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/brand-kit") && (c.body as { action: string }).action === "write").map((c) => c.body as { spec: BrandKitSpec; expectRev?: number });

describe("brand kit Rebuild whose layout fails (review round 2)", () => {
  it("use-brand-kit.ts:129 Save refuses after a stored rebuild could not be laid out, until a Rebuild succeeds", async () => {
    const makeId = `m_${"7".repeat(32)}`;
    const doc = createCanvasDoc();
    // A duplicated reference-only palette kit: kit nodes on the frame, no make.
    const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    const copied = deriveBrandKit({ name: "Copied kit", sources: [], palette: ["#ffeedd", "#221100", "#ff3355"] }).spec;
    layoutKit(doc, frameId, copied);
    const neutral = deriveBrandKit({ name: "Copied kit", sources: [] }).spec;
    let derives = 0;
    const calls = mockFetch((c) => {
      if (c.method === "POST" && c.url === "/api/makes") {
        return Response.json({ make: { id: makeId, canvasId: CANVAS, frameId, makeType: "brand-kit", title: "Kit", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: now, updatedAt: now } });
      }
      if (c.url !== `/api/makes/${makeId}/brand-kit`) return null;
      const body = c.body as { action: string; expectRev?: number };
      if (body.action === "derive") {
        derives += 1;
        return Response.json({ makeId, rev: derives, spec: neutral, madeFrom: [], plan: brandKitPlan(neutral, getFrame(doc, frameId)!).plan, notes: [] });
      }
      return Response.json({ makeId, rev: (body.expectRev ?? 0) + 1, outputs: [] });
    });
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);

    // No picks, frame locked: the derive stores a neutral kit (rev 1), then the layout throws.
    setLocked(doc, [frameId], true, LOCAL);
    fireEvent.click(screen.getByTestId("brand-build"));
    await waitFor(() => expect(screen.getByTestId("brand-error").textContent).toMatch(/locked/));
    expect(derives).toBe(1);

    fireEvent.click(screen.getByTestId("brand-save"));
    await waitFor(() => expect(screen.getByTestId("brand-error").textContent).toMatch(/could not be laid out/));
    expect(writes(calls)).toHaveLength(0);

    // Unlocked, a Rebuild succeeds and Save writes the kit the frame now shows, against that rebuild's rev.
    setLocked(doc, [frameId], false, LOCAL);
    fireEvent.click(screen.getByTestId("brand-build"));
    await waitFor(() => expect(derives).toBe(2));
    await waitFor(() => expect(screen.queryByTestId("brand-error")).toBeNull());
    fireEvent.click(screen.getByTestId("brand-save"));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.expectRev).toBe(2);
    expect(writes(calls)[0]!.spec.palette).toEqual(neutral.palette);
  });
});
