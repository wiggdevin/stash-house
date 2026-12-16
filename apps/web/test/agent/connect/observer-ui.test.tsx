// Observer pairings on /connect-agents (case 12): create a read-only observer, see which pairings receive the goal,
// edit or clear the goal per canvas, and get observer-only copy instructions. Synthetic ids only.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentConnections } from "@/agent-ui/AgentConnections";

let posts: Record<string, unknown>[] = [];
let connections: Record<string, unknown>[] = [];
let reply: Record<string, unknown> = {};
let createStatus = 200;
beforeEach(() => {
  posts = []; connections = []; reply = {}; createStatus = 200;
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
  vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      if (body.action === "reviewList") return Response.json({ reviews: [] });
      if (body.action === "setupList") return Response.json({ setups: [] });
      posts.push(body);
      return Response.json(reply, { status: body.action === "create" ? createStatus : 200 });
    }
    return Response.json({ connections });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const ready = () => waitFor(() => expect((screen.getByRole("button", { name: /Create connection/ }) as HTMLButtonElement).disabled).toBe(false));
const create = async () => {
  fireEvent.click(screen.getByRole("button", { name: /Create connection/ }));
  await waitFor(() => expect(posts.length).toBeGreaterThan(0));
  return posts.at(-1)!;
};
const observerButton = () => screen.getByRole("button", { name: /Observer · read only/ });
const pictureLabel = "Let this observer request pictures of selected frames";
const pictures = () => screen.getByRole<HTMLInputElement>("checkbox", { name: pictureLabel });
const motionLabel = "Also allow timed previews of selected videos, GIFs and animated frames";
const motion = () => screen.getByRole<HTMLInputElement>("checkbox", { name: motionLabel });
const enableMotion = () => {
  fireEvent.click(observerButton());
  fireEvent.click(pictures());
  fireEvent.click(motion());
  expect(motion().checked).toBe(true);
};
const watcher = { id: "o".repeat(32), name: "Watcher", kind: "observer", scope: { type: "canvas", canvasId: "canvas-1" }, expires: Date.now() + 1e6, lastSeen: null, goal: null };

it("creates an observer for one canvas with no library, live or task fields", async () => {
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  fireEvent.click(observerButton());
  expect(screen.queryByLabelText("Library only (read-only)")).toBeNull();
  expect(screen.queryByLabelText("Let this agent see what I select")).toBeNull();
  expect(screen.getByText(/cannot edit the canvas/)).toBeTruthy();
  expect(pictures().checked).toBe(false);
  expect(motion().checked).toBe(false);
  expect(motion().disabled).toBe(true);
  const disclosure = screen.getByText(/samples from the entire original clip/);
  expect(disclosure.id).toBeTruthy();
  expect(motion().getAttribute("aria-describedby")).toBe(disclosure.id);
  expect(disclosure.textContent).toContain("Turn on pictures to allow timed previews.");
  expect(disclosure.textContent).toContain("The observer can request previews without another prompt for up to 24 hours.");
  expect(disclosure.textContent).toContain("The observer can see samples from the entire original clip, including footage you cropped, covered or trimmed out. A preview of an animated frame shows the whole frame over time, including layers that start outside the frame or are covered at rest. A remote model may process these images. Images already sent cannot be recalled. Revoke the connection to stop future requests.");
  const help = screen.getByText(/Selecting a layer also shares its whole visible frame/);
  expect(help.id).toBeTruthy();
  expect(pictures().getAttribute("aria-describedby")).toBe(help.id);
  expect(help.textContent).toContain("including other layers and text. The observer can request pictures without another prompt for up to 24 hours. Revoke the connection to stop future requests. Pictures already sent cannot be recalled.");
  expect(await create()).toStrictEqual({ action: "create", name: "My agent", kind: "observer", scope: watcher.scope });
});

it("mutes the motion label and explains the prerequisite only while pictures are off", async () => {
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  fireEvent.click(observerButton());
  const muted = () => motion().labels![0]!.classList.contains("text-muted-foreground");
  expect(muted()).toBe(true);
  fireEvent.click(pictures());
  expect(motion().disabled).toBe(false);
  expect(muted()).toBe(false);
  expect(screen.getByText(/samples from the entire original clip/).textContent).not.toContain("Turn on pictures to allow timed previews.");
  fireEvent.click(pictures());
  expect(motion().disabled).toBe(true);
  expect(muted()).toBe(true);
});

it("shows observer-only copy instructions after creation: endpoint and configs, no companion text", async () => {
  reply = { token: "t".repeat(43), connection: watcher };
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  fireEvent.click(observerButton());
  await create();
  await waitFor(() => expect(screen.getByLabelText("Connection token")).toBeTruthy());
  expect(screen.getByText(/only get_live_canvas/)).toBeTruthy();
  expect(screen.queryByText(/view_live_selection/)).toBeNull();
  expect(screen.queryByText(/view_live_motion/)).toBeNull();
  expect(screen.getAllByText(/\/api\/agent\/connect\/mcp/).length).toBeGreaterThan(0);
  expect(screen.queryByText(/Download companion/)).toBeNull();
});

it("opts in for one create and keeps both tools in the instructions after reset", async () => {
  reply = { token: "t".repeat(43), connection: { ...watcher, pixels: true, images: { count: 0, lastAt: null } } };
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  fireEvent.click(observerButton());
  fireEvent.click(pictures());
  expect(await create()).toStrictEqual({ action: "create", name: "My agent", kind: "observer", scope: watcher.scope, pixels: true });
  await screen.findByLabelText("Connection token");
  expect(pictures().checked).toBe(false);
  expect(screen.getByText(/get_live_canvas and view_live_selection.*only from the active tab/)).toBeTruthy();
  expect(screen.queryByText(/only get_live_canvas/)).toBeNull();
  expect(screen.queryByText(/view_live_motion/)).toBeNull();
});

it("clears motion when pictures turn off and requires a fresh opt-in when they turn back on", async () => {
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  enableMotion();
  fireEvent.click(pictures());
  expect(motion().disabled).toBe(true);
  expect(motion().checked).toBe(false);
  fireEvent.click(pictures());
  expect(motion().disabled).toBe(false);
  expect(motion().checked).toBe(false);
  expect(await create()).toStrictEqual({ action: "create", name: "My agent", kind: "observer", scope: watcher.scope, pixels: true });
});

it("requests motion with pictures, resets both and names all four tools in setup", async () => {
  reply = { token: "t".repeat(43), connection: { ...watcher, pixels: true, motion: true, images: { count: 0, lastAt: null } } };
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  enableMotion();
  expect(await create()).toStrictEqual({ action: "create", name: "My agent", kind: "observer", scope: watcher.scope, pixels: true, motion: true });
  await screen.findByLabelText("Connection token");
  expect(pictures().checked).toBe(false);
  expect(motion().checked).toBe(false);
  expect(motion().disabled).toBe(true);
  expect(screen.getByText(/get_live_canvas, view_live_selection, view_live_motion and view_live_frame_motion.*only from the active tab/)).toBeTruthy();
});

it("names only the tools granted by the created connection even when motion was requested", async () => {
  reply = { token: "t".repeat(43), connection: { ...watcher, pixels: true, images: { count: 0, lastAt: null } } };
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  enableMotion();
  expect(await create()).toHaveProperty("motion", true);
  await screen.findByLabelText("Connection token");
  expect(screen.getByText(/get_live_canvas and view_live_selection/)).toBeTruthy();
  expect(screen.queryByText(/view_live_motion/)).toBeNull();
});

it("keeps both opt-ins and shows the error when creation fails", async () => {
  createStatus = 429;
  reply = { error: "Connection limit reached" };
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  enableMotion();
  expect(await create()).toMatchObject({ kind: "observer", pixels: true, motion: true });
  expect((await screen.findByRole("alert")).textContent).toBe("Connection limit reached");
  expect(pictures().checked).toBe(true);
  expect(motion().checked).toBe(true);
});

it("clears both opt-ins when changing the canvas, even if changed back", async () => {
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  enableMotion();
  const canvas = screen.getByLabelText("Canvas ID");
  fireEvent.change(canvas, { target: { value: "canvas-2" } });
  expect(pictures().checked).toBe(false);
  fireEvent.change(canvas, { target: { value: "canvas-1" } });
  expect(motion().checked).toBe(false);
  const body = await create();
  expect(body).not.toHaveProperty("pixels");
  expect(body).not.toHaveProperty("motion");
});

it("clears both opt-ins when switching kinds before any create", async () => {
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  enableMotion();
  fireEvent.click(screen.getByRole("button", { name: /Existing agent/ }));
  fireEvent.click(observerButton());
  expect(pictures().checked).toBe(false);
  expect(motion().checked).toBe(false);
  expect(motion().disabled).toBe(true);
});

it.each([["Existing agent", "mcp"], ["In-app chat", "companion"]])("never offers or sends pictures or motion for %s", async (label, kind) => {
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  enableMotion();
  fireEvent.click(screen.getByRole("button", { name: new RegExp(label) }));
  expect(screen.queryByLabelText(pictureLabel)).toBeNull();
  expect(screen.queryByLabelText(motionLabel)).toBeNull();
  const body = await create();
  expect(body.kind).toBe(kind);
  expect(body).not.toHaveProperty("pixels");
  expect(body).not.toHaveProperty("motion");
});

it("reports the granted previews, shared image count and last return time on observer rows", async () => {
  const lastAt = Date.UTC(2026, 11, 12, 19, 30);
  connections = [
    watcher,
    { ...watcher, id: "a".repeat(32), name: "New", pixels: true, images: { count: 0, lastAt: null } },
    { ...watcher, id: "b".repeat(32), name: "Active", pixels: true, images: { count: 2, lastAt } },
    { ...watcher, id: "c".repeat(32), name: "Clips", pixels: true, motion: true, images: { count: 1, lastAt } },
    { ...watcher, id: "d".repeat(32), name: "Mixed", pixels: true, motion: true, images: { count: 3, lastAt } },
  ];
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  const row = (name: string) => screen.getByText(name).parentElement!.textContent;
  expect(row("Watcher")).not.toMatch(/picture|motion|images returned/i);
  expect(row("New")).toContain("Pictures on · 0 pictures returned");
  expect(row("New")).not.toMatch(/last/i);
  expect(row("Active")).toContain("Pictures on · 2 pictures returned · Last returned " + new Date(lastAt).toLocaleString());
  expect(row("Active")).not.toMatch(/motion/i);
  expect(row("Clips")).toContain("Pictures on · Motion previews on · 1 image returned · Last returned " + new Date(lastAt).toLocaleString());
  expect(row("Mixed")).toContain("Pictures on · Motion previews on · 3 images returned");
});

it("marks observers read only and edits or clears the goal per canvas, naming the pairings that receive it", async () => {
  const base = { scope: { type: "canvas", canvasId: "canvas-1" }, expires: Date.now() + 1e6, lastSeen: null };
  connections = [
    { ...base, id: "o".repeat(32), name: "Watcher", kind: "observer", goal: "Old goal" },
    { ...base, id: "l".repeat(32), name: "Live agent", kind: "mcp", live: true, task: null, goal: "Old goal", history: [], job: null },
    { ...base, id: "p".repeat(32), name: "Plain agent", kind: "mcp", live: false, history: [], job: null },
  ];
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  expect(screen.getByText(/observer · canvas-1 · read only/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Edit task for Watcher" })).toBeNull();
  expect(screen.getByText("Old goal")).toBeTruthy();
  expect(screen.getByText(/Watcher, Live agent/)).toBeTruthy();
  expect(screen.queryByText(/Plain agent, /)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Edit goal for canvas-1" }));
  const box = screen.getByLabelText("Goal for canvas-1") as HTMLTextAreaElement;
  expect(box.value).toBe("Old goal");
  expect(box.maxLength).toBe(2000);
  fireEvent.change(box, { target: { value: "New goal" } });
  fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
  await waitFor(() => expect(posts.at(-1)).toEqual({ action: "setLiveGoal", canvasId: "canvas-1", goal: "New goal" }));
  fireEvent.click(screen.getByRole("button", { name: "Edit goal for canvas-1" }));
  fireEvent.click(screen.getByRole("button", { name: "Clear goal" }));
  await waitFor(() => expect(posts.at(-1)).toEqual({ action: "setLiveGoal", canvasId: "canvas-1", goal: "" }));
});

it("offers no goal control for a canvas without a live or observer pairing", async () => {
  connections = [{ id: "p".repeat(32), name: "Plain agent", kind: "mcp", scope: { type: "canvas", canvasId: "canvas-1" }, live: false, expires: Date.now() + 1e6, lastSeen: null, history: [], job: null }];
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  expect(screen.queryByRole("button", { name: /Edit goal for/ })).toBeNull();
});

it("asks once by name and lets the owner cancel before revoking", async () => {
  connections = [watcher];
  render(<AgentConnections initialCanvas="canvas-1" />);
  await ready();
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  click("Revoke Watcher");
  expect(posts).toEqual([]);
  expect(screen.getByText("Revoke Watcher?")).toBeTruthy();
  click("Keep connection");
  expect(posts).toEqual([]);
  click("Revoke Watcher");
  click("Confirm revoke");
  await waitFor(() => expect(posts).toEqual([{ action: "revoke", id: watcher.id }]));
});
