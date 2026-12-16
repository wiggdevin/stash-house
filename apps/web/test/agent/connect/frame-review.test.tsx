import { addText, createCanvasDoc, createFrame, setVisible, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentConnections } from "@/agent-ui/AgentConnections";
import { CanvasHost } from "@/canvas/CanvasHost";
import { reviewAction, type FrameReview, type ReviewAction, type ReviewPreview } from "@/contracts/frame-review";
import { WorkspacePathContext } from "@/lib/auth/scoped-link";

vi.mock("@/agent-ui/CanvasAgentLayer", () => ({ CanvasAgentLayer: () => null }));

const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const id = (n: number) => String(n).padStart(32, "0");
function pendingResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

const preview = (n = 1): ReviewPreview => ({
  previewId: id(n), revision: "digest-" + n, expires: Date.now() + 300_000,
  image: { mimeType: "image/jpeg", data: "ZmFrZQ==", width: 120, height: 60 },
});

function mockConnect(intercept?: (request: ReviewAction) => Response | Promise<Response> | undefined) {
  let review: FrameReview;
  let frameId = "";
  let count = 0;
  const requests: ReviewAction[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== "/api/agent/connect") return Response.json({}, { status: 404 });
    if (!init?.body) return Response.json({ connections: [] });
    const request = reviewAction.parse(JSON.parse(String(init.body)));
    requests.push(request);
    const response = intercept?.(request);
    if (response) return response;
    switch (request.action) {
      case "reviewPreview":
        frameId = request.frameId;
        return Response.json({ preview: preview(++count) });
      case "reviewDiscard": return Response.json({ discarded: true });
      case "reviewList": return Response.json({ reviews: review ? [review] : [] });
      case "reviewShare":
        review = {
          id: id(7), canvasId: "test", frameId, label: request.label, expires: Date.now() + 900_000,
          revision: "digest-" + count,
          recipients: request.recipients.map((r, i) => ({ ...r, id: id(i + 4), status: "waiting", text: null })),
        };
        return Response.json({ review, invitations: review.recipients.map((r, i) => ({ recipientId: r.id, token: "fixture-" + i })).reverse() });
      case "reviewRevoke":
      case "reviewEnd":
        for (const r of review.recipients) {
          if (r.status === "waiting" && (request.action === "reviewEnd" || request.recipientId === r.id)) r.status = "revoked";
        }
        return Response.json({ review });
    }
  }));
  return {
    requests,
    reply(i: number, text: string) { Object.assign(review.recipients[i]!, { status: "replied", text }); },
  };
}

function canvas(width = 1440) {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "board", presetId: "board-free", name: "Poster", x: 0, y: 0 }, LOCAL);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={{ width, height: 844 }} initialViewport={{ x: width / 2, y: 422, zoom: 1 }} />
    </QueryClientProvider>,
  );
  fireEvent.pointerDown(screen.getByTestId("maker-frame-" + frameId), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
  if (width < 640) fireEvent.click(screen.getByTestId("maker-inspector-open"));
  return { ...view, doc, frameId };
}

async function openPreview() {
  button("Review").focus();
  click("Review");
  const image = await screen.findByAltText("Frozen frame");
  fireEvent.load(image);
  type("Reviewer 1", "Ada");
  type("Reviewer 2", "Ben");
  return image;
}

const confirm = () => fireEvent.click(screen.getByRole("checkbox", { name: /image-capable/i }));

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("gates Review on the personal BYOA flag and one visible selected frame", async () => {
  const { requests } = mockConnect();
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "0");
  const off = canvas();
  expect(screen.queryByText("Review")).toBeNull();
  off.unmount();
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
  const scoped = render(<WorkspacePathContext.Provider value="team"><AgentConnections initialCanvas="test" /></WorkspacePathContext.Provider>);
  await waitFor(() => expect(button("Create connection").hasAttribute("disabled")).toBe(false));
  scoped.unmount();
  const { doc, frameId } = canvas();
  expect(button("Review")).toBeTruthy();
  act(() => setVisible(doc, [frameId], false, LOCAL));
  expect(screen.queryByText("Review")).toBeNull();
  expect(requests).toEqual([]);
});

it("shows the exact frozen JPEG, validates distinct names and requires explicit approval and Share", async () => {
  const { requests } = mockConnect();
  const { frameId } = canvas();
  expect(requests).toEqual([]);
  const image = await openPreview();
  expect(image.getAttribute("src")).toBe("data:image/jpeg;base64,ZmFrZQ==");
  expect(screen.getByText(/15 minutes/)).toBeTruthy();
  expect(button("Share").hasAttribute("disabled")).toBe(true);
  type("Reviewer 2", " Ａda ");
  confirm();
  expect(button("Share").hasAttribute("disabled")).toBe(true);
  type("Reviewer 2", "Ben");
  type("Destination 2", "claude-code");
  type("Label", "Spring");
  expect(button("Share").hasAttribute("disabled")).toBe(true);
  confirm();
  expect(requests).toEqual([{ action: "reviewPreview", canvasId: "test", frameId }]);
  click("Share");
  await screen.findByRole("button", { name: "Revoke Ada" });
  expect(requests.filter(r => r.action === "reviewShare")).toEqual([{
    action: "reviewShare", previewId: id(1), label: "Spring",
    recipients: [{ name: "Ada", client: "claude-code" }, { name: "Ben", client: "claude-code" }],
  }]);
  expect(within(screen.getByRole("dialog")).getAllByRole("article")).toHaveLength(2);
});

it("keeps the preview and replies when the inspector closes, a child changes or another reviewer is revoked", async () => {
  const { requests, reply } = mockConnect();
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const { doc, frameId } = canvas();
  const image = await openPreview();
  click("Add reviewer");
  type("Reviewer 3", "Cal");
  confirm();
  click("Share");
  await screen.findByRole("button", { name: "Copy invitation for Cal" });
  expect(writeText).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain(window.location.origin + "/api/agent/connect/mcp");
  await act(async () => click("Copy invitation for Ben"));
  expect(writeText.mock.calls).toEqual([["fixture-1"]]);
  expect(document.body.innerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage)).not.toContain("fixture-");
  fireEvent.click(screen.getByTestId("maker-inspector-close"));
  expect(screen.queryByTestId("maker-inspector")).toBeNull();
  act(() => { addText(doc, { frameId, text: "Live", width: 100, height: 100 }, LOCAL); });
  expect(screen.getByText("Earlier version")).toBeTruthy();
  expect(screen.getByAltText("Frozen frame").getAttribute("src")).toBe(image.getAttribute("src"));
  expect(screen.getByText("Revision digest-1")).toBeTruthy();
  reply(0, "<b>Private</b>");
  reply(2, "Keep this");
  click("Revoke Ben");
  await screen.findByText("Revoked");
  expect(screen.getByText("<b>Private</b>").children).toHaveLength(0);
  expect(screen.getByText("Keep this")).toBeTruthy();
  expect(screen.getAllByText("Replied")).toHaveLength(2);
  expect(screen.queryByText("Copy invitation")).toBeNull();
  expect(requests.filter(r => r.action === "reviewRevoke")).toEqual([{ action: "reviewRevoke", reviewId: id(7), recipientId: id(5) }]);
});

it("uses named phone tabs and roving focus, and reopens results from Connect without pixels or tokens", async () => {
  vi.stubGlobal("innerWidth", 390);
  const { requests, reply } = mockConnect();
  const view = canvas(390);
  await openPreview();
  confirm();
  click("Share");
  const ada = await screen.findByRole("tab", { name: "Ada" });
  const ben = screen.getByRole("tab", { name: "Ben" });
  expect(ada.tabIndex).toBe(0);
  expect(ben.tabIndex).toBe(-1);
  fireEvent.keyDown(ada, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(ben);
  expect(screen.getByRole("tabpanel", { name: "Ben" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Revoke Ada" })).toBeNull();
  fireEvent.keyDown(ben, { key: "Home" });
  expect(document.activeElement).toBe(ada);
  fireEvent.keyDown(ada, { key: "Escape" });
  expect(screen.queryByText("Compare reviews")).toBeNull();
  expect(screen.getByTestId("maker-inspector")).toBeTruthy();
  view.unmount();
  reply(1, "More contrast");
  render(<AgentConnections initialCanvas="test" />);
  fireEvent.click(await screen.findByText("Compare"));
  fireEvent.click(screen.getByRole("tab", { name: "Ben" }));
  expect(await screen.findByText("More contrast")).toBeTruthy();
  expect(screen.queryByAltText("Frozen frame")).toBeNull();
  expect(screen.queryByText("Copy invitation")).toBeNull();
  click("End all reviews");
  await screen.findByText(/Access ended/);
  expect(screen.getByText("More contrast")).toBeTruthy();
  expect(requests.filter(r => r.action === "reviewEnd")).toEqual([{ action: "reviewEnd", reviewId: id(7) }]);
});

it.each([403, 409, 413, 422, 429])("requires fresh approval after a consumed preview (%s)", async status => {
  let stale = true;
  const { requests } = mockConnect(r => {
    if (stale && r.action === "reviewShare") {
      stale = false;
      return Response.json({ error: "Frame changed on server" }, { status });
    }
  });
  canvas();
  await openPreview();
  confirm();
  click("Share");
  await screen.findByText("Frame changed on server");
  expect(screen.queryByText("Share")).toBeNull();
  click("Fresh preview");
  await screen.findByText(/Revision digest-2/);
  expect(requests).toContainEqual({ action: "reviewDiscard", previewId: id(1) });
  expect(button("Share").hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("checkbox").hasAttribute("checked")).toBe(false);
  fireEvent.keyDown(screen.getByLabelText("Label"), { key: "Escape" });
  expect(document.activeElement).toBe(button("Review"));
  expect(requests.at(-1)).toEqual({ action: "reviewDiscard", previewId: id(2) });
});

it("never shares a broken or locally changed preview and discards it if selection is cleared", async () => {
  const { requests } = mockConnect();
  const { doc, frameId } = canvas();
  click("Review");
  const image = await screen.findByAltText("Frozen frame");
  type("Reviewer 1", "Ada");
  type("Reviewer 2", "Ben");
  confirm();
  expect(button("Share").hasAttribute("disabled")).toBe(true);
  fireEvent.error(image);
  expect(screen.getByText(/could not be displayed/)).toBeTruthy();
  click("Fresh preview");
  await screen.findByText(/Revision digest-2/);
  act(() => { addText(doc, { frameId, text: "Live", width: 100, height: 100 }, LOCAL); });
  expect(screen.queryByText("Share")).toBeNull();
  expect(button("Fresh preview")).toBeTruthy();
  fireEvent.click(screen.getByTestId("maker-inspector-close"));
  expect(screen.queryByText("Review frame")).toBeNull();
  expect(requests.map(r => r.action)).toEqual(["reviewPreview", "reviewDiscard", "reviewPreview", "reviewDiscard"]);
});

it("aborts the active preview request on cancel", async () => {
  const pending = pendingResponse();
  const { requests } = mockConnect(r => r.action === "reviewPreview" ? pending.promise : undefined);
  canvas();
  click("Review");
  await waitFor(() => expect(requests).toHaveLength(1));
  const signal = vi.mocked(fetch).mock.calls.at(-1)?.[1]?.signal;
  click("Cancel");
  await act(async () => pending.resolve(Response.json({ preview: preview() })));
  expect(signal?.aborted).toBe(true);
  expect(requests.at(-1)?.action).toBe("reviewDiscard");
});

it("keeps the Share outcome visible if the selected frame disappears", async () => {
  const pending = pendingResponse();
  mockConnect(r => r.action === "reviewShare" ? pending.promise : undefined);
  const { doc, frameId } = canvas();
  await openPreview();
  confirm();
  click("Share");
  act(() => setVisible(doc, [frameId], false, LOCAL));
  await act(async () => pending.resolve(Response.json({ error: "Lost" }, { status: 503 })));
  expect(screen.getByRole("alert").textContent).toMatch(/Frame reviews in Connect/);
  expect(screen.getByLabelText("Label")).toBeTruthy();
  expect(screen.queryByText("Fresh preview")).toBeNull();
  click("Cancel");
  expect(screen.queryByText("Review frame")).toBeNull();
});

it("discards a late render after unmount without reviving it", async () => {
  const pending = pendingResponse();
  const { requests } = mockConnect(r => r.action === "reviewPreview" ? pending.promise : undefined);
  const view = canvas();
  click("Review");
  await waitFor(() => expect(requests).toHaveLength(1));
  view.unmount();
  await act(async () => pending.resolve(Response.json({ preview: preview() })));
  expect(requests.at(-1)).toEqual({ action: "reviewDiscard", previewId: id(1) });
  expect(screen.queryByAltText("Frozen frame")).toBeNull();
});

it("ignores a late poll after revocation, prevents double Share and lets the owner retry a failed End", async () => {
  const poll = pendingResponse();
  let first = true;
  let fail = true;
  const { requests } = mockConnect(r => {
    if (r.action === "reviewList" && first) {
      first = false;
      return poll.promise;
    }
    if (r.action === "reviewEnd" && fail) {
      fail = false;
      return Response.json({ error: "Stop failed" }, { status: 503 });
    }
  });
  canvas();
  await openPreview();
  confirm();
  const share = button("Share");
  fireEvent.click(share);
  fireEvent.click(share);
  await screen.findByRole("button", { name: "Revoke Ada" });
  expect(requests.filter(r => r.action === "reviewShare")).toHaveLength(1);
  click("Revoke Ada");
  await screen.findByText("Revoked");
  await act(async () => poll.resolve(Response.json({ reviews: [] })));
  expect(screen.queryByText(/no longer available/)).toBeNull();
  click("End all reviews");
  await screen.findByText("Stop failed");
  expect(button("Revoke Ben")).toBeTruthy();
  click("End all reviews");
  await screen.findByText(/Access ended/);
  expect(screen.getAllByText("Revoked")).toHaveLength(2);
  expect(screen.queryByText("Stop failed")).toBeNull();
});

it("does not review a layer, multiple selected frames or an unselected frame", () => {
  const { requests } = mockConnect();
  const { doc, frameId } = canvas();
  let other!: string;
  let child!: string;
  act(() => {
    other = createFrame(doc, { makeType: "board", presetId: "board-free", name: "Other", x: 300, y: 0 }, LOCAL);
    child = addText(doc, { frameId, text: "Layer", width: 100, height: 100 }, LOCAL);
  });
  const select = (testId: string, shiftKey = false) => {
    fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: 20, clientY: 20, pointerId: 1, shiftKey });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
  };
  select("maker-frame-" + other, true);
  expect(screen.queryByText("Review")).toBeNull();
  select("maker-frame-" + frameId);
  expect(button("Review")).toBeTruthy();
  select("maker-node-" + child);
  expect(screen.getByTestId("maker-inspector-title").textContent).toContain("Layer");
  expect(screen.queryByText("Review")).toBeNull();
  expect(requests).toEqual([]);
});

it("retries a refused preview, traps Tab, and never submits an expired hold", async () => {
  let attempt = 0;
  mockConnect(r => {
    if (r.action === "reviewPreview") {
      if (++attempt === 1) return Response.json({ error: "Missing image" }, { status: 422 });
      return Response.json({ preview: { ...preview(), expires: Date.now() - 1 } });
    }
  });
  canvas();
  click("Review");
  await screen.findByText("Missing image");
  click("Retry preview");
  await screen.findByText("Preview expired.");
  expect(screen.queryByText("Share")).toBeNull();
  const cancel = button("Cancel");
  cancel.focus();
  fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(button("Fresh preview"));
  fireEvent.keyDown(document.activeElement!, { key: "Tab" });
  expect(document.activeElement).toBe(cancel);
  click("Cancel");
});

it("preserves the last comparison on the canvas after closing and never reissues credentials", async () => {
  const { requests } = mockConnect();
  const { doc, frameId } = canvas();
  await openPreview();
  confirm();
  click("Share");
  await screen.findByRole("button", { name: "Revoke Ben" });
  click("Close");
  act(() => { addText(doc, { frameId, text: "Change", width: 100, height: 100 }, LOCAL); });
  click("Compare");
  expect(screen.getByText("Earlier version")).toBeTruthy();
  expect(screen.getByAltText("Frozen frame")).toBeTruthy();
  expect(screen.queryByText("Copy invitation")).toBeNull();
  await waitFor(() => expect(requests.filter(r => r.action === "reviewList")).toHaveLength(2));
  expect(requests.filter(r => r.action === "reviewShare")).toHaveLength(1);
});

it("ends exactly the new review if the owner leaves during Share", async () => {
  const pending = pendingResponse();
  const { requests } = mockConnect(r => {
    if (r.action === "reviewShare") return pending.promise;
    if (r.action === "reviewEnd") return Response.json({ review: { id: r.reviewId } });
  });
  const view = canvas();
  await openPreview();
  confirm();
  click("Share");
  view.unmount();
  await act(async () => pending.resolve(Response.json({ review: { id: id(9) }, invitations: [] })));
  expect(requests.filter(r => r.action === "reviewEnd")).toEqual([{ action: "reviewEnd", reviewId: id(9) }]);
});

it("points to Connect after a lost Share response and asks for a new preview", async () => {
  const { requests } = mockConnect(r => {
    if (r.action === "reviewShare") throw new TypeError("Network offline");
    return undefined;
  });
  canvas();
  await openPreview();
  type("Label", " ");
  expect(screen.getByText(/Enter a label/)).toBeTruthy();
  type("Label", "Bloom");
  confirm();
  click("Share");
  expect((await screen.findByRole("alert")).textContent).toMatch(/Frame reviews in Connect/);
  expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
  expect(button("Fresh preview")).toBeTruthy();
  expect(requests.filter(r => r.action === "reviewShare")).toHaveLength(1);
});

it("suspends an empty Connect review list and refreshes on return", async () => {
  const { requests } = mockConnect();
  const view = render(<AgentConnections initialCanvas="test" />);
  await waitFor(() => expect(requests.some(r => r.action === "reviewList")).toBe(true));
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(requests.filter(r => r.action === "reviewList")).toHaveLength(2);
  view.unmount();
  window.dispatchEvent(new Event("focus"));
  expect(requests.filter(r => r.action === "reviewList")).toHaveLength(2);
});

it("retires waiting invitations when a comparison expires while open", async () => {
  vi.useFakeTimers();
  try {
    const pending = pendingResponse();
    mockConnect(r => r.action === "reviewList" ? pending.promise : undefined);
    canvas();
    click("Review");
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.load(screen.getByAltText("Frozen frame"));
    type("Reviewer 1", "Ada");
    type("Reviewer 2", "Ben");
    confirm();
    click("Share");
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(button("Copy invitation for Ben")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(900_001); });
    expect(screen.getAllByText("Expired")).toHaveLength(2);
    expect(screen.queryByText("Copy invitation")).toBeNull();
    expect(screen.queryByText("Revoke")).toBeNull();
    expect(screen.queryByText("End all reviews")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
