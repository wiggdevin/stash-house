import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Page from "@/app/(library)/(browse)/connect-assistant/page";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const request = { pairId: "pr_1", clientName: "Studio", userCode: "ABCD" };
const conn = (id: string, days: number, revokedAt: string | null = null) => ({ id, name: id, scopes: [], createdAt: new Date().toISOString(), lastUsedAt: null, expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(), revokedAt });

async function open(pending = [request], tokens: ReturnType<typeof conn>[] = [], saves = true, pair?: string) {
  vi.stubEnv("STASH_WEB_PORT", "5610"); vi.stubEnv("STASH_ASSISTANT_SAVE_URL", saves ? "1" : undefined);
  const post = vi.fn((_u: string, _i: RequestInit) => Response.json({ ok: true }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => (init.method === "POST" ? post(url, init) : Response.json({ pending, tokens })));
  render(await Page({ searchParams: Promise.resolve(pair ? { pair } : {}) }));
  await screen.findByText("Connected assistants");
  return post;
}

const body = (pairId: string, approve: boolean, g: { saves?: boolean; previews?: boolean; boards?: boolean } = {}) =>
  JSON.stringify({ pairId, approve, allowSaves: !!g.saves, allowPreviews: !!g.previews, allowBoards: !!g.boards });

it.each([false, true])("only grants saves when ticked (%s)", async (tick) => {
  const post = await open([request, { ...request, pairId: "pr_2" }]);
  const [first, second] = await screen.findAllByTestId<HTMLInputElement>("allow-saves");
  expect(first!.checked).toBe(false);
  if (tick) fireEvent.click(first!);
  expect(second!.checked).toBe(false);
  const status = screen.getByRole("status");
  fireEvent.click(screen.getAllByText("Approve")[0]!);
  expect(post).toHaveBeenCalledWith("/api/assistant/pair/decide", expect.objectContaining({ body: body(request.pairId, true, { saves: tick }) }));
  expect(await screen.findByText("Approved. Return to your terminal.")).toBe(status);
  expect(document.activeElement).toBe(screen.getByText("Waiting for approval"));
});

it.each([["previews"], ["boards"], ["both"]] as const)("grants %s only when ticked, each unticked by default", async (which) => {
  const post = await open([request]);
  const previews = await screen.findByTestId<HTMLInputElement>("allow-previews"), boards = screen.getByTestId<HTMLInputElement>("allow-boards");
  expect([previews.checked, boards.checked, screen.getByTestId<HTMLInputElement>("allow-saves").checked]).toEqual([false, false, false]);
  const hints = () => [!!screen.queryByText(/Your original files never leave Stash House/), !!screen.queryByText(/delete only boards it created itself/)];
  expect(hints()).toEqual([false, false]);
  if (which !== "boards") fireEvent.click(previews);
  if (which !== "previews") fireEvent.click(boards);
  expect(hints()).toEqual([which !== "boards", which !== "previews"]);
  fireEvent.click(screen.getByText("Approve"));
  expect(post).toHaveBeenCalledWith("/api/assistant/pair/decide", expect.objectContaining({ body: body(request.pairId, true, { previews: which !== "boards", boards: which !== "previews" }) }));
});

it("deny never grants anything, even with every box ticked", async () => {
  const post = await open([request]);
  for (const id of ["allow-previews", "allow-boards", "allow-saves"]) fireEvent.click(await screen.findByTestId(id));
  await act(async () => { fireEvent.click(screen.getByText("Deny")); });
  expect(post).toHaveBeenCalledWith("/api/assistant/pair/decide", expect.objectContaining({ body: body(request.pairId, false) }));
});

it("filters by pair, denies without saves, disables when off, handles revoke confirmation, and highlights expiry", async () => {
  const pairId = "pr_" + "a".repeat(32), p1 = await open([request, { ...request, pairId, clientName: "Desk" }], [], true, pairId);
  expect(screen.queryByText("Studio")).toBeNull(); screen.getByText("Desk");
  fireEvent.click(screen.getByTestId("allow-saves"));
  await act(async () => { fireEvent.click(screen.getByText("Deny")); });
  expect(p1).toHaveBeenCalledWith("/api/assistant/pair/decide", expect.objectContaining({ body: body(pairId, false) }));

  cleanup(); await open([request], [], false);
  expect((await screen.findByTestId<HTMLInputElement>("allow-saves")).disabled).toBe(true);
  expect(screen.getByTestId<HTMLInputElement>("allow-previews").disabled).toBe(false);
  screen.getByText(/Saving by web address is switched off/);

  cleanup();
  const p2 = await open([], [conn("Live", 20), conn("Old", 4, new Date().toISOString()), conn("Soon", 13), conn("Later", 16), conn("Edge", 13.5)]);
  const group = (await screen.findByText("Revoked (1)")).closest("details");
  expect([group?.open, group?.contains(screen.getByText("Old")), (await screen.findByText(/in 13 days/)).className.includes("text-foreground"), screen.getByText(/in 14 days/).className.includes("text-foreground"), screen.getByText(/in 16 days/).className.includes("text-foreground")]).toEqual([false, true, true, false, false]);
  fireEvent.click(screen.getAllByText("Revoke")[0]!); fireEvent.click(screen.getByText("Cancel"));
  fireEvent.click(screen.getAllByText("Revoke")[0]!);
  const yes = () => screen.getByRole("button", { name: /Yes, revoke Live/ });
  fireEvent.keyDown(yes(), { key: "Escape" });
  expect([screen.queryByText("Yes, revoke"), p2.mock.calls.length]).toEqual([null, 0]);
  const status = screen.getByRole("status");
  fireEvent.click(screen.getAllByText("Revoke")[0]!); fireEvent.click(yes());
  await waitFor(() => expect(status.textContent).toBe("Connection revoked."));
  expect(document.activeElement).toBe(screen.getByText("Connected assistants"));
  await waitFor(() => expect(p2).toHaveBeenCalledExactlyOnceWith("/api/assistant/tokens/Live/revoke", expect.anything()));
});

it.each([true, false])("clears approval on list growth (%s) or after ten seconds", async (grows) => {
  vi.useFakeTimers();
  const tokens = [conn("Old", 20)], pending = [request];
  await act(async () => { vi.stubGlobal("fetch", async () => Response.json({ pending, tokens })); render(await Page({ searchParams: Promise.resolve({}) })); });
  const status = screen.getByRole("status");
  await act(async () => { fireEvent.click(screen.getByText("Approve")); });
  pending.pop(); await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(status.textContent).toBe("Approved. Return to your terminal.");
  if (grows) tokens.push(conn("New", 30));
  await act(() => vi.advanceTimersByTimeAsync(grows ? 2000 : 7999));
  if (!grows) { expect(status.textContent).toBe("Approved. Return to your terminal."); await act(() => vi.advanceTimersByTimeAsync(1)); }
  expect(status.textContent).toBe("");
});

it.each([[undefined, undefined], ["relative", undefined], ["/stable/bin.mjs", "/stable/bin.mjs"], ["/stable path/bin.mjs", "'/stable path/bin.mjs'"], ["/a$b/bin.mjs", "'/a$b/bin.mjs'"], ["/a'b/bin.mjs", "'/a'\\''b/bin.mjs'"]])("copies bin (%s), port and cleaned name", async (bin, quoted) => {
  vi.stubEnv("STASH_LIBRARY_BIN", bin);
  const writeText = vi.fn().mockResolvedValue(undefined); vi.stubGlobal("navigator", { clipboard: { writeText } });
  await open();
  const name = screen.getByLabelText("Assistant name") as HTMLInputElement;
  expect(name.value).toBe("My assistant");
  fireEvent.change(name, { target: { value: 'Kit "$()_A-1.2' } });
  const path = quoted ?? document.querySelector("code")!.textContent!.slice(5).split(" setup")[0]!;
  if (!quoted) expect([isAbsolute(path), path.endsWith("/packages/agent/bin/stash-library-mcp.mjs"), existsSync(path)]).toEqual([true, true, true]);
  const expected = `${quoted ? "STASH_LIBRARY_BIN=" + quoted + " " : ""}node ${path} setup --api http://127.0.0.1:5610/api --name "Kit _A-1.2"`;
  expect(document.querySelector("code")?.textContent).toBe(expected);
  fireEvent.click(screen.getByText("Copy"));
  expect(writeText).toHaveBeenCalledWith(expected);
  await screen.findByText("Copied");
});

it("adds a visible check only to enabled pairing choices", async () => {
  await open();
  const box = await screen.findByTestId("allow-previews");
  expect(box.closest("label")!.querySelector("svg")).toBeNull();
  fireEvent.click(box);
  expect(box.closest("label")!.querySelector("svg")).toBeTruthy();
  expect(screen.getByTestId("allow-boards").closest("label")!.querySelector("svg")).toBeNull();
});
