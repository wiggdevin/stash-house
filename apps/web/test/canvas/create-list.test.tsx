import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasList } from "@/canvas/CanvasList";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("opens the id the server returned after Create canvas", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "new-id" }, { status: 201 })));
  render(<CanvasList initial={[]} authority={{ mode: "open", workspaceId: "test", userId: "test" }} />);
  fireEvent.change(screen.getByRole("textbox", {name: "Canvas title"}), {target: {value: "New"}});
  fireEvent.click(screen.getByRole("button", {name: "Create canvas"}));
  await waitFor(() => expect(push).toHaveBeenCalledWith("/canvas/new-id"));
});
