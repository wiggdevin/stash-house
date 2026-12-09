import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { announcement } from "@/agent-ui/ChatPanel";
import { Dock } from "@/agent-ui/Dock";
import { EstimateConfirm } from "@/agent-ui/EstimateConfirm";
import { ItemAgentActions } from "@/agent-ui/ItemAgentActions";
import { __resetAgentStores } from "@/agent-ui/store";
import { useHotkey } from "@/library/hotkeys";
import { estimateOf, json, mockFetch } from "./helpers";

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("audit 2026-12-08: agent UI", () => {
  it("cost confirm starts on Cancel, is modal, and ignores Escape pressed outside it", () => {
    const onCancel = vi.fn();
    render(
      <>
        <button data-testid="outside">outside</button>
        <EstimateConfirm estimate={estimateOf()} title="Generate" onRun={() => {}} onCancel={onCancel} />
      </>,
    );
    const box = screen.getByTestId("estimate-confirm");
    expect(box.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(screen.getByTestId("estimate-cancel"));
    screen.getByTestId("outside").focus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();
    screen.getByTestId("estimate-run").focus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("page hotkeys do not fire for keys pressed inside the dock", () => {
    const hit = vi.fn();
    function Page({ open }: { open: boolean }) {
      useHotkey("i", hit);
      return open ? (
        <Dock label="Agent chat" onClose={() => {}}>
          <button data-testid="in-dock">x</button>
        </Dock>
      ) : null;
    }
    render(<Page open />);
    fireEvent.keyDown(screen.getByTestId("in-dock"), { key: "i" });
    expect(hit).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "i" });
    expect(hit).toHaveBeenCalledTimes(1);
  });

  it("a trapped dock is a modal dialog that keeps the child's focus and returns focus to its opener", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button data-testid="opener" onClick={() => setOpen(true)}>open</button>
          {open ? (
            <Dock label="Agent chat" onClose={() => setOpen(false)} trap>
              <textarea data-testid="composer" autoFocus />
              <button data-testid="close" onClick={() => setOpen(false)}>close</button>
            </Dock>
          ) : null}
        </>
      );
    }
    render(<Harness />);
    const opener = screen.getByTestId("opener");
    opener.focus();
    fireEvent.click(opener);
    const dock = await screen.findByTestId("agent-dock");
    expect(dock.getAttribute("role")).toBe("dialog");
    expect(dock.getAttribute("aria-modal")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("composer")));
    fireEvent.click(screen.getByTestId("close"));
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("the live region speaks only a finished answer", () => {
    const base = { id: "a", role: "assistant" as const, model: null, provider: null, inspiration: null, error: null };
    expect(announcement({ ...base, status: "running", parts: [{ kind: "text", text: "I plac", open: true }] } as never)).toBe("");
    expect(announcement({ ...base, status: "done", parts: [{ kind: "text", text: "I placed it.", open: false }] } as never)).toBe("I placed it.");
    expect(announcement({ ...base, status: "stopped", error: "Stopped.", parts: [] } as never)).toBe("Stopped.");
  });

  it("an outside click during the Remix cost confirm closes it and resets the flow", async () => {
    mockFetch({ "POST /api/generate/estimate": () => json({ estimate: estimateOf() }) });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <button data-testid="elsewhere">elsewhere</button>
        <ItemAgentActions item={FIXTURES.image} />
      </QueryClientProvider>,
    );
    const remix = screen.getByTestId("remix-button");
    fireEvent.click(remix);
    expect(screen.getByTestId("remix-prompt").hasAttribute("data-hotkey-boundary")).toBe(true);
    fireEvent.change(screen.getByTestId("remix-prompt-input"), { target: { value: "at dusk" } });
    fireEvent.click(screen.getByTestId("remix-continue"));
    await screen.findByTestId("estimate-confirm");
    expect(remix.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("estimate-confirm").hasAttribute("data-hotkey-boundary")).toBe(true);
    fireEvent.pointerDown(screen.getByTestId("elsewhere"));
    await waitFor(() => expect(screen.queryByTestId("estimate-confirm")).toBeNull());
    expect(remix.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("remix-prompt")).toBeNull();
  });
});
