// The live selection opt-in on /connect-agents: off by default, and offered only for a canvas MCP pairing.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentConnections } from "@/agent-ui/AgentConnections";

const LABEL = "Let this agent see what I select";
let posts: Record<string, unknown>[] = [];
beforeEach(() => {
  posts = [];
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
  vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
    if (init?.method === "POST") { posts.push(JSON.parse(String(init.body))); return Response.json({}); }
    return Response.json({ connections: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const create = async () => {
  fireEvent.click(screen.getByRole("button", { name: /Create connection/ }));
  await waitFor(() => expect(posts.length).toBeGreaterThan(0));
  return posts.at(-1)!;
};
const ready = () => waitFor(() => expect((screen.getByRole("button", { name: /Create connection/ }) as HTMLButtonElement).disabled).toBe(false));

it("creates a canvas MCP pairing without live unless the box is ticked", async () => {
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  expect((screen.getByLabelText(LABEL) as HTMLInputElement).checked).toBe(false);
  expect(screen.getByText(/can read which objects you select/)).toBeTruthy();
  expect(await create()).not.toHaveProperty("live");
  fireEvent.click(screen.getByLabelText(LABEL));
  expect(await create()).toMatchObject({ action: "create", kind: "mcp", scope: { type: "canvas", canvasId: "canvas-1" }, live: true });
});

it("does not offer or send live for a library or companion pairing", async () => {
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  fireEvent.click(screen.getByLabelText(LABEL));
  fireEvent.click(screen.getByLabelText("Library only (read-only)"));
  expect(screen.queryByLabelText(LABEL)).toBeNull();
  expect(await create()).not.toHaveProperty("live");
  fireEvent.click(screen.getByLabelText("Library only (read-only)"));
  fireEvent.click(screen.getByRole("button", { name: /In-app chat/ }));
  expect(screen.queryByLabelText(LABEL)).toBeNull();
  expect(await create()).not.toHaveProperty("live");
});

const TASK = "What should the agent help solve? (optional)";

it("offers an optional task of up to 2,000 characters only with live ticked, and sends it only when typed", async () => {
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  expect(screen.queryByLabelText(TASK)).toBeNull();
  fireEvent.click(screen.getByLabelText(LABEL));
  const box = screen.getByLabelText(TASK) as HTMLTextAreaElement;
  expect(box.maxLength).toBe(2000);
  expect(await create()).not.toHaveProperty("task");
  fireEvent.change(box, { target: { value: "Find a layout for the hero." } });
  expect(await create()).toMatchObject({ live: true, task: "Find a layout for the hero." });
  // Unticked again: no task is sent.
  fireEvent.click(screen.getByLabelText(LABEL));
  expect(screen.queryByLabelText(TASK)).toBeNull();
  const body = await create();
  expect(body).not.toHaveProperty("task");
  expect(body).not.toHaveProperty("live");
});

it("edits and clears the task of a live pairing from its row", async () => {
  const live = { id: "a".repeat(32), name: "Live agent", kind: "mcp", scope: { type: "canvas", canvasId: "canvas-1" }, live: true, task: "Old task", expires: Date.now() + 1e6, lastSeen: null, history: [], job: null };
  const plain = { ...live, id: "b".repeat(32), name: "Plain agent", live: false, task: undefined };
  vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
    if (init?.method === "POST") { posts.push(JSON.parse(String(init.body))); return Response.json({}); }
    return Response.json({ connections: [live, plain] });
  }));
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  expect(screen.getByText("Old task")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Edit task for Plain agent" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Edit task for Live agent" }));
  const box = screen.getByLabelText("Task for Live agent") as HTMLTextAreaElement;
  expect(box.value).toBe("Old task");
  expect(box.maxLength).toBe(2000);
  fireEvent.change(box, { target: { value: "New task" } });
  fireEvent.click(screen.getByRole("button", { name: "Save task" }));
  await waitFor(() => expect(posts.at(-1)).toEqual({ action: "setLiveTask", id: live.id, task: "New task" }));
  fireEvent.click(screen.getByRole("button", { name: "Edit task for Live agent" }));
  fireEvent.click(screen.getByRole("button", { name: "Clear task" }));
  await waitFor(() => expect(posts.at(-1)).toEqual({ action: "setLiveTask", id: live.id, task: "" }));
});

// Review of 0f8efc2f..7a50b825, NIT 1: a created pairing's task is not sent again with the next one.
it("clears the task draft once a pairing is created", async () => {
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  fireEvent.click(screen.getByLabelText(LABEL));
  fireEvent.change(screen.getByLabelText(TASK), { target: { value: "Find a layout for the hero." } });
  expect(await create()).toMatchObject({ task: "Find a layout for the hero." });
  await waitFor(() => expect((screen.getByLabelText(TASK) as HTMLTextAreaElement).value).toBe(""));
  expect(await create()).not.toHaveProperty("task");
});

it("offers images only for canvas MCP, resets on scope changes and shows the fixed grant", async () => {
  const label = "Let this agent see images";
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    if (init?.body) {
      const body = JSON.parse(String(init.body));
      if (body.action === "create") posts.push(body);
      return Response.json({});
    }
    return Response.json({ connections: posts.map((body, id) => ({ ...body, id })) });
  });
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  const box = () => screen.getByLabelText(label) as HTMLInputElement;
  expect(box().checked).toBe(false);
  fireEvent.click(box());
  fireEvent.click(screen.getByLabelText("Library only (read-only)"));
  expect(screen.queryByLabelText(label)).toBeNull();
  fireEvent.click(screen.getByLabelText("Library only (read-only)"));
  expect(box().checked).toBe(false);
  fireEvent.click(box());
  expect(await create()).toMatchObject({ seeImages: true });
  expect(await screen.findByText(/Images on/)).toBeTruthy();
  expect(box().checked).toBe(false);
});
