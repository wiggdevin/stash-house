import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readMotionMarkup } from "@stash/maker/motion-studio";
import { MOTION_MODEL_REGISTRY, MOTION_RUN_HEADER } from "@stash/schema";
import { MotionHome } from "@/motion-ui/MotionHome";
import { MotionStudio } from "@/motion-ui/MotionStudio";
import { motionClient, MotionError, scoreText, type MotionStudioClient, type RunEvent, type RunInput } from "@/motion-ui/client";
import { buildPreview, interactionsLine } from "@/motion-ui/preview";
import { linkedCopy } from "@/motion-ui/properties";
import { renderUI } from "../ui/render";
import { ad, card, COLOUR_CLIP } from "../../../../packages/maker/test/fixtures/motion-studio";
import { forgetDrafts } from "@/motion-ui/drafts";
import { memoryClient } from "./memory";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

const video = () => new File([new Uint8Array(COLOUR_CLIP)], "Intro.webm", { type: "video/webm" });
const signal = () => new AbortController().signal;
const initial: RunInput = { fixRounds: 1, lineup: [{ model: "claude", role: "maker" }], instruction: "Match it", baseRevision: 0, selection: null };
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const field = (label: string) => screen.getByLabelText(label);
const change = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const enter = (label: string) => fireEvent.keyDown(field(label), { key: "Enter" });
const ask = "Ask for a change";
const scoped = "Change only the selection";
const version = (n: number) => screen.findByRole("button", { name: new RegExp(`^V${n} ·`) });

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
});
afterEach(() => { cleanup(); forgetDrafts(); vi.restoreAllMocks(); vi.unstubAllGlobals(); push.mockClear(); });

async function open(client = memoryClient()) {
  const { id } = await client.create({ source: { file: video() }, request: "Match it" }, () => {}, signal());
  await client.run(id, initial, () => {}, signal());
  renderUI(<MotionStudio id={id} client={client} />);
  await version(1);
  return client;
}

function holdRun(client: MotionStudioClient) {
  let send!: (e: RunEvent) => void, resolve!: () => void;
  vi.spyOn(client, "run").mockImplementationOnce(async (_, __, on, signal, started) => {
    send = on;
    started?.("held");
    await new Promise<void>(end => { resolve = end; signal.addEventListener("abort", () => end()); });
  });
  return {
    emit: (...events: RunEvent[]) => act(() => { events.forEach(send); }),
    finish: () => act(async () => { resolve(); }),
  };
}

it("starts from one drop and sentence, then opens the first result without running again on reload", async () => {
  const client = memoryClient();
  const run = vi.spyOn(client, "run");
  const home = renderUI(<MotionHome client={client} />);
  expect((await screen.findByLabelText("Maker") as HTMLSelectElement).value).toBe("claude");
  expect(value("Auditor")).toBe("");
  expect(screen.queryByRole("button", { name: "Allow a second fix round" })).toBeNull();
  fireEvent.drop(field("Reference video"), { dataTransfer: { files: [video()] } });
  change("What should it recreate?", "Match the title");
  click("Make component");
  await waitFor(() => expect(push).toHaveBeenCalledWith("/motion/1"));
  home.unmount();
  const studio = renderUI(<MotionStudio client={client} id="1" />);
  await version(1);
  expect(run.mock.calls[0]?.[1]).toMatchObject({ instruction: "Match the title", selection: null, baseRevision: 0 });
  expect(run.mock.calls[0]?.[1].lineup).toEqual([{ model: "claude", role: "maker" }]);
  studio.unmount();
  renderUI(<MotionStudio client={client} id="1" />);
  await version(1);
  expect(run).toHaveBeenCalledTimes(1);
});

async function submitVideo() {
  fireEvent.drop(field("Reference video"), { dataTransfer: { files: [video()] } });
  click("Make component");
  await waitFor(() => expect(push).toHaveBeenCalledWith("/motion/1"));
}

it("selects the first available maker, explains unavailable options and runs the chosen maker", async () => {
  const client = memoryClient();
  const rows = await client.models();
  Object.assign(rows[0]!, { available: false, reason: "Sign in first" });
  const home = renderUI(<MotionHome client={client} />);
  const maker = await screen.findByLabelText("Maker") as HTMLSelectElement;
  expect(maker.value).toBe("codex");
  expect((within(maker).getByRole("option", { name: /Claude.*Sign in first/ }) as HTMLOptionElement).disabled).toBe(true);
  expect(screen.queryByText(/20 minutes/)).toBeNull();
  change("Maker", "deepseek");
  expect(screen.getByText(/DeepSeek.*20 minutes/)).toBeTruthy();
  change("Maker", "antigravity");
  expect(screen.queryByText(/20 minutes/)).toBeNull();
  await submitVideo();
  home.unmount();
  renderUI(<MotionStudio client={client} id="1" />);
  expect((await version(1)).textContent).toBe("V1 · Antigravity");
});

it("carries the chosen maker into the first run and never relaunches an unfinished project", async () => {
  const client = memoryClient();
  const run = vi.spyOn(client, "run").mockRejectedValueOnce(new Error("Maker unavailable."));
  const home = renderUI(<MotionHome client={client} />);
  await screen.findByLabelText("Maker");
  change("Maker", "codex");
  await submitVideo();
  home.unmount();
  const studio = renderUI(<MotionStudio client={client} id="1" />);
  await screen.findByRole("button", { name: "Retry" });
  expect(run.mock.calls[0]?.[1].lineup).toEqual([{ model: "codex", role: "maker" }]);
  click(/Codex · Lineup/);
  expect(value("Maker")).toBe("codex");
  studio.unmount();
  renderUI(<MotionStudio client={client} id="1" />);
  await screen.findByRole("button", { name: /Claude · Lineup/ });
  expect(button("Make component").disabled).toBe(false);
  expect(run).toHaveBeenCalledTimes(1);
});

it.each([false, true])("creates with the default after the model list fails (still offline in studio: %s)", async offline => {
  const client = memoryClient();
  const rows = await client.models();
  if (offline) rows[0]!.id = MOTION_MODEL_REGISTRY[0].id;
  const models = vi.spyOn(client, "models").mockRejectedValueOnce(new Error("Network error"));
  if (offline) models.mockRejectedValue(new Error("Network error"));
  const run = vi.spyOn(client, "run");
  const home = renderUI(<MotionHome client={client} />);
  await screen.findByText(/Couldn’t load makers.*default maker/);
  await submitVideo();
  home.unmount();
  renderUI(<MotionStudio client={client} id="1" />);
  await version(1);
  expect(run.mock.calls[0]?.[1].lineup).toEqual([{ model: rows[0]!.id, role: "maker" }]);
  expect(run).toHaveBeenCalledTimes(1);
});

it("doesn't silently switch makers if availability changes during upload", async () => {
  const client = memoryClient();
  const rows = await client.models();
  const run = vi.spyOn(client, "run");
  const home = renderUI(<MotionHome client={client} />);
  await screen.findByLabelText("Maker");
  change("Maker", "codex");
  await submitVideo();
  home.unmount();
  rows[1]!.available = false;
  renderUI(<MotionStudio client={client} id="1" />);
  expect((await screen.findByRole("alert")).textContent).toMatch(/Codex.*no longer available/);
  expect(run).not.toHaveBeenCalled();
});

it("stops the active seat, ignores late events and retries the same request", async () => {
  const client = await open();
  const stop = vi.spyOn(client, "stop");
  const run = vi.spyOn(client, "run").mockImplementationOnce(async (_, __, on, signal, started) => {
    started?.("loop2");
    on({ type: "phase", phase: "Measuring" });
    await new Promise(resolve => signal.addEventListener("abort", resolve));
    on({ type: "error", code: "late", message: "late error" });
  });
  change(ask, "Try a spring");
  click("Ask");
  expect(screen.getByRole("status").textContent).toContain("Measuring");
  click("Stop");
  await screen.findByRole("button", { name: "Retry" });
  expect(stop).toHaveBeenCalledWith("1", "loop2");
  expect(document.activeElement).toBe(field(ask));
  expect(run.mock.calls[0]?.[3].aborted).toBe(true);
  expect(screen.queryByText(/late error/)).toBeNull();
  click("Retry");
  await version(2);
  expect(run.mock.calls[1]?.[1]).toEqual(run.mock.calls[0]?.[1]);
});

it.each(["automatic", "reopened", "failed"])("handles %s progress when the run ends", async mode => {
  const client = await open();
  const run = client.run;
  let finish!: () => void;
  vi.spyOn(client, "run").mockImplementationOnce(async (id, input, on, signal) => {
    on({ type: "phase", phase: "Measuring" });
    await new Promise<void>(resolve => { finish = resolve; });
    if (mode === "failed") throw new Error("Couldn’t measure the clip.");
    await run(id, input, on, signal);
  });
  const progress = () => screen.queryByRole("heading", { name: "Progress" });
  change(ask, "Move the card");
  click("Ask");
  expect(progress()).toBeTruthy();
  if (mode !== "automatic") {
    click("Close panel");
    expect(progress()).toBeNull();
    if (mode === "reopened") click("Show progress");
  }
  finish();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull());
  if (mode === "failed") {
    expect(progress()).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/Couldn’t measure the clip.*retry/);
    expect(button("Retry")).toBeTruthy();
    return;
  }
  await version(2);
  if (mode === "automatic") {
    expect(progress()).toBeNull();
    click("Show progress");
  }
  expect(progress()).toBeTruthy();
  expect(screen.getByText("Version 2 stored")).toBeTruthy();
  click("Close panel");
  expect(progress()).toBeNull();
  expect(document.activeElement).toBe(field(ask));
});

it("replaces the active phase instead of accumulating steps", async () => {
  const client = await open();
  const run = holdRun(client);
  change(ask, "Try a spring");
  click("Ask");
  run.emit({ type: "phase", phase: "Reading the measurements", atMs: 1000 });
  expect(screen.getByRole("status").textContent).toBe("Reading the measurements");
  run.emit({ type: "phase", phase: "Looking at the video", atMs: 9000 });
  expect(screen.getByRole("status").textContent).toBe("Looking at the video");
  expect(screen.queryByText("Reading the measurements")).toBeNull();
  run.emit({ type: "error", code: "failed", message: "Nothing was handed in", atMs: 200_000 });
  await run.finish();
  expect(screen.getByRole("alert").textContent).toContain("Nothing was handed in");
});

it("leaves Try for another version, a run, loop or speed and a piece that is gone, and stays for new addresses of the same version", async () => {
  const client = await open();
  await client.edit("1", { baseRevision: 1, edit: { op: "offset", parts: ["title"], by: { x: 1, y: 0 } } });
  cleanup();
  renderUI(<MotionStudio id="1" client={client} />);
  await version(2);
  const tried = () => screen.queryByLabelText("Component to try");
  const start = () => { click("Try it"); expect(tried()).toBeTruthy(); };
  start(); click("Loop"); expect(tried()).toBeNull();
  start(); change("Playback speed", "0.25"); expect(tried()).toBeNull();
  start(); click(/^V1 ·/); await screen.findByText("Viewing version 1"); expect(tried()).toBeNull();
  click(/^V2 ·/); await waitFor(() => expect(screen.queryByText("Viewing version 1")).toBeNull());

  // A frame that couldn't load asks for fresh addresses: still the same version.
  const { reply } = connect();
  start();
  const read = vi.spyOn(client, "version");
  reply({ type: "error", message: "The picture is gone." });
  await waitFor(() => expect(read).toHaveBeenCalled());
  await act(async () => {});
  expect(tried()).toBeTruthy();

  // A version that is saved but can't be read leaves nothing to try, and Try is not on again when it can.
  read.mockRejectedValueOnce(new Error("offline"));
  click("Undo");
  await screen.findByText("Your component will appear here.");
  expect(tried()).toBeNull();
  click("Reload");
  await waitFor(() => expect(screen.queryByText("Your component will appear here.")).toBeNull());
  expect(tried()).toBeNull();

  start();
  const run = holdRun(client);
  change(ask, "Slower"); click("Ask");
  await waitFor(() => expect(button("Stop")).toBeTruthy());
  expect(tried()).toBeNull();
  await run.finish();
});

it("says in Try that reduced motion was switched on or off meanwhile", async () => {
  const query = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => query);
  await open();
  click("Try it");
  for (const on of [true, false]) {
    act(() => { query.matches = on; query.dispatchEvent(new Event("change")); });
    expect(!!screen.queryByText(/Reduced motion is on/)).toBe(on);
    expect(button(on ? "Reset" : "Replay")).toBeTruthy();
  }
});

it("reloads a newer base on a stale event and preserves the typed instruction", async () => {
  const client = await open();
  await client.edit("1", { baseRevision: 1, edit: { op: "offset", parts: ["title"], by: { x: 1, y: 0 } } });
  const run = vi.spyOn(client, "run").mockImplementationOnce(async (_, __, on) => {
    on({ type: "error", code: "stale", message: "Newer project" });
  });
  change(ask, "Ease out");
  click("Ask");
  await version(2);
  expect((field(ask) as HTMLTextAreaElement).value).toBe("Ease out");
  expect(screen.getByRole("alert").textContent).toContain("project changed");
  click("Retry");
  await version(3);
  expect(run.mock.calls[1]?.[1].baseRevision).toBe(2);
});

const miss = { verdict: "miss" as const, matched: 5, total: 5, unmeasured: 0, notes: ["The shadow is softer."] };
const pass = { ...miss, verdict: "pass" as const, notes: [] };
const measuring = { type: "phase", phase: "Measuring the match with the video" } as const;

it("puts the measured verdict before even a perfect move count and handles footage", () => {
  expect(scoreText(null)).toBe("Match not checked yet");
  expect(scoreText(null, true)).toBe("Measuring the match…");
  expect(scoreText({ ...miss, total: 0, matched: 0 })).toBe("Doesn’t match yet · No moves to compare");
  expect(scoreText(pass)).toBe("Matches · 5 of 5 moves matched");
  expect(scoreText(miss)).toBe("Doesn’t match yet · 5 of 5 moves matched");
  expect(scoreText({ ...miss, verdict: "not_fully_measured" })).toBe("Not fully measured · 5 of 5 moves matched");
  expect(scoreText({ ...miss, matched: 9, total: 11, unmeasured: 2 })).toBe("Doesn’t match yet · 9 of 11 moves matched · 2 unmeasured");
  expect(scoreText({ ...miss, verdict: "not_fully_measured", total: 0, matched: 0 })).toBe("Not fully measured · Nothing to measure");
});

it("keeps the verdict visible and names the full measurement when counts move into the panel", async () => {
  const client = memoryClient(), read = client.open;
  const notes = Array.from({ length: 10 }, (_, i) =>
    `Label ${i + 1}, fades in at 3.97 to 4.19 s: could not be read. The picture fits almost as well a little earlier or later.`);
  const score = { verdict: "not_fully_measured" as const, matched: 15, total: 16, unmeasured: 1, notes };
  client.open = async id => {
    const project = await read(id);
    return { ...project, versions: project.versions.map(v => ({ ...v, score })) };
  };
  await open(client);
  const counts = "15 of 16 moves matched · 1 unmeasured";
  const label = button(`Not fully measured · ${counts}`);
  expect(within(label).getByText("Not fully measured")).toBeTruthy();
  expect(within(label).getByText(`· ${counts}`).classList.contains("hidden")).toBe(true);
  fireEvent.click(label);
  const panel = within(screen.getByRole("region", { name: "Measurement" }));
  expect(panel.getByRole("heading").textContent).toBe(counts);
  expect(panel.getAllByRole("listitem").map(item => item.textContent)).toEqual(notes);
  click("Close panel");
  expect(document.activeElement).toBe(label);
});

it("explains why the maker cannot audit and offers another round only with an auditor", async () => {
  const client = await open();
  const run = vi.spyOn(client, "run");
  click(/Lineup/);
  expect(value("Auditor")).toBe("");
  expect((within(field("Auditor")).getByRole("option", { name: /Claude.*own work/ }) as HTMLOptionElement).disabled).toBe(true);
  expect(screen.queryByText("Allow a second fix round")).toBeNull();
  change("Auditor", "codex");
  click("Allow a second fix round");
  change(ask, "Slower");
  click("Ask");
  await version(2);
  expect(run.mock.calls[0]?.[1].fixRounds).toBe(2);
});

it("keeps the report visible and says that the match was not checked", async () => {
  const spec = card();
  spec.report.notRecreated = [{ what: "Dissolve", why: "The frames were blurred" }];
  await open(memoryClient(spec));
  click("1 thing not recreated");
  const report = within(screen.getByRole("region", { name: "Recreation report" }));
  expect(report.getAllByRole("heading").map(h => h.textContent)).toEqual(["Not recreated", "Dissolve", "Recreated"]);
  expect(report.getByText("The frames were blurred")).toBeTruthy();
  expect(report.getByText("The card").closest("li")).toBeTruthy();
  expect(screen.getByText(/Match not checked yet/)).toBeTruthy();
  expect(screen.queryByText(/pass/i)).toBeNull();
});

it("excludes DeepSeek from auditing even if advertised and explains its time limit", async () => {
  const client = await open();
  const models = await client.models();
  models.find(m => m.id === "deepseek")!.roles.push("auditor");
  fireEvent.click(screen.getByText(/Lineup/));
  expect(screen.getByText(/can’t audit.*20 minutes/)).toBeTruthy();
  expect(within(field("Auditor")).queryByText("DeepSeek")).toBeNull();
});

function connect() {
  const frame = field("Running component") as HTMLIFrameElement;
  const source = frame.contentWindow!;
  const outbound = vi.spyOn(source, "postMessage").mockImplementation(() => {});
  fireEvent.load(frame);
  const latest = (type: string) => outbound.mock.calls.map(c => c[0]).findLast(m => m.type === type);
  const channel = latest("init").channel;
  function reply(data: object, sender: Window = source) {
    act(() => { window.dispatchEvent(new MessageEvent("message", { source: sender, data: { channel, ...data } })); });
  }
  reply({ type: "ready" });
  const surface = screen.getByTestId("motion-surface");
  vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 150));
  function press(shiftKey = false, pointerType = "mouse") {
    fireEvent.pointerDown(surface, { clientX: 30, clientY: 30, button: 0, pointerId: 1, isPrimary: true, pointerType, shiftKey });
    return { type: "hit", ticket: latest("hit").ticket };
  }
  function release(dx = 0) {
    fireEvent.pointerUp(surface, { clientX: 30 + dx, clientY: 30, pointerId: 1 });
  }
  function hit(id: string, shiftKey = false, dx = 0) {
    const message = press(shiftKey);
    reply({ ...message, id });
    release(dx);
  }
  return { frame, reply, press, release, hit, latest, channel };
}

it("uses a sandbox, rejects hostile messages and invalidates the channel on load", async () => {
  await open();
  const { frame, press, release, reply, channel, latest } = connect();
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.srcdoc).toContain('"reducedMotion":"ignore"');
  const message = press();
  reply({ ...message, id: "title" }, window);
  reply({ ...message, id: "title", channel: "other" });
  reply({ ...message, id: "title.0" });
  reply({ ...message, id: "__proto__" });
  reply({ type: "bounds", seq: latest("seek").seq, hover: "title", boxes: [{ id: "title", width: Infinity }] });
  release();
  expect(screen.queryByLabelText(scoped)).toBeNull();
  fireEvent.load(frame);
  expect(latest("init").channel).not.toEqual(channel);
  reply({ ...press(), id: "title" });
  release();
  expect(screen.queryByLabelText(scoped)).toBeNull();
  expect(() => buildPreview({ spec: { ...card(), html: "<script>alert(1)</script>" }, urls: {} })).toThrow();
});

it("selects progressively, adds with shift, clears with Escape and provides named keyboard buttons", async () => {
  const client = await open();
  const { hit } = connect();
  hit("label-a");
  expect(screen.getByRole("heading", { name: "Row a" })).toBeTruthy();
  hit("label-a");
  expect(screen.getByRole("heading", { name: "Label a" })).toBeTruthy();
  hit("title", true);
  expect(screen.getByRole("heading", { name: "Label a, title" })).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByLabelText(scoped)).toBeNull();
  fireEvent.click(screen.getByText(/Parts ·/));
  const button = screen.getByRole("button", { name: "title" });
  button.focus();
  expect(document.activeElement).toBe(button);
  fireEvent.click(button, { detail: 0 });
  const run = vi.spyOn(client, "run");
  change(scoped, "Move it");
  click("Ask");
  await version(2);
  expect(run.mock.calls[0]?.[1].selection).toEqual(["title"]);
  expect((await client.version("1", 2)).spec.offsets).toEqual({ title: { x: 1, y: 0 } });
});

it("edits only one split member, undoes the edit and restores a version as a new one", async () => {
  const client = await open(memoryClient(ad()));
  const { hit } = connect();
  hit("headline.3");
  expect(screen.getByRole("heading", { name: "headline" })).toBeTruthy();
  hit("headline.3");
  expect(screen.queryByLabelText(/Stagger/)).toBeNull();
  expect((field("Distance") as HTMLInputElement).value).toBe("60");
  change("Distance", "120");
  enter("Distance");
  await version(2);
  const changed = (await client.version("1", 2)).spec;
  expect(changed.tracks.find(t => "part" in t.target && t.target.part === "headline.3")?.keys[0]?.v).toBe(120);
  expect(changed.tracks[0]?.target).toEqual({ group: "headline", except: ["headline.3"] });
  click("Undo");
  await version(3);
  expect((await client.version("1", 3)).spec).toEqual((await client.version("1", 1)).spec);
  click(/^V2 ·/);
  await screen.findByText("Viewing version 2");
  click("Restore as new version");
  await version(4);
  expect((await client.version("1", 4)).spec).toEqual(changed);
});

it("scales drags into document pixels only from three screen pixels", async () => {
  const client = await open();
  const { hit } = connect();
  const edit = vi.spyOn(client, "edit");
  hit("title", false, 2);
  expect(edit).not.toHaveBeenCalled();
  hit("title", false, 3);
  await version(2);
  expect((await client.version("1", 2)).spec.offsets).toEqual({ title: { x: 6, y: 0 } });
});

it("steps and scrubs both sides without autoplay under reduced motion", async () => {
  await open();
  const { latest } = connect();
  const reference = field("Reference video") as HTMLVideoElement;
  expect(reference.play).not.toHaveBeenCalled();
  click("Next frame");
  expect(reference.currentTime).toBe(0.04);
  expect(latest("seek").t).toBe(40);
  change("Playhead", "545");
  expect(reference.currentTime).toBe(0.545);
  expect(latest("seek").t).toBe(545);
  click(/Ready/);
  expect(reference.currentTime).toBe(1);
  expect(latest("seek").t).toBe(1000);
});

it("rebrands without changing tracks and renders both engine exports", async () => {
  const client: MotionStudioClient = await open(memoryClient(ad()));
  fireEvent.click(screen.getByText(/Brand ·/));
  change("Name", "New name");
  click("Apply brand");
  await version(2);
  const { spec } = await client.version("1", 2);
  expect(spec.brand?.name).toBe("New name");
  expect(spec.tracks).toEqual(ad().tracks);
  for (const kind of ["react", "html"] as const) expect((await client.exportFile("1", 2, kind, () => {}, signal())).size).toBeGreaterThan(1000);
});

it("offers the piece's own colours for a rebrand when it names no brand", async () => {
  const client: MotionStudioClient = await open();
  expect((await client.version("1", 1)).spec.brand).toBeUndefined();
  click("Brand");
  const [first] = screen.getAllByLabelText(/^Colour · 1/) as HTMLInputElement[], old = first!.value;
  fireEvent.change(first!, { target: { value: "#2a9d8f" } });
  change("Name", "Marl");
  click("Apply brand");
  await version(2);
  const { spec } = await client.version("1", 2);
  expect(old).toMatch(/^#/);
  expect(spec.brand).toMatchObject({ name: "Marl", colors: { "color-1": { value: "#2a9d8f" } } });
  expect(spec.tracks.map(t => t.keys.map(k => k.t))).toEqual(card().tracks.map(t => t.keys.map(k => k.t)));
});

it("keeps outlines relative to the stage and rejects geometry for an older time", async () => {
  await open();
  const { reply, latest, hit } = connect();
  const seq = latest("seek").seq;
  const bounds = { type: "bounds", seq, hover: "title", boxes: [{ id: "title", x: 40, y: 60, width: 200, height: 30 }] };
  reply(bounds);
  const outline = () => document.querySelector<HTMLElement>('[data-outline="title"]');
  expect(outline()?.style.left).toBe("10%");
  expect(outline()?.style.top).toBe("20%");
  hit("title");
  expect(latest("watch").ids).toEqual(["title"]);
  click("Next frame");
  reply({ ...bounds, boxes: [] });
  expect(outline()?.style.width).toBe("50%");
  reply({ ...bounds, seq: latest("seek").seq, hover: null, boxes: [] });
  expect(outline()).toBeNull();
});

it("uploads media only for an owned slot and includes it in the engine export", async () => {
  const client = await open();
  const { hit } = connect();
  hit("photo");
  expect(field("Replace media")).toBeTruthy();
  const file = new File([new Uint8Array(readFileSync("public/brand/models/google-gemini.png"))], "photo.png", { type: "image/png" });
  fireEvent.change(field("Replace media"), { target: { files: [file] } });
  await version(2);
  const result = await client.version("1", 2);
  expect(result.spec.slots[0]).toMatchObject({ media: { root: "store" }, provenance: { from: "user" } });
  expect(result.urls["slot:photo"]).toBeTruthy();
  expect((await client.exportFile("1", 2, "html", () => {}, signal())).size).toBeGreaterThan(1000);
});

it("says which pictures come from the reference, and after a rebrand that they are still the original's", async () => {
  const spec = ad(), media = { root: "store" as const, path: "uploads/cut.png" };
  spec.html = spec.html.replace("</div>", '<img data-part="shot" data-slot="shot"></div>');
  spec.styles.shot = { position: "absolute", left: 0, top: 0, width: 40, height: 40 };
  spec.slots.push({ id: "shot", kind: "image", media, alt: "A plant", provenance: { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } } });
  spec.report.reused = [{ what: "The plant", slot: "shot" }];
  const inner = memoryClient(spec), client = { ...inner, version: async (id: string, n: number) => {
    const v = await inner.version(id, n);
    return { ...v, urls: { "slot:shot": "data:image/png;base64,AAAA", ...v.urls } };
  } };
  await open(client);
  click("Recreation report");
  const report = within(screen.getByRole("region", { name: "Recreation report" }));
  expect(report.getAllByRole("heading").map(h => h.textContent)).toEqual(["Reused from the original", "Recreated"]);
  expect(report.getByText("The plant")).toBeTruthy();
  expect(report.queryByText(/shot/)).toBeNull();
  click("Close panel");
  connect().hit("shot");
  expect(screen.getByText("From the reference")).toBeTruthy();
  expect(screen.getByText("Replace")).toBeTruthy();
  await act(async () => { await client.edit("1", { baseRevision: 1, edit: { op: "rebrand", name: "Marl" } }); });
  cleanup();
  renderUI(<MotionStudio id="1" client={client} />);
  await version(2);
  connect().hit("shot");
  expect(screen.getByText("Still the original’s")).toBeTruthy();
  fireEvent.change(field("Replace media"), { target: { files: [new File([new Uint8Array([1])], "mine.png", { type: "image/png" })] } });
  await version(3);
  expect(screen.queryByText("Still the original’s")).toBeNull();
  expect(screen.getByText("Replace")).toBeTruthy();
});

it("keeps all technical remarks inside the closed report disclosure, even for a known slot", async () => {
  const spec = ad();
  spec.html = spec.html.replace("</div>", '<img data-part="shot" data-slot="shot"></div>');
  spec.styles.shot = { position: "absolute", left: 0, top: 0, width: 40, height: 40 };
  spec.slots.push({ id: "shot", kind: "image", media: { root: "store", path: "uploads/cut.png" }, alt: "A plant", provenance: { from: "user" } });
  const inner = memoryClient(spec);
  await open({ ...inner,
    open: async (id: string) => {
      const p = await inner.open(id);
      return { ...p, versions: p.versions.map(v => ({ ...v, warnings: ['slot "shot": it will look soft', 'the font "Quill" cannot travel'] })) };
    },
    version: async (id: string, n: number) => { const v = await inner.version(id, n); return { ...v, urls: { "slot:shot": "data:image/png;base64,AAAA", ...v.urls } }; },
  });
  const hidden = () => {
    expect(screen.queryByText(/"Quill"|look soft/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Technical notes/ })).toBeNull();
  };
  expect(screen.queryByRole("heading", { name: "Progress" })).toBeNull();
  hidden();
  for (const panel of [/Parts ·/, /Lineup/, /Brand ·/, "Pictures for the look"]) {
    click(panel);
    hidden();
    click("Close panel");
  }
  connect().hit("shot");
  hidden();
  click("Clear selection");
  change(ask, "Adjust spacing");
  click("Ask");
  expect(screen.getByRole("heading", { name: "Progress" })).toBeTruthy();
  hidden();
  await version(2);
  await waitFor(() => expect(screen.queryByRole("heading", { name: "Progress" })).toBeNull());
  click("Recreation report");
  const notes = "Technical notes (2)";
  expect(button(notes).getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText(/"Quill"|look soft/)).toBeNull();
  click(notes);
  expect(button(notes).getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText(/look soft/)).toBeTruthy();
  expect(screen.getByText(/"Quill"/)).toBeTruthy();
  click("Close panel");
  click("Recreation report");
  expect(button(notes).getAttribute("aria-expanded")).toBe("false");
});

it("keeps a stale selection edit in the field and refuses to undo an older base", async () => {
  const client = await open();
  const { hit } = connect();
  hit("title");
  expect((field("Copy") as HTMLTextAreaElement).value).toBe("Today & later");
  change("Copy", "New heading");
  await client.edit("1", { baseRevision: 1, edit: { op: "offset", parts: ["photo"], by: { x: 0, y: 4 } } });
  enter("Copy");
  await version(2);
  expect((field("Copy") as HTMLTextAreaElement).value).toBe("New heading");
  await expect(client.undo("1", 1)).rejects.toMatchObject({ code: "stale" });
  enter("Copy");
  await version(3);
  const { spec } = await client.version("1", 3);
  expect(spec.html).toContain("New heading");
  expect(spec.offsets.photo?.y).toBe(4);
});

it("shows a run failure and retries with the chosen auditor", async () => {
  const client = await open();
  const run = vi.spyOn(client, "run").mockRejectedValueOnce(new Error("Maker unavailable."));
  change(ask, "Move more slowly");
  fireEvent.click(screen.getByText(/Lineup/));
  change("Auditor", "codex");
  click("Ask");
  expect((await screen.findByRole("alert")).textContent).toMatch(/Maker unavailable.*retry/);
  click("Retry");
  await version(2);
  expect(run.mock.calls[1]?.[1].lineup).toEqual([{ model: "claude", role: "maker" }, { model: "codex", role: "auditor" }]);
});

const value = (label: string) => (field(label) as HTMLInputElement).value;
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;

it("keeps property and brand drafts across Escape, selection, drag, history and runs", async () => {
  await open(memoryClient(ad()));
  const frame = connect();
  frame.hit("headline");
  change("Copy", "Draft headline");
  fireEvent.keyDown(field("Copy"), { key: "Escape" });
  expect(value("Copy")).toBe("Go slow");
  change("Copy", "Draft headline");
  fireEvent.keyDown(window, { key: "Escape" });
  click(/Brand ·/);
  expect(button("Apply brand").disabled).toBe(true);
  expect(screen.getByText(/logo is text/)).toBeTruthy();
  expect(value("Copy · logo")).toBe("Pebble");
  change("Name", "Draft company");
  frame.hit("kicker");
  expect(value("Copy")).toBe("New from Pebble");
  frame.hit("headline");
  frame.hit("headline", false, 4);
  await version(2);
  expect(value("Copy")).toBe("Draft headline");
  click(/^V1 ·/);
  await screen.findByText("Viewing version 1");
  click("Back to latest");
  await screen.findByLabelText(scoped);
  change(scoped, "Adjust timing");
  click("Ask");
  await version(3);
  expect(value("Copy")).toBe("Draft headline");
  click(/Brand ·/);
  expect(value("Name")).toBe("Draft company");
});

it("lets touch swipes scroll until the hit part is selected", async () => {
  const client = await open();
  const edit = vi.spyOn(client, "edit");
  const { reply, press, release, hit } = connect();
  const swipe = (id: string) => { reply({ ...press(false, "touch"), id }); release(12); };
  swipe("title");
  hit("photo");
  swipe("title");
  expect(edit).not.toHaveBeenCalled();
  swipe("photo");
  await version(2);
  expect(edit.mock.calls[0]?.[1].edit).toMatchObject({ parts: ["photo"], by: { x: 24 } });
});

it("keeps the request with Retry when nothing is stored or the refreshed version fails", async () => {
  const client = await open();
  vi.spyOn(client, "run").mockImplementationOnce(async (_, __, on) => on({ type: "done", check: null }));
  change(ask, "Keep this");
  click("Ask");
  await screen.findByText(/No new version/);
  expect(value(ask)).toBe("Keep this");
  expect(button("Retry")).toBeTruthy();
});

it("offers Reload instead of a second run when only the preview of a good run failed", async () => {
  const client = await open(), run = vi.spyOn(client, "run");
  vi.spyOn(client, "version").mockRejectedValueOnce(new Error("Cannot read the result.")).mockRejectedValueOnce(new Error("Cannot read the result."));
  change(ask, "Only once");
  click("Ask");
  await screen.findByText(/Cannot read the result/);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull());
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(value(ask)).toBe("");
  click("Reload");
  await version(2);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(run).toHaveBeenCalledTimes(1);
});

it("doesn't offer a second run while the outcome of a cut one is unknown", async () => {
  const client = await open();
  vi.spyOn(client, "run").mockRejectedValueOnce(new Error("Network error"));
  vi.spyOn(client, "open").mockRejectedValueOnce(new Error("Network error"));
  change(ask, "Keep this");
  click("Ask");
  await screen.findByText(/Couldn’t open this version/);
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(value(ask)).toBe("Keep this");
  click("Reload");
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

async function launched(client: MotionStudioClient) {
  const home = renderUI(<MotionHome client={client} />);
  await screen.findByLabelText("Maker");
  fireEvent.drop(field("Reference video"), { dataTransfer: { files: [video()] } });
  change("What should it recreate?", "The older request");
  click("Make component");
  await waitFor(() => expect(push).toHaveBeenCalledWith("/motion/1"));
  home.unmount();
  let ready!: () => void;
  const models = client.models;
  client.models = async () => { await new Promise<void>(resolve => { ready = resolve; }); return models(); };
  renderUI(<MotionStudio client={client} id="1" />);
  await screen.findByLabelText("What should it recreate?");
  return () => act(async () => ready());
}

it("starts by itself with the request as it was edited meanwhile", async () => {
  const client = memoryClient(), run = vi.spyOn(client, "run"), ready = await launched(client);
  change("What should it recreate?", "The newer request");
  await ready();
  await version(1);
  expect(run.mock.calls[0]?.[1].instruction).toBe("The newer request");
});

it("starts by itself only once the look pictures are in", async () => {
  const client = memoryClient(), run = vi.spyOn(client, "run"), ready = await launched(client), add = client.addLook;
  let release!: () => void;
  client.addLook = async (...args) => { await new Promise<void>(resolve => { release = resolve; }); return add(...args); };
  click("Pictures for the look");
  fireEvent.change(screen.getByLabelText("Pictures for the look", { selector: "input" }), { target: { files: [new File([], "Look.png", { type: "image/png" })] } });
  await ready();
  expect(run).not.toHaveBeenCalled();
  await act(async () => release());
  await version(1);
  expect(run).toHaveBeenCalledTimes(1);
});

it("waits for the person when a look picture couldn't be added before the start", async () => {
  const client = memoryClient(), run = vi.spyOn(client, "run"), ready = await launched(client);
  vi.spyOn(client, "addLook").mockRejectedValueOnce(new Error("Offline"));
  click("Pictures for the look");
  fireEvent.change(screen.getByLabelText("Pictures for the look", { selector: "input" }), { target: { files: [still()] } });
  await screen.findByText(/Couldn’t change the pictures. Offline/);
  await ready();
  expect(run).not.toHaveBeenCalled();
  click("Make component");
  await version(1);
  expect(run).toHaveBeenCalledTimes(1);
});

it("keeps the reference and settings and swaps frames only after the new seek settles", async () => {
  await open();
  const first = connect();
  first.reply({ type: "settled", seq: first.latest("seek").seq });
  const video = field("Reference video");
  change("Playback speed", "1.5");
  click("Loop");
  change("Playhead", "800");
  first.hit("title");
  change("X", "18");
  field("X").focus();
  enter("X");
  await version(2);
  expect(document.activeElement).toBe(field("X"));
  expect(value("X")).toBe("18");
  expect(first.frame.isConnected).toBe(true);
  const next = connect();
  expect(next.latest("seek").t).toBe(800);
  next.reply({ type: "settled", seq: next.latest("seek").seq });
  expect(first.frame.isConnected).toBe(false);
  click("Undo");
  await version(3);
  expect(field("Reference video")).toBe(video);
  expect(value("Playback speed")).toBe("1.5");
  expect(button("Loop").getAttribute("aria-pressed")).toBe("false");
  expect(value("Playhead")).toBe("800");
  expect(button("Undo").disabled).toBe(true);
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
});

it.each([30, 29.97])("seeks inside reference frames at %s fps without rounding component time", async fps => {
  const client = memoryClient();
  const read = client.open;
  client.open = async id => {
    const project = await read(id);
    return { ...project, source: { ...project.source, fps, durationMs: 1000 } };
  };
  await open(client);
  const { latest } = connect();
  click("Next frame");
  const ref = field("Reference video") as HTMLVideoElement;
  expect(ref.currentTime).toBeGreaterThan(1 / fps);
  expect(ref.currentTime).toBeLessThan(2 / fps);
  expect(latest("seek").t).toBeCloseTo(1000 / fps);
  change("Playhead", "1900");
  expect(ref.currentTime).toBeCloseTo(1);
  expect(latest("seek").t).toBe(1900);
});

it("holds the shorter component and reissues a media URL only once before disabling Play", async () => {
  const client = memoryClient();
  const read = client.open;
  client.open = async id => {
    const project = await read(id);
    return { ...project, source: { ...project.source, durationMs: 5000 } };
  };
  await open(client);
  const load = vi.spyOn(client, "version");
  const first = connect();
  change("Playhead", "4000");
  expect(first.latest("seek").t).toBe(2000);
  const failure = { type: "error", message: "The video cannot load." };
  first.reply(failure);
  await waitFor(() => expect(field("Running component")).not.toBe(first.frame));
  connect().reply(failure);
  expect(button("Play").disabled).toBe(true);
  click("Play");
  expect(screen.getByText(/video cannot load/)).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(1);
});

it("previews live movement, cancels on Escape or a return to origin and reverts on refusal", async () => {
  const client = await open();
  const { press, release, reply, latest } = connect();
  const edit = vi.spyOn(client,"edit").mockRejectedValue(new Error("Move refused"));
  function start() {
    reply({ ...press(), id: "title" });
    fireEvent.pointerMove(screen.getByTestId("motion-surface"), { pointerId: 1, clientX: 45, clientY: 30 });
    expect(latest("offset")).toMatchObject({ ids: ["title"], x: 30, y: 0 });
  }
  start();
  fireEvent.keyDown(window, { key: "Escape" });
  release(20);
  expect(latest("offset").ids).toEqual([]);
  start();
  release();
  expect(edit).not.toHaveBeenCalled();
  start();
  release(15);
  await screen.findByText(/Move refused/);
  expect(latest("offset").ids).toEqual([]);
});

it("serializes a drag behind a save with the new revision", async () => {
  const client = await open();
  const { hit } = connect();
  const original = client.edit;
  let releaseHold!: () => void; const hold = { promise: new Promise<void>(r => { releaseHold = r; }), resolve: () => releaseHold() };
  const edit = vi.spyOn(client, "edit").mockImplementationOnce(async (...args) => {
    await hold.promise;
    return original(...args);
  });
  hit("title",false,5);
  hit("title",false,8);
  hold.resolve();
  await version(3);
  expect(edit.mock.calls.map(c => c[1].baseRevision)).toEqual([1,2]);
  expect((await client.version("1",3)).spec.offsets.title?.x).toBe(26);
});

it("allows a jump to a hidden part, shows real easing, mixed timing and split names", async () => {
  await open(memoryClient(ad()));
  const { hit, latest } = connect();
  hit("price");
  click("Jump to first appearance");
  expect(latest("seek").t).toBe(2000);
  hit("headline");
  expect((field("Duration") as HTMLInputElement).placeholder).toBe("Mixed");
  expect(value("Easing")).toBe("");
  hit("headline.3");
  expect(screen.getByRole("heading", { name: "l · headline 4" })).toBeTruthy();
  click("Clear selection");
  expect(document.activeElement).toBe(field(ask));
  click(/Parts ·/);
  const first = button("open");
  first.focus();
  fireEvent.keyDown(first,{key:"ArrowDown"});
  expect(document.activeElement).toBe(button("kicker"));
});

it("reads changing words at time and does not offer a child background on the wrapper", async () => {
  const spec = card();
  delete spec.styles.card!.background;
  spec.styles.title!.background = card().styles.card!.background;
  await open(memoryClient(spec));
  const { hit } = connect();
  hit("count");
  expect(value("Copy")).toBe("0");
  change("Playhead","1200");
  expect(value("Copy")).toBe("1");
  hit("card");
  expect(screen.queryByLabelText("Fill")).toBeNull();
  expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
});

it("reattaches to a shortened replay without phases or waiting, blocks movement and seeks findings until an edit", async () => {
  const client = memoryClient();
  const read = client.open;
  let releaseHold!: () => void; const hold = { promise: new Promise<void>(r => { releaseHold = r; }), resolve: () => releaseHold() };
  const input: RunInput = { ...initial, baseRevision: 1, fixRounds: 2, lineup: [...initial.lineup, { role: "auditor", model: "codex" }] };
  let live = true;
  client.open = async id => ({ ...await read(id), run: live ? { id: "loop1", input, startedAt: Date.now() } : null });
  const follow = vi.spyOn(client, "follow").mockImplementation(async (id, _, on, signal) => {
    await hold.promise;
    live = false;
    on({ ...working, status: "Done" });
    await client.run(id, input, e => { if (e.type === "version") on(e); }, signal);
    on({ ...checking, status: "Done" });
    on({type:"audit",revision:2,verdict:"fix",summary:"Check the placement."});
    on({type:"finding",revision:2,n:1,part:"title",t:432.1,issue:"Off centre",fix:"Move right"});
    on({type:"done",check:"open"});
  });
  await open(client);
  await screen.findByText(/Editing is paused/);
  const edit = vi.spyOn(client,"edit");
  connect().hit("title", false, 4);
  expect(edit).not.toHaveBeenCalled();
  hold.resolve();
  await version(2);
  expect(follow).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull());
  click(/Lineup/);
  expect(value("Auditor")).toBe("codex");
  expect(button("Allow a second fix round").getAttribute("aria-pressed")).toBe("true");
  click(/^Audit · Codex found 1 difference$/);
  click(/0.432 s.*Off centre/);
  expect(value("Playhead")).toBe("432.1");
  change("X","7");
  enter("X");
  await version(3);
  expect(screen.queryByText(/Off centre|Finished/)).toBeNull();
});

it("rejects blob URLs for sandbox media", () => {
  const spec = card();
  Object.assign(spec.slots[0]!, { media: { root: "store", path: "file.png" } });
  expect(() => buildPreview({spec,urls:{"slot:photo":"blob:expired"}})).toThrow(/blob links/);
});

it("renders named and legacy tiles from summaries alone, falling back to the first frame", async () => {
  const client = memoryClient();
  const load = vi.spyOn(client, "open");
  client.list = async () => [
    { mode: "recreate" as const, id: "1", revision: 0, title: "Recreate the…", request: "Recreate the title",
      source: { name: "Summer.mov", url: "/summer.mov", poster: null, durationMs: 5000 } },
    { mode: "recreate" as const, id: "legacy", revision: 2, title: "Match the…", request: "Match the reveal",
      source: { url: "/legacy.mov", poster: null, durationMs: 7727 } },
    { mode: "recreate" as const, id: "autumn", revision: 4, title: "Autumn", request: "Repeat the zoom",
      source: { url: "/autumn.mp4", poster: "/autumn.jpg", durationMs: 5000 } },
  ];
  renderUI(<MotionHome client={client} />);
  const draft = await screen.findByRole("link", { name: /Summer.mov.*Draft.*Recreate the title/ });
  expect(draft.getAttribute("href")).toBe("/motion/1");
  const frame = draft.querySelector("video")!;
  expect(frame.getAttribute("src")).toMatch(/^\/summer\.mov/);
  expect([frame.preload, frame.muted, frame.autoplay, frame.playsInline]).toEqual(["metadata", true, false, true]);
  const legacy = screen.getByRole("link", { name: /Video · 0:08.*Version 2.*Match the reveal/ });
  expect(legacy.querySelector("video")?.getAttribute("src")).toMatch(/^\/legacy\.mov/);
  const tile = screen.getByRole("link", { name: /Autumn.*Version 4.*Repeat the zoom/ });
  expect(tile.querySelector("video")).toBeNull();
  const poster = tile.querySelector("img")!;
  expect(poster.getAttribute("src")).toBe("/autumn.jpg");
  fireEvent.error(poster);
  expect(tile.querySelector("video")?.getAttribute("src")).toMatch(/^\/autumn\.mp4/);
  expect(load).not.toHaveBeenCalled();
});

it.each([["River.mov", "River.mov"], [undefined, "List card"]])("prefers a video or component name over a shortened request (%s)", async (name, title) => {
  const client = memoryClient();
  const read = client.open;
  client.open = async id => {
    const p = await read(id);
    return { ...p, id: "river", title: "Recreate this…", request: "Recreate this scene", source: { ...p.source, name } };
  };
  await open(client);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(title);
  expect(screen.getByText("Recreate this scene")).toBeTruthy();
});

it("shows list loading and empty states and previews a drop outside the picker", async () => {
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static override createObjectURL() { return "blob:local-file"; }
    static override revokeObjectURL = revoke;
  });
  const home = renderUI(<MotionHome client={memoryClient()} />);
  expect(screen.getByRole("status").textContent).toMatch(/Loading projects/);
  await screen.findByText(/first project/);
  fireEvent.drop(document.body, { dataTransfer: { files: [video()] } });
  expect(field("First frame").getAttribute("src")).toBe("blob:local-file");
  home.unmount();
  expect(revoke).toHaveBeenCalledWith("blob:local-file");
});

it("keeps the shared clock moving beyond the reference and loops without starting a second clock", async () => {
  const client = memoryClient();
  const read = client.open;
  client.open = async id => {
    const project = await read(id);
    return { ...project, source: { ...project.source, durationMs: 1000 } };
  };
  await open(client);
  const { reply, latest } = connect();
  const reference = field("Reference video") as HTMLVideoElement;
  vi.spyOn(reference, "readyState", "get").mockReturnValue(4);
  let tick!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { tick = callback; return 1; });
  let now = performance.now();
  const settle = () => reply({ type: "settled", seq: latest("seek").seq });
  change("Playhead", "950");
  settle();
  click("Play");
  for (let i = 0; i < 4; i++) {
    act(() => tick(now += 250));
    settle();
    expect(latest("seek").t).toBeGreaterThan(1000);
    expect(reference.currentTime).toBeCloseTo(1);
  }
  act(() => tick(now += 250));
  expect(latest("seek").t).toBe(0);
  expect(reference.currentTime).toBe(0);
  expect(reference.play).not.toHaveBeenCalled();
});

it("skips a same-render edit after a failed write and allows a fresh retry", async () => {
  const client = await open();
  const edit = vi.spyOn(client, "edit").mockRejectedValueOnce(new Error("Write refused"));
  connect().hit("title");
  change("X", "10");
  change("Y", "20");
  await act(async () => { enter("X"); enter("Y"); });
  expect(edit).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alert").textContent).toContain("Write refused");
  expect(value("Y")).toBe("20");
  enter("Y");
  await version(2);
  expect((await client.version("1", 2)).spec.offsets.title).toEqual({ x: 0, y: 20 });
});

it("uses the latest queued base for undo and restore, keeping the chosen restore source", async () => {
  const client = await open();
  const undo = vi.spyOn(client, "undo"), restore = vi.spyOn(client, "restore");
  connect().hit("title");
  change("X", "10");
  enter("X");
  await version(2);
  change("Y", "20");
  await act(async () => { enter("Y"); click("Undo"); });
  expect(undo).toHaveBeenCalledWith("1", 3);
  expect((await client.version("1", 4)).spec.offsets.title).toEqual({ x: 10, y: 0 });
  click(/^V1 ·/);
  await screen.findByText("Viewing version 1");
  await act(async () => { click("Restore as new version"); click("Restore as new version"); });
  expect(restore.mock.calls).toEqual([["1", 1, 4], ["1", 1, 5]]);
  expect((await client.version("1", 6)).spec.offsets).toEqual({});
});

it("steps back through the edit stack without undoing an undo", async () => {
  const client = await open();
  connect().hit("title");
  change("X", "10");
  enter("X");
  await version(2);
  change("Y", "20");
  enter("Y");
  await version(3);
  click("Undo");
  await version(4);
  expect((await client.version("1", 4)).spec.offsets.title).toEqual({ x: 10, y: 0 });
  click("Undo");
  await version(5);
  expect((await client.version("1", 5)).spec.offsets).toEqual({});
  expect(button("Undo").disabled).toBe(true);
});

it("keeps the exact spring and project draft, merges markers and explains invalid timing", async () => {
  const spec = card();
  const track = spec.tracks.find(t => t.id === "add-press")!;
  const spring = { spring: { bounce: 0.5 } };
  for (const key of track.keys.slice(1)) key.ease = spring;
  spec.tracks = spec.tracks.filter(t => t.id !== "add-colour");
  await open(memoryClient(spec));
  expect(button(/Start · Shot 1/)).toBeTruthy();
  change(ask, "My project draft");
  connect().hit("add");
  expect(screen.getByText("Project draft kept")).toBeTruthy();
  expect(value("Easing")).toBe(JSON.stringify(spring));
  change("Duration", "");
  expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  change("Duration", "-10");
  enter("Duration");
  expect((await screen.findByRole("alert")).textContent).toMatch(/positive duration/);
  click("Clear selection");
  expect(value(ask)).toBe("My project draft");
});

it("follows replayed events after the original listener leaves without stopping the job", async () => {
  const client = memoryClient();
  await client.create({ source: { file: video() }, request: "Match" }, () => {}, signal());
  const controller = new AbortController();
  const listener = vi.fn(), follower = vi.fn();
  const run = client.run("1", initial, listener, controller.signal);
  controller.abort();
  await Promise.all([run, client.follow("1", "loop1", follower, signal())]);
  expect(listener.mock.calls.map(([e]) => e.type)).toEqual(["phase", "seat"]);
  expect(follower.mock.calls.map(([e]) => e.type)).toEqual(["phase", "seat", "version", "seat", "done"]);
  expect(await client.open("1")).toMatchObject({ run: null, revision: 1 });
});

it("reads position at the playhead and moves the part without rewriting its tracks", async () => {
  const client = await open();
  connect().hit("row-a");
  expect(value("X")).toBe("-80");
  change("Playhead", "400");
  expect(value("X")).toBe("0");
  change("Playhead", "0");
  change("X", "-60");
  enter("X");
  await version(2);
  const { spec } = await client.version("1", 2);
  expect(spec.offsets["row-a"]).toEqual({ x: 20, y: 0 });
  expect(spec.tracks).toEqual(card().tracks);
  expect(value("X")).toBe("-60");
});

it("saves a blurred field against its original selection while the next part is being picked", async () => {
  const client = await open();
  const edit = vi.spyOn(client, "edit");
  const frame = connect();
  frame.hit("title");
  expect(field(scoped).getAttribute("placeholder")).toBe("Change title…");
  field("Copy").focus();
  change("Copy", "Morning");
  const request = frame.press();
  field("Copy").blur();
  await version(2);
  expect(field("Running component")).toBe(frame.frame);
  frame.reply({ ...request, id: "photo" });
  frame.release();
  expect(field("Replace media")).toBeTruthy();
  expect(edit).toHaveBeenCalledTimes(1);
  expect(edit.mock.calls[0]?.[1].edit).toMatchObject({ op: "copy", target: { part: "title" }, value: "Morning" });
});

it("keeps a drag alive when the field blur commits during pointer capture", async () => {
  const client = await open();
  const frame = connect();
  frame.hit("title");
  change("Copy", "Before the drag");
  const request = frame.press();
  fireEvent.blur(field("Copy"));
  frame.reply({ ...request, id: "photo" });
  await version(2);
  frame.release(10);
  await version(3);
  const { spec } = await client.version("1", 3);
  expect(spec.html).toContain("Before the drag");
  expect(spec.offsets.photo).toEqual({ x: 20, y: 0 });
});

it("commits Enter followed by blur once and leaves the other axis draft alone", async () => {
  const client = await open();
  const edit = vi.spyOn(client, "edit");
  connect().hit("title");
  change("Y", "9");
  change("X", "17");
  enter("X");
  fireEvent.blur(field("X"));
  await version(2);
  expect(edit).toHaveBeenCalledTimes(1);
  expect((await client.version("1", 2)).spec.offsets.title).toEqual({ x: 17, y: 0 });
  expect(value("Y")).toBe("9");
  fireEvent.blur(field("Y"));
  await version(3);
  expect((await client.version("1", 3)).spec.offsets.title).toEqual({ x: 17, y: 9 });
});

it("keeps a failed blur draft, explains a network error, and permits retry", async () => {
  const client = await open();
  const edit = vi.spyOn(client, "edit").mockRejectedValueOnce(new TypeError("fetch failed"));
  connect().hit("title");
  change("Copy", "Keep me");
  fireEvent.blur(field("Copy"));
  const message = (await screen.findByRole("alert")).textContent;
  expect(message).toContain("Check your connection");
  expect(message).not.toMatch(/fetch failed/);
  expect(value("Copy")).toBe("Keep me");
  enter("Copy");
  await version(2);
  expect(edit).toHaveBeenCalledTimes(2);
  expect((await client.version("1", 2)).spec.html).toContain("Keep me");
});

it("cancels changed text with Escape and ignores unchanged, empty mixed and rounded values", async () => {
  const spec = card();
  spec.offsets.title = { x: 16.667, y: 0 };
  const client = await open(memoryClient(spec));
  const edit = vi.spyOn(client, "edit");
  const frame = connect();
  frame.hit("title");
  expect(value("X")).toBe("16.7");
  fireEvent.blur(field("X"));
  change("Copy", "Discard");
  fireEvent.keyDown(field("Copy"), { key: "Escape" });
  expect(value("Copy")).toBe("Today & later");
  fireEvent.blur(field("Copy"));
  frame.hit("card");
  expect(field("Duration").getAttribute("placeholder")).toBe("Mixed");
  change("Duration", "90");
  change("Duration", "");
  fireEvent.blur(field("Duration"));
  expect(edit).not.toHaveBeenCalled();
  frame.hit("title");
  change("Y", "3");
  fireEvent.blur(field("Y"));
  await version(2);
  expect((await client.version("1", 2)).spec.offsets.title).toEqual({ x: 16.667, y: 3 });
});

it("saves Start independently, displays opaque colours as hex and commits easing immediately", async () => {
  const client = await open();
  const edit = vi.spyOn(client, "edit");
  connect().hit("add");
  expect(value("Fill")).toMatch(/^#[\da-f]{6}$/i);
  change("Duration", "450");
  change("Start", "900");
  fireEvent.blur(field("Start"));
  await version(2);
  expect(edit.mock.calls[0]?.[1].edit).toEqual({ op: "retime", parts: ["add"], startMs: 900 });
  expect(value("Duration")).toBe("450");
  change("Easing", JSON.stringify("ease-in"));
  await version(3);
  expect(edit.mock.calls[1]?.[1].edit).toEqual({ op: "ease", parts: ["add"], ease: "ease-in" });
});

it.each([360, 390, 1024, 1280, 1440])("keeps both players, time and drafts across panels at %i px", async width => {
  vi.stubGlobal("innerWidth", width);
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) {}
    observe(el: Element) {
      if (el.getAttribute("data-testid") === "motion-surface") resize = this.callback;
    }
    disconnect() {}
  });
  await open(memoryClient(ad()));
  const { frame, hit, latest } = connect();
  const surface = frame.parentElement!;
  const video = field("Reference video") as HTMLVideoElement;
  change("Playhead", "900");
  const seek = latest("seek");
  const time = video.currentTime;
  change(ask, "Keep the whole animation");
  const checkStage = () => {
    // Simulate the fitted preview resizing. jsdom doesn't lay out flex items.
    const size = document.querySelector(".studio-panel") ? width * 0.32 : width * 0.44;
    vi.mocked(surface.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, size, size * 9 / 16));
    act(() => resize());
    expect(parseFloat(frame.style.transform.slice("scale(".length))).toBeCloseTo(size / 640);
    expect(field("Running component")).toBe(frame);
    expect(field("Reference video")).toBe(video);
    expect(video.currentTime).toBe(time);
    expect(value("Playhead")).toBe("900");
    expect(latest("seek")).toBe(seek);
  };
  for (const label of [/Parts ·/, /Brand ·/, /Lineup/, /Recreation report/]) {
    click(label);
    expect(button("Close panel")).toBeTruthy();
    if (screen.queryByLabelText("Name")) change("Name", "Brand draft");
    checkStage();
    click("Close panel");
    expect(value(ask)).toBe("Keep the whole animation");
    checkStage();
  }
  hit("kicker");
  change(scoped, "Only the kicker");
  change("Copy", "Local draft");
  click(/Brand ·/);
  expect(value("Name")).toBe("Brand draft");
  checkStage();
  click("Close panel");
  expect(value("Copy")).toBe("Local draft");
  expect(value(scoped)).toBe("Only the kicker");
  click("Clear selection");
  expect(value(ask)).toBe("Keep the whole animation");
  checkStage();
});

it("positions the tag outside small parts, using pane space and responding to resize", async () => {
  await open(memoryClient(ad()));
  const { frame, hit, latest, reply } = connect();
  const fitted = frame.parentElement!.parentElement!;
  const pane = frame.closest("figure")!;
  const frameRect = vi.spyOn(fitted, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 100, 256, 144));
  const paneRect = vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 100, 256, 144));
  vi.spyOn(HTMLSpanElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 56, 20));
  hit("kicker");
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  const bounds = (x: number, y: number, width: number, height: number) => reply({
    type: "bounds", seq: latest("seek").seq, hover: null, boxes: [{ id: "kicker", x, y, width, height }],
  });
  bounds(40, 40, 300, 30);
  const tag = fitted.querySelector<HTMLElement>('[data-part-tag="kicker"]')!;
  expect(tag.textContent).toBe("kicker");
  expect(tag.style.visibility).toBe("visible");
  expect(tag.style.top).toBe("32px"); // Below the 12px-tall kicker.
  paneRect.mockReturnValue(new DOMRect(50, 70, 432, 303));
  frameRect.mockReturnValue(new DOMRect(50, 100, 432, 243));
  act(() => resize());
  expect(tag.style.top).toBe("3px"); // Now above it.
  bounds(0, 0, 640, 360);
  expect(tag.style.top).toBe("-24px"); // Above the fitted frame, inside the pane.
  paneRect.mockReturnValue(new DOMRect(50, 100, 432, 243));
  bounds(0, 0, 320, 360);
  expect(tag.style.left).toBe("220px");
  bounds(320, 0, 320, 360);
  expect(tag.style.left).toBe("156px");
  bounds(620, 0, 20, 30);
  expect(tag.style.left).toBe("374px"); // Clamped at the right edge.
  bounds(0, 0, 640, 360);
  expect(tag.style.visibility).toBe("hidden");
});

it("launches the selected auditor and two fix rounds exactly once from home", async () => {
  const client = memoryClient(), run = vi.spyOn(client, "run");
  const home = renderUI(<MotionHome client={client} />);
  await screen.findByLabelText("Maker");
  expect(screen.getAllByRole("combobox")).toEqual([field("Maker"), field("Auditor")]);
  expect(value("Auditor")).toBe("");
  change("Auditor", "codex");
  click("Allow a second fix round");
  await submitVideo();
  home.unmount();
  const studio = renderUI(<MotionStudio client={client} id="1" />);
  await version(1);
  expect(run.mock.calls[0]?.[1]).toMatchObject({
    lineup: [{ model: "claude", role: "maker" }, { model: "codex", role: "auditor" }], fixRounds: 2,
  });
  click(/Lineup/);
  expect(value("Auditor")).toBe("codex");
  expect(button("Allow a second fix round").getAttribute("aria-pressed")).toBe("true");
  studio.unmount();
  renderUI(<MotionStudio client={client} id="1" />);
  await version(1);
  expect(run).toHaveBeenCalledTimes(1);
});

function checkedRun(client: MotionStudioClient) {
  const run = holdRun(client);
  click(/Lineup/);
  change("Auditor", "codex");
  change(ask, "Check the title");
  click("Ask");
  return run;
}

const working = { type: "seat", role: "maker", model: "claude", status: "Working" } as const;
it("comes back after a reload with the lineup of the last run", async () => {
  const client = memoryClient(), { id } = await client.create({ source: { file: video() }, request: "Match it" }, () => {}, signal());
  const both: RunInput = { ...initial, fixRounds: 2, lineup: [{ model: "codex", role: "maker" }, { model: "claude", role: "auditor" }] };
  await client.run(id, both, () => {}, signal());
  const run = vi.spyOn(client, "run");
  renderUI(<MotionStudio id={id} client={client} />);
  await screen.findByRole("button", { name: /Codex \+ Claude · Lineup/ });
  click(/Lineup/); expect(button("Allow a second fix round").getAttribute("aria-pressed")).toBe("true");
  expect(run).not.toHaveBeenCalled();
  change(ask, "Slower"); click("Ask"); await version(2);
  expect(run.mock.calls[0]?.[1]).toMatchObject({ lineup: both.lineup, fixRounds: 2 });
});

it.each([
  ["maker", "Codex", /Codex made the last run and is no longer available.*Choose a maker/],
  ["auditor", "Claude", /Claude checked the last run and is no longer available.*no auditor/],
] as const)("says that the %s of the last run is gone, and puts no other in its place", async (role, label, said) => {
  const client = memoryClient(), { id } = await client.create({ source: { file: video() }, request: "Match it" }, () => {}, signal());
  await client.run(id, { ...initial, lineup: [{ model: "codex", role: "maker" }, { model: "claude", role: "auditor" }] }, () => {}, signal());
  const rows = (await client.models()).map(m => m.label === label ? { ...m, available: false, reason: "Sign in first" } : m);
  client.models = async () => rows;
  renderUI(<MotionStudio id={id} client={client} />);
  expect((await screen.findByRole("alert")).textContent).toMatch(said);
  change(ask, "Slower"); expect(button("Ask").disabled).toBe(role === "maker");
  click(/Lineup/); expect([value("Maker"), value("Auditor")]).toEqual(role === "maker" ? ["", "claude"] : ["codex", ""]);
  change(role === "maker" ? "Maker" : "Auditor", "antigravity"); expect(screen.queryByRole("alert")).toBeNull(); expect(button("Ask").disabled).toBe(false);
});

it.each([
  ["maker", "Codex", /Codex made the last run and is no longer available.*Choose a maker/, "before"],
  ["auditor", "Claude", /Claude checked the last run and is no longer available.*no auditor/, "before"],
  ["auditor", "Claude", /Claude checked the last run and is no longer available.*no auditor/, "after"],
] as const)("says that the %s of a run it followed is gone, %s, %s, with the models %s the run", async (role, label, said, when) => {
  const client = memoryClient(), { id } = await client.create({ source: { file: video() }, request: "Match it" }, () => {}, signal()), read = client.open;
  await client.run(id, initial, () => {}, signal());
  const input: RunInput = { ...initial, baseRevision: 1, fixRounds: 2, lineup: [{ model: "codex", role: "maker" }, { model: "claude", role: "auditor" }] };
  const rows = (await client.models()).map(m => m.label === label ? { ...m, available: false, reason: "Sign in first" } : m);
  let live = true, end!: () => void, give!: () => void; const over = new Promise<void>(r => { end = r; }), given = new Promise<void>(r => { give = r; });
  client.open = async at => ({ ...await read(at), run: live ? { id: "loop1", input, startedAt: Date.now() } : null });
  client.models = async () => { if (when === "after") await given; return rows; };
  client.follow = async (_, __, on, s) => { on({ ...working, model: "codex" }); await over; live = false; await client.run(id, input, on, s); };
  renderUI(<MotionStudio id={id} client={client} />);
  await screen.findByRole("button", { name: "Stop" }); await act(async () => give());
  // It is still at work, so nothing is said about a next run.
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => end()); await version(2);
  expect((await screen.findByRole("alert")).textContent).toMatch(said);
  change(ask, "Slower"); expect(button("Ask").disabled).toBe(role === "maker");
  click(/Lineup/); expect([value("Maker"), value("Auditor")]).toEqual(role === "maker" ? ["", "claude"] : ["codex", ""]);
});

it("says that the lineup could not be loaded while it follows a run", async () => {
  const client = memoryClient(); await client.create({ source: { file: video() }, request: "Match it" }, () => {}, signal());
  const read = client.open; client.open = async id => ({ ...await read(id), run: { id: "loop1", input: initial, startedAt: Date.now() } });
  client.models = async () => { throw new Error("Offline."); };
  client.follow = async () => new Promise(() => {});
  renderUI(<MotionStudio id="1" client={client} />);
  await screen.findByRole("button", { name: "Stop" });
  expect((await screen.findByRole("alert")).textContent).toContain("Couldn’t load the lineup");
});

const checking = { type: "seat", role: "auditor", model: "codex", status: "Working" } as const;
const stored = { type: "version", revision: 2, score: null } as const;
const difference = { type: "finding", revision: 2, n: 1, part: "title", t: 420, issue: "Too low", fix: "Move up" } as const;

it("shows the current seat, next turn and phase through the loop, keeping answers on the audited version", async () => {
  const client = await open();
  const run = checkedRun(client);
  const status = () => screen.getByRole("status").textContent;
  run.emit({ ...checking, status: "Waiting" }, working, { type: "phase", phase: "Working on the component" });
  expect(status()).toBe("Claude is making it");
  expect(screen.getByText("Next").parentElement!.textContent).toContain("Codex");
  run.emit({ type: "phase", phase: "Looking at the video" });
  expect(status()).toBe("Claude is looking at the video");
  await client.restore("1", 1, 1);
  run.emit(stored, { ...working, status: "Done" }, checking);
  await version(2);
  expect(status()).toBe("Codex is comparing it with the video");
  expect(screen.getByText("Next if needed")).toBeTruthy();
  button("Stop").focus();
  run.emit({ ...checking, status: "Done" }, { type: "audit", revision: 2, verdict: "fix", summary: "Review both ends." },
    difference, { ...difference, n: 2, part: "gone", issue: "Too big", fix: "Scale down", t: 1000 }, working);
  expect(document.activeElement).toBe(button("Stop"));
  expect(status()).toBe("Claude is working on 2 findings");
  expect(screen.getByRole("list", { name: "Findings" }).children.length).toBe(2);
  for (const revision of [3, 4, 5]) {
    await client.restore("1", revision - 1, revision - 1);
    run.emit({ ...stored, revision });
    await version(revision);
    expect(screen.getByRole("heading", { name: "V2 · Codex found 2 differences" })).toBeTruthy();
    expect(button(/Too low/)).toBeTruthy();
  }
  run.emit({ ...working, status: "Done" }, { type: "answer", finding: 1, done: "fixed", why: "Raised it 8 px." });
  expect(button(/Too low/).textContent).toContain("Maker says it was fixed later");
  expect(button(/Too big/).textContent).not.toContain("Left");
  run.emit({ type: "answer", finding: 2, done: "left", why: "The asset was removed." }, checking);
  expect(button(/Too big/).textContent).toContain("Left as it is");
  expect(status()).toBe("Codex is comparing it with the video");
  expect(screen.queryByText("Next if needed")).toBeNull();
  run.emit({ ...checking, status: "Done" }, { type: "audit", revision: 5, verdict: "pass", summary: "The timing looks right." },
    { type: "done", check: "passed" });
  await run.finish();
  expect(screen.getByText("Not checked after editing")).toBeTruthy();
  click(/Audit · Codex found nothing more to fix/);
  expect(screen.getByText("The timing looks right.")).toBeTruthy();
  expect(screen.queryByText(/Too low|Raised it/)).toBeNull();
  click("2 differences found in V2 · Maker reports 1 fixed · 1 left");
  expect(button(/Too low/).textContent).toContain("Raised it 8 px.");
  const reveal = vi.fn();
  Object.defineProperty(button(/^V2 ·/), "scrollIntoView", { value: reveal });
  click(/^V2 ·/);
  await screen.findByText("Viewing version 2");
  expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ inline: "center" }));
  click(/Audit · Codex found 2 differences/);
  expect(button(/Too low/).textContent).toMatch(/Maker says it was fixed later.*Raised it 8 px/);
  expect(button(/Too big/).textContent).toMatch(/Left as it is.*asset was removed/);
  click(/Part is gone/);
  expect(value("Playhead")).toBe("1000");
});

it.each(["passed", "open", "unfinished"] as const)("opens the preceding stored findings from a %s report across intermediate saves", async check => {
  const client = memoryClient();
  await client.create({ source: { file: video() }, request: "Match it" }, () => {}, signal());
  for (let baseRevision = 0; baseRevision < 6; baseRevision++) {
    await client.run("1", { ...initial, baseRevision }, () => {}, signal());
  }
  const { versions } = await client.open("1");
  const earlier = versions.find(v => v.revision === 3)!;
  earlier.check = "open";
  earlier.audit = {
    model: "Astra", verdict: "fix", summary: "Check the positions.",
    findings: Array.from({ length: 8 }, (_, i) => ({ ...difference, n: i + 1, part: i ? "title" : "gone", t: 420 + i })),
    answers: Array.from({ length: 8 }, (_, i) => ({ finding: i + 1, done: "fixed", why: "Moved up." })),
  };
  const latest = versions.find(v => v.revision === 6)!;
  latest.check = check;
  latest.audit = check === "unfinished" ? null : { model: "Astra", verdict: check === "passed" ? "pass" : "fix", summary: "Closing report.",
    findings: check === "open" ? [{ ...difference, issue: "Too early" }] : [], answers: null };
  renderUI(<MotionStudio client={client} id="1" />);
  await version(6);
  click(check === "unfinished" ? "Audit · The check did not finish" : /^Audit · Astra/);
  expect(screen.queryByText("Too low")).toBeNull();
  if (check === "open") expect(button(/Too early/)).toBeTruthy();
  click("8 differences found in V3 · Maker reports 8 fixed");
  expect(screen.getAllByText("Maker says it was fixed later")).toHaveLength(8);
  click(/Part is gone/);
  expect(value("Playhead")).toBe("420");
  expect(field(ask)).toBeTruthy();
  click(/0.421 s.*Too low/);
  expect(value("Playhead")).toBe("421");
  expect(value("Copy")).toBe("Today & later");
  expect(button(/^V6 ·/).getAttribute("aria-pressed")).toBe("true");
});

it("uses the Parts names for answered findings and keeps missing IDs intact", async () => {
  const client = memoryClient(), read = client.open;
  client.open = async id => {
    const p = await read(id);
    return { ...p, versions: p.versions.map(v => ({ ...v, check: "open" as const, audit: {
      model: "Astra", verdict: "fix" as const, summary: "Spacing",
      findings: ["label-a", "card", "lost-label"].map((part, i) => ({ ...difference, n: i + 1, part })),
      answers: [{ finding: 1, done: "fixed" as const, why: "Raised it." }],
    } })) };
  };
  await open(client);
  click(/Parts ·/);
  const label = button("Label a").textContent;
  const cardName = button("Tasks (card)").textContent;
  click(/Audit · Astra found 3 differences/);
  const rows = within(screen.getByRole("list", { name: "Findings" })).getAllByRole("button");
  expect(rows[0]!.textContent).toContain(`1. ${label}`);
  expect(rows[0]!.textContent).toContain("Maker says it was fixed later · Raised it.");
  expect(rows[1]!.textContent).toContain(`2. ${cardName}`);
  expect(rows[2]!.textContent).toContain("3. lost-label · Part is gone");
  fireEvent.click(rows[0]!);
  expect(value("Copy")).toBe("Water plants");
});

it("shows 60 stored findings safely and jumps even when a part is missing", async () => {
  const client = memoryClient(), read = client.open;
  const issue = '<img src=x onerror="alert(1)">';
  client.open = async id => {
    const p = await read(id);
    return { ...p, versions: p.versions.map(v => ({ ...v, check: "open" as const, audit: {
      model: "Astra", verdict: "fix" as const, summary: "Review spacing", answers: null,
      findings: Array.from({ length: 60 }, (_, i) => ({ n: i + 1, issue: i ? "Spacing" : issue, fix: "Move right",
        t: 10 * i, part: i === 59 ? "deleted" : "title" })),
    } })) };
  };
  await open(client);
  click(/Audit · Astra found 60 differences/);
  const list = screen.getByRole("list", { name: "Findings" });
  expect(list.children).toHaveLength(60);
  expect(list.nextElementSibling?.textContent).toBe("Review spacing");
  expect(list.querySelector("img")).toBeNull();
  expect(screen.getByText(issue)).toBeTruthy();
  click(/Part is gone/);
  expect(value("Playhead")).toBe("590");
  expect(field(ask)).toBeTruthy();
  const scroller = list.closest("section")!.parentElement!;
  scroller.scrollTop = 670;
  click(/0.010 s.*Spacing/);
  expect(value("Playhead")).toBe("10");
  expect(value("Copy")).toBe("Today & later");
  click(/Audit · Astra found 60 differences/);
  expect(screen.getByRole("list", { name: "Findings" }).closest("section")!.parentElement!.scrollTop).toBe(670);
});

it("still shows the findings of the last finished check of the same version when a new check doesn't finish", async () => {
  const client = memoryClient();
  await client.create({ source: { file: video() }, request: "Match it" }, () => {}, signal());
  await client.run("1", initial, () => {}, signal());
  Object.assign((await client.open("1")).versions[0]!, { check: "unfinished", audit: { model: "Astra", verdict: "fix", summary: "Check the title.", findings: [difference], answers: null } });
  renderUI(<MotionStudio client={client} id="1" />);
  await version(1);
  click("Audit · The check did not finish");
  click("1 difference found in V1");
  expect(button(/Too low/)).toBeTruthy();
});

it("keeps the note for an open check and leaves the findings behind on the next run", async () => {
  const client = await open(), run = checkedRun(client);
  await client.restore("1", 1, 1);
  run.emit(stored, { ...working, status: "Done" }, { ...checking, status: "Done" },
    { type: "audit", revision: 2, verdict: "fix", summary: "Check the spacing." }, difference,
    { type: "done", check: "open", note: "The maker did not finish its fixes." });
  await run.finish();
  expect(screen.getByText("The maker did not finish its fixes.")).toBeTruthy();
  expect(button(/Too low/)).toBeTruthy();
  const next = holdRun(client);
  change(ask, "Revisit the title");
  click("Ask");
  next.emit(working);
  expect(screen.queryByText("Too low")).toBeNull();
  expect(screen.queryByText(/did not finish its fixes/)).toBeNull();
  next.emit({ ...working, status: "Stopped" }, { type: "error", code: "stopped", message: "The run was stopped." });
  await next.finish();
  expect(screen.getByRole("status").textContent).toBe("Stopped");
  expect(value(ask)).toBe("Revisit the title");
});

it("keeps a version and the auditor’s note when a check does not finish, and permits retry", async () => {
  const client = await open(), run = checkedRun(client);
  await client.restore("1", 1, 1);
  run.emit(stored, checking, { ...checking, status: "Did not finish" },
    { type: "done", check: "unfinished", note: "The check could not start. Reconnect Codex." });
  await run.finish();
  expect(await version(2)).toBeTruthy();
  expect(screen.getByText(/Reconnect Codex/)).toBeTruthy();
  expect(button(/Audit · The check did not finish/)).toBeTruthy();
  expect(value(ask)).toBe("Check the title");
  click("Retry");
  await version(3);
  expect(screen.queryByText(/Reconnect Codex/)).toBeNull();
  expect(screen.queryByRole("button", { name: /^Audit ·/ })).toBeNull();
});

it("stops the entire run during an audit and says the stored version is kept", async () => {
  const client = await open(), stop = vi.spyOn(client, "stop"), run = checkedRun(client);
  await client.restore("1", 1, 1);
  run.emit(stored, { ...working, status: "Done" }, checking);
  await version(2);
  click("Stop");
  await screen.findByRole("button", { name: "Retry" });
  expect(stop).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("status").textContent).toMatch(/Stopped.*versions are kept/);
  expect(button(/^V2 ·/).getAttribute("aria-pressed")).toBe("true");
  expect(value(ask)).toBe("Check the title");
});

it.each([[0, ""], [0.003, "Less than 1%"], [0.616, "62%"]] as const)("reports original footage at %s", async (originalFootage, expected) => {
  const client = memoryClient(), read = client.open;
  client.open = async id => {
    const p = await read(id);
    return { ...p, versions: p.versions.map(v => ({ ...v, originalFootage })) };
  };
  await open(client);
  click("Recreation report");
  expect(screen.queryByText(/of this is the original footage/)?.textContent ?? "").toBe(expected ? expected + " of this is the original footage." : "");
});

it("applies an older score to just its own revision and keeps the latest result, playback and selection", async () => {
  const client = await open(), run = checkedRun(client);
  await client.restore("1", 1, 1);
  run.emit(working, stored, measuring);
  await version(2);
  await client.restore("1", 2, 2);
  run.emit({ ...stored, revision: 3 }, measuring);
  await version(3);
  const load = vi.spyOn(client, "version"), read = vi.spyOn(client, "open");
  const { hit, frame } = connect();
  hit("title");
  change("Playhead", "545");
  run.emit({ ...stored, score: miss });
  expect(button(/^V3 ·/).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("Measuring the match…")).toBeTruthy();
  expect(screen.queryByText(/Doesn’t match yet/)).toBeNull();
  run.emit({ ...working, status: "Done" }, { ...stored, revision: 3, score: pass }, { ...stored, score: miss });
  expect(button(scoreText(pass))).toBeTruthy();
  expect(read).not.toHaveBeenCalled();
  expect(load).not.toHaveBeenCalled();
  expect(field("Running component")).toBe(frame);
  expect(field(scoped)).toBeTruthy();
  expect(value("Playhead")).toBe("545");
  run.emit({ type: "done", check: null });
  await run.finish();
  expect(load).not.toHaveBeenCalled();
  expect(field("Running component")).toBe(frame);
  expect(value("Playhead")).toBe("545");
  expect(field(scoped)).toBeTruthy();
  click("Clear selection");
  click("Show progress");
  expect(screen.getByText("Version 3 stored")).toBeTruthy();
  expect(screen.queryByText("Version 2 stored")).toBeNull();
  click(/^V2 ·/);
  await screen.findByText("Viewing version 2");
  click(scoreText(miss));
  expect(screen.getByRole("heading", { name: "Measurement · V2" })).toBeTruthy();
  expect(screen.getByText("The shadow is softer.")).toBeTruthy();
  click("Recreation report");
  expect(screen.queryByText("The shadow is softer.")).toBeNull();
});

it("keeps measuring after the maker says Done and updates the same version in place", async () => {
  const client = await open(), run = holdRun(client);
  change(ask, "Try again");
  click("Ask");
  await client.restore("1", 1, 1);
  run.emit(working, stored, measuring, { ...working, status: "Done" });
  await version(2);
  expect(screen.getByText("Measuring the match…")).toBeTruthy();
  const frame = field("Running component");
  run.emit({ ...stored, score: miss });
  expect(button(scoreText(miss))).toBeTruthy();
  expect(screen.queryByText("Version 2 stored")).toBeNull();
  run.emit({ type: "done", check: null });
  await run.finish();
  expect(button(scoreText(miss))).toBeTruthy();
  expect(field("Running component")).toBe(frame);
});

it.each(["done", "close"])("reads scores without an event at stream %s", async when => {
  const client = await open(), run = holdRun(client);
  change(ask, "Try again");
  click("Ask");
  await client.restore("1", 1, 1);
  run.emit(working, stored, measuring);
  await version(2);
  const openProject = client.open;
  let landed = when === "done";
  client.open = async id => {
    const p = await openProject(id);
    return { ...p, versions: p.versions.map(v => v.revision === 2 && landed ? { ...v, score: pass } : v) };
  };
  run.emit({ type: "done", check: null });
  if (when === "done") await screen.findByRole("button", { name: scoreText(pass) });
  landed = when === "close";
  await run.finish();
  expect(button(scoreText(pass))).toBeTruthy();
});

it.each(["stale", "done"])("picks up a silent score after an edit ended the stream with %s, without blocking editing or changing versions", async end => {
  const client = await open(), run = holdRun(client);
  change(ask, "Try again");
  click("Ask");
  await client.restore("1", 1, 1);
  run.emit(working, stored, measuring);
  await version(2);
  await client.edit("1", { baseRevision: 2, edit: { op: "offset", parts: ["title"], by: { x: 2, y: 0 } } });
  const original = client.open;
  let landed = false;
  const read = vi.spyOn(client, "open").mockImplementation(async id => {
    const p = await original(id);
    return { ...p, versions: p.versions.map(v => landed && v.revision === 2 ? { ...v, score: miss } : v) };
  });
  vi.useFakeTimers();
  try {
    run.emit(end === "stale" ? { type: "error", code: "stale", message: "The project changed." } : { type: "done", check: null });
    await run.finish();
    change(ask, "Keep working");
    expect(button(end === "stale" ? "Retry" : "Ask").disabled).toBe(false);
    expect(button(/^V3 ·/).getAttribute("aria-pressed")).toBe("true");
    landed = true;
    read.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(read).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Not checked after editing")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    expect(read).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
  landed = false;
  click(/^V2 ·/);
  await screen.findByText("Viewing version 2");
  expect(button(scoreText(miss))).toBeTruthy();
});

it.each(["stop", "failure"])("ends measurement on %s without implying a score is still on its way", async end => {
  const client = await open(), run = holdRun(client);
  change(ask, "Try again");
  click("Ask");
  await client.restore("1", 1, 1);
  run.emit(working, stored, measuring, { ...working, status: "Done" });
  await version(2);
  expect(screen.getByText("Measuring the match…")).toBeTruthy();
  if (end === "stop") click("Stop");
  else {
    run.emit({ type: "error", code: "failed", message: "The job ended." });
    await run.finish();
  }
  await screen.findByRole("button", { name: "Retry" });
  expect(screen.getByText("Not checked after editing")).toBeTruthy();
  expect(screen.queryByText(/Measuring/)).toBeNull();
});

it("shows a new offset warning once by the result and offers immediate undo", async () => {
  const client = await open(), edit = client.edit;
  const warning = '"title" now reaches past the edge of "card".';
  client.edit = async (...args) => ({ ...await edit(...args), warnings: [warning] });
  connect().hit("title", false, 6);
  await version(2);
  const stage = within(screen.getByRole("region", { name: "Compare motion" }));
  expect(stage.getByRole("status").textContent).toBe(warning);
  expect(field("Copy")).toBeTruthy();
  click("Undo move");
  await version(3);
  expect(screen.queryByText(warning)).toBeNull();
  click(/^V2 ·/);
  await screen.findByText("Viewing version 2");
  expect(screen.queryByText(warning)).toBeNull();
});

it("does not offer to undo a move for an interaction that is still missing", async () => {
  const client = await open(), edit = client.edit, warning = '"title" now reaches past the edge of "card".';
  const others = ["A hover interaction was asked for, but the piece has none.", "An interaction was asked for, but the piece has none that a visitor can use.", "The click interaction changes nothing between its two markers."];
  const notice = () => within(screen.getByRole("region", { name: "Compare motion" })).queryByRole("status");
  client.edit = async (...args) => ({ ...await edit(...args), warnings: others });
  connect().hit("title", false, 6);
  await version(2);
  expect(notice()).toBeNull();
  client.edit = async (...args) => ({ ...await edit(...args), warnings: [...others, warning] });
  connect().hit("title", false, 6);
  await version(3);
  expect(notice()?.textContent).toBe(warning);
});

it("opens a piece stored before the check had a remark, and does not blame a move for it", async () => {
  const base = card(), letters = ["O", "R", "L", "A"];
  const spec = { ...base, html: base.html + letters.map((x, i) => `<p data-part="cut${i}">${x}</p>`).join(""),
    styles: { ...base.styles, ...Object.fromEntries(letters.map((_, i) => [`cut${i}`, { x: i * 40, y: 0, width: 36, height: 40 }])) },
    fit: { ...base.fit, ...Object.fromEntries(letters.map((_, i) => [`cut${i}`, { mode: "stretch" as const }])) } };
  // The memory store keeps no remarks with a first version, as a store from before the check.
  const client = await open(memoryClient(spec)), edit = vi.spyOn(client, "edit");
  connect().hit("title", false, 6);
  await version(2);
  expect((await edit.mock.results[0]!.value).warnings).toEqual([expect.stringContaining("nobody can type another word here")]);
  expect(within(screen.getByRole("region", { name: "Compare motion" })).queryByRole("status")).toBeNull();
});

it("follows a live project again with backoff after repeated cuts on reload", async () => {
  const client = memoryClient(), read = client.open;
  const { id } = await client.create({ source: { file: video() }, request: "" }, () => {}, signal());
  let live = true;
  client.open = async id => ({ ...await read(id), run: live ? { id: "loop1", input: initial, startedAt: 12 } : null });
  const start = vi.spyOn(client, "run");
  const follow = vi.spyOn(client, "follow").mockRejectedValueOnce(new Error("Dropped"))
    .mockRejectedValueOnce(new Error("Dropped again")).mockImplementationOnce(async (_, __, on) => {
      live = false;
      on({ ...working, status: "Stopped" });
      on({ type: "error", code: "stopped", message: "Stopped" });
    });
  vi.useFakeTimers();
  try {
    await act(async () => { renderUI(<MotionStudio client={client} id={id} />); });
    expect(follow).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(follow).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(button("Stop")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1999));
    expect(follow).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(follow).toHaveBeenCalledTimes(3);
    expect(start).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe("Stopped");
  } finally { vi.useRealTimers(); }
});

it("applies a late picture reply without reopening an earlier version", async () => {
  const client = await open(), add = client.addLook;
  let release!: () => void;
  client.addLook = async (id, file) => {
    await new Promise<void>(resolve => { release = resolve; });
    return add(id, file);
  };
  click("Pictures for the look");
  fireEvent.change(screen.getByLabelText("Pictures for the look", { selector: "input" }), {
    target: { files: [new File([], "Late.png", { type: "image/png" })] },
  });
  click("Close panel");
  connect().hit("title");
  change("Copy", "After");
  enter("Copy");
  await version(2);
  const read = vi.spyOn(client, "version");
  await act(async () => release());
  expect(button(/^V2 ·/).getAttribute("aria-pressed")).toBe("true");
  expect(value("Copy")).toBe("After");
  click("Pictures for the look");
  expect(screen.getByAltText("Late.png")).toBeTruthy();
  expect(read).not.toHaveBeenCalled();
});

it("preserves linked brand names through Copy and Brand edits, including a rename", async () => {
  const client = await open(memoryClient(ad()));
  click(/Parts ·/);
  click("kicker");
  expect(value("Copy")).toBe("New from Pebble");
  change("Copy", "Only from Pebble");
  enter("Copy");
  await version(2);
  expect((await client.version("1", 2)).spec.slots[0]).toMatchObject({ value: "Only from {brand.name}" });
  click(/Brand ·/);
  change("Copy · kicker", "Only from Pebble today");
  change("Copy · logo", "Different");
  change("Name", "River");
  click("Apply brand");
  await version(3);
  expect(value("Copy · kicker")).toBe("Only from River today");
  expect(value("Copy · logo")).toBe("Different");
  expect(screen.getByText("Not checked after editing")).toBeTruthy();
});

it.each([
  ["Pebble, from {brand.name}", "Fresh, from Pebble", "Fresh, from {brand.name}"],
  ["{brand.name} and Pebble", "Pebble", "Pebble"],
  ["Get Pebble from {brand.name}", "Get Pebble", "Get Pebble"],
  ["{brand.name} and Pebble", "Try Pebble today", "Try Pebble today"],
  ["{brand.name} by {brand.name}", "Try Pebble today", "Try {brand.name} today"],
  ["Pebble by {brand.name}", "Pebble by Pebble now", "Pebble by {brand.name} now"],
  ["{brand.name} makes it", "Hello Pebble makes it", "Hello {brand.name} makes it"],
  ["New from {brand.name}", "Pebble: new from Pebble", "Pebble: new from {brand.name}"],
  ["{brand.name}", "Pebble Pebble", "{brand.name} Pebble"],
])("keeps the link of the brand name in %s edited to %s", (template, value, expected) => {
  expect(linkedCopy(template, "Pebble", value)).toBe(expected);
});

it("keeps a stored edit and reloads its preview without resubmitting", async () => {
  const client = await open(), edit = vi.spyOn(client, "edit");
  vi.spyOn(client, "version").mockRejectedValueOnce(new Error("Preview unavailable"));
  connect().hit("title");
  change("Copy", "Stored");
  enter("Copy");
  await screen.findByText(/Preview unavailable/);
  expect(button(/^V2 ·/).getAttribute("aria-pressed")).toBe("true");
  click("Reload");
  await screen.findByLabelText("Running component");
  connect().hit("title");
  expect(value("Copy")).toBe("Stored");
  change("Copy", "Again");
  enter("Copy");
  await version(3);
  expect(edit.mock.calls.map(([, input]) => input.baseRevision)).toEqual([1, 2]);
});

it("does not let an old frame refresh cancel a new version load", async () => {
  const client = await open();
  const old = connect(), versionOf = client.version;
  let release!: () => void;
  const read = vi.spyOn(client, "version").mockImplementationOnce(async (id, n) => {
    await new Promise<void>(resolve => { release = resolve; });
    return versionOf(id, n);
  });
  old.hit("title");
  change("Copy", "Next");
  enter("Copy");
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  old.reply({ type: "error", message: "Old URL expired" });
  await act(async () => release());
  expect(read).toHaveBeenCalledOnce();
  expect(value("Copy")).toBe("Next");
});

it("backs off failed media renewals", async () => {
  const client = memoryClient(), versionOf = client.version;
  const { id } = await client.create({ source: { file: video() }, request: "" }, () => {}, signal());
  await client.run(id, initial, () => {}, signal());
  const load = vi.spyOn(client, "version").mockResolvedValueOnce({
    ...await versionOf(id, 1), urls: { extra: "/media" }, urlsExpireAt: Date.now(),
  }).mockRejectedValue(new Error("Unavailable"));
  vi.useFakeTimers();
  try {
    await act(async () => { renderUI(<MotionStudio id={id} client={client} />); });
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(load).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(1999));
    expect(load).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(load).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it("keeps an export on its original revision and returns menu focus without clearing selection", async () => {
  const client = await open();
  connect().hit("title");
  click("Export");
  button("HTML").focus();
  fireEvent.keyDown(button("HTML"), { key: "Escape" });
  expect(document.activeElement).toBe(button("Export"));
  expect(field(scoped)).toBeTruthy();
  let finish!: () => void;
  const download = vi.spyOn(client, "exportFile").mockImplementation(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return new Blob(["example"]);
  });
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return "blob:download"; }
    static revokeObjectURL() {}
  });
  let filename = "";
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { filename = this.download; });
  click("Export");
  click("HTML");
  expect(document.activeElement).toBe(button("Cancel"));
  change("Copy", "Next");
  enter("Copy");
  await version(2);
  expect(download.mock.calls[0]?.[1]).toBe(1);
  expect(download.mock.calls[0]?.[4].aborted).toBe(false);
  await act(async () => finish());
  expect(filename).toBe("motion-v1.html");
  expect(document.activeElement).toBe(button("Export"));
});

it("uses the stored revision even if a frame refresh started during the write", async () => {
  const client = await open(), edit = client.edit;
  let release!: () => void;
  client.edit = async (id, input) => {
    await new Promise<void>(resolve => { release = resolve; });
    return edit(id, input);
  };
  const frame = connect();
  frame.hit("title");
  change("Copy", "Saved");
  enter("Copy");
  await act(async () => {});
  frame.reply({ type: "error", message: "Expired" });
  await act(async () => release());
  expect(button(/^V2 ·/).getAttribute("aria-pressed")).toBe("true");
  expect(value("Copy")).toBe("Saved");
  expect(screen.queryByRole("alert")).toBeNull();
});

const leaving = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

it("does not count a brand field typed back to its stored value as unsaved", async () => {
  await open(memoryClient(ad()));
  fireEvent.click(screen.getByText(/Brand ·/));
  const name = value("Name");
  change("Name", "Other");
  expect(button("Apply brand").disabled).toBe(false);
  change("Name", name);
  expect(button("Apply brand").disabled).toBe(true);
});

it("takes an export's failure away when another version opens", async () => {
  const client: MotionStudioClient = await open(memoryClient(ad()));
  vi.spyOn(client, "exportFile").mockRejectedValue(new Error("A picture is still the original's."));
  click("Export"); click("HTML");
  expect((await screen.findByRole("alert")).textContent).toContain("Export failed");
  fireEvent.click(screen.getByText(/Brand ·/));
  change("Name", "New name");
  click("Apply brand");
  await version(2);
  await waitFor(() => expect(screen.queryByText(/Export failed/)).toBeNull());
});

it("asks before a reload only about what a reload would lose, prevents file drops and returns historical focus", async () => {
  await open();
  expect(fireEvent.drop(window, { dataTransfer: { files: [video()] } })).toBe(false);
  expect(leaving()).toBe(true);
  change(ask, "Draft");
  expect(leaving()).toBe(true);
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Full", "QuotaExceededError"); });
  change(ask, "Draft that the browser refuses");
  expect(value(ask)).toBe("Draft that the browser refuses");
  expect(leaving()).toBe(false);
  full.mockRestore();
  change(ask, "");
  expect(leaving()).toBe(true);
  connect().hit("title");
  change("X", "2");
  enter("X");
  await version(2);
  click(/^V1 ·/);
  await screen.findByText("Viewing version 1");
  click("Recreation report");
  button("Close panel").focus();
  click("Close panel");
  expect(document.activeElement).toBe(button("Recreation report"));
});

it.each([[202, true, "stopping"], [200, false, "ended"], [200, true, "stopped"]] as const)(
  "distinguishes the stop response %s with stopped=%s", async (status, stopped, expected) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ stopped }, { status })));
    expect(await motionClient.stop("1", "loop1")).toBe(expected);
  },
);

it("names the run to stop, and takes a refusal for another run as already ended", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response('{"type":"done","check":null}\n', { headers: { [MOTION_RUN_HEADER]: "loop1" } }))
    .mockResolvedValueOnce(Response.json({ stopped: false, other: true }));
  vi.stubGlobal("fetch", fetch);
  const started = vi.fn();
  await motionClient.run("1", initial, () => {}, signal(), started);
  expect(started).toHaveBeenCalledWith("loop1");
  expect(await motionClient.stop("1", "loop1")).toBe("ended");
  expect(fetch.mock.calls[1]?.[0]).toMatch(/\/projects\/1\/run\?run=loop1$/);
});

const other = { id: "loop9", input: { ...initial, baseRevision: 1, instruction: "The other tab" }, startedAt: 12 };
const stream = (...events: RunEvent[]): MotionStudioClient["follow"] => async (_, __, on) => events.forEach(on);

it("waits for the id of its run before it stops anything", async () => {
  const client = await open(), stop = vi.spyOn(client, "stop").mockResolvedValue("stopped");
  let answer!: () => void;
  vi.spyOn(client, "run").mockImplementationOnce(async (_, __, ___, signal, started) => {
    await new Promise<void>(resolve => { answer = resolve; });
    started?.("loop2");
    await new Promise(resolve => signal.addEventListener("abort", resolve));
  });
  change(ask, "Mine"); click("Ask"); click("Stop");
  expect(stop).not.toHaveBeenCalled();
  await act(async () => answer());
  await screen.findByRole("button", { name: "Retry" });
  expect(stop.mock.calls).toEqual([["1", "loop2"]]);
});

it("shows how the run ended when Stop came too late, with Retry only if nothing was stored", async () => {
  const client = await open(), start = client.run;
  vi.spyOn(client, "run").mockImplementationOnce(async (id, input, _, signal, started) => {
    await start(id, input, () => {}, new AbortController().signal, started);
    await new Promise(resolve => signal.addEventListener("abort", resolve));
  });
  vi.spyOn(client, "stop").mockResolvedValue("ended");
  change(ask, "Mine"); click("Ask");
  await act(async () => {});
  click("Stop");
  await version(2);
  await screen.findByRole("button", { name: "Ask" });
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(value(ask)).toBe("");

  vi.spyOn(client, "run").mockImplementationOnce((_, __, ___, signal, started) => { started?.("loop3"); return new Promise(resolve => signal.addEventListener("abort", () => resolve())); });
  vi.spyOn(client, "follow").mockImplementationOnce(stream({ type: "error", code: "failed", message: "It broke." }));
  change(ask, "Again"); click("Ask"); click("Stop");
  expect((await screen.findByRole("alert")).textContent).toContain("It broke.");
  expect(button("Retry")).toBeTruthy();
});

it("doesn't stay on Stopping when the answer to the start is lost after Stop", async () => {
  const client = await open(), stop = vi.spyOn(client, "stop");
  let drop!: () => void;
  vi.spyOn(client, "run").mockImplementationOnce(() => new Promise((_, no) => { drop = () => no(new Error("Dropped")); }));
  change(ask, "Mine"); click("Ask"); click("Stop");
  expect(document.body.textContent).toContain("Stopping");
  await act(async () => drop());
  await screen.findByRole("button", { name: "Retry" });
  expect(document.body.textContent).not.toContain("Stopping");
  expect(stop).not.toHaveBeenCalled();
});

it("doesn't adopt a run after the answer to its own start was lost", async () => {
  const client = await open(), read = client.open;
  client.open = async id => ({ ...await read(id), run: other });
  vi.spyOn(client, "run").mockRejectedValueOnce(new Error("Dropped"));
  const follow = vi.spyOn(client, "follow").mockImplementation(() => new Promise(() => {}));
  change(ask, "Mine"); click("Ask");
  await waitFor(() => expect(follow).toHaveBeenCalledTimes(1));
  expect(follow.mock.calls[0]?.[1]).toBe("loop9");
  expect(value(ask)).toBe("The other tab");
  expect(JSON.parse(sessionStorage.getItem("stash.motion.1 instructions")!)).toEqual({ "": "Mine" });
});

it("offers no second run when the answer was lost and a version came", async () => {
  const client = await open(), start = client.run;
  vi.spyOn(client, "run").mockImplementationOnce(async (id, input, _, signal) => { await start(id, input, () => {}, signal); throw new Error("Dropped"); });
  change(ask, "Mine"); click("Ask");
  expect((await screen.findByRole("alert")).textContent).toContain("newer version has been stored");
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(value(ask)).toBe("Mine");
});

it("blocks another run while the outcome is unknown, and finds it after Reload", async () => {
  const client = await open(), start = client.run, run = vi.spyOn(client, "run");
  run.mockImplementationOnce(async (id, input, _, signal, started) => { await start(id, input, () => {}, signal, started); throw new Error("Network error"); });
  vi.spyOn(client, "open").mockRejectedValueOnce(new Error("Network error"));
  change(ask, "Mine"); click("Ask");
  await screen.findByRole("button", { name: "Reload" });
  expect(screen.getByRole("alert").textContent).toContain("Couldn’t check what became of the run.");
  expect(button("Ask").disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(screen.queryByText("Stopped")).toBeNull();
  fireEvent.submit(field(ask).closest("form")!);
  expect(run).toHaveBeenCalledTimes(1);
  click("Reload");
  await version(2);
  await waitFor(() => expect(value(ask)).toBe(""));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(run).toHaveBeenCalledTimes(1);
});

it("doesn't block for good when nobody can say how a run ended", async () => {
  const client = await open();
  vi.spyOn(client, "run").mockImplementationOnce(async (_, __, ___, ____, started) => { started?.("loop2"); throw new Error("Dropped"); });
  vi.spyOn(client, "open").mockRejectedValueOnce(new Error("Network error"));
  const follow = vi.spyOn(client, "follow").mockImplementation(stream({ type: "error", code: "lost", message: "This run cannot be followed from here." }));
  change(ask, "Mine"); click("Ask");
  click(await screen.findByRole("button", { name: "Reload" }).then(() => "Reload"));
  await screen.findByText(/Couldn’t find out how the run ended/);
  expect(follow.mock.calls.map(c => c[1])).toEqual(["loop2", "loop2"]);
  expect(button("Ask").disabled).toBe(false);
  expect(value(ask)).toBe("Mine");
});

it("blocks another run after a Stop that failed, until the project was read again", async () => {
  const client = await open();
  holdRun(client);
  vi.spyOn(client, "stop").mockRejectedValueOnce(new Error("Network error"));
  vi.spyOn(client, "follow").mockImplementation(stream({ type: "error", code: "stopped", message: "The run was stopped." }));
  change(ask, "Mine"); click("Ask"); click("Stop");
  expect((await screen.findByRole("alert")).textContent).toContain("Couldn’t confirm the stop");
  expect(button("Ask").disabled).toBe(true);
  click("Reload");
  await screen.findByRole("button", { name: "Retry" });
  expect(button("Retry").disabled).toBe(false);
});

it("keeps what was typed apart from the instruction of a followed run and its retry", async () => {
  const client = await open(), read = client.open;
  cleanup();
  sessionStorage.setItem("stash.motion.1 instructions", JSON.stringify({ "": "My own words" }));
  let live = true;
  client.open = async id => ({ ...await read(id), run: live ? other : null });
  vi.spyOn(client, "follow").mockImplementation(async (_, __, on) => { live = false; on({ type: "error", code: "failed", message: "It broke." }); });
  const run = vi.spyOn(client, "run");
  renderUI(<MotionStudio id="1" client={client} />);
  await screen.findByRole("button", { name: "Retry" });
  expect(value(ask)).toBe("My own words");
  expect(button("Ask").disabled).toBe(false);
  click("Retry");
  await version(2);
  expect(run.mock.calls[0]?.[1].instruction).toBe("The other tab");
  expect(value(ask)).toBe("My own words");
});

it("stops only its own run, and then shows the newer one", async () => {
  const client = await open(), read = client.open;
  let newer = false;
  client.open = async id => ({ ...await read(id), run: newer ? other : null });
  vi.spyOn(client, "run").mockImplementationOnce(async (_, __, ___, signal, started) => {
    started?.("loop1");
    await new Promise(resolve => signal.addEventListener("abort", resolve));
  });
  const stop = vi.spyOn(client, "stop").mockResolvedValue("ended");
  const follow = vi.spyOn(client, "follow").mockImplementationOnce(stream({ type: "error", code: "stopped", message: "The run was stopped." }))
    .mockImplementation(() => new Promise(() => {}));
  change(ask, "Mine");
  click("Ask");
  newer = true;
  click("Stop");
  await waitFor(() => expect(follow.mock.calls.map(c => c[1])).toEqual(["loop1", "loop9"]));
  expect(stop).toHaveBeenCalledWith("1", "loop1");
  expect(value(ask)).toBe("The other tab");
  click("Stop");
  await waitFor(() => expect(stop).toHaveBeenLastCalledWith("1", "loop9"));
});

it("doesn't pass another run's result off as its own after a cut", async () => {
  const client = await open(), read = client.open;
  client.open = async id => ({ ...await read(id), run: { id: "loop2", input: { ...initial, baseRevision: 1, instruction: "The other tab" }, startedAt: 12 } });
  vi.spyOn(client, "run").mockImplementationOnce(async (_, __, ___, ____, started) => { started?.("loop1"); throw new Error("Dropped"); });
  const follow = vi.spyOn(client, "follow").mockImplementation(() => new Promise(() => {}));
  const stop = vi.spyOn(client, "stop").mockResolvedValue("stopped");
  change(ask, "Mine");
  click("Ask");
  await waitFor(() => expect(follow).toHaveBeenCalledTimes(1));
  expect(value(ask)).toBe("The other tab");
  click("Stop");
  await waitFor(() => expect(stop).toHaveBeenCalledWith("1", "loop2"));
});

function holdEdit(client: MotionStudioClient) {
  const edit = client.edit;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(client, "edit").mockImplementationOnce(async (...args) => { await wait; return edit(...args); });
  return () => act(async () => release());
}

it("computes queued X from the latest position of the original selection", async () => {
  const client = await open(), finish = holdEdit(client), frame = connect();
  frame.hit("title");
  change("X", "10"); enter("X");
  change("X", "20"); enter("X");
  frame.hit("photo");
  await finish();
  expect((await client.version("1", 3)).spec.offsets).toEqual({ title: { x: 20, y: 0 } });
});

it("reports a missing queued property without writing to another part", async () => {
  const client = await open(), finish = holdEdit(client);
  connect().hit("title");
  vi.spyOn(client, "version").mockResolvedValueOnce({ spec: ad(), urls: {} });
  change("X", "10"); enter("X");
  change("Copy", "New title"); enter("Copy");
  await finish();
  expect(screen.getByRole("alert").textContent).toContain("property is no longer available");
  expect(client.edit).toHaveBeenCalledTimes(1);
});

it("saves a return to the original copy while the change is pending", async () => {
  const client = await open(), finish = holdEdit(client);
  connect().hit("title");
  const original = value("Copy");
  change("Copy", "Temporary"); enter("Copy");
  change("Copy", original); enter("Copy");
  await finish();
  expect(client.edit).toHaveBeenCalledTimes(2);
  expect(value("Copy")).toBe(original);
});

it("warns before leaving until queued drags have saved", async () => {
  const client = await open(), finish = holdEdit(client), frame = connect();
  frame.hit("title", false, 5);
  frame.hit("title", false, 8);
  expect(leaving()).toBe(false);
  await finish();
  expect(leaving()).toBe(true);
});

it("blocks export of a superseded version until the edit saves", async () => {
  const client = await open(), finish = holdEdit(client);
  const download = vi.spyOn(client, "exportFile").mockImplementation(() => new Promise(() => {}));
  click("Export");
  connect().hit("title", false, 5);
  expect(button("Saving before export…").getAttribute("aria-busy")).toBe("true");
  click("HTML");
  expect(download).not.toHaveBeenCalled();
  await finish();
  click("HTML");
  expect(download.mock.calls[0]?.[1]).toBe(2);
});

it("keeps this instruction when a busy project refuses a start", async () => {
  const client = await open(), read = client.open;
  client.open = async id => ({ ...await read(id), run: { id: "loop1", input: initial, startedAt: 12 } });
  const follow = vi.spyOn(client, "follow");
  vi.spyOn(client, "run").mockRejectedValueOnce(new MotionError("Already working.", "busy"));
  change(ask, "My instruction");
  click("Ask");
  expect((await screen.findByRole("alert")).textContent).toContain("Already working.");
  expect(value(ask)).toBe("My instruction");
  expect(follow).not.toHaveBeenCalled();
});

it("returns the local draft after following another run in the same field", async () => {
  const client = await open();
  change(ask, "My draft");
  vi.spyOn(client, "version").mockRejectedValueOnce(new Error("Expired"));
  connect().reply({ type: "error", message: "Expired" });
  await screen.findByRole("alert");
  const input = { ...initial, baseRevision: 1 };
  const project = await client.open("1");
  vi.spyOn(client, "open").mockResolvedValueOnce({ ...project, run: { id: "loop1", input, startedAt: 12 } });
  let release!: () => void;
  vi.spyOn(client, "follow").mockImplementationOnce(async (id, _, on, signal) => {
    await new Promise<void>(resolve => { release = resolve; });
    await client.run(id, input, on, signal);
  });
  click("Reload");
  await screen.findByRole("button", { name: "Stop" });
  expect(value(ask)).toBe(input.instruction);
  await act(async () => release());
  expect(value(ask)).toBe("My draft");
});

it.each(["Ask", "Retry"])("waits for look pictures before %s", async action => {
  const client = await open(), add = client.addLook;
  const run = vi.spyOn(client, "run");
  change(ask, "Use my picture");
  if (action === "Retry") {
    run.mockRejectedValueOnce(new Error("Try again"));
    click("Ask");
    await screen.findByRole("button", { name: "Retry" });
    run.mockClear();
  }
  let release!: () => void;
  client.addLook = async (...args) => {
    await new Promise<void>(resolve => { release = resolve; });
    return add(...args);
  };
  click("Pictures for the look");
  fireEvent.change(screen.getByLabelText("Pictures for the look", { selector: "input" }), {
    target: { files: [new File([], "Look.png", { type: "image/png" })] },
  });
  expect(button(action).disabled).toBe(true);
  fireEvent.submit(field(ask).closest("form")!);
  expect(run).not.toHaveBeenCalled();
  await act(async () => release());
  expect(button(action).disabled).toBe(false);
});

it("replays a run that finished during a disconnect before offering retry", async () => {
  const client = await open(), start = client.run;
  const log: RunEvent[] = [];
  vi.spyOn(client, "run").mockImplementationOnce(async (id, input, _, signal, started) => {
    await start(id, input, e => log.push(e), signal, started);
    throw new MotionError("Connection ended", "cut");
  });
  vi.spyOn(client, "follow").mockImplementationOnce(async (_, __, on) => log.forEach(on));
  change(ask, "Finish once");
  click("Ask");
  await version(2);
  await screen.findByRole("button", { name: "Ask" });
  expect(value(ask)).toBe("");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(client.run).toHaveBeenCalledTimes(1);
});

it("ignores motion after release while waiting for the hit reply", async () => {
  const client = await open(), frame = connect(), request = frame.press();
  frame.release(5);
  fireEvent.pointerMove(screen.getByTestId("motion-surface"), { pointerId: 1, clientX: 80, clientY: 30 });
  frame.reply({ ...request, id: "title" });
  await version(2);
  expect((await client.version("1", 2)).spec.offsets.title?.x).toBe(10);
});

it("allows another Play after the reference rejected playback", async () => {
  await open();
  const frame = connect();
  frame.reply({ type: "settled", seq: frame.latest("seek").seq });
  const play = vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new Error("Blocked"));
  click("Play");
  await screen.findByRole("alert");
  click("Play");
  expect(play).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps what was typed after the page was left or loaded anew", async () => {
  const client = await open();
  change(ask, "Not sent yet");
  connect().hit("title");
  change("Copy", "Not saved yet");
  cleanup();
  renderUI(<MotionStudio id="1" client={client} />);
  await version(1);
  expect(value(ask)).toBe("Not sent yet");
  connect().hit("title");
  expect(value("Copy")).toBe("Not saved yet");
});

it("drops a kept property or brand draft once its field was saved with another value", async () => {
  const client = await open(memoryClient(ad()));
  connect().hit("kicker");
  change("Copy", "Older words");
  fireEvent.click(screen.getByText(/Brand ·/));
  change("Name", "Older name");
  cleanup();
  await client.edit("1", { baseRevision: 1, edit: { op: "copy", target: { part: "kicker" }, value: "Newer words" } });
  await client.edit("1", { baseRevision: 2, edit: { op: "rebrand", name: "Newer name" } });
  renderUI(<MotionStudio id="1" client={client} />);
  await version(3);
  fireEvent.click(screen.getByText(/Brand ·/));
  expect(value("Name")).toBe("Newer name");
  expect(button("Apply brand").disabled).toBe(true);
  connect().hit("kicker");
  expect(value("Copy")).toBe("Newer words");
  expect(JSON.parse(sessionStorage.getItem("stash.motion.1 changes")!)).toEqual({});
});

it("opens without a readable store, and still takes a draft", async () => {
  vi.stubGlobal("sessionStorage", { getItem() { throw new Error("Denied"); }, setItem() { throw new Error("Denied"); }, removeItem() { throw new Error("Denied"); }, clear() {} });
  await open();
  change(ask, "Here for now");
  expect(value(ask)).toBe("Here for now");
  expect(leaving()).toBe(false);
});

it.each(["not json", "[1]", "null", "7"])("takes a stored draft it can't read as none: %s", async text => {
  sessionStorage.setItem("stash.motion.1 instructions", text);
  await open();
  expect(value(ask)).toBe("");
});

it("finishes queued edits after the page is left, and shows them on a page opened meanwhile", async () => {
  const client = await open(), finish = holdEdit(client);
  connect().hit("title");
  change("X", "10"); enter("X");
  change("X", "20"); enter("X");
  cleanup();
  renderUI(<MotionStudio id="1" client={client} />);
  await version(1);
  await finish();
  await version(3);
  expect((await client.version("1", 3)).spec.offsets).toEqual({ title: { x: 20, y: 0 } });
  connect().hit("title");
  expect(value("X")).toBe("20");
  await waitFor(() => expect(JSON.parse(sessionStorage.getItem("stash.motion.1 changes")!)).toEqual({}));
});

it("follows its own run again after the page was left, and then lets the sent instruction go", async () => {
  const client = await open(), start = client.run;
  let release!: () => void;
  vi.spyOn(client, "run").mockImplementationOnce(async (id, input, _, signal, started) => {
    await start(id, input, () => {}, new AbortController().signal, started);
    await new Promise(resolve => signal.addEventListener("abort", resolve));
  });
  change(ask, "Sent"); click("Ask");
  await act(async () => {});
  cleanup();
  const follow = client.follow;
  vi.spyOn(client, "follow").mockImplementationOnce(async (...args) => { await new Promise<void>(resolve => { release = resolve; }); return follow(...args); });
  renderUI(<MotionStudio id="1" client={client} />);
  await screen.findByRole("button", { name: "Stop" });
  expect(value(ask)).toBe("Sent");
  await act(async () => release());
  await screen.findByRole("button", { name: "Ask" });
  expect(vi.mocked(client.follow).mock.calls[0]?.[1]).toBe("loop2");
  expect(value(ask)).toBe("");
});

it("loads the component again with Reload after its media could not be renewed", async () => {
  const client = await open();
  vi.spyOn(client, "version").mockRejectedValueOnce(new Error("Expired"));
  const frame = connect();
  await act(async () => frame.reply({ type: "error", message: "Expired" }));
  await screen.findByRole("alert");
  click("Reload");
  await waitFor(() => expect(client.version).toHaveBeenCalledTimes(2));
  const next = connect();
  next.reply({ type: "settled", seq: next.latest("seek").seq });
  expect(frame.frame.isConnected).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
});

const still = (name = "Look.png") => new File([], name, { type: "image/png" });
const notes = () => new File(["x"], "Notes.txt", { type: "text/plain" });
it.each([
  ["a video among others", () => [notes(), still(), video()], "Skipped Notes.txt. Drop one video and pictures for its look.", true],
  ["too many pictures and two others", () => [notes(), video(), ...["a", "b", "c", "d", "e"].map(n => still(n + ".png")), new File([], "Second.mp4", { type: "video/mp4" })],
    "Skipped Notes.txt, Second.mp4. Drop one video and pictures for its look. Skipped e.png. Use at most 4 pictures for the look.", true],
  ["two videos", () => [video(), new File([], "Second.mp4", { type: "video/mp4" })], "Skipped Second.mp4. Drop one video and pictures for its look.", true],
  ["a picture and a text", () => [notes(), still()], "Skipped Notes.txt. Drop one video and pictures for its look.", false],
  ["only a text", () => [notes()], "Choose a video file to begin.", false],
  ["a video and a picture", () => [still(), video()], "", true],
] as const)("takes what it can use from a drop of %s, and names what it left", async (_, files, said, taken) => {
  vi.stubGlobal("URL", class extends URL { static override createObjectURL() { return "blob:look"; } static override revokeObjectURL() {} });
  renderUI(<MotionHome client={memoryClient()} />);
  await screen.findByLabelText("Maker");
  fireEvent.drop(document.body, { dataTransfer: { files: files() } });
  expect(screen.queryByRole("alert")?.textContent ?? "").toBe(said);
  expect(!!screen.queryByText("Intro.webm")).toBe(taken);
  expect(!!screen.queryByAltText("Look.png")).toBe(files().some(f => f.name === "Look.png"));
  expect(button("Make component")).toBeTruthy();
});

it("keeps the chosen video when something else is dropped", async () => {
  renderUI(<MotionHome client={memoryClient()} />);
  await screen.findByLabelText("Maker");
  fireEvent.drop(document.body, { dataTransfer: { files: [video()] } });
  fireEvent.drop(document.body, { dataTransfer: { files: [notes()] } });
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.getByText("Intro.webm")).toBeTruthy();
});

it("offers no Stop once the project is there, and no second one while it opens", async () => {
  const client = memoryClient(), create = vi.spyOn(client, "create");
  renderUI(<MotionHome client={client} />);
  await screen.findByLabelText("Maker");
  await submitVideo();
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Make component" })).toBeNull();
  expect(screen.getByText("Opening the project")).toBeTruthy();
  expect(create).toHaveBeenCalledTimes(1);
});

it("shows a project that can't be read beside the others, without a link", async () => {
  const client = memoryClient();
  await client.create({ source: { file: video() }, request: "" }, () => {}, signal());
  const list = client.list;
  client.list = async () => [...await list(), { id: "2", title: "Older piece", revision: 3, request: "", mode: "recreate" as const, source: null }];
  renderUI(<MotionHome client={client} />);
  expect((await screen.findByText("Older piece")).closest("a")).toBeNull();
  expect(screen.getByText("This project can’t be read.")).toBeTruthy();
  expect(screen.getByText("Intro.webm").closest("a")).toBeTruthy();
});

it("swaps the editor's frame for the visitor's page while trying, and back", async () => {
  const client = await open();
  const edit = vi.spyOn(client, "edit"), run = vi.spyOn(client, "run");
  const { hit, latest } = connect();
  hit("title");
  expect(screen.getByLabelText(scoped)).toBeTruthy();
  const playhead = () => (field("Playhead") as HTMLInputElement).value;
  const at = playhead(), seeks = latest("seek").seq;

  click("Try it");
  expect(button("Try it").getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByLabelText(scoped)).toBeNull();
  const tried = field("Component to try") as HTMLIFrameElement;
  expect(tried.getAttribute("sandbox")).toBe("allow-scripts");
  expect(tried.srcdoc).toContain('{ ...{"interactive":true}');
  expect(tried.srcdoc).not.toContain("__stretched");
  expect(tried.srcdoc).not.toContain("pointer-events:auto");
  expect(screen.getByTestId("motion-surface").className).toContain("invisible");
  expect(screen.getByText(/^Try it: press and hold “Add”\. Tab reaches them too\. Reduced motion is on/)).toBeTruthy();
  click("Reset");
  expect(field("Component to try")).not.toBe(tried);

  click("Done");
  expect(document.activeElement).toBe(button("Try it"));
  expect(screen.queryByLabelText("Component to try")).toBeNull();
  expect(screen.getByTestId("motion-surface").className).not.toContain("invisible");
  expect(playhead()).toBe(at);
  expect(latest("seek").seq).toBe(seeks);
  hit("title");
  expect(screen.getByLabelText(scoped)).toBeTruthy();

  // The reference view has no piece to try.
  click("Try it");
  fireEvent.click(screen.getByRole("radio", { name: "Reference" }));
  expect(screen.queryByLabelText("Component to try")).toBeNull();
  expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: "Component" }));

  // Anything that belongs to the editor ends it: here the timeline.
  click("Try it");
  fireEvent.change(field("Playhead"), { target: { value: "500" } });
  expect(screen.queryByLabelText("Component to try")).toBeNull();
  expect(edit).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("cuts a long name for a part that only its words name", () => {
  const spec = card();
  const words = "Read every word of this long note before you go on to the next part of it";
  const preview = buildPreview({ spec: {
    ...spec, html: spec.html.replace("Today &amp; later", words), interactions: [{ id: "over", trigger: "hover", part: "title", from: "start", to: "ready" }],
  }, urls: {} });
  expect(interactionsLine(preview, false)).toBe("Try it: hover “Read every word of this long note befor…”. Tab reaches them too.");
});

it("says so when parts keep states of their own", () => {
  const spec = card(), hover = (id: string, part: string) => ({ id, trigger: "hover" as const, part, from: "start", to: "ready", owns: [part] });
  const preview = buildPreview({ spec: { ...spec, interactions: [hover("a", "row-a"), hover("b", "row-b")] }, urls: {} });
  expect(interactionsLine(preview, false)).toContain("Each keeps its own state.");
});

it("names a part by its words when its label is only spaces", () => {
  const spec = card(), preview = buildPreview({ spec: {
    ...spec, html: spec.html.replace('data-part="title"', 'data-part="title" aria-label="  "'), interactions: [{ id: "over", trigger: "hover", part: "title", from: "start", to: "ready" }],
  }, urls: {} });
  expect(interactionsLine(preview, false)).toContain("hover “Today & later”");
  expect(preview.names.get("title")).toBe("title");
});

it("names a part by the words inside it, however deep they are", () => {
  const spec = card(), { doc } = buildPreview({ spec, urls: {} });
  const line = (html: string) => interactionsLine({
    spec: { ...spec, slots: [{ id: "go", kind: "text", value: "Start\n free", label: "Button text" }, { id: "cup", kind: "image", media: null, alt: "A red cup", provenance: { from: "user" } }] }, markup: readMotionMarkup(html).markup,
    doc: { ...doc, interactions: [{ ...doc.interactions[0]!, trigger: "hover", part: "primary" }] },
  }, false);
  const said = (inside: string) => line(`<button data-part="primary">${inside}</button>`).match(/hover “(.*?)”/)?.[1];
  expect(said('<span data-part="shade"></span><span data-part="face"><span data-part="label" data-slot="go"></span></span>')).toBe("Start free");
  expect(said('<span aria-hidden="true">x</span><span data-part="a">Save</span><span data-part="b">2<b>4</b></span>')).toBe("Save 24");
  expect(said('<span data-part="icon" aria-label="Close"></span>')).toBe("Close");
  expect(said('<span data-part="icon"></span>')).toBe("primary");
  expect(said('<img data-part="pic" data-slot="cup">')).toBe("A red cup");
});

it("names a part by its aria-label when the label of its slot is only spaces", () => {
  const spec = card(), slot = readMotionMarkup(spec.html).markup.parts.get("photo")!.el.slot;
  const preview = buildPreview({ spec: { ...spec, html: spec.html.replace('data-part="photo"', 'data-part="photo" aria-label="A lake"'), slots: spec.slots.map(s => s.id === slot ? { ...s, label: "  " } : s) }, urls: {} });
  expect(preview.names.get("photo")).toBe("A lake (photo)");
});

it("does not call a version Not audited while it is being audited, or when its check did not finish", async () => {
  const client = memoryClient();
  await client.create({ source: { file: video() }, request: "A card", mode: "original" }, () => {}, signal());
  await client.run("1", initial, () => {}, signal());
  renderUI(<MotionStudio client={client} id="1" />);
  await version(1);
  await screen.findByText("Not audited");
  const run = holdRun(client);
  click(/Lineup/); change("Auditor", "codex");
  change(ask, "Slower"); click("Ask");
  await waitFor(() => expect(button("Stop")).toBeTruthy());
  await client.restore("1", 1, 1);
  const seat = (role: "maker" | "auditor", status: "Working" | "Done" | "Did not finish"): RunEvent => ({ type: "seat", role, model: role === "maker" ? "claude" : "codex", status });
  run.emit(seat("maker", "Working"), { type: "version", revision: 2, score: null }, seat("maker", "Done"));
  await version(2);
  expect(screen.getByText("Not audited")).toBeTruthy();
  run.emit(seat("auditor", "Working"));
  expect(screen.queryByText("Not audited")).toBeNull();
  Object.assign((await client.open("1")).versions.at(-1)!, { check: "unfinished" });
  run.emit(seat("auditor", "Did not finish"), { type: "done", check: "unfinished" });
  expect(screen.queryByText("Not audited")).toBeNull();
  await run.finish();
  expect(document.body.textContent).toContain("The check did not finish");
  expect(screen.queryByText("Not audited")).toBeNull();
});

it("says so when a piece only plays on load", () => {
  const preview = buildPreview({ spec: { ...card(), interactions: [] }, urls: {} });
  expect(interactionsLine(preview, false)).toBe("No hover, press or click. It only plays on load.");
});

it("makes something original from a reference, which needs a request, and calls an unaudited version Not audited", async () => {
  const client = memoryClient(), create = vi.spyOn(client, "create"), run = vi.spyOn(client, "run");
  const home = renderUI(<MotionHome client={client} />);
  await screen.findByLabelText("Maker");
  fireEvent.drop(field("Reference video"), { dataTransfer: { files: [video()] } });
  click("Make something original");
  const make = () => screen.getByRole("button", { name: "Make component" }) as HTMLButtonElement;
  expect(make().disabled).toBe(true);
  change("What should it make?", "A launch card with a button");
  expect(make().disabled).toBe(false);
  click("Make component");
  await waitFor(() => expect(push).toHaveBeenCalledWith("/motion/1"));
  expect(create.mock.calls[0]![0]).toMatchObject({ mode: "original", request: "A launch card with a button" });
  home.unmount();
  const studio = renderUI(<MotionStudio client={client} id="1" />);
  await version(1);
  expect(run.mock.calls[0]![1].instruction).toBe("A launch card with a button");
  await screen.findByText("Not audited");
  expect(document.body.textContent).not.toMatch(/recreat|match/i);
  studio.unmount();
  const [stored] = (await client.open("1")).versions;
  Object.assign(stored!, { check: "open", audit: { model: "Astra", verdict: "fix", summary: "Check the title.", findings: [{ part: "title", t: 200, issue: "No weight.", fix: "Add a spring." }], answers: null } });
  const audited = renderUI(<MotionStudio client={client} id="1" />);
  await version(1);
  await waitFor(() => expect(document.body.textContent).toContain("1 problem"));
  expect(screen.queryByText("Not audited")).toBeNull();
  expect(document.body.textContent).not.toMatch(/recreat|match|difference/i);
  audited.unmount();
  renderUI(<MotionHome client={client} />);
  expect((await screen.findByRole("link", { name: /Intro\.webm/ })).textContent).toContain("Original · Version 1");
});

it("expands track lanes, selects on click, retimes once with exact payloads, and previews interaction states", async () => {
  const client = await open(memoryClient(card()));
  const tracksBtn = await screen.findByRole("button", { name: /^Tracks ·/ });
  expect(tracksBtn.querySelector("svg")).toBeNull();
  fireEvent.click(tracksBtn);
  const region = within(screen.getByRole("region", { name: "Timeline tracks" }));
  const bar = region.getByRole("button", { name: /add · 1000 to 1500 ms/i });
  fireEvent.click(bar);
  expect(screen.getByRole("heading", { name: "add" })).toBeTruthy();

  const track = document.querySelector<HTMLElement>('[data-lane-track="add"]')!;
  vi.spyOn(track, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 20));
  const startHandle = track.querySelector<HTMLElement>('[data-handle="start"]')!;
  const endHandle = track.querySelector<HTMLElement>('[data-handle="end"]')!;
  expect(bar.querySelector("[data-handle]")).toBeNull();
  expect(startHandle.getAttribute("role")).toBe("slider");
  expect(endHandle.getAttribute("role")).toBe("slider");

  const edit = vi.spyOn(client, "edit");
  // End trim sends durationMs only, once.
  fireEvent.pointerDown(endHandle, { button: 0, pointerId: 1, clientX: 150 });
  fireEvent.pointerMove(endHandle, { pointerId: 1, clientX: 170 });
  fireEvent.pointerUp(endHandle, { pointerId: 1, clientX: 170 });
  await waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
  expect(edit.mock.calls[0]?.[1].edit).toEqual({ op: "retime", parts: ["add"], durationMs: 700 });

  // Start trim sends startMs + durationMs (keeping end fixed at 1700), once.
  edit.mockClear();
  await version(2);
  const startHandle2 = document.querySelector<HTMLElement>('[data-lane-track="add"] [data-handle="start"]')!;
  fireEvent.pointerDown(startHandle2, { button: 0, pointerId: 2, clientX: 100 });
  fireEvent.pointerUp(startHandle2, { pointerId: 2, clientX: 120 });
  await waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
  expect(edit.mock.calls[0]?.[1].edit).toEqual({ op: "retime", parts: ["add"], startMs: 1200, durationMs: 500 });

  // Whole-bar move sends startMs only, once.
  edit.mockClear();
  await version(3);
  const bar3 = document.querySelector<HTMLElement>('[data-lane-bar="add"]')!;
  fireEvent.pointerDown(bar3, { button: 0, pointerId: 3, clientX: 140 });
  fireEvent.pointerUp(bar3, { pointerId: 3, clientX: 130 });
  await waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
  expect(edit.mock.calls[0]?.[1].edit).toEqual({ op: "retime", parts: ["add"], startMs: 1100 });

  // Clicking an interaction state preview pill seeks to its target marker time.
  const pill = screen.getByRole("button", { name: /Preview press · add/i });
  fireEvent.click(pill);
  expect((field("Playhead") as HTMLInputElement).value).toBe("1150");
});

it("keeps zero-duration lanes movable without trim handles and avoids aria-pressed on owned pills", async () => {
  const spec = card();
  spec.tracks = [{ id: "snap", target: { part: "add" }, prop: "opacity", keys: [{ t: 500, v: 1 }], source: { status: "estimated" } }];
  spec.interactions.push({ id: "own-count", trigger: "click", part: "count", from: "ready", to: "pressed", owns: ["count"] });
  spec.tracks.push({ id: "count-flip", target: { part: "count" }, prop: "text", keys: [{ t: 1000, v: "0" }, { t: 1150, v: "1" }], source: { status: "estimated" } });
  const client = await open(memoryClient(spec));
  fireEvent.click(await screen.findByRole("button", { name: /^Tracks ·/ }));
  const track = document.querySelector<HTMLElement>('[data-lane-track="add"]')!;
  expect(track.querySelector("[data-handle]")).toBeNull();
  vi.spyOn(track, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 20));
  const bar = track.querySelector<HTMLElement>('[data-lane-bar="add"]')!;
  const edit = vi.spyOn(client, "edit");
  fireEvent.pointerDown(bar, { button: 0, pointerId: 1, clientX: 50 });
  fireEvent.pointerUp(bar, { pointerId: 1, clientX: 70 });
  await waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
  expect(edit.mock.calls[0]?.[1].edit).toEqual({ op: "retime", parts: ["add"], startMs: 700 });

  const ownedPill = screen.getByRole("button", { name: /click · count \(try it\)/i });
  expect(ownedPill.hasAttribute("aria-pressed")).toBe(false);
  fireEvent.click(ownedPill);
  expect(ownedPill.hasAttribute("aria-pressed")).toBe(false);
});

it("supports curve presets, custom bezier inputs without turning blanks into 0, and spring bounce slider in Inspector", async () => {
  const client = await open(memoryClient(card()));
  const { hit } = connect();
  hit("card");
  change("Easing", JSON.stringify([0.2, 0.9, 0.25, 1]));
  await version(2);
  const x1 = await screen.findByLabelText("Bezier x1") as HTMLInputElement;
  fireEvent.change(x1, { target: { value: "" } });
  fireEvent.blur(x1);
  expect(x1.value).toBe("0.2");
  fireEvent.change(x1, { target: { value: "0.3" } });
  fireEvent.keyDown(x1, { key: "Enter" });
  await version(3);
  expect((await client.version("1", 3)).spec.tracks.find(t => t.prop === "x")?.keys[1]?.ease).toEqual([0.3, 0.9, 0.25, 1]);

  change("Easing", JSON.stringify({ spring: { bounce: 0.18 } }));
  await version(4);
  const slider = await screen.findByLabelText("Spring bounce") as HTMLInputElement;
  expect(slider.value).toBe("0.18");
  fireEvent.pointerUp(slider, { target: { value: "0.42" } });
  await waitFor(async () => expect((await client.version("1", (await client.open("1")).revision)).spec.tracks.find(t => t.prop === "x")?.keys[1]?.ease).toEqual({ spring: { bounce: 0.42 } }));
});

it("downloads and imports JSON specs with validation errors, unrepresented-diff rejection, and no-op feedback", async () => {
  const client = await open(memoryClient(card()));
  const hadCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const hadRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  const createUrl = vi.fn(() => "blob:json-test");
  const revokeUrl = vi.fn();
  Object.defineProperty(URL, "createObjectURL", { value: createUrl, configurable: true, writable: true });
  Object.defineProperty(URL, "revokeObjectURL", { value: revokeUrl, configurable: true, writable: true });
  const clickLink = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    click("Export");
    click("Download JSON");
    expect(createUrl).toHaveBeenCalled();
    expect(clickLink).toHaveBeenCalled();
  } finally {
    if (hadCreate) Object.defineProperty(URL, "createObjectURL", hadCreate); else delete (URL as Partial<typeof URL>).createObjectURL;
    if (hadRevoke) Object.defineProperty(URL, "revokeObjectURL", hadRevoke); else delete (URL as Partial<typeof URL>).revokeObjectURL;
  }

  const input = screen.getByLabelText("Import JSON spec") as HTMLInputElement;
  const badFile = new File(["{not json"], "bad.json", { type: "application/json" });
  fireEvent.change(input, { target: { files: [badFile] } });
  expect((await screen.findByRole("alert")).textContent).toContain("not valid JSON");

  const incompatible = { ...card(), durationMs: card().durationMs + 500 };
  fireEvent.change(input, { target: { files: [new File([JSON.stringify(incompatible)], "diff.json", { type: "application/json" })] } });
  expect((await screen.findByRole("alert")).textContent).toContain("durationMs");

  const reportOnly = { ...card(), report: { ...card().report, recreated: ["Changed report only"] } };
  fireEvent.change(input, { target: { files: [new File([JSON.stringify(reportOnly)], "report.json", { type: "application/json" })] } });
  expect((await screen.findByRole("alert")).textContent).toContain("report");

  const reordered = { ...card(), tracks: [...card().tracks].reverse() };
  fireEvent.change(input, { target: { files: [new File([JSON.stringify(reordered)], "order.json", { type: "application/json" })] } });
  expect((await screen.findByRole("alert")).textContent).toContain("ordering");

  fireEvent.change(input, { target: { files: [new File([JSON.stringify(card())], "same.json", { type: "application/json" })] } });
  expect((await screen.findByRole("alert")).textContent).toContain("No changes found");

  const edited = card();
  edited.styles.card = { ...edited.styles.card, opacity: 0.7 };
  fireEvent.change(input, { target: { files: [new File([JSON.stringify(edited)], "good.json", { type: "application/json" })] } });
  await version(2);
  expect((await client.version("1", 2)).spec.styles.card?.opacity).toBe(0.7);
});

it("allows dropping an image onto the stage, blocks invalid slot drops from bubbling, and protects shared slots", async () => {
  const client = await open(memoryClient(card()));
  const stage = document.querySelector<HTMLElement>("[data-drop-stage]")!;
  const file = new File([new Uint8Array(readFileSync("public/brand/models/google-gemini.png"))], "dropped.png", { type: "image/png" });
  const edit = vi.spyOn(client, "edit");
  fireEvent.dragOver(stage, { dataTransfer: { types: ["Files"], files: [file] } });
  const slotChip = document.querySelector<HTMLElement>('[data-drop-slot="photo"]')!;
  expect(slotChip).toBeTruthy();

  const badDrop = new File(["x"], "clip.mp4", { type: "video/mp4" });
  fireEvent.drop(slotChip, { dataTransfer: { types: ["Files"], files: [badDrop] } });
  expect((await screen.findByRole("alert")).textContent).toContain("isn’t a supported image file");
  expect(edit).not.toHaveBeenCalled();

  fireEvent.drop(stage, { dataTransfer: { types: ["Files"], files: [file] } });
  await version(2);
  expect((await client.version("1", 2)).spec.slots[0]).toMatchObject({ media: { root: "store" }, provenance: { from: "user" } });

  cleanup();
  const sharedSpec = card();
  sharedSpec.html = sharedSpec.html.replace("</div>", '<img data-part="photo-b" data-slot="photo"></div>');
  sharedSpec.styles["photo-b"] = { position: "absolute", left: 10, top: 10, width: 40, height: 40 };
  const sharedClient = await open(memoryClient(sharedSpec));
  const sharedEdit = vi.spyOn(sharedClient, "edit");
  connect().hit("photo");
  fireEvent.drop(document.querySelector<HTMLElement>("[data-drop-stage]")!, { dataTransfer: { types: ["Files"], files: [file] } });
  expect((await screen.findByRole("alert")).textContent).toContain("shared with unselected parts");
  expect(sharedEdit).not.toHaveBeenCalled();
});
