import { addText, createCanvasDoc, createFrame, LOCAL, setVisible } from "@stash/doc";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AgentConnections } from "@/agent-ui/AgentConnections";
import { CanvasHost } from "@/canvas/CanvasHost";
import { reviewAction, type FrameReview, type ReviewAction, type ReviewPreview } from "@/contracts/frame-review";
import { WorkspacePathContext } from "@/lib/auth/scoped-link";
import { button, click, id, mockClipboard, pendingResponse, renderWithQuery, setupUiHooks, type } from "./_ui-harness";

vi.mock("@/agent-ui/CanvasAgentLayer", () => ({ CanvasAgentLayer: () => null }));
setupUiHooks();

const preview = (n = 1): ReviewPreview => ({
  previewId: id(n), revision: "digest-" + n, expires: Date.now() + 300_000,
  image: { mimeType: "image/jpeg", data: "ZmFrZQ==", width: 120, height: 60 },
});
function mockConnect(intercept?: (request: ReviewAction) => Response | Promise<Response> | undefined) {
  let review: FrameReview, frameId = "", count = 0;
  const requests: ReviewAction[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== "/api/agent/connect") return Response.json({}, { status: 404 });
    if (!init?.body) return Response.json({ connections: [] });
    const req = reviewAction.parse(JSON.parse(String(init.body))); requests.push(req);
    const hit = intercept?.(req); if (hit) return hit;
    switch (req.action) {
      case "reviewPreview": frameId = req.frameId; return Response.json({ preview: preview(++count) });
      case "reviewDiscard": return Response.json({ discarded: true });
      case "reviewList": return Response.json({ reviews: review ? [review] : [] });
      case "reviewShare":
        review = { id: id(7), canvasId: "test", frameId, label: req.label, expires: Date.now() + 900_000, revision: "digest-" + count,
          recipients: req.recipients.map((r, i) => ({ ...r, id: id(i + 4), status: "waiting", text: null })) };
        return Response.json({ review, invitations: review.recipients.map((r, i) => ({ recipientId: r.id, token: "fixture-" + i })).reverse() });
      case "reviewRevoke":
      case "reviewEnd":
        for (const r of review.recipients) if (r.status === "waiting" && (req.action === "reviewEnd" || req.recipientId === r.id)) r.status = "revoked";
        return Response.json({ review });
    }
  }));
  return { requests, reply: (i: number, text: string) => Object.assign(review.recipients[i]!, { status: "replied", text }) };
}
const pick = (testId: string, shiftKey = false) => {
  fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: 20, clientY: 20, pointerId: 1, shiftKey });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
};
function canvas(width = 1440) {
  const doc = createCanvasDoc(), frameId = createFrame(doc, { makeType: "board", presetId: "board-free", name: "Poster", x: 0, y: 0 }, LOCAL);
  const view = renderWithQuery(<CanvasHost canvasId="test" doc={doc} viewportSize={{ width, height: 844 }} initialViewport={{ x: width / 2, y: 422, zoom: 1 }} />);
  pick("maker-frame-" + frameId);
  if (width < 640) fireEvent.click(screen.getByTestId("maker-inspector-open"));
  return { ...view, doc, frameId };
}
async function openPreview() {
  button("Review").focus(); click("Review");
  const img = await screen.findByAltText("Frozen frame"); fireEvent.load(img);
  type("Reviewer 1", "Ada"); type("Reviewer 2", "Ben"); return img;
}
const confirm = () => fireEvent.click(screen.getByRole("checkbox", { name: /image-capable/i }));

it("gates Review on personal BYOA and a single visible selected frame", async () => {
  const { requests } = mockConnect();
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "0"); canvas().unmount();
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
  const scoped = render(<WorkspacePathContext.Provider value="team"><AgentConnections initialCanvas="test" /></WorkspacePathContext.Provider>);
  await waitFor(() => expect(button("Create connection").hasAttribute("disabled")).toBe(false)); scoped.unmount();

  const { doc, frameId } = canvas(); expect(button("Review")).toBeTruthy();
  let other!: string, child!: string;
  act(() => {
    other = createFrame(doc, { makeType: "board", presetId: "board-free", name: "Other", x: 300, y: 0 }, LOCAL);
    child = addText(doc, { frameId, text: "Layer", width: 100, height: 100 }, LOCAL);
  });
  pick("maker-frame-" + other, true); expect(screen.queryByText("Review")).toBeNull();
  pick("maker-frame-" + frameId); expect(button("Review")).toBeTruthy();
  pick("maker-node-" + child); expect(screen.getByTestId("maker-inspector-title").textContent).toContain("Layer"); expect(screen.queryByText("Review")).toBeNull();
  pick("maker-frame-" + frameId); act(() => setVisible(doc, [frameId], false, LOCAL)); expect(screen.queryByText("Review")).toBeNull();
  expect(requests).toEqual([]);
});

it("validates frozen preview & distinct names, copies once without leaking, keeps state on edits/revoke/reopen", async () => {
  const { requests, reply } = mockConnect(), writeText = mockClipboard();
  const { doc, frameId } = canvas(), image = await openPreview();
  expect(image.getAttribute("src")).toBe("data:image/jpeg;base64,ZmFrZQ=="); expect(screen.getByText(/15 minutes/)).toBeTruthy();
  expect(button("Share").hasAttribute("disabled")).toBe(true);
  type("Reviewer 2", " Ａda "); confirm(); expect(button("Share").hasAttribute("disabled")).toBe(true);
  type("Reviewer 2", "Ben"); type("Destination 2", "claude-code"); type("Label", "Spring"); expect(button("Share").hasAttribute("disabled")).toBe(true);
  click("Add reviewer"); type("Reviewer 3", "Cal"); confirm();
  expect(requests).toEqual([{ action: "reviewPreview", canvasId: "test", frameId }]);
  click("Share"); await screen.findByRole("button", { name: "Copy invitation for Cal" });
  expect(requests.filter((r) => r.action === "reviewShare")).toEqual([{
    action: "reviewShare", previewId: id(1), label: "Spring",
    recipients: [{ name: "Ada", client: "claude-code" }, { name: "Ben", client: "claude-code" }, { name: "Cal", client: "codex" }],
  }]);
  expect(within(screen.getByRole("dialog")).getAllByRole("article")).toHaveLength(3); expect(writeText).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain(window.location.origin + "/api/agent/connect/mcp");
  await act(async () => click("Copy invitation for Ben")); expect(writeText.mock.calls).toEqual([["fixture-1"]]);
  expect(document.body.innerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage)).not.toContain("fixture-");
  fireEvent.click(screen.getByTestId("maker-inspector-close")); expect(screen.queryByTestId("maker-inspector")).toBeNull();
  act(() => { addText(doc, { frameId, text: "Live", width: 100, height: 100 }, LOCAL); });
  expect(screen.getByText("Earlier version")).toBeTruthy(); expect(screen.getByAltText("Frozen frame").getAttribute("src")).toBe(image.getAttribute("src"));
  expect(screen.getByText("Revision digest-1")).toBeTruthy();
  reply(0, "<b>Private</b>"); reply(2, "Keep this"); click("Revoke Ben"); await screen.findByText("Revoked");
  expect(screen.getByText("<b>Private</b>").children).toHaveLength(0); expect(screen.getByText("Keep this")).toBeTruthy();
  expect(screen.getAllByText("Replied")).toHaveLength(2); expect(screen.queryByText("Copy invitation")).toBeNull();
  expect(requests.filter((r) => r.action === "reviewRevoke")).toEqual([{ action: "reviewRevoke", reviewId: id(7), recipientId: id(5) }]);
  click("Close"); pick("maker-frame-" + frameId); click("Compare");
  expect(screen.getByText("Earlier version")).toBeTruthy(); expect(screen.getByAltText("Frozen frame")).toBeTruthy();
  expect(screen.queryByText("Copy invitation")).toBeNull(); expect(requests.filter((r) => r.action === "reviewShare")).toHaveLength(1);
});

it("supports phone tabs with roving focus, reopens in Connect without pixels/tokens, and refreshes on window focus", async () => {
  vi.stubGlobal("innerWidth", 390);
  const { requests, reply } = mockConnect(), view = canvas(390);
  await openPreview(); confirm(); click("Share");
  const ada = await screen.findByRole("tab", { name: "Ada" }), ben = screen.getByRole("tab", { name: "Ben" });
  expect([ada.tabIndex, ben.tabIndex]).toEqual([0, -1]);
  ada.focus();
  fireEvent.keyDown(ada, { key: "ArrowLeft" }); expect(document.activeElement).toBe(ben);
  expect(screen.getByRole("tabpanel", { name: "Ben" })).toBeTruthy(); expect(screen.queryByRole("button", { name: "Revoke Ada" })).toBeNull();
  fireEvent.keyDown(ben, { key: "Home" }); expect(document.activeElement).toBe(ada);
  fireEvent.keyDown(ada, { key: "Escape" }); expect(screen.queryByText("Compare reviews")).toBeNull(); expect(screen.getByTestId("maker-inspector")).toBeTruthy();
  view.unmount(); reply(1, "More contrast");
  const conn = render(<AgentConnections initialCanvas="test" />);
  fireEvent.click(await screen.findByText("Compare")); fireEvent.click(screen.getByRole("tab", { name: "Ben" }));
  expect(await screen.findByText("More contrast")).toBeTruthy(); expect(screen.queryByAltText("Frozen frame")).toBeNull(); expect(screen.queryByText("Copy invitation")).toBeNull();
  click("End all reviews"); await screen.findByText(/Access ended/); expect(screen.getByText("More contrast")).toBeTruthy();
  expect(requests.filter((r) => r.action === "reviewEnd")).toEqual([{ action: "reviewEnd", reviewId: id(7) }]);
  const before = requests.filter((r) => r.action === "reviewList").length;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(requests.filter((r) => r.action === "reviewList").length).toBeGreaterThanOrEqual(before);
  conn.unmount(); const after = requests.filter((r) => r.action === "reviewList").length;
  window.dispatchEvent(new Event("focus")); expect(requests.filter((r) => r.action === "reviewList").length).toBe(after);
});

it.each([403, 409, 413, 422, 429])("requires fresh approval after consumed preview (%s)", async (status) => {
  let stale = true;
  const { requests } = mockConnect((r) => stale && r.action === "reviewShare" ? (stale = false, Response.json({ error: "Frame changed on server" }, { status })) : undefined);
  canvas(); await openPreview(); confirm(); click("Share");
  await screen.findByText("Frame changed on server"); expect(screen.queryByText("Share")).toBeNull();
  click("Fresh preview"); await screen.findByText(/Revision digest-2/);
  expect(requests).toContainEqual({ action: "reviewDiscard", previewId: id(1) });
  expect(button("Share").hasAttribute("disabled")).toBe(true); expect(screen.getByRole("checkbox").hasAttribute("checked")).toBe(false);
  fireEvent.keyDown(screen.getByLabelText("Label"), { key: "Escape" });
  expect(document.activeElement).toBe(button("Review")); expect(requests.at(-1)).toEqual({ action: "reviewDiscard", previewId: id(2) });
});

it("blocks broken/changed/expired/refused previews, traps Tab, and handles aborts, unmounts, double-Share, late polls and expiry", async () => {
  let { requests } = mockConnect(), { doc, frameId } = canvas();
  click("Review"); const img = await screen.findByAltText("Frozen frame");
  type("Reviewer 1", "Ada"); type("Reviewer 2", "Ben"); confirm(); expect(button("Share").hasAttribute("disabled")).toBe(true);
  fireEvent.error(img); expect(screen.getByText(/could not be displayed/)).toBeTruthy();
  click("Fresh preview"); await screen.findByText(/Revision digest-2/);
  act(() => { addText(doc, { frameId, text: "Live", width: 100, height: 100 }, LOCAL); });
  expect(screen.queryByText("Share")).toBeNull(); expect(button("Fresh preview")).toBeTruthy();
  fireEvent.click(screen.getByTestId("maker-inspector-close")); expect(screen.queryByText("Review frame")).toBeNull();
  expect(requests.map((r) => r.action)).toEqual(["reviewPreview", "reviewDiscard", "reviewPreview", "reviewDiscard"]);

  cleanup(); let attempt = 0;
  mockConnect((r) => r.action !== "reviewPreview" ? undefined : ++attempt === 1 ? Response.json({ error: "Missing image" }, { status: 422 }) : Response.json({ preview: { ...preview(), expires: Date.now() - 1 } }));
  canvas(); click("Review"); await screen.findByText("Missing image");
  click("Retry preview"); await screen.findByText("Preview expired."); expect(screen.queryByText("Share")).toBeNull();
  const cancel = button("Cancel"); cancel.focus(); fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(button("Fresh preview")); fireEvent.keyDown(document.activeElement!, { key: "Tab" });
  expect(document.activeElement).toBe(cancel); click("Cancel");

  for (const mode of ["cancel", "unmount"] as const) {
    cleanup(); const p = pendingResponse(); ({ requests } = mockConnect((r) => r.action === "reviewPreview" ? p.promise : undefined));
    const view = canvas(); click("Review"); await waitFor(() => expect(requests).toHaveLength(1));
    const signal = vi.mocked(fetch).mock.calls.at(-1)?.[1]?.signal;
    if (mode === "cancel") click("Cancel"); else view.unmount();
    await act(async () => p.resolve(Response.json({ preview: preview() })));
    if (mode === "cancel") expect(signal?.aborted).toBe(true);
    expect(requests.at(-1)).toEqual({ action: "reviewDiscard", previewId: id(1) }); expect(screen.queryByAltText("Frozen frame")).toBeNull();
  }

  cleanup(); const pShare = pendingResponse(); mockConnect((r) => r.action === "reviewShare" ? pShare.promise : undefined);
  ({ doc, frameId } = canvas()); await openPreview(); confirm(); click("Share");
  act(() => setVisible(doc, [frameId], false, LOCAL)); await act(async () => pShare.resolve(Response.json({ error: "Lost" }, { status: 503 })));
  expect(screen.getByRole("alert").textContent).toMatch(/Frame reviews in Connect/); expect(screen.queryByText("Fresh preview")).toBeNull(); click("Cancel");

  cleanup(); ({ requests } = mockConnect((r) => { if (r.action === "reviewShare") throw new TypeError("Offline"); return undefined; }));
  canvas(); await openPreview(); type("Label", " "); expect(screen.getByText(/Enter a label/)).toBeTruthy();
  type("Label", "Bloom"); confirm(); click("Share");
  expect((await screen.findByRole("alert")).textContent).toMatch(/Frame reviews in Connect/); expect(screen.queryByRole("button", { name: "Share" })).toBeNull(); expect(button("Fresh preview")).toBeTruthy();

  cleanup(); const pUnmount = pendingResponse();
  ({ requests } = mockConnect((r) => r.action === "reviewShare" ? pUnmount.promise : r.action === "reviewEnd" ? Response.json({ review: { id: r.reviewId } }) : undefined));
  const v2 = canvas(); await openPreview(); confirm(); click("Share"); v2.unmount();
  await act(async () => pUnmount.resolve(Response.json({ review: { id: id(9) }, invitations: [] })));
  expect(requests.filter((r) => r.action === "reviewEnd")).toEqual([{ action: "reviewEnd", reviewId: id(9) }]);

  cleanup(); const poll = pendingResponse(); let first = true, fail = true;
  ({ requests } = mockConnect((r) => r.action === "reviewList" && first ? (first = false, poll.promise) : r.action === "reviewEnd" && fail ? (fail = false, Response.json({ error: "Stop failed" }, { status: 503 })) : undefined));
  canvas(); await openPreview(); confirm();
  const share = button("Share"); fireEvent.click(share); fireEvent.click(share);
  await screen.findByRole("button", { name: "Revoke Ada" }); expect(requests.filter((r) => r.action === "reviewShare")).toHaveLength(1);
  click("Revoke Ada"); await screen.findByText("Revoked"); await act(async () => poll.resolve(Response.json({ reviews: [] })));
  expect(screen.queryByText(/no longer available/)).toBeNull();
  click("End all reviews"); await screen.findByText("Stop failed"); expect(button("Revoke Ben")).toBeTruthy();
  click("End all reviews"); await screen.findByText(/Access ended/); expect(screen.getAllByText("Revoked")).toHaveLength(2); expect(screen.queryByText("Stop failed")).toBeNull();

  cleanup(); vi.useFakeTimers(); const pExp = pendingResponse(); mockConnect((r) => r.action === "reviewList" ? pExp.promise : undefined);
  canvas(); click("Review"); await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  fireEvent.load(screen.getByAltText("Frozen frame")); type("Reviewer 1", "Ada"); type("Reviewer 2", "Ben"); confirm(); click("Share");
  await act(async () => { await vi.advanceTimersByTimeAsync(0); }); expect(button("Copy invitation for Ben")).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(900_001); }); expect(screen.getAllByText("Expired")).toHaveLength(2);
  for (const gone of ["Copy invitation", "Revoke", "End all reviews"]) expect(screen.queryByText(gone)).toBeNull();
});
