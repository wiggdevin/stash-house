/**
 * N7 Telemetry component: the route gate around the real credential page. posthog-js is replaced by a fake that
 * records calls; next/navigation reads window.location. Proves: on /connect-extension PostHog is never imported,
 * started or sent to while a synthetic pair code is on screen; leaving an allowed page for a credential page stops
 * replay and every event is dropped there; an exception is reported as name and route only; a new instance mounted
 * after another one reconciles with the SDK singleton in both directions.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Config = { before_send: (e: unknown) => unknown; loaded: (ph: unknown) => void; session_recording: Record<string, unknown>; [k: string]: unknown };
const ph = vi.hoisted(() => {
  const fake = {
    imports: 0,
    __loaded: false,
    config: undefined as Config | undefined,
    recording: false, // the SDK singleton's replay state, as sessionRecordingStarted() reports it
    init: vi.fn((_token: string, config: Config) => { fake.__loaded = true; fake.recording = true; fake.config = config; config.loaded(fake); }),
    capture: vi.fn(),
    register: vi.fn(),
    sessionRecordingStarted: () => fake.recording,
    stopSessionRecording: vi.fn(() => { fake.recording = false; }),
    startSessionRecording: vi.fn(() => { fake.recording = true; }),
  };
  return fake;
});
vi.mock("posthog-js/full/no-external", () => { ph.imports++; return { default: ph }; });
vi.mock("next/navigation", () => ({ usePathname: () => window.location.pathname }));

import { ConnectExtension } from "@/app/connect-extension/ConnectExtension";
import { Telemetry } from "@/lib/telemetry/Telemetry";

const CODE = "QWER-7788";
const tokens = { tokens: [], pending: [{ pairId: "pair_1", userCode: CODE, clientName: "Saver", browser: "Chrome", expiresAt: new Date(Date.now() + 600_000).toISOString() }] };
const props = { token: "phc_test", apiHost: "/ingest", privateOrigins: [] as string[] };
const settle = () => act(() => new Promise((r) => setTimeout(r, 50)));

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => tokens })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("never imports, starts or sends anything on /connect-extension while a pair code is shown", async () => {
  window.history.replaceState(null, "", "/connect-extension");
  render(<><Telemetry {...props} /><ConnectExtension /></>);
  expect(await screen.findByText(CODE)).toBeTruthy();
  await settle();
  expect(ph.imports).toBe(0);
  expect(ph.init).not.toHaveBeenCalled();
  expect(ph.capture).not.toHaveBeenCalled();
  expect(ph.startSessionRecording).not.toHaveBeenCalled();
});

it("stops replay on leaving for a credential page, drops its events, and resumes on an allowed page", async () => {
  window.history.replaceState(null, "", "/");
  const view = render(<Telemetry {...props} />);
  await vi.waitFor(() => expect(ph.init).toHaveBeenCalledTimes(1));
  const config = ph.config!;
  expect(config.capture_exceptions).toBe(false);
  expect(config.session_recording).toMatchObject({ maskAllInputs: true, maskTextSelector: "*", captureCanvas: { recordCanvas: false } });

  window.history.pushState(null, "", "/w/personal/connect-extension");
  view.rerender(<><Telemetry {...props} /><ConnectExtension /></>);
  expect(await screen.findByText(CODE)).toBeTruthy();
  expect(ph.stopSessionRecording).toHaveBeenCalledTimes(1);
  // Whatever the SDK still produces here (a buffered snapshot, an autocapture of the code) is dropped.
  for (const event of ["$snapshot", "$autocapture", "$pageview", "client_error"])
    expect(config.before_send({ event, properties: { $current_url: location.href, $snapshot_data: [{ text: CODE }] } }), event).toBeNull();
  expect(ph.init).toHaveBeenCalledTimes(1);

  window.history.pushState(null, "", "/boards");
  view.rerender(<Telemetry {...props} />);
  expect(ph.startSessionRecording).toHaveBeenCalledTimes(1);
});

it("reports an exception with private text as its name and route only", async () => {
  window.history.replaceState(null, "", "/canvas/cv_private");
  render(<Telemetry {...props} />);
  await vi.waitFor(() => expect(ph.config).toBeDefined());
  ph.capture.mockClear();
  const err = new TypeError("could not read node zqprivate of /Users/someone/secret.png");
  window.dispatchEvent(new ErrorEvent("error", { error: err, message: err.message }));
  window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "zqprivate rejection" }));
  expect(ph.capture.mock.calls).toContainEqual(["client_error", { error_name: "TypeError", route: "/canvas/[canvasId]" }]);
  expect(ph.capture.mock.calls).toContainEqual(["client_error", { error_name: "NonError", route: "/canvas/[canvasId]" }]);
  expect(JSON.stringify(ph.capture.mock.calls)).not.toMatch(/zqprivate|Users|cv_private/);
});

it("a remounted component reuses the loaded SDK and still stops replay on a credential page", async () => {
  expect(ph.__loaded).toBe(true); // loaded by the tests above
  window.history.replaceState(null, "", "/search");
  const view = render(<Telemetry {...props} />);
  await settle();
  expect(ph.init).not.toHaveBeenCalled();
  window.history.pushState(null, "", "/connect-agents");
  view.rerender(<Telemetry {...props} />);
  expect(ph.stopSessionRecording).toHaveBeenCalledTimes(1);
});

it("a new instance on an allowed page resumes replay that an earlier instance stopped", async () => {
  // The previous test left replay stopped by the gate on /connect-agents, and its component is gone.
  expect(ph.recording).toBe(false);
  window.history.replaceState(null, "", "/boards");
  render(<Telemetry {...props} />);
  await settle();
  expect(ph.startSessionRecording).toHaveBeenCalledTimes(1);
  expect(ph.startSessionRecording).toHaveBeenCalledWith(); // no override: the project's replay setting still decides
  expect(ph.recording).toBe(true);
});

it("a new instance on a blocked page stops replay that is running", async () => {
  expect(ph.recording).toBe(true);
  window.history.replaceState(null, "", "/connect-extension");
  render(<Telemetry {...props} />);
  await settle();
  expect(ph.stopSessionRecording).toHaveBeenCalledTimes(1);
  expect(ph.recording).toBe(false);
  expect(ph.init).not.toHaveBeenCalled();
});

it("never starts replay that the gate did not stop (e.g. the project setting has it off)", async () => {
  window.history.replaceState(null, "", "/boards");
  const view = render(<Telemetry {...props} />);
  await settle();
  expect(ph.startSessionRecording).toHaveBeenCalledTimes(1); // resumes the stop from the test above
  ph.startSessionRecording.mockClear();
  ph.recording = false; // replay off for another reason than the route gate
  for (const path of ["/search", "/canvas"]) {
    window.history.pushState(null, "", path);
    view.rerender(<Telemetry {...props} />);
  }
  cleanup();
  render(<Telemetry {...props} />);
  await settle();
  expect(ph.startSessionRecording).not.toHaveBeenCalled();
});
