import { createCanvasDoc, createFrame, getFrame, LOCAL, remove, setTiming } from "@stash/doc";
import type { SiteState } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MotionPanel } from "@/maker/motion/MotionPanel";
import { motionPlayer } from "@/maker/motion/player";
import { __resetInteract, enterInteract, gatePreviewMessage, registerActiveFrame } from "@/maker/site/interact";
import { getSiteSelection } from "@/maker/site/selection-store";

const clocks = vi.hoisted(() => vi.fn((_from: number, _to: number, opts: { onComplete(): void; repeat: number }) => ({ time: 0, play: vi.fn(), pause: vi.fn(), stop: vi.fn(), ...opts })));
let realClock = false;
vi.mock("motion", async (orig) => { const m = await orig<typeof import("motion")>(); return { ...m, get animate() { return realClock ? m.animate : clocks; } }; });
const clock = () => clocks.mock.results.at(-1)!.value;
const makeId = "m_" + "a".repeat(32);
const page = { path: "work", title: "Work", file: "work.html" };
const [canvasId, choice] = ["preview", "Then show page"];
const dialog = () => within(screen.getByRole("dialog"));
const btn = (name: string) => dialog().getByRole<HTMLButtonElement>("button", { name });
const iframe = () => screen.getByRole("dialog").querySelector("iframe");

afterEach(() => { cleanup(); motionPlayer().close(); __resetInteract(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); realClock = false; clocks.mockClear(); });

function open(rev = 2, durationS = 5) {
  const doc = createCanvasDoc();
  const motion = createFrame(doc, { makeType: "motion", x: 0, y: 0, width: 1920, height: 1080 }, LOCAL);
  setTiming(doc, motion, { durationS }, LOCAL);
  const frameId = createFrame(doc, { name: "Studio", makeType: "site", x: 2000, y: 0, width: 1440, height: 900, makeId }, LOCAL);
  const site: SiteState = { makeId, frameId, canvasId, title: "Site", rev, pages: [page], versions: [], spec: null, lastExport: null };
  const head = vi.fn((_signal: AbortSignal) => Promise.resolve(new Response(null, { headers: { "Content-Type": "text/html" } })));
  const requests = vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "HEAD" ? head(init.signal!) : Response.json(site)));
  vi.stubGlobal("fetch", requests);
  const [changes, storage, qc] = [vi.fn(), vi.spyOn(Storage.prototype, "setItem"), new QueryClient()];
  doc.on("update", changes);
  render(<QueryClientProvider client={qc}><MotionPanel canvasId={canvasId} doc={doc} frame={getFrame(doc, motion)!} selectedNodeIds={[motion]} /></QueryClientProvider>);
  const opener = screen.getByRole("button", { name: "Play motion full screen" });
  fireEvent.click(opener);
  return { head, doc, site, changes, storage, requests, opener, qc };
}

async function choose(trigger?: HTMLElement) {
  fireEvent.click(trigger ?? (await dialog().findByRole("button", { name: choice })));
  fireEvent.click(dialog().getByRole("button", { name: /Studio.*Work/ }));
}

it("lists only built pages owned by this canvas, cuts only on real completion, pins rev, and replays", async () => {
  const s0 = open(0); await waitFor(() => expect(s0.qc.isFetching()).toBe(0));
  expect(dialog().queryByText(choice)).toBeNull();
  act(() => s0.qc.setQueryData(["site", makeId], { ...s0.site, rev: 1, canvasId: "other" })); await act(async () => {});
  expect(dialog().queryByText(choice)).toBeNull();
  act(() => s0.qc.setQueryData(["site", makeId], { ...s0.site, rev: 1 })); await choose();
  cleanup(); motionPlayer().close();

  const { site, changes, storage, requests, opener } = open();
  fireEvent.click(btn("Close preview")); fireEvent.click(screen.getByTestId("motion-loop")); fireEvent.click(opener);
  const trigger = await dialog().findByRole("button", { name: choice });
  vi.useFakeTimers(); await choose(trigger);
  const intro = clock(); expect(intro.repeat).toBe(0);
  site.rev++; act(() => vi.advanceTimersByTime(6000)); vi.useRealTimers();
  expect(iframe()).toBeNull();
  fireEvent.input(dialog().getByRole("slider"), { target: { value: "5" } }); act(() => intro.onComplete());
  expect(iframe()).toBeNull();
  fireEvent.click(btn("Play")); act(() => intro.onComplete());
  await waitFor(() => expect(iframe()?.getAttribute("src")).toBe(`/makes/site/${makeId}/2/work.html`));
  fireEvent.click(btn("Close preview")); expect(motionPlayer().state?.loop).toBe(true);
  fireEvent.click(opener); expect(clock().repeat).toBe(Infinity);
  fireEvent.click(btn("Close preview"));
  expect([changes.mock.calls.length, storage.mock.calls.length, requests.mock.calls.every(([, i]) => ["GET", "HEAD"].includes(i?.method ?? "GET"))]).toEqual([0, 0, true]);
  cleanup(); motionPlayer().close();

  realClock = true; open(2, 0.5); await choose();
  await waitFor(() => expect(iframe()).toBeTruthy(), { timeout: 2000 });
  fireEvent.load(iframe()!); fireEvent.click(btn("Replay")); expect(iframe()).toBeNull();
  const slider = () => dialog().getByRole<HTMLInputElement>("slider");
  expect(slider().valueAsNumber).toBeLessThan(0.1);
  await waitFor(() => expect(slider().valueAsNumber).toBeGreaterThan(0.1));
  await waitFor(() => expect(iframe()).toBeTruthy(), { timeout: 2000 });
});

it.each(["playing", "checking", "loading"])("cancels player and page while %s", async (phase) => {
  const { head, qc } = open(); await choose(); const intro = clock();
  if (phase === "checking") head.mockReturnValueOnce(new Promise(() => {}));
  if (phase !== "playing") {
    act(() => intro.onComplete()); await waitFor(() => expect(head).toHaveBeenCalled());
    if (phase === "loading") await waitFor(() => expect(iframe()).toBeTruthy());
  }
  if (phase === "checking") fireEvent.click(btn("Close preview")); else fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect([intro.stop.mock.calls.length > 0, phase !== "checking" || head.mock.calls[0]![0].aborted, qc.getQueryCache().getAll().every((q) => !q.getObserversCount())]).toEqual([true, true, true]);
  act(() => intro.onComplete());
  expect([screen.queryByRole("dialog"), document.querySelector("iframe")]).toEqual([null, null]);
});

it.each(["page", "frame", "file", "nav"])("handles unavailable %s without substituting Home", async (missing) => {
  const { site, doc, head } = open(); await choose();
  if (missing === "page") site.pages = [{ path: "index", file: "index.html", title: "Home" }];
  if (missing === "frame") act(() => remove(doc, [site.frameId], LOCAL));
  if (missing === "file") head.mockResolvedValueOnce(new Response(null, { status: 404 }));
  act(() => clock().onComplete());
  if (missing === "nav") {
    await waitFor(() => expect(iframe()).toBeTruthy());
    vi.stubGlobal("performance", { now: () => 100000, getEntriesByName: () => [{ initiatorType: "iframe", startTime: 100000, responseStatus: 404 }] });
    fireEvent.load(iframe()!);
  }
  expect(await dialog().findByText("This page is unavailable")).toBeTruthy();
  expect(iframe()).toBeNull();
  fireEvent.click(btn("Replay")); expect(btn("Pause")).toBeTruthy();
});

it.each(["ready", "unavailable"])("reduced motion shows passive sandbox and toggles %s page cleanly", async (state) => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const { head, site } = open();
  const target = { canvasId, frameId: site.frameId, makeId, page: page.path, rev: site.rev, device: "desktop" } as const;
  const canvas = document.createElement("iframe"); document.body.append(canvas);
  try {
    registerActiveFrame(enterInteract(target).gen, canvas); await choose();
    expect([btn("Play").disabled, clock().play.mock.calls.length]).toEqual([true, 0]);
    fireEvent.input(dialog().getByRole("slider"), { target: { value: "2" } });
    if (state === "unavailable") head.mockResolvedValueOnce(new Response(null, { status: 404 }));
    fireEvent.click(btn("Show page"));
    if (state === "unavailable") await dialog().findByText("This page is unavailable");
    else {
      await waitFor(() => expect(iframe()).toBeTruthy());
      const el = iframe()!;
      expect([el.getAttribute("sandbox"), el.hasAttribute("inert"), el.tabIndex]).toEqual(["allow-scripts", true, -1]);
      const data = { type: "stash-site-select", stashId: "s3", rect: { x: 0, y: 0, width: 10, height: 10 }, text: "Go", tag: "h1", editable: true, href: null, alt: null };
      expect([gatePreviewMessage({ source: el.contentWindow, data }, () => target), gatePreviewMessage({ source: canvas.contentWindow, data }, () => target)?.kind, getSiteSelection()]).toEqual([null, "select", null]);
      fireEvent.load(el);
    }
    fireEvent.click(btn("Hide page")); expect([iframe(), dialog().queryByRole("alert"), clock().time]).toEqual([null, null, 0]);
    fireEvent.click(btn(choice)); fireEvent.click(btn("Motion only")); expect(dialog().queryByText("Show page")).toBeNull();
  } finally { canvas.remove(); }
});
