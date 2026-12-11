/** Make actions in the inspector slot (integrator): ensure the make, then export or save, and announce the result. */
import { LOCAL, createCanvasDoc, createFrame, getFrame } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MakeActions } from "@/maker/MakeActions";
import { makeActionsApi } from "@/maker/make-actions-api";
import { onMotionRenderRequest } from "@/maker/motion/render-request";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const make = { id: "m_" + "a".repeat(32), canvasId: "c", frameId: "f", makeType: "ad", title: "Ad", rev: 1, spec: null, madeFrom: [], outputs: [], status: "draft", itemId: null, createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z" };

function setup(makeType: "ad" | "site" | "motion") {
  const doc = createCanvasDoc();
  const id = createFrame(doc, { makeType, width: 1080, height: 1350, x: 0, y: 0, name: "Summer" }, LOCAL);
  return { doc, frame: getFrame(doc, id)! };
}

function renderActions(element: React.ReactNode) {
  return render(<QueryClientProvider client={new QueryClient()}>{element}</QueryClientProvider>);
}

describe("MakeActions", () => {
  it("saves to the Made board and links the new item", async () => {
    const calls: string[] = [];
    const item = FIXTURES.image;
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      const body = url === "/api/makes" ? { make } : { make: { ...make, status: "saved", itemId: item.id }, item };
      return new Response(JSON.stringify(body), { status: url === "/api/makes" ? 200 : 201 });
    });
    const { doc, frame } = setup("ad");
    const qc = new QueryClient();
    const keys = [["canvas-tray", { list: "made" }], ["items", { boardId: "made" }], ["boards"], ["board", "made"], ["saves", "item"], ["item", item.id], ["canvas-item", item.id]];
    for (const key of keys) qc.setQueryData(key, []);
    render(<QueryClientProvider client={qc}><MakeActions canvasId="c" doc={doc} frame={frame} /></QueryClientProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Save Summer to the Made board" }));
    await waitFor(() => expect(screen.getByTestId("make-saved-link").getAttribute("href")).toBe(`/i/${item.id}`));
    expect(calls).toEqual(["/api/makes", `/api/makes/${make.id}/save`]);
    expect(keys.map((key) => qc.getQueryState(key)?.isInvalidated)).toEqual(keys.map(() => true));
  });

  it("shows the server's reason, and a site frame has no PNG export", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url === "/api/makes" ? new Response(JSON.stringify({ make: { ...make, makeType: "site" } })) : new Response(JSON.stringify({ error: "build the site before saving it" }), { status: 409 }),
    );
    const { doc, frame } = setup("site");
    renderActions(<MakeActions canvasId="c" doc={doc} frame={frame} />);
    expect(screen.queryByTestId("make-export-png")).toBeNull();
    fireEvent.click(screen.getByTestId("make-save"));
    await waitFor(() => expect(screen.getByTestId("make-actions-error").textContent).toBe("build the site before saving it"));
  });

  it("a 503 from make creation shows its own reason, not the missing Chromium text (S3a-2a verify round)", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "could not read the canvas to check the frame" }), { status: 503 }));
    const { doc, frame } = setup("ad");
    renderActions(<MakeActions canvasId="c" doc={doc} frame={frame} />);
    fireEvent.click(screen.getByTestId("make-save"));
    await waitFor(() => expect(screen.getByTestId("make-actions-error").textContent).toBe("could not read the canvas to check the frame"));
  });

  it("ensure on a selected second shot returns the make its node names; a gone or foreign make falls back to POST", async () => {
    const doc = createCanvasDoc();
    const shot2 = getFrame(doc, createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, makeId: make.id, page: 1 }, LOCAL))!;
    const sb = { ...make, makeType: "storyboard", frameId: "shot-1" };
    const calls: string[] = [];
    let getStatus = 200;
    let canvasId = "c";
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url === "/api/makes") return new Response(JSON.stringify({ make: { ...make, id: "m_" + "b".repeat(32) } }));
      return new Response(JSON.stringify(getStatus === 200 ? { make: { ...sb, canvasId } } : { error: "unknown make" }), { status: getStatus });
    });
    expect((await makeActionsApi.ensure("c", shot2)).id).toBe(make.id);
    expect(calls).toEqual([`GET /api/makes/${make.id}`]);
    getStatus = 404;
    expect((await makeActionsApi.ensure("c", shot2)).id).toBe("m_" + "b".repeat(32));
    getStatus = 200;
    canvasId = "other";
    expect((await makeActionsApi.ensure("c", shot2)).id).toBe("m_" + "b".repeat(32));
    expect(calls.filter((c) => c === "POST /api/makes")).toHaveLength(2);
  });

  it("a stale motion MP4: Save refuses, and Render again asks this frame's motion panel to render", async () => {
    const stale = "the frame changed since the motion graphic was rendered; render it again before saving";
    vi.stubGlobal("fetch", async (url: string) =>
      url === "/api/makes" ? new Response(JSON.stringify({ make: { ...make, makeType: "motion" } })) : new Response(JSON.stringify({ error: stale }), { status: 409 }),
    );
    const { doc, frame } = setup("motion");
    renderActions(<MakeActions canvasId="c" doc={doc} frame={frame} />);
    fireEvent.click(screen.getByTestId("make-save"));
    await waitFor(() => expect(screen.getByTestId("make-actions-error").textContent).toBe(stale));
    // No panel open: the button says where to render instead of failing silently.
    fireEvent.click(screen.getByTestId("make-render-again"));
    expect(screen.getByTestId("make-actions-error").textContent).toBe("Open the motion panel to render this frame.");
    fireEvent.click(screen.getByTestId("make-save"));
    await waitFor(() => expect(screen.getByTestId("make-render-again")).toBeTruthy());
    const asked: string[] = [];
    const other = onMotionRenderRequest("another-frame", () => asked.push("other"));
    const mine = onMotionRenderRequest(frame.id, () => asked.push("mine"));
    fireEvent.click(screen.getByTestId("make-render-again"));
    expect(asked).toEqual(["mine"]);
    expect(screen.getByTestId("make-rendering").textContent).toContain("Save again when the MP4 is ready");
    other();
    mine();
  });

  it("other save refusals on a motion frame offer no Render again", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url === "/api/makes" ? new Response(JSON.stringify({ make: { ...make, makeType: "motion" } })) : new Response(JSON.stringify({ error: "render the motion graphic before saving it" }), { status: 409 }),
    );
    const { doc, frame } = setup("motion");
    renderActions(<MakeActions canvasId="c" doc={doc} frame={frame} />);
    fireEvent.click(screen.getByTestId("make-save"));
    await waitFor(() => expect(screen.getByTestId("make-actions-error")).toBeTruthy());
    expect(screen.queryByTestId("make-render-again")).toBeNull();
  });
});
