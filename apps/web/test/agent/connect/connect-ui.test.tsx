import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AgentConnections } from "@/agent-ui/AgentConnections";
import { button, click, pendingResponse, setupUiHooks, type } from "./_ui-harness";

let posts: Record<string, unknown>[] = [], connections: Record<string, unknown>[] = [], reply: Record<string, unknown> = {}, createStatus = 200;
let customPost: ((body: Record<string, unknown>) => Response | Promise<Response>) | null = null;
setupUiHooks(() => {
  posts = []; connections = []; reply = {}; createStatus = 200; customPost = null;
  vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
    if (init?.method !== "POST") return Response.json({ connections });
    const body = JSON.parse(String(init.body));
    if (body.action === "reviewList") return Response.json({ reviews: [] });
    if (body.action === "setupList") return Response.json({ setups: [] });
    if (customPost) return customPost(body);
    posts.push(body);
    return Response.json(reply, { status: body.action === "create" ? createStatus : 200 });
  }));
});

const ready = () => waitFor(() => expect((button(/Create connection/) as HTMLButtonElement).disabled).toBe(false));
async function mount(initialCanvas = "canvas-1") { render(<AgentConnections initialCanvas={initialCanvas} />); await ready(); }
async function create() {
  const before = posts.length; click(/Create connection/);
  await waitFor(() => expect(posts.length).toBeGreaterThan(before));
  return posts.at(-1)!;
}
const PIC_LABEL = "Let this observer request pictures of selected frames", MOT_LABEL = "Also allow timed previews of selected videos, GIFs and animated frames";
const LIVE_LABEL = "Let this agent see what I select", TASK_LABEL = "What should the agent help solve? (optional)";
const pics = () => screen.getByRole<HTMLInputElement>("checkbox", { name: PIC_LABEL });
const mot = () => screen.getByRole<HTMLInputElement>("checkbox", { name: MOT_LABEL });
const enableMotion = () => { click(/Observer · read only/); fireEvent.click(pics()); fireEvent.click(mot()); expect(mot().checked).toBe(true); };
const watcher = { id: "o".repeat(32), name: "Watcher", kind: "observer", scope: { type: "canvas", canvasId: "canvas-1" }, expires: Date.now() + 1e6, lastSeen: null, goal: null };

describe("observer, live-optin & companion UI", () => {
  it("discloses observer opt-ins, shows granted instructions, resets on toggle/canvas/kind, and keeps on error", async () => {
    await mount(); click(/Observer · read only/);
    expect(screen.queryByLabelText("Library only (read-only)")).toBeNull(); expect(screen.queryByLabelText(LIVE_LABEL)).toBeNull();
    expect(screen.getByText(/cannot edit the canvas/)).toBeTruthy(); expect([pics().checked, mot().checked, mot().disabled]).toEqual([false, false, true]);
    const muted = () => mot().labels![0]!.classList.contains("text-muted-foreground"); expect(muted()).toBe(true);
    const disc = screen.getByText(/samples from the entire original clip/); expect(mot().getAttribute("aria-describedby")).toBe(disc.id);
    for (const s of [
      "Turn on pictures to allow timed previews.",
      "The observer can request previews without another prompt for up to 24 hours.",
      "The observer can see samples from the entire original clip, including footage you cropped, covered or trimmed out. A preview of an animated frame shows the whole frame over time, including layers that start outside the frame or are covered at rest. A remote model may process these images. Images already sent cannot be recalled. Revoke the connection to stop future requests.",
    ]) expect(disc.textContent).toContain(s);
    const help = screen.getByText(/Selecting a layer also shares its whole visible frame/); expect(pics().getAttribute("aria-describedby")).toBe(help.id);
    expect(help.textContent).toContain("including other layers and text. The observer can request pictures without another prompt for up to 24 hours. Revoke the connection to stop future requests. Pictures already sent cannot be recalled.");
    fireEvent.click(pics()); expect([mot().disabled, muted()]).toEqual([false, false]); expect(disc.textContent).not.toContain("Turn on pictures to allow timed previews.");
    fireEvent.click(pics()); expect([mot().disabled, muted()]).toEqual([true, true]);
    expect(await create()).toStrictEqual({ action: "create", name: "My agent", kind: "observer", scope: watcher.scope });

    for (const c of [
      { opt: "bare", conn: watcher, wantBody: { action: "create", name: "My agent", kind: "observer", scope: watcher.scope }, show: /only get_live_canvas/, hide: [/view_live_selection/, /view_live_motion/, /Download companion/] },
      { opt: "pic", conn: { ...watcher, pixels: true, images: { count: 0, lastAt: null } }, wantBody: { action: "create", name: "My agent", kind: "observer", scope: watcher.scope, pixels: true }, show: /get_live_canvas and view_live_selection.*only from the active tab/, hide: [/only get_live_canvas/, /view_live_motion/] },
      { opt: "mot", conn: { ...watcher, pixels: true, motion: true, images: { count: 0, lastAt: null } }, wantBody: { action: "create", name: "My agent", kind: "observer", scope: watcher.scope, pixels: true, motion: true }, show: /get_live_canvas, view_live_selection, view_live_motion and view_live_frame_motion.*only from the active tab/, hide: [] },
      { opt: "partial", conn: { ...watcher, pixels: true, images: { count: 0, lastAt: null } }, wantBody: { action: "create", name: "My agent", kind: "observer", scope: watcher.scope, pixels: true, motion: true }, show: /get_live_canvas and view_live_selection/, hide: [/view_live_motion/] },
    ] as const) {
      cleanup(); reply = { token: "t".repeat(43), connection: c.conn }; await mount();
      if (c.opt === "bare") click(/Observer · read only/); else if (c.opt === "pic") { click(/Observer · read only/); fireEvent.click(pics()); } else enableMotion();
      expect(await create()).toStrictEqual(c.wantBody); await screen.findByLabelText("Connection token");
      expect([pics().checked, mot().checked, mot().disabled]).toEqual([false, false, true]);
      expect(screen.getByText(c.show)).toBeTruthy(); for (const h of c.hide) expect(screen.queryByText(h)).toBeNull();
      expect(screen.getAllByText(/\/api\/agent\/connect\/mcp/).length).toBeGreaterThan(0);
    }

    enableMotion(); fireEvent.click(pics()); expect([mot().disabled, mot().checked]).toEqual([true, false]);
    fireEvent.click(pics()); expect([mot().disabled, mot().checked]).toEqual([false, false]);
    expect(await create()).toStrictEqual({ action: "create", name: "My agent", kind: "observer", scope: watcher.scope, pixels: true });
    enableMotion(); type("Canvas ID", "canvas-2"); expect(pics().checked).toBe(false); type("Canvas ID", "canvas-1"); expect(mot().checked).toBe(false);
    expect(await create()).not.toMatchObject({ pixels: true });
    enableMotion(); click(/Existing agent/); click(/Observer · read only/); expect([pics().checked, mot().checked, mot().disabled]).toEqual([false, false, true]);
    for (const [label, kind] of [["Existing agent", "mcp"], ["In-app chat", "companion"]] as const) {
      enableMotion(); click(new RegExp(label)); expect(screen.queryByLabelText(PIC_LABEL)).toBeNull(); expect(screen.queryByLabelText(MOT_LABEL)).toBeNull();
      const body = await create(); expect(body.kind).toBe(kind); expect(body).not.toHaveProperty("pixels"); expect(body).not.toHaveProperty("motion");
    }
    createStatus = 429; reply = { error: "Connection limit reached" }; enableMotion();
    expect(await create()).toMatchObject({ kind: "observer", pixels: true, motion: true });
    expect((await screen.findByRole("alert")).textContent).toBe("Connection limit reached"); expect([pics().checked, mot().checked]).toEqual([true, true]);
  });

  it("renders observer stats, per-canvas goals and two-step revoke confirmation", async () => {
    const lastAt = Date.UTC(2026, 11, 12, 19, 30), ts = new Date(lastAt).toLocaleString(), base = { scope: watcher.scope, expires: Date.now() + 1e6, lastSeen: null };
    connections = [
      { ...watcher, goal: "Old goal" }, { ...watcher, id: "a".repeat(32), name: "New", pixels: true, images: { count: 0, lastAt: null } },
      { ...watcher, id: "b".repeat(32), name: "Active", pixels: true, images: { count: 2, lastAt } },
      { ...watcher, id: "c".repeat(32), name: "Clips", pixels: true, motion: true, images: { count: 1, lastAt } },
      { ...watcher, id: "d".repeat(32), name: "Mixed", pixels: true, motion: true, images: { count: 3, lastAt } },
      { ...base, id: "l".repeat(32), name: "Live agent", kind: "mcp", live: true, task: null, goal: "Old goal", history: [], job: null },
      { ...base, id: "p".repeat(32), name: "Plain agent", kind: "mcp", live: false, history: [], job: null },
    ];
    await mount();
    const row = (name: string) => screen.getByText(name).parentElement!.textContent;
    expect(row("Watcher")).not.toMatch(/picture|motion|images returned/i);
    expect(row("New")).toContain("Pictures on · 0 pictures returned"); expect(row("New")).not.toMatch(/last/i);
    expect(row("Active")).toContain("Pictures on · 2 pictures returned · Last returned " + ts); expect(row("Active")).not.toMatch(/motion/i);
    expect(row("Clips")).toContain("Pictures on · Motion previews on · 1 image returned · Last returned " + ts);
    expect(row("Mixed")).toContain("Pictures on · Motion previews on · 3 images returned");
    expect(screen.getAllByText(/observer · canvas-1 · read only/).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Edit task for Watcher" })).toBeNull();
    expect(screen.getByText("Old goal")).toBeTruthy(); expect(screen.getByText(/Watcher,.*Live agent/)).toBeTruthy(); expect(screen.queryByText(/Plain agent, /)).toBeNull();
    click("Edit goal for canvas-1"); const box = screen.getByLabelText("Goal for canvas-1") as HTMLTextAreaElement; expect([box.value, box.maxLength]).toEqual(["Old goal", 2000]);
    type("Goal for canvas-1", "New goal"); click("Save goal"); await waitFor(() => expect(posts.at(-1)).toEqual({ action: "setLiveGoal", canvasId: "canvas-1", goal: "New goal" }));
    click("Edit goal for canvas-1"); click("Clear goal"); await waitFor(() => expect(posts.at(-1)).toEqual({ action: "setLiveGoal", canvasId: "canvas-1", goal: "" }));
    posts = []; click("Revoke Watcher"); expect(posts).toEqual([]); expect(screen.getByText("Revoke Watcher?")).toBeTruthy();
    click("Keep connection"); expect(posts).toEqual([]); click("Revoke Watcher"); click("Confirm revoke");
    await waitFor(() => expect(posts).toEqual([{ action: "revoke", id: watcher.id }]));
    cleanup(); connections = [{ ...base, id: "p".repeat(32), name: "Plain agent", kind: "mcp", live: false, history: [], job: null }];
    await mount(); expect(screen.queryByRole("button", { name: /Edit goal for/ })).toBeNull();
  });

  it("gates live, task and seeImages on canvas MCP, clears drafts and edits/clears row tasks", async () => {
    await mount();
    const liveBox = () => screen.getByLabelText(LIVE_LABEL) as HTMLInputElement;
    expect(liveBox().checked).toBe(false); expect(screen.getByText(/can read which objects you select/)).toBeTruthy(); expect(screen.queryByLabelText(TASK_LABEL)).toBeNull();
    expect(await create()).not.toHaveProperty("live");
    fireEvent.click(liveBox()); expect((screen.getByLabelText(TASK_LABEL) as HTMLTextAreaElement).maxLength).toBe(2000);
    expect(await create()).toMatchObject({ action: "create", kind: "mcp", scope: watcher.scope, live: true }); expect(posts.at(-1)).not.toHaveProperty("task");
    type(TASK_LABEL, "Find a layout for the hero."); expect(await create()).toMatchObject({ live: true, task: "Find a layout for the hero." });
    await waitFor(() => expect((screen.getByLabelText(TASK_LABEL) as HTMLTextAreaElement).value).toBe("")); expect(await create()).not.toHaveProperty("task");
    fireEvent.click(screen.getByLabelText("Library only (read-only)")); expect(screen.queryByLabelText(LIVE_LABEL)).toBeNull(); expect(await create()).not.toHaveProperty("live");
    fireEvent.click(screen.getByLabelText("Library only (read-only)")); click(/In-app chat/); expect(screen.queryByLabelText(LIVE_LABEL)).toBeNull(); expect(await create()).not.toHaveProperty("live");

    click(/Existing agent/); const imgLabel = "Let this agent see images", imgBox = () => screen.getByLabelText(imgLabel) as HTMLInputElement;
    expect(imgBox().checked).toBe(false); fireEvent.click(imgBox()); fireEvent.click(screen.getByLabelText("Library only (read-only)")); expect(screen.queryByLabelText(imgLabel)).toBeNull();
    fireEvent.click(screen.getByLabelText("Library only (read-only)")); expect(imgBox().checked).toBe(false);
    customPost = (b) => { if (b.action === "create") { posts.push(b); connections = [...connections, { ...b, id: String(posts.length) }]; } return Response.json({}); };
    fireEvent.click(imgBox()); expect(await create()).toMatchObject({ seeImages: true }); expect(await screen.findByText(/Images on/)).toBeTruthy(); expect(imgBox().checked).toBe(false);

    cleanup(); customPost = null;
    const live = { id: "a".repeat(32), name: "Live agent", kind: "mcp", scope: watcher.scope, live: true, task: "Old task", expires: Date.now() + 1e6, lastSeen: null, history: [], job: null };
    connections = [live, { ...live, id: "b".repeat(32), name: "Plain agent", live: false, task: undefined }];
    await mount(); expect(screen.getByText("Old task")).toBeTruthy(); expect(screen.queryByRole("button", { name: "Edit task for Plain agent" })).toBeNull();
    click("Edit task for Live agent"); const edit = screen.getByLabelText("Task for Live agent") as HTMLTextAreaElement; expect([edit.value, edit.maxLength]).toEqual(["Old task", 2000]);
    type("Task for Live agent", "New task"); click("Save task"); await waitFor(() => expect(posts.at(-1)).toEqual({ action: "setLiveTask", id: live.id, task: "New task" }));
    click("Edit task for Live agent"); click("Clear task"); await waitFor(() => expect(posts.at(-1)).toEqual({ action: "setLiveTask", id: live.id, task: "" }));
  });

  it("handles companion drafts (refusal, acceptance, isolation) and download link on error jobs", async () => {
    const msg = () => screen.getByLabelText("Message") as HTMLTextAreaElement;
    async function openChat(send: () => Promise<Response>) {
      connections = ["first", "second"].map((id) => ({ id, name: id, kind: "companion", scope: { type: "canvas", canvasId: id }, expires: Date.now() + 3600_000, lastSeen: null, history: [], job: null }));
      customPost = () => send(); render(<AgentConnections initialCanvas="first" />);
      const chats = await screen.findAllByRole("button", { name: "Chat" }); fireEvent.click(chats[0]!); return chats;
    }
    await openChat(async () => Response.json({ error: "A request is already active" }, { status: 409 }));
    type("Message", "Keep this draft"); click("Send to my agent");
    expect((await screen.findByRole("alert")).textContent).toBe("A request is already active"); expect(msg().value).toBe("Keep this draft");

    cleanup(); const p1 = pendingResponse(); await openChat(() => p1.promise);
    type("Message", "Submit this"); click("Send to my agent"); expect(msg().value).toBe("Submit this");
    p1.resolve(Response.json({})); await waitFor(() => expect(msg().value).toBe(""));

    cleanup(); const p2 = pendingResponse(), chats = await openChat(() => p2.promise);
    type("Message", "First only"); fireEvent.click(chats[1]!); expect(msg().value).toBe("");
    type("Message", "Second only"); fireEvent.click(chats[0]!); expect(msg().value).toBe("First only");
    click("Send to my agent"); type("Message", "New first draft"); fireEvent.click(chats[1]!);
    p2.resolve(Response.json({})); await waitFor(() => expect(button("Send to my agent").hasAttribute("disabled")).toBe(false));
    expect(msg().value).toBe("Second only"); fireEvent.click(chats[0]!); expect(msg().value).toBe("New first draft");

    for (const [status, shown] of [["error", true], ["done", false]] as const) {
      cleanup(); customPost = null;
      connections = [{ id: "c".repeat(32), name: "Laptop", kind: "companion", scope: { type: "canvas", canvasId: "main" }, expires: Date.now() + 3600_000, lastSeen: null, history: [], job: { id: "j".repeat(32), message: "Add a checklist", status, text: "Agent did not load the approved Stash House tools." } }];
      render(<AgentConnections initialCanvas="main" />); fireEvent.click(await screen.findByRole("button", { name: "Chat" }));
      await screen.findByText("Agent did not load the approved Stash House tools.");
      const link = screen.queryByRole("link", { name: "download the companion again" });
      if (shown) expect(link?.getAttribute("href")).toContain("/api/agent/connect/download"); else expect(link).toBeNull();
    }
  });
});
