/** Audit 2026-12-15 wave 3 (neon-maker-rest-r1-6): only an "export unavailable" 503 means the Chromium shell is missing. */
import { LOCAL, createCanvasDoc, createFrame, getFrame } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MakeActions } from "@/maker/MakeActions";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const make = { id: "m_" + "a".repeat(32), canvasId: "c", frameId: "f", makeType: "ad", title: "Ad", rev: 1, spec: null, madeFrom: [], outputs: [], status: "draft", itemId: null, createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z" };

function run(error: string, button: "make-save" | "make-export-png") {
  vi.stubGlobal("fetch", async (url: string) => (url === "/api/makes" ? new Response(JSON.stringify({ make })) : new Response(JSON.stringify({ error }), { status: 503 })));
  const doc = createCanvasDoc();
  const frame = getFrame(doc, createFrame(doc, { makeType: "ad", width: 1080, height: 1350, x: 0, y: 0, name: "Summer" }, LOCAL))!;
  render(<QueryClientProvider client={new QueryClient()}><MakeActions canvasId="c" doc={doc} frame={frame} /></QueryClientProvider>);
  fireEvent.click(screen.getByTestId(button));
}

describe("MakeActions 503 text", () => {
  it("a canvas-sync 503 on save shows the server's reason", async () => {
    run("canvas unavailable: the canvas did not answer in time", "make-save");
    await waitFor(() => expect(screen.getByTestId("make-actions-error").textContent).toBe("canvas unavailable: the canvas did not answer in time"));
  });

  it("a canvas-sync 503 on export shows the server's reason", async () => {
    run("canvas unavailable: the canvas did not answer in time", "make-export-png");
    await waitFor(() => expect(screen.getByTestId("make-actions-error").textContent).toBe("canvas unavailable: the canvas did not answer in time"));
  });

  it("an export-unavailable 503 still says the Chromium shell is missing", async () => {
    run("export unavailable: no Chromium", "make-export-png");
    await waitFor(() => expect(screen.getByTestId("make-actions-error").textContent).toBe("Export needs the local Chromium shell, which is missing."));
  });
});
