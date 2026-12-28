import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Save } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { expect, it, vi } from "vitest";
import { AgentConnections } from "@/agent-ui/AgentConnections";
import { SetupAction as SetupControl } from "@/agent-ui/setup/SetupAction";
import { summaryFromItem } from "@/canvas/summary";
import { setupAction, type SetupAction, type SetupPreview, type SetupStatus } from "@/contracts/workspace-setup";
import { WorkspacePathContext } from "@/lib/auth/scoped-link";
import { LibraryGrid } from "@/library/LibraryGrid";
import { selection } from "@/library/stores";
import { button, click, id, mockClipboard, pendingResponse, renderWithQuery, setupUiHooks, type } from "./_ui-harness";

setupUiHooks();
const dialog = () => within(screen.getByRole("dialog"));
const board = { id: "b_first", title: "First" };
const saves: Save[] = [null, "palette", "assets[2]"].map((part, i) => ({ id: "s_" + i, itemId: "spring", boardId: board.id, part, order: "a" + i, note: null, savedAt: "2026-12-10" }));
const names = { agentName: "Ada", boardTitle: "Spring picks", canvasTitle: "Layout", client: "codex" } as const;
const fail = (status: number) => Response.json({ error: "Please check the source" }, { status });
const waiting = (): SetupStatus => ({ ...names, count: 1, requestId: id(1), status: "waiting", expires: Date.now() + 900_000, result: null });

function transport(intercept?: (body: SetupAction) => Response | Promise<Response> | undefined) {
  const requests: SetupAction[] = [];
  let pv: SetupPreview, setup: SetupStatus | undefined, count = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/favorites") return Response.json({ itemIds: [] });
    if (url === "/api/saves?boardId=b_first") return Response.json({ saves });
    if (url !== "/api/agent/connect") throw Error("Unexpected endpoint");
    if (!init?.body) return Response.json({ connections: [] });
    const raw = JSON.parse(String(init.body));
    if (raw.action === "reviewList") return Response.json({ reviews: [] });
    const body = setupAction.parse(raw); requests.push(body);
    const hit = intercept?.(body); if (hit) return hit;
    switch (body.action) {
      case "setupPreview": pv = { plan: body.plan, destination: "Personal library", requestId: id(++count), titles: body.plan.picks.map(() => "Spring reference"), expires: Date.now() + 300_000 }; return Response.json({ preview: pv });
      case "setupCancel": if (setup?.requestId === body.requestId) setup.status = "revoked"; return Response.json({ cancelled: true });
      case "setupApprove": setup = { ...names, client: pv.plan.client, requestId: pv.requestId, status: "waiting", expires: Date.now() + 900_000, count: pv.plan.picks.length, result: null }; return Response.json({ setup, token: "fixture-private" });
      case "setupList": return Response.json({ setups: setup ? [setup] : [] });
    }
  }));
  return {
    requests,
    complete() {
      if (!setup) throw Error("No approval");
      setup.status = "completed";
      setup.result = { requestId: setup.requestId, board: { id: "b_1", href: "/b/b_1" }, canvas: { id: "c_2", href: "/canvas/c_2" }, added: setup.count - 1, existing: 1 };
    },
  };
}
const grid = (source = false, workspace: string | null = null) => renderWithQuery(
  <AppRouterContext.Provider value={{} as AppRouterInstance}>
    <WorkspacePathContext.Provider value={workspace}>
      <LibraryGrid query={source ? { board: board.id } : {}} writableBoard={source ? board : undefined} initial={{ items: [{ ...summaryFromItem(FIXTURES.image), id: "spring" }], pageInfo: { total: 1, nextCursor: null } }} />
    </WorkspacePathContext.Provider>
  </AppRouterContext.Provider>,
  Infinity,
);
const select = () => { fireEvent.keyDown(document, { key: "m" }); fireEvent.click(screen.getByTestId("grid-tile-link")); };
function openMenu() {
  const bar = screen.queryByTestId("selection-bar");
  const more = bar && within(bar).queryByRole("button", { name: "More" });
  if (more) fireEvent.click(more);
}
function fill() { openMenu(); button("Setup").focus(); click("Setup"); type("Board name", names.boardTitle); type("Canvas name", names.canvasTitle); type("Agent name", names.agentName); type("Destination", names.client); }
async function preview() { fill(); click("Preview"); return screen.findByRole("button", { name: "Approve once" }); }

it("gates Setup, validates picks/size, previews whole items with focus trap, and invalidates on edits/selection change", async () => {
  const { requests } = transport();
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "0"); let v = grid(); select(); openMenu(); expect(screen.queryByText("Setup")).toBeNull(); v.unmount();
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1"); v = grid(false, "team"); select(); openMenu(); expect(screen.queryByText("Setup")).toBeNull(); v.unmount();
  v = grid(); fireEvent.keyDown(document, { key: "m" }); expect(screen.queryByText("Setup")).toBeNull();
  act(() => selection.set({ active: true, ids: ["gone"] })); openMenu(); expect(button("Setup")).toHaveProperty("disabled", true); expect(requests).toEqual([]); v.unmount();

  const pick = { itemId: "spring", part: null }, ctrl = render(<SetupControl picks={[pick, pick]} />);
  fill(); expect(screen.getByRole("alert").textContent).toMatch(/once/); click("Preview");
  const big = Array.from({ length: 100 }, (_, i) => ({ itemId: "葉".repeat(60) + i, part: null }));
  expect(JSON.stringify(big).length).toBeLessThan(16_384);
  ctrl.rerender(<SetupControl picks={big} />); fill(); expect(screen.getByRole("alert").textContent).toMatch(/smaller selection/); expect(button("Preview")).toHaveProperty("disabled", true);
  ctrl.rerender(<SetupControl picks={Array.from({ length: 501 }, (_, i) => ({ itemId: String(i), part: null }))} />); fill(); expect(screen.getByRole("alert").textContent).toMatch(/500/);
  expect(requests).toEqual([]); ctrl.unmount();

  grid(); select(); await preview();
  expect(requests).toEqual([{ action: "setupPreview", plan: { ...names, picks: [{ itemId: "spring", part: null }] } }]); expect(dialog().getByText("Whole item")).toBeTruthy();
  const cancel = dialog().getByRole("button", { name: "Cancel" }); cancel.focus(); fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(button("Approve once")); fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(document.activeElement).toBe(button("More")); expect(requests.at(-1)).toEqual({ action: "setupCancel", requestId: id(1) }); expect(selection.get().ids).toEqual(["spring"]);

  await preview(); click("Edit"); expect(requests.at(-1)).toEqual({ action: "setupCancel", requestId: id(2) });
  type("Board name", " "); expect(button("Preview")).toHaveProperty("disabled", true);
  type("Board name", "New board"); type("Destination", "claude-code"); click("Preview"); await screen.findByRole("button", { name: "Approve once" });
  expect(screen.getByText("New board")).toBeTruthy(); expect(screen.getByText(/Ada · Claude Code/)).toBeTruthy();
  act(() => selection.set({ active: true, ids: ["other"] })); expect(screen.queryByRole("dialog")).toBeNull();
  expect(requests.at(-1)).toEqual({ action: "setupCancel", requestId: id(3) }); expect(requests.some((r) => r.action === "setupApprove")).toBe(false);
});

it("preserves exact whole/part saves for Codex and Claude Code, copies once without leaking, and shows completed/stale rows in Connect", async () => {
  vi.stubGlobal("innerWidth", 390);
  const { requests, complete } = transport(), writeText = mockClipboard(), v1 = grid(true);
  click("Select"); await screen.findByRole("button", { name: "Select all 3" }); fireEvent.keyDown(screen.getByTestId("grid-tile-link"), { key: " " });
  fireEvent.click(dialog().getByLabelText("Whole item")); fireEvent.click(dialog().getByLabelText("assets[2]")); click("Apply selection");
  const approve = await preview();
  expect(requests).toEqual([{ action: "setupPreview", plan: { ...names, picks: [{ itemId: "spring", part: null, sourceSaveId: "s_0" }, { itemId: "spring", part: "assets[2]", sourceSaveId: "s_2" }] } }]);
  expect(dialog().getAllByText("Spring reference")).toHaveLength(2); expect(dialog().queryByText("spring")).toBeNull();
  click("Show IDs"); expect(dialog().getAllByText("spring")).toHaveLength(2); click("Hide IDs"); expect(dialog().queryByText("spring")).toBeNull();
  for (const t of ["Whole item", "assets[2]", "Personal library", "Spring picks", "Layout", "Ada", "Codex", "2 picks", "15 minutes", "blank canvas", "placement", "canvas access"])
    expect(screen.getByRole("dialog").textContent).toContain(t);
  expect(dialog().queryByText("palette")).toBeNull();
  fireEvent.click(approve); fireEvent.click(approve);
  const copy = await screen.findByRole("button", { name: "Copy invitation" });
  expect(requests.filter((r) => r.action === "setupApprove")).toEqual([{ action: "setupApprove", requestId: id(1) }]); expect(writeText).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("setup_workspace"); expect(document.body.textContent).toContain("bearer_token_env_var");
  await act(async () => { fireEvent.click(copy); fireEvent.click(copy); });
  expect(writeText.mock.calls).toEqual([["fixture-private"]]); expect(screen.queryByText("Copy invitation")).toBeNull();
  expect(document.body.innerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage) + location.href).not.toContain("fixture-private");
  click("Close"); expect(selection.get().saves).toEqual([saves[0], saves[2]]); v1.unmount(); complete();
  const conn = render(<AgentConnections initialCanvas="main" />);
  expect((await screen.findByRole("link", { name: "Open board" })).getAttribute("href")).toBe("/b/b_1");
  expect(screen.getByRole("link", { name: "Open canvas" }).getAttribute("href")).toBe("/canvas/c_2");
  expect(screen.getByText(/1 added · 1 existing/)).toBeTruthy(); expect(screen.queryByText("Copy invitation")).toBeNull(); conn.unmount();

  vi.stubGlobal("innerWidth", 1440); const t2 = transport();
  grid(true); click("Select"); await screen.findByRole("button", { name: "Select all 3" }); fireEvent.keyDown(screen.getByTestId("grid-tile-link"), { key: " " });
  fireEvent.click(dialog().getByLabelText("palette")); click("Apply selection");
  fill(); type("Destination", "claude-code"); click("Preview"); await screen.findByText("palette"); expect(dialog().queryByText("Whole item")).toBeNull();
  expect(t2.requests).toEqual([{ action: "setupPreview", plan: { ...names, client: "claude-code", picks: [{ itemId: "spring", part: "palette", sourceSaveId: "s_1" }] } }]);
  click("Approve once"); await screen.findByText(/Authorization header/); expect(dialog().getByText(/Bearer/)).toBeTruthy(); expect(document.body.innerHTML).not.toContain("fixture-private");
  click("Revoke setup for Ada"); await screen.findByText("Revoked"); expect(screen.queryByText("Copy invitation")).toBeNull();

  cleanup(); const row = waiting();
  const t3 = transport((b) => b.action === "setupCancel" ? (row.status = "revoked", Response.json({ cancelled: true })) : b.action === "setupList" ? Response.json({ setups: [row, { ...row, requestId: id(2), status: "stale" }] }) : undefined);
  render(<AgentConnections initialCanvas="main" />); await screen.findByText("Stale"); expect(screen.queryByText("Copy invitation")).toBeNull();
  click("Revoke setup for Ada"); await screen.findByText("Revoked");
  expect(t3.requests.filter((r) => r.action === "setupCancel")).toEqual([{ action: "setupCancel", requestId: id(1) }]);
});

it.each([403, 409, 410, 429])("keeps draft/selection and requires another preview after refusal %s", async (code) => {
  const { requests } = transport((b) => b.action === "setupApprove" ? fail(code) : undefined);
  grid(); select(); fireEvent.click(await preview()); await screen.findByText("Please check the source");
  expect(screen.queryByText("Approve once")).toBeNull(); expect(screen.getByLabelText("Board name")).toHaveProperty("value", names.boardTitle);
  click("Preview"); await screen.findByRole("button", { name: "Approve once" }); fireEvent.click(dialog().getByText("Cancel"));
  expect(requests.filter((r) => r.action === "setupApprove")).toHaveLength(1); expect(selection.get().ids).toEqual(["spring"]);
});

it("handles preview retries/mismatch/expiry, aborts, unmounts, lost approvals, clipboard/revoke retries, dropped polls and local expiry", async () => {
  let attempt = 0;
  let { requests } = transport((b) => b.action !== "setupPreview" ? undefined : ++attempt === 1 ? fail(409) : Response.json({
    preview: { requestId: id(attempt), plan: attempt === 2 ? { ...b.plan, boardTitle: "Different" } : b.plan, expires: Date.now() - 100, destination: "Local", titles: ["Spring"] },
  }));
  grid(); select(); fill();
  click("Preview"); await screen.findByText("Please check the source");
  click("Preview"); await screen.findByText(/did not match/);
  click("Preview"); await screen.findByText(/Preview expired/);
  expect(screen.queryByText("Approve once")).toBeNull(); expect(requests.some((r) => r.action === "setupApprove")).toBe(false);

  cleanup(); const pPrev = pendingResponse(); ({ requests } = transport((b) => b.action === "setupPreview" ? pPrev.promise : undefined));
  grid(); select(); fill(); click("Preview"); await waitFor(() => expect(requests).toHaveLength(1));
  const signal = vi.mocked(fetch).mock.calls.at(-1)?.[1]?.signal;
  fireEvent.click(dialog().getByText("Cancel")); expect(signal?.aborted).toBe(true);
  await act(async () => pPrev.resolve(Response.json({ preview: { requestId: id(4) } })));
  expect(requests.at(-1)).toEqual({ action: "setupCancel", requestId: id(4) }); expect(screen.queryByRole("dialog")).toBeNull();

  cleanup(); const pApp = pendingResponse(); ({ requests } = transport((b) => b.action === "setupApprove" ? pApp.promise : undefined));
  const v = grid(); select(); fireEvent.click(await preview()); expect(dialog().getByText("Cancel")).toHaveProperty("disabled", true); v.unmount();
  await act(async () => pApp.resolve(Response.json({ setup: { requestId: id(1) }, token: "fixture" })));
  expect(requests.filter((r) => r.action === "setupCancel")).toEqual([{ action: "setupCancel", requestId: id(1) }]); expect(screen.queryByText("Copy invitation")).toBeNull();

  cleanup(); const row = waiting();
  ({ requests } = transport((b) => b.action === "setupApprove" ? (() => { throw new TypeError("Dropped"); })() : b.action === "setupCancel" ? (row.status = "revoked", Response.json({ cancelled: true })) : b.action === "setupList" ? Response.json({ setups: [row] }) : undefined));
  grid(); select(); fireEvent.click(await preview()); await screen.findByText(/Could not confirm approval/);
  fireEvent.click(await screen.findByRole("button", { name: "Revoke setup for Ada" })); await screen.findByText("Revoked");
  expect(screen.queryByText("Copy invitation")).toBeNull(); expect(requests.filter((r) => r.action === "setupApprove")).toHaveLength(1);
  expect(requests.filter((r) => r.action === "setupCancel")).toEqual([{ action: "setupCancel", requestId: id(1) }]);

  cleanup(); const pPoll = pendingResponse(); let reads = 0, stops = 0;
  transport((b) => b.action === "setupList" && ++reads === 2 ? pPoll.promise : b.action === "setupCancel" && ++stops === 1 ? fail(429) : undefined);
  mockClipboard(vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce(undefined));
  grid(); select(); fireEvent.click(await preview());
  fireEvent.click(await screen.findByText("Copy invitation")); await screen.findByText(/Allow clipboard/);
  click("Copy invitation"); await screen.findByText("Invitation copied.");
  click("Revoke setup for Ada"); await screen.findByText("Please check the source"); await waitFor(() => expect(reads).toBe(2));
  click("Revoke setup for Ada"); await screen.findByText("Revoked");
  await act(async () => pPoll.resolve(Response.json({ setups: [waiting()] })));
  expect(screen.queryByText("Revoke")).toBeNull(); expect(screen.getByText("Revoked")).toBeTruthy();

  cleanup(); let first = true;
  const tDrop = transport((b) => { if (b.action === "setupList" && first) { first = false; throw new Error(); } return undefined; });
  grid(); select(); fireEvent.click(await preview()); await screen.findByText(/Could not reach/);
  tDrop.complete(); click("Refresh status"); await screen.findByText("Completed");
  expect(screen.getByText("Open board").getAttribute("href")).toBe("/b/b_1"); expect(screen.getByText("Open canvas").getAttribute("href")).toBe("/canvas/c_2");
  expect(screen.queryByText("Copy invitation")).toBeNull(); expect(screen.queryByText("Revoke")).toBeNull();

  cleanup(); const pExp = pendingResponse(); transport((b) => b.action === "setupList" ? pExp.promise : undefined);
  grid(); select(); const app = await preview(); vi.useFakeTimers();
  await act(async () => { fireEvent.click(app); await vi.advanceTimersByTimeAsync(0); }); expect(button("Copy invitation")).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(900_001)); expect(screen.getByText("Expired")).toBeTruthy();
  expect(screen.queryByText("Copy invitation")).toBeNull(); expect(screen.queryByText("Revoke")).toBeNull();
});
