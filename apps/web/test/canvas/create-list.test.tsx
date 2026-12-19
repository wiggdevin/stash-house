import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasList } from "@/canvas/CanvasList";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

const authority = { mode: "open", workspaceId: "test", userId: "test" } as const;
const recent = { id: "night", title: "Night Drive", createdAt: "2026-12-18T01:00:00Z", makes: 2 };
const older = { id: "field", title: "Field Notes", createdAt: "2026-11-15T12:00:00Z", makes: 0 };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("opens the id the server returned after Create canvas", async () => {
  const request = vi.fn(async () => Response.json({ id: "new-id" }, { status: 201 }));
  vi.stubGlobal("fetch", request);
  render(<CanvasList initial={[]} authority={authority} />);
  fireEvent.change(screen.getByRole("textbox", { name: "Canvas title" }), { target: { value: " New " } });
  fireEvent.click(screen.getByRole("button", { name: "Create canvas" }));
  expect(request).toHaveBeenCalledWith("/api/canvases", expect.objectContaining({ method: "POST", body: '{"title":"New"}' }));
  await waitFor(() => expect(push).toHaveBeenCalledWith("/canvas/new-id"));
});

it("shows creation dates and positive make counts in server order", () => {
  render(<CanvasList initial={[recent, { ...older, makes: 1 }, { ...older, id: "empty", title: "Empty" }]} authority={authority} />);
  const rows = screen.getAllByRole("listitem");
  expect(rows[0]?.textContent).toContain("Created Dec 18, 2026");
  expect(rows[0]?.textContent).toContain("2 makes");
  expect(rows[1]?.textContent).toContain("1 make");
  expect(rows[2]?.textContent).not.toContain("make");
});

it.each(["Cancel", "Escape"])("names the canvas, focuses Cancel and returns focus on %s without a request", async (action) => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  render(<CanvasList initial={[recent]} authority={authority} />);
  const trigger = screen.getByRole("button", { name: "Delete Night Drive" });
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog", { name: /Night Drive/ });
  const cancel = within(dialog).getByRole("button", { name: "Cancel" });
  expect(document.activeElement).toBe(cancel);
  if (action === "Escape") fireEvent.keyDown(cancel, { key: "Escape" });
  else fireEvent.click(cancel);
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it("sends only one confirmed workspace delete, removes that canvas and focuses the next link", async () => {
  let finish!: (response: Response) => void;
  const request = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; }));
  vi.stubGlobal("fetch", request);
  render(<CanvasList initial={[recent, older]} authority={{ ...authority, mode: "google" }} />);
  fireEvent.click(screen.getByRole("button", { name: "Delete Night Drive" }));
  expect(request).not.toHaveBeenCalled();
  const confirm = screen.getByRole("button", { name: "Delete canvas" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("true");
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith("/api/w/test/canvases/night", { method: "DELETE" });
  finish(Response.json({ deleted: recent.id }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("link", { name: older.title })));
  expect(screen.queryByRole("link", { name: recent.title })).toBeNull();
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
});

it("focuses the create field and shows the empty state after deleting the only canvas", async () => {
  const request = vi.fn(async () => Response.json({ deleted: older.id }));
  vi.stubGlobal("fetch", request);
  render(<CanvasList initial={[older]} authority={authority} />);
  fireEvent.click(screen.getByRole("button", { name: "Delete Field Notes" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete canvas" }));
  expect(request).toHaveBeenCalledWith("/api/canvases/field", { method: "DELETE" });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Canvas title" })));
  expect(screen.getByText("No canvases yet")).toBeTruthy();
});

it.each([
  [403, "Only the workspace owner"],
  [404, "Canvas not found"],
  [500, "Could not delete canvas"],
] as const)("keeps the canvas and reports a %i delete failure", async (status, message) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status })));
  render(<CanvasList initial={[recent]} authority={authority} />);
  fireEvent.click(screen.getByRole("button", { name: "Delete Night Drive" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete canvas" }));
  expect((await screen.findByRole("alert")).textContent).toContain(message);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("link", { name: recent.title })).toBeTruthy();
});

it("allows a retry after a network error and focuses the title field when there is no next canvas", async () => {
  const request = vi.fn()
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce(Response.json({ deleted: older.id }));
  vi.stubGlobal("fetch", request);
  render(<CanvasList initial={[recent, older]} authority={authority} />);
  fireEvent.click(screen.getByRole("button", { name: "Delete Field Notes" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete canvas" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Could not delete canvas");
  fireEvent.click(screen.getByRole("button", { name: "Delete canvas" }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Canvas title" })));
  expect(screen.getByRole("link", { name: recent.title })).toBeTruthy();
  expect(screen.queryByRole("link", { name: older.title })).toBeNull();
});
