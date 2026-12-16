import { createCanvasDoc, createFrame, getFrame, LOCAL, remove, setTiming } from "@stash/doc";
import type { SiteState } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MotionPanel } from "@/maker/motion/MotionPanel";
import { motionPlayer } from "@/maker/motion/player";
import { __resetInteract, enterInteract, gatePreviewMessage, registerActiveFrame } from "@/maker/site/interact";
import { getSiteSelection } from "@/maker/site/selection-store";

const clocks = vi.hoisted(() => vi.fn((_from: number, _to: number, options: { onComplete(): void; repeat: number }) => ({
  time: 0, play: vi.fn(), pause: vi.fn(), stop: vi.fn(), ...options,
})));
let realClock = false;
vi.mock("motion", async importOriginal => {
  const motion = await importOriginal<typeof import("motion")>();
  return { ...motion, get animate() { return realClock ? motion.animate : clocks; } };
});
const clock = () => clocks.mock.results.at(-1)!.value;
const makeId = "m_" + "a".repeat(32);
const page = { path: "work", title: "Work", file: "work.html" };
const canvasId = "preview";
const choice = "Then show page";
const dialog = () => within(screen.getByRole("dialog"));
const button = (name: string) => dialog().getByRole<HTMLButtonElement>("button", { name });
const iframe = () => screen.getByRole("dialog").querySelector("iframe");

afterEach(() => {
  cleanup();
  motionPlayer().close();
  __resetInteract();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  realClock = false;
  clocks.mockClear();
});

function open(rev = 2, durationS = 5) {
  const doc = createCanvasDoc();
  const motion = createFrame(doc, { makeType: "motion", x: 0, y: 0, width: 1920, height: 1080 }, LOCAL);
  setTiming(doc, motion, { durationS }, LOCAL);
  const frameId = createFrame(doc, { name: "Studio", makeType: "site", x: 2000, y: 0, width: 1440, height: 900, makeId }, LOCAL);
  const site: SiteState = { makeId, frameId, canvasId, title: "Site", rev, pages: [page], versions: [], spec: null, lastExport: null };
  const head = vi.fn((_signal: AbortSignal) => Promise.resolve(new Response(null, { headers: { "Content-Type": "text/html" } })));
  const requests = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === "HEAD" ? head(init.signal!) : Response.json(site));
  vi.stubGlobal("fetch", requests);
  const changes = vi.fn();
  doc.on("update", changes);
  const storage = vi.spyOn(Storage.prototype, "setItem");
  const qc = new QueryClient();
  render(<QueryClientProvider client={qc}>
    <MotionPanel canvasId={canvasId} doc={doc} frame={getFrame(doc, motion)!} selectedNodeIds={[motion]} />
  </QueryClientProvider>);
  const opener = screen.getByRole("button", { name: "Play motion full screen" });
  fireEvent.click(opener);
  return { head, doc, site, changes, storage, requests, opener, qc };
}

async function choose(trigger?: HTMLElement) {
  fireEvent.click(trigger ?? await dialog().findByRole("button", { name: choice }));
  fireEvent.click(dialog().getByRole("button", { name: /Studio.*Work/ }));
}

it("lists only built pages owned by this canvas and hides the choice otherwise", async () => {
  const { site, qc } = open(0);
  await waitFor(() => expect(qc.isFetching()).toBe(0));
  expect(dialog().queryByText(choice)).toBeNull();
  act(() => qc.setQueryData(["site", makeId], { ...site, rev: 1, canvasId: "other" }));
  await act(async () => {});
  expect(dialog().queryByText(choice)).toBeNull();
  act(() => qc.setQueryData(["site", makeId], { ...site, rev: 1 }));
  await choose();
});

it("cuts only on completion, pins the revision and never saves the choice", async () => {
  const { site, changes, storage, requests, opener } = open();
  fireEvent.click(button("Close preview"));
  fireEvent.click(screen.getByTestId("motion-loop"));
  fireEvent.click(opener);
  const trigger = await dialog().findByRole("button", { name: choice });
  vi.useFakeTimers();
  await choose(trigger);
  const intro = clock();
  expect(intro.repeat).toBe(0);
  expect(intro.play).toHaveBeenCalled();
  site.rev++;
  act(() => vi.advanceTimersByTime(6000));
  vi.useRealTimers();
  expect(iframe()).toBeNull();
  expect(button("Pause")).toBeTruthy();
  act(() => intro.onComplete());
  await waitFor(() => expect(iframe()?.getAttribute("src")).toBe(`/makes/site/${makeId}/2/work.html`));
  fireEvent.click(button("Close preview"));
  expect(motionPlayer().state?.loop).toBe(true);
  fireEvent.click(opener);
  expect(clock().repeat).toBe(Infinity);
  fireEvent.click(button("Close preview"));
  expect(changes).not.toHaveBeenCalled();
  expect(storage).not.toHaveBeenCalled();
  expect(requests.mock.calls.every(([, init]) => ["GET", "HEAD"].includes(init?.method ?? "GET"))).toBe(true);
});

it("ignores completion on a scrub to the end, then hands off when Play finishes", async () => {
  open();
  await choose();
  fireEvent.input(dialog().getByRole("slider"), { target: { value: "5" } });
  act(() => clock().onComplete());
  expect(iframe()).toBeNull();
  fireEvent.click(button("Play"));
  expect(button("Pause")).toBeTruthy();
  act(() => clock().onComplete());
  await waitFor(() => expect(iframe()).toBeTruthy());
});

it("replays from zero, advances and hands off again on the next real end", async () => {
  realClock = true;
  open(2, 0.5);
  await choose();
  await waitFor(() => expect(iframe()).toBeTruthy(), { timeout: 2000 });
  fireEvent.load(iframe()!);
  fireEvent.click(button("Replay"));
  expect(iframe()).toBeNull();
  const slider = () => dialog().getByRole<HTMLInputElement>("slider");
  expect(slider().valueAsNumber).toBeLessThan(0.1);
  await waitFor(() => expect(slider().valueAsNumber).toBeGreaterThan(0.1));
  expect(button("Pause")).toBeTruthy();
  expect(iframe()).toBeNull();
  await waitFor(() => expect(iframe()).toBeTruthy(), { timeout: 2000 });
});

it.each(["playing", "checking", "loading"])("cancels the player and page while %s", async phase => {
  const { head, qc } = open();
  await choose();
  const intro = clock();
  if (phase === "checking") head.mockReturnValueOnce(new Promise(() => {}));
  if (phase !== "playing") {
    act(() => intro.onComplete());
    await waitFor(() => expect(head).toHaveBeenCalled());
    if (phase === "loading") await waitFor(() => expect(iframe()).toBeTruthy());
  }
  if (phase === "checking") fireEvent.click(button("Close preview"));
  else fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(intro.stop).toHaveBeenCalled();
  if (phase === "checking") expect(head.mock.calls[0]![0].aborted).toBe(true);
  expect(qc.getQueryCache().getAll().every(q => !q.getObserversCount())).toBe(true);
  act(() => intro.onComplete());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.querySelector("iframe")).toBeNull();
});

it.each(["page", "frame", "file"])("does not substitute Home when the chosen %s disappears", async missing => {
  const { site, doc, head } = open();
  await choose();
  if (missing === "page") site.pages = [{ path: "index", file: "index.html", title: "Home" }];
  if (missing === "frame") act(() => remove(doc, [site.frameId], LOCAL));
  if (missing === "file") head.mockResolvedValueOnce(new Response(null, { status: 404 }));
  act(() => clock().onComplete());
  expect(await dialog().findByText("This page is unavailable")).toBeTruthy();
  expect(iframe()).toBeNull();
  fireEvent.click(button("Replay"));
  expect(button("Pause")).toBeTruthy();
});

it.each(["ready", "unavailable"])("returns to the page choice with reduced motion when the page is %s", async state => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const { head } = open();
  await choose();
  fireEvent.input(dialog().getByRole("slider"), { target: { value: "2" } });
  if (state === "unavailable") head.mockResolvedValueOnce(new Response(null, { status: 404 }));
  fireEvent.click(button("Show page"));
  if (state === "unavailable") await dialog().findByText("This page is unavailable");
  else {
    await waitFor(() => expect(iframe()).toBeTruthy());
    fireEvent.load(iframe()!);
  }
  fireEvent.click(button("Hide page"));
  expect(iframe()).toBeNull();
  expect(dialog().queryByRole("alert")).toBeNull();
  expect(clock().time).toBe(0);
  expect(dialog().getByRole<HTMLInputElement>("slider").valueAsNumber).toBe(0);
  expect(button("Play").disabled).toBe(true);
  expect(button("Show page")).toBeTruthy();
  fireEvent.click(button(choice));
  fireEvent.click(button("Motion only"));
  expect(dialog().queryByText("Show page")).toBeNull();
  expect(clock().play).not.toHaveBeenCalled();
});

it("shows a passive sandbox explicitly with reduced motion and keeps canvas selection isolated", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const { site } = open();
  const target = { canvasId, frameId: site.frameId, makeId, page: page.path, rev: site.rev, device: "desktop" } as const;
  const canvas = document.createElement("iframe");
  document.body.append(canvas);
  try {
    registerActiveFrame(enterInteract(target).gen, canvas);
    await choose();
    expect(button("Play").disabled).toBe(true);
    expect(clock().play).not.toHaveBeenCalled();
    fireEvent.click(button("Show page"));
    await waitFor(() => expect(iframe()).toBeTruthy());
    const el = iframe()!;
    expect(el.getAttribute("sandbox")).toBe("allow-scripts");
    expect(el.hasAttribute("inert")).toBe(true);
    expect(el.tabIndex).toBe(-1);
    const data = { type: "stash-site-select", stashId: "s3", rect: { x: 0, y: 0, width: 10, height: 10 }, text: "Go", tag: "h1", editable: true, href: null, alt: null };
    expect(gatePreviewMessage({ source: el.contentWindow, data }, () => target)).toBeNull();
    expect(gatePreviewMessage({ source: canvas.contentWindow, data }, () => target)?.kind).toBe("select");
    expect(getSiteSelection()).toBeNull();
  } finally {
    canvas.remove();
  }
});

it("rejects a failed iframe navigation even when the earlier file check passed", async () => {
  open();
  await choose();
  act(() => clock().onComplete());
  await waitFor(() => expect(iframe()).toBeTruthy());
  vi.stubGlobal("performance", { now: () => 100000, getEntriesByName: () => [
    { initiatorType: "iframe", startTime: 100000, responseStatus: 404 },
  ] });
  fireEvent.load(iframe()!);
  expect(dialog().getByText("This page is unavailable")).toBeTruthy();
});
