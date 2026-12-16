import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Save } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentConnections } from "@/agent-ui/AgentConnections";
import { SetupAction as SetupControl } from "@/agent-ui/setup/SetupAction";
import { summaryFromItem } from "@/canvas/summary";
import { setupAction, type SetupAction, type SetupPreview, type SetupStatus } from "@/contracts/workspace-setup";
import { WorkspacePathContext } from "@/lib/auth/scoped-link";
import { LibraryGrid } from "@/library/LibraryGrid";
import { selection } from "@/library/stores";

const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const dialog = () => within(screen.getByRole("dialog"));
const board = { id: "b_first", title: "First" };
const saves: Save[] = [null, "palette", "assets[2]"].map((part, i) => ({
  id: "s_" + i, itemId: "spring", boardId: board.id, part, order: "a" + i, note: null, savedAt: "2026-12-10",
}));
const names = { agentName: "Ada", boardTitle: "Spring picks", canvasTitle: "Layout", client: "codex" } as const;
const id = (n: number) => String(n).padStart(32, "0");
const fail = (status: number) => Response.json({ error: "Please check the source" }, { status });
function pending() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

function transport(intercept?: (body: SetupAction) => Response | Promise<Response> | undefined) {
  const requests: SetupAction[] = [];
  let preview: SetupPreview;
  let setup: SetupStatus | undefined;
  let count = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/favorites") return Response.json({ itemIds: [] });
    if (url === "/api/saves?boardId=b_first") return Response.json({ saves });
    if (url !== "/api/agent/connect") throw Error("Unexpected endpoint");
    if (!init?.body) return Response.json({ connections: [] });
    const raw = JSON.parse(String(init.body));
    if (raw.action === "reviewList") return Response.json({ reviews: [] });
    const body = setupAction.parse(raw);
    requests.push(body);
    const response = intercept?.(body);
    if (response) return response;
    switch (body.action) {
      case "setupPreview":
        preview = { plan: body.plan, destination: "Personal library", requestId: id(++count),
          titles: body.plan.picks.map(() => "Spring reference"), expires: Date.now() + 300_000 };
        return Response.json({ preview });
      case "setupCancel":
        if (setup?.requestId === body.requestId) setup.status = "revoked";
        return Response.json({ cancelled: true });
      case "setupApprove":
        setup = { ...names, client: preview.plan.client, requestId: preview.requestId, status: "waiting", expires: Date.now() + 900_000,
          count: preview.plan.picks.length, result: null };
        return Response.json({ setup, token: "fixture-private" });
      case "setupList": return Response.json({ setups: setup ? [setup] : [] });
    }
  }));
  return { requests, complete() {
    if (!setup) throw Error("No approval");
    setup.status = "completed";
    setup.result = { requestId: setup.requestId, board: { id: "b_1", href: "/b/b_1" },
      canvas: { id: "c_2", href: "/canvas/c_2" }, added: setup.count - 1, existing: 1 };
  } };
}

function grid(source = false, workspace: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const items = [{ ...summaryFromItem(FIXTURES.image), id: "spring" }];
  return render(
    <AppRouterContext.Provider value={{} as AppRouterInstance}>
      <WorkspacePathContext.Provider value={workspace}>
        <QueryClientProvider client={client}>
          <LibraryGrid query={source ? { board: board.id } : {}} writableBoard={source ? board : undefined}
            initial={{ items, pageInfo: { total: 1, nextCursor: null } }} />
        </QueryClientProvider>
      </WorkspacePathContext.Provider>
    </AppRouterContext.Provider>,
  );
}

function select() {
  fireEvent.keyDown(document, { key: "m" });
  fireEvent.click(screen.getByTestId("grid-tile-link"));
}

function fill() {
  button("Setup").focus();
  click("Setup");
  type("Board name", names.boardTitle);
  type("Canvas name", names.canvasTitle);
  type("Agent name", names.agentName);
  type("Destination", names.client);
}
async function preview() {
  fill();
  click("Preview");
  return screen.findByRole("button", { name: "Approve once" });
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("previews library picks as whole items and keeps selection and keyboard focus on cancel", async () => {
  const { requests } = transport();
  grid();
  select();
  await preview();
  expect(requests).toEqual([{ action: "setupPreview", plan: { ...names, picks: [{ itemId: "spring", part: null }] } }]);
  expect(dialog().getByText("Whole item")).toBeTruthy();
  const cancel = dialog().getByRole("button", { name: "Cancel" });
  cancel.focus();
  fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(button("Approve once"));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(document.activeElement).toBe(button("Setup"));
  expect(requests.at(-1)).toEqual({ action: "setupCancel", requestId: id(1) });
  expect(selection.get().ids).toEqual(["spring"]);
});

it("keeps the exact whole and part saves, asks before granting and copies only once at phone width", async () => {
  vi.stubGlobal("innerWidth", 390);
  const { requests, complete } = transport();
  const writeText = vi.fn(async (_value: string) => {});
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const view = grid(true);
  click("Select");
  await screen.findByText("Select all 3");
  fireEvent.keyDown(screen.getByTestId("grid-tile-link"), { key: " " });
  fireEvent.click(dialog().getByLabelText("Whole item"));
  fireEvent.click(dialog().getByLabelText("assets[2]"));
  click("Apply selection");
  const approve = await preview();
  expect(requests).toEqual([{ action: "setupPreview", plan: { ...names, picks: [
    { itemId: "spring", part: null, sourceSaveId: "s_0" },
    { itemId: "spring", part: "assets[2]", sourceSaveId: "s_2" },
  ] } }]);
  expect(dialog().getAllByText("Spring reference")).toHaveLength(2);
  expect(dialog().queryByText("spring")).toBeNull();
  click("Show IDs");
  expect(dialog().getAllByText("spring")).toHaveLength(2);
  click("Hide IDs");
  expect(dialog().queryByText("spring")).toBeNull();
  for (const text of ["Whole item", "assets[2]", "Personal library", "Spring picks", "Layout", "Ada", "Codex", "2 picks", "15 minutes", "blank canvas", "placement", "canvas access"]) {
    expect(screen.getByRole("dialog").textContent).toContain(text);
  }
  expect(dialog().queryByText("palette")).toBeNull();
  fireEvent.click(approve);
  fireEvent.click(approve);
  const copy = await screen.findByRole("button", { name: "Copy invitation" });
  expect(requests.filter(r => r.action === "setupApprove")).toEqual([{ action: "setupApprove", requestId: id(1) }]);
  expect(writeText).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("setup_workspace");
  expect(document.body.textContent).toContain("bearer_token_env_var");
  await act(async () => { fireEvent.click(copy); fireEvent.click(copy); });
  expect(writeText.mock.calls).toEqual([["fixture-private"]]);
  expect(screen.queryByText("Copy invitation")).toBeNull();
  expect(document.body.innerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage) + location.href).not.toContain("fixture-private");
  click("Close");
  expect(selection.get().saves).toEqual([saves[0], saves[2]]);
  view.unmount();
  complete();
  render(<AgentConnections initialCanvas="main" />);
  expect((await screen.findByRole("link", { name: "Open board" })).getAttribute("href")).toBe("/b/b_1");
  expect(screen.getByRole("link", { name: "Open canvas" }).getAttribute("href")).toBe("/canvas/c_2");
  expect(screen.getByText(/1 added · 1 existing/)).toBeTruthy();
  expect(screen.queryByText("Copy invitation")).toBeNull();
});

it("hides Setup outside personal BYOA and with no picks, and blocks stale library IDs", () => {
  const { requests } = transport();
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "0");
  const off = grid();
  select();
  expect(screen.queryByText("Setup")).toBeNull();
  off.unmount();
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
  const team = grid(false, "team");
  select();
  expect(screen.queryByText("Setup")).toBeNull();
  team.unmount();
  grid();
  fireEvent.keyDown(document, { key: "m" });
  expect(screen.queryByText("Setup")).toBeNull();
  act(() => selection.set({ active: true, ids: ["gone"] }));
  expect(button("Setup")).toHaveProperty("disabled", true);
  expect(requests).toEqual([]);
});

it("invites Claude Code with one saved part and never expands that part to a whole item", async () => {
  vi.stubGlobal("innerWidth", 1440);
  const { requests } = transport();
  grid(true);
  click("Select");
  await screen.findByText("Select all 3");
  fireEvent.keyDown(screen.getByTestId("grid-tile-link"), { key: " " });
  fireEvent.click(dialog().getByLabelText("palette"));
  click("Apply selection");
  fill();
  type("Destination", "claude-code");
  click("Preview");
  await screen.findByText("palette");
  expect(dialog().queryByText("Whole item")).toBeNull();
  expect(requests).toEqual([{ action: "setupPreview", plan: { ...names, client: "claude-code",
    picks: [{ itemId: "spring", part: "palette", sourceSaveId: "s_1" }] } }]);
  click("Approve once");
  await screen.findByText(/Authorization header/);
  expect(dialog().getByText(/Bearer/)).toBeTruthy();
  expect(document.body.innerHTML).not.toContain("fixture-private");
  click("Revoke setup for Ada");
  await screen.findByText("Revoked");
  expect(screen.queryByText("Copy invitation")).toBeNull();
});

it("invalidates the preview after edits and discards a changed selection without retargeting it", async () => {
  const { requests } = transport();
  grid();
  select();
  await preview();
  click("Edit");
  expect(requests.at(-1)).toEqual({ action: "setupCancel", requestId: id(1) });
  type("Board name", " ");
  expect(button("Preview")).toHaveProperty("disabled", true);
  type("Board name", "New board");
  type("Destination", "claude-code");
  click("Preview");
  await screen.findByRole("button", { name: "Approve once" });
  expect(screen.getByText("New board")).toBeTruthy();
  expect(screen.getByText(/Ada · Claude Code/)).toBeTruthy();
  act(() => selection.set({ active: true, ids: ["other"] }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(requests.at(-1)).toEqual({ action: "setupCancel", requestId: id(2) });
  expect(requests.some(r => r.action === "setupApprove")).toBe(false);
});

it("rejects duplicate picks and checks the encoded size in bytes", () => {
  const { requests } = transport();
  const pick = { itemId: "spring", part: null };
  const view = render(<SetupControl picks={[pick, pick]} />);
  fill();
  expect(screen.getByRole("alert").textContent).toMatch(/once/);
  click("Preview");
  const picks = Array.from({ length: 100 }, (_, i) => ({ itemId: "葉".repeat(60) + i, part: null }));
  expect(JSON.stringify(picks).length).toBeLessThan(16_384);
  view.rerender(<SetupControl picks={picks} />);
  fill();
  expect(screen.getByRole("alert").textContent).toMatch(/smaller selection/);
  expect(button("Preview")).toHaveProperty("disabled", true);
  view.rerender(<SetupControl picks={Array.from({ length: 501 }, (_, i) => ({ itemId: String(i), part: null }))} />);
  fill();
  expect(screen.getByRole("alert").textContent).toMatch(/500/);
  expect(requests).toEqual([]);
});

it.each([403, 409, 410, 429])("keeps the draft and selection but requires another preview after refusal %s", async code => {
  const { requests } = transport(body => body.action === "setupApprove" ? fail(code) : undefined);
  grid();
  select();
  fireEvent.click(await preview());
  await screen.findByText("Please check the source");
  expect(screen.queryByText("Approve once")).toBeNull();
  expect(screen.getByLabelText("Board name")).toHaveProperty("value", names.boardTitle);
  click("Preview");
  await screen.findByRole("button", { name: "Approve once" });
  fireEvent.click(dialog().getByText("Cancel"));
  expect(requests.filter(r => r.action === "setupApprove")).toHaveLength(1);
  expect(selection.get().ids).toEqual(["spring"]);
});

it("can retry a refused preview and never approves an expired or mismatched one", async () => {
  let attempt = 0;
  const { requests } = transport(body => {
    if (body.action !== "setupPreview") return;
    if (++attempt === 1) return fail(409);
    return Response.json({ preview: { requestId: id(attempt), plan: attempt === 2 ? { ...body.plan, boardTitle: "Different" } : body.plan,
      expires: Date.now() - 100, destination: "Local", titles: ["Spring"] } });
  });
  grid();
  select();
  fill();
  click("Preview");
  await screen.findByText("Please check the source");
  click("Preview");
  await screen.findByText(/did not match/);
  click("Preview");
  await screen.findByText(/Preview expired/);
  expect(screen.queryByText("Approve once")).toBeNull();
  expect(requests.some(r => r.action === "setupApprove")).toBe(false);
});

it("aborts a cancelled request and releases a late preview without reviving it", async () => {
  const late = pending();
  const { requests } = transport(body => body.action === "setupPreview" ? late.promise : undefined);
  grid();
  select();
  fill();
  click("Preview");
  await waitFor(() => expect(requests).toHaveLength(1));
  const signal = vi.mocked(fetch).mock.calls.at(-1)?.[1]?.signal;
  fireEvent.click(dialog().getByText("Cancel"));
  expect(signal?.aborted).toBe(true);
  await act(async () => late.resolve(Response.json({ preview: { requestId: id(4) } })));
  expect(requests.at(-1)).toEqual({ action: "setupCancel", requestId: id(4) });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("cancels only the pending approval on unmount and ignores its late answer", async () => {
  const late = pending();
  const { requests } = transport(body => body.action === "setupApprove" ? late.promise : undefined);
  const view = grid();
  select();
  fireEvent.click(await preview());
  expect(dialog().getByText("Cancel")).toHaveProperty("disabled", true);
  view.unmount();
  await act(async () => late.resolve(Response.json({ setup: { requestId: id(1) }, token: "fixture" })));
  expect(requests.filter(r => r.action === "setupCancel")).toEqual([{ action: "setupCancel", requestId: id(1) }]);
  expect(screen.queryByText("Copy invitation")).toBeNull();
});

const waiting = (): SetupStatus => ({ ...names, count: 1, requestId: id(1), status: "waiting", expires: Date.now() + 900_000, result: null });

it("recovers a lost approval through the status list and can revoke without ever reissuing the token", async () => {
  const row = waiting();
  const { requests } = transport(body => {
    if (body.action === "setupApprove") throw new TypeError("Dropped");
    if (body.action === "setupCancel") row.status = "revoked";
    if (body.action === "setupList") return Response.json({ setups: [row] });
  });
  grid();
  select();
  fireEvent.click(await preview());
  await screen.findByText(/Could not confirm approval/);
  fireEvent.click(await screen.findByRole("button", { name: "Revoke setup for Ada" }));
  await screen.findByText("Revoked");
  expect(screen.queryByText("Copy invitation")).toBeNull();
  expect(requests.filter(r => r.action === "setupApprove")).toHaveLength(1);
  expect(requests.filter(r => r.action === "setupCancel")).toEqual([{ action: "setupCancel", requestId: id(1) }]);
});

it("handles clipboard refusal and a failed revoke, then ignores an older waiting poll", async () => {
  const late = pending();
  let reads = 0, stops = 0;
  transport(body => {
    if (body.action === "setupList" && ++reads === 2) return late.promise;
    if (body.action === "setupCancel" && ++stops === 1) return fail(429);
  });
  const writeText = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  grid();
  select();
  fireEvent.click(await preview());
  fireEvent.click(await screen.findByText("Copy invitation"));
  await screen.findByText(/Allow clipboard/);
  click("Copy invitation");
  await screen.findByText("Invitation copied.");
  click("Revoke setup for Ada");
  await screen.findByText("Please check the source");
  await waitFor(() => expect(reads).toBe(2));
  click("Revoke setup for Ada");
  await screen.findByText("Revoked");
  await act(async () => late.resolve(Response.json({ setups: [waiting()] })));
  expect(screen.queryByText("Revoke")).toBeNull();
  expect(screen.getByText("Revoked")).toBeTruthy();
});

it("shows completed links while open after a dropped status response", async () => {
  let first = true;
  const { complete } = transport(body => {
    if (body.action === "setupList" && first) {
      first = false;
      throw new Error();
    }
    return undefined;
  });
  grid();
  select();
  fireEvent.click(await preview());
  await screen.findByText(/Could not reach/);
  complete();
  click("Refresh status");
  await screen.findByText("Completed");
  expect(screen.getByText("Open board").getAttribute("href")).toBe("/b/b_1");
  expect(screen.getByText("Open canvas").getAttribute("href")).toBe("/canvas/c_2");
  expect(screen.queryByText("Copy invitation")).toBeNull();
  expect(screen.queryByText("Revoke")).toBeNull();
});

it("ends the copy and revoke controls on local expiry even with a stalled poll", async () => {
  const late = pending();
  transport(body => body.action === "setupList" ? late.promise : undefined);
  grid();
  select();
  const approve = await preview();
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(approve); await vi.advanceTimersByTimeAsync(0); });
  expect(button("Copy invitation")).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(900_001));
  expect(screen.getByText("Expired")).toBeTruthy();
  expect(screen.queryByText("Copy invitation")).toBeNull();
  expect(screen.queryByText("Revoke")).toBeNull();
});

it("reopens waiting and stale rows in Connect with no invitation material and revokes the selected one", async () => {
  const row = waiting();
  const { requests } = transport(body => {
    if (body.action === "setupCancel") row.status = "revoked";
    if (body.action === "setupList") return Response.json({ setups: [row, { ...row, requestId: id(2), status: "stale" }] });
  });
  render(<AgentConnections initialCanvas="main" />);
  await screen.findByText("Stale");
  expect(screen.queryByText("Copy invitation")).toBeNull();
  click("Revoke setup for Ada");
  await screen.findByText("Revoked");
  expect(requests.filter(r => r.action === "setupCancel")).toEqual([{ action: "setupCancel", requestId: id(1) }]);
});
