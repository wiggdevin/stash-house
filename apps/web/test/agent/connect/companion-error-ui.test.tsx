// An old companion bundles its own tool allowlist and stops when Stash House adds tools (review WARN, fix round 1).
// Its own message cannot change, so the browser says what to do when a companion run ends in an error.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentConnections } from "../../../src/agent-ui/AgentConnections";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const connection = (status: string, text: string) => ({ id: "c".repeat(32), name: "Laptop", kind: "companion", scope: { type: "canvas", canvasId: "main" },
  expires: Date.now() + 3600_000, lastSeen: null, history: [], job: { id: "j".repeat(32), message: "Add a checklist", status, text } });

for (const [status, shown] of [["error", true], ["done", false]] as const)
  it(`a companion job that ended ${status} ${shown ? "points" : "does not point"} to downloading the companion again`, async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ connections: [connection(status, "Agent did not load the approved Stash House tools.")] })));
    render(<AgentConnections initialCanvas="main" />);
    fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
    await screen.findByText("Agent did not load the approved Stash House tools.");
    const link = screen.queryByRole("link", { name: "download the companion again" });
    if (shown) expect(link?.getAttribute("href")).toContain("/api/agent/connect/download");
    else expect(link).toBeNull();
  });
