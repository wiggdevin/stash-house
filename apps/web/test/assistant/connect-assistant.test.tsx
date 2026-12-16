import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Page from "@/app/connect-assistant/page";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const request = { pairId: "pr_1", clientName: "Studio", userCode: "ABCD" };
const day = 86_400_000;
function connection(id: string, days: number, revokedAt: string | null = null) {
  return { id, name: id, scopes: [], createdAt: new Date().toISOString(), lastUsedAt: null,
    expiresAt: new Date(Date.now() + days * day).toISOString(), revokedAt };
}

async function open(pending = [request], tokens: ReturnType<typeof connection>[] = [], saves = true, pair?: string) {
  vi.stubEnv("STASH_WEB_PORT", "5610");
  vi.stubEnv("STASH_ASSISTANT_SAVE_URL", saves ? "1" : undefined);
  const post = vi.fn((_url: string, _init: RequestInit) => Response.json({ ok: true }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) =>
    init.method === "POST" ? post(url, init) : Response.json({ pending, tokens }));
  render(await Page({ searchParams: Promise.resolve(pair ? { pair } : {}) }));
  await screen.findByText("Connected assistants");
  return post;
}

it.each([false, true])("only grants saves when ticked for this request (%s)", async (tick) => {
  const post = await open([request, { ...request, pairId: "pr_2" }]);
  const [first, second] = await screen.findAllByRole<HTMLInputElement>("checkbox");
  expect(first!.checked).toBe(false);
  if (tick) fireEvent.click(first!);
  expect(second!.checked).toBe(false);
  const status = screen.getByRole("status");
  fireEvent.click(screen.getAllByText("Approve")[0]!);
  expect(post).toHaveBeenCalledWith("/api/assistant/pair/decide", expect.objectContaining({
    body: JSON.stringify({ pairId: request.pairId, approve: true, allowSaves: tick }),
  }));
  expect(await screen.findByText("Approved. Return to your terminal.")).toBe(status);
  expect(document.activeElement).toBe(screen.getByText("Waiting for approval"));
});

it("filters by pair and never grants saves on denial", async () => {
  const pairId = "pr_" + "a".repeat(32);
  const post = await open([request, { ...request, pairId, clientName: "Desk" }], [], true, pairId);
  expect(screen.queryByText("Studio")).toBeNull();
  screen.getByText("Desk");
  fireEvent.click(screen.getByRole("checkbox"));
  await act(async () => { fireEvent.click(screen.getByText("Deny")); });
  expect(post).toHaveBeenCalledWith("/api/assistant/pair/decide", expect.objectContaining({
    body: JSON.stringify({ pairId, approve: false, allowSaves: false }),
  }));
});

it.each([true, false])("clears approval on list growth (%s) or after ten seconds", async (grows) => {
  vi.useFakeTimers();
  const tokens = [connection("Old", 20)];
  const pending = [request];
  await act(async () => {
    vi.stubGlobal("fetch", async () => Response.json({ pending, tokens }));
    render(await Page({ searchParams: Promise.resolve({}) }));
  });
  const status = screen.getByRole("status");
  await act(async () => { fireEvent.click(screen.getByText("Approve")); });
  pending.pop();
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(status.textContent).toBe("Approved. Return to your terminal.");
  if (grows) tokens.push(connection("New", 30));
  await act(() => vi.advanceTimersByTimeAsync(grows ? 2000 : 7999));
  if (!grows) {
    expect(status.textContent).toBe("Approved. Return to your terminal.");
    await act(() => vi.advanceTimersByTimeAsync(1));
  }
  expect(status.textContent).toBe("");
});

it("disables saving when the server has it off", async () => {
  await open([request], [], false);
  expect((await screen.findByRole<HTMLInputElement>("checkbox")).disabled).toBe(true);
  screen.getByText(/Saving by web address is switched off/);
});

it("keeps revoked rows closed and only posts after confirmation", async () => {
  const post = await open([], [connection("Live", 20), connection("Old", 4, new Date().toISOString())]);
  const group = (await screen.findByText("Revoked (1)")).closest("details");
  expect(group?.open).toBe(false);
  expect(group?.contains(screen.getByText("Old"))).toBe(true);
  fireEvent.click(screen.getByText("Revoke"));
  fireEvent.click(screen.getByText("Cancel"));
  fireEvent.click(screen.getByText("Revoke"));
  expect(post).not.toHaveBeenCalled();
  const yes = () => screen.getByRole("button", { name: /Yes, revoke Live/ });
  fireEvent.keyDown(yes(), { key: "Escape" });
  expect(screen.queryByText("Yes, revoke")).toBeNull();
  expect(document.activeElement).toBe(screen.getByText("Revoke"));
  expect(post).not.toHaveBeenCalled();
  const status = screen.getByRole("status");
  fireEvent.click(screen.getByText("Revoke"));
  fireEvent.click(yes());
  await waitFor(() => expect(status.textContent).toBe("Connection revoked."));
  expect(document.activeElement).toBe(screen.getByText("Connected assistants"));
  await waitFor(() => expect(post).toHaveBeenCalledExactlyOnceWith("/api/assistant/tokens/Live/revoke", expect.anything()));
});

it("marks expiry under two weeks", async () => {
  await open([], [connection("Soon", 13), connection("Later", 16), connection("Edge", 13.5)]);
  expect((await screen.findByText(/in 13 days/)).className).toContain("text-amber-200");
  expect(screen.getByText(/in 14 days/).className).not.toContain("text-amber-200");
  expect(screen.getByText(/in 16 days/).className).not.toContain("text-amber-200");
});

it.each([
  [undefined, undefined],
  ["relative", undefined],
  ["/stable/bin.mjs", "/stable/bin.mjs"],
  ["/stable path/bin.mjs", "'/stable path/bin.mjs'"],
  ["/a$b/bin.mjs", "'/a$b/bin.mjs'"],
  ["/a'b/bin.mjs", "'/a'\\''b/bin.mjs'"],
])("copies the checkout or absolute bin (%s), port and cleaned name", async (bin, quoted) => {
  vi.stubEnv("STASH_LIBRARY_BIN", bin);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await open();
  const name = screen.getByLabelText("Assistant name");
  expect((name as HTMLInputElement).value).toBe("My assistant");
  fireEvent.change(name, { target: { value: 'Kit "$()_A-1.2' } });
  const path = quoted ?? document.querySelector("code")!.textContent!.slice(5).split(" setup")[0]!;
  if (!quoted) {
    expect(isAbsolute(path)).toBe(true);
    expect(path.endsWith("/packages/agent/bin/stash-library-mcp.mjs")).toBe(true);
    expect(existsSync(path)).toBe(true);
  }
  const prefix = quoted ? "STASH_LIBRARY_BIN=" + quoted + " " : "";
  const expected = `${prefix}node ${path} setup --api http://127.0.0.1:5610/api --name "Kit _A-1.2"`;
  expect(document.querySelector("code")?.textContent).toBe(expected);
  fireEvent.click(screen.getByText("Copy"));
  expect(writeText).toHaveBeenCalledWith(expected);
  await screen.findByText("Copied");
});
