import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, resizeFrame } from "@stash/doc";
import { ExportUnavailableError } from "@stash/maker/export";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { POST as ensure } from "@/app/api/makes/route";
import { POST as exportFrame } from "@/app/api/makes/[makeId]/export/route";
import { POST as save } from "@/app/api/makes/[makeId]/save/route";
import { MakeActions } from "@/maker/MakeActions";
import { motionFingerprint } from "@/maker/motion/fingerprint";
import { fixtureScope } from "../fixture-store";

// The server reads only updates that reached it. Leave HTTP running while holding the next Yjs update.
let server: Y.Doc;
vi.mock("@/agent-server/canvas-peer", async (orig) => ({
  ...await orig<typeof import("@/agent-server/canvas-peer")>(),
  withCanvasPeer: async (_name: string, fn: (doc: Y.Doc) => unknown) => fn(server),
}));

const widths: number[] = [];
let rendererDown = false;
vi.mock("@stash/maker/export", async (orig) => ({
  ...await orig<typeof import("@stash/maker/export")>(),
  renderPage: async ({ width }: { width: number }) => {
    if (rendererDown) throw new ExportUnavailableError("Test renderer disabled");
    widths.push(width);
    return { bytes: Buffer.from("89504e470d0a1a0a", "hex"), contentType: "image/png", blocked: [] };
  },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  widths.length = 0;
  rendererDown = false;
  server.destroy();
});

it.each([
  ["make-export-png", "resize", "ad"],
  ["make-save", "resize", "ad"],
  ["make-export-png", "layer", "board"],
  ["make-save", "layer", "board"],
] as const)("%s waits for an unsent %s edit (%s)", async (button, edit, makeType) => {
  const canvasId = `test-${button}-${edit}`;
  fixtureScope(canvasId);
  const doc = createCanvasDoc();
  const id = createFrame(doc, { makeType, width: 912, height: 1080, x: 0, y: 0 }, LOCAL);
  server = createCanvasDoc();
  Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
  if (edit === "resize") resizeFrame(doc, id, { width: 864, height: 1080 }, LOCAL);
  else addText(doc, { frameId: id, text: "Test layer", width: 320, height: 80 }, LOCAL);
  const width = edit === "resize" ? 864 : 912;
  const held = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(server));
  expect(getFrame(server, id)?.width).toBe(912);
  expect(getFrame(doc, id)?.width).toBe(width);

  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    const req = new Request("http://127.0.0.1:5984" + path, init);
    if (path === "/api/makes") return ensure(req);
    const [, , , makeId, action] = path.split("/");
    return (action === "save" ? save : exportFrame)(req, { params: Promise.resolve({ makeId: makeId! }) });
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MakeActions canvasId={canvasId} doc={doc} frame={getFrame(doc, id)!} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByTestId(button));
  await waitFor(() => expect(screen.getByTestId("make-actions-status").textContent).toBeTruthy());
  expect(widths).toEqual([]);
  expect(screen.getByTestId("make-actions-error").textContent).toMatch(/sync/i);

  Y.applyUpdate(server, held);
  fireEvent.click(screen.getByTestId(button));
  await screen.findByTestId(button === "make-save" ? "make-saved-link" : "make-export-link");
  expect(widths).toEqual([width]);
  doc.destroy();
});

it.each([
  ["ad", "png"], ["board", "png"], ["ad", "jpg"], ["board", "jpg"],
] as const)("reuses only a matching %s %s when the renderer is unavailable", async (makeType, format) => {
  const canvasId = `fallback-${makeType}-${format}`;
  fixtureScope(canvasId);
  server = createCanvasDoc();
  const frameId = createFrame(server, { makeType, width: 912, height: 1080, x: 0, y: 0 }, LOCAL);
  const fingerprint = () => motionFingerprint(getFrame(server, frameId)!, frameChildren(server, frameId));
  const post = (path: string, body: unknown) => new Request("http://127.0.0.1:5984/api/makes" + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const created = await ensure(post("", { canvasId, frameId, makeType, title: "Test frame" }));
  const makeId = (await created.json()).make.id;
  const ctx = { params: Promise.resolve({ makeId }) };
  const exported = await exportFrame(post(`/${makeId}/export`, { format }), ctx);
  expect(exported.status).toBe(201);
  const { output } = await exported.json();
  const saveFrame = () => save(post(`/${makeId}/save`, { expectFrame: fingerprint() }), ctx);
  rendererDown = true;
  const saved = await saveFrame();
  expect(saved.status).toBe(201);
  expect((await saved.json()).item.cover.media).toEqual(output.media);

  addText(server, { frameId, text: "New layer", width: 200, height: 80 }, LOCAL);
  expect((await saveFrame()).status).toBe(503);
});
