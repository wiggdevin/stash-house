import { LOCAL, createCanvasDoc, createFrame, getFrame } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MakeActions } from "@/maker/MakeActions";
import { makeActionsApi } from "@/maker/make-actions-api";
import { onMotionRenderRequest } from "@/maker/motion/render-request";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const make = { id: "m_" + "a".repeat(32), canvasId: "c", frameId: "f", makeType: "ad", title: "Ad", rev: 1, spec: null, madeFrom: [], outputs: [], status: "draft", itemId: null, createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z" };
const setup = (makeType: "ad" | "site" | "motion") => {
  const doc = createCanvasDoc();
  return { doc, frame: getFrame(doc, createFrame(doc, { makeType, width: 1080, height: 1350, x: 0, y: 0, name: "Summer" }, LOCAL))! };
};
const renderActions = (el: React.ReactNode, qc = new QueryClient()) => render(<QueryClientProvider client={qc}>{el}</QueryClientProvider>);

describe("MakeActions & makeActionsApi", () => {
  it("saves to Made, links the new item, and invalidates library/tray/item queries", async () => {
    const calls: string[] = [], item = FIXTURES.image, qc = new QueryClient();
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify(url === "/api/makes" ? { make } : { make: { ...make, status: "saved", itemId: item.id }, item }), { status: url === "/api/makes" ? 200 : 201 });
    });
    const keys = [["canvas-tray", { list: "made" }], ["items", { boardId: "made" }], ["boards"], ["board", "made"], ["saves", "item"], ["item", item.id], ["canvas-item", item.id]];
    for (const key of keys) qc.setQueryData(key, []);
    const { doc, frame } = setup("ad");
    renderActions(<MakeActions canvasId="c" doc={doc} frame={frame} />, qc);
    fireEvent.click(screen.getByRole("button", { name: "Save Summer to the Made board" }));
    await waitFor(() => expect(screen.getByTestId("make-saved-link").getAttribute("href")).toBe(`/i/${item.id}`));
    expect(calls).toEqual(["/api/makes", `/api/makes/${make.id}/save`]);
    expect(keys.every((key) => qc.getQueryState(key)?.isInvalidated)).toBe(true);
  });

  it.each([
    ["site", "make-save", 409, "build the site before saving it", "build the site before saving it", false],
    ["ad", "make-save", 503, "could not read the canvas to check the frame", "could not read the canvas to check the frame", true],
    ["ad", "make-save", 503, "canvas unavailable: the canvas did not answer in time", "canvas unavailable: the canvas did not answer in time", false],
    ["ad", "make-export-png", 503, "canvas unavailable: the canvas did not answer in time", "canvas unavailable: the canvas did not answer in time", false],
    ["ad", "make-export-png", 503, "export unavailable: no Chromium", "Export needs the local Chromium shell, which is missing.", false],
  ] as const)("maps %s %s HTTP %i error text", async (makeType, btn, status, serverErr, expected, failEnsure) => {
    vi.stubGlobal("fetch", async (url: string) =>
      !failEnsure && url === "/api/makes" ? new Response(JSON.stringify({ make: { ...make, makeType } })) : new Response(JSON.stringify({ error: serverErr }), { status }),
    );
    const { doc, frame } = setup(makeType);
    renderActions(<MakeActions canvasId="c" doc={doc} frame={frame} />);
    if (makeType === "site") expect(screen.queryByTestId("make-export-png")).toBeNull();
    fireEvent.click(screen.getByTestId(btn));
    await waitFor(() => expect(screen.getByTestId("make-actions-error").textContent).toBe(expected));
  });

  it("ensure reuses linked multi-frame make and falls back to POST when gone or foreign", async () => {
    const doc = createCanvasDoc();
    const shot2 = getFrame(doc, createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, makeId: make.id, page: 1 }, LOCAL))!;
    const calls: string[] = [];
    let getStatus = 200, canvasId = "c";
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url === "/api/makes") return new Response(JSON.stringify({ make: { ...make, id: "m_" + "b".repeat(32) } }));
      return new Response(JSON.stringify(getStatus === 200 ? { make: { ...make, makeType: "storyboard", frameId: "shot-1", canvasId } } : { error: "unknown make" }), { status: getStatus });
    });
    expect((await makeActionsApi.ensure("c", shot2)).id).toBe(make.id);
    expect(calls).toEqual([`GET /api/makes/${make.id}`]);
    getStatus = 404;
    expect((await makeActionsApi.ensure("c", shot2)).id).toBe("m_" + "b".repeat(32));
    getStatus = 200; canvasId = "other";
    expect((await makeActionsApi.ensure("c", shot2)).id).toBe("m_" + "b".repeat(32));
    expect(calls.filter((c) => c === "POST /api/makes")).toHaveLength(2);
  });

  it("offers Render again only for stale motion MP4 refusals and routes the request to this frame", async () => {
    const stale = "the frame changed since the motion graphic was rendered; render it again before saving";
    let err = stale;
    vi.stubGlobal("fetch", async (url: string) =>
      url === "/api/makes" ? new Response(JSON.stringify({ make: { ...make, makeType: "motion" } })) : new Response(JSON.stringify({ error: err }), { status: 409 }),
    );
    const { doc, frame } = setup("motion");
    renderActions(<MakeActions canvasId="c" doc={doc} frame={frame} />);
    fireEvent.click(screen.getByTestId("make-save"));
    await waitFor(() => expect(screen.getByTestId("make-actions-error").textContent).toBe(stale));
    fireEvent.click(screen.getByTestId("make-render-again"));
    expect(screen.getByTestId("make-actions-error").textContent).toBe("Open the motion panel to render this frame.");
    fireEvent.click(screen.getByTestId("make-save"));
    await waitFor(() => expect(screen.getByTestId("make-render-again")).toBeTruthy());
    const asked: string[] = [];
    const u1 = onMotionRenderRequest("another-frame", () => asked.push("other")), u2 = onMotionRenderRequest(frame.id, () => asked.push("mine"));
    fireEvent.click(screen.getByTestId("make-render-again"));
    expect([asked, screen.getByTestId("make-rendering").textContent?.includes("Save again when the MP4 is ready")]).toEqual([["mine"], true]);
    u1(); u2();

    err = "render the motion graphic before saving it";
    fireEvent.click(screen.getByTestId("make-save"));
    await waitFor(() => expect(screen.getByTestId("make-actions-error").textContent).toBe(err));
    expect(screen.queryByTestId("make-render-again")).toBeNull();
  });
});
