import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StashItem } from "@stash/schema";
import { FIXTURES, KIND_RENDERERS } from "../kinds/helpers";
import { REPLAY_MASKING } from "@/lib/telemetry/privacy";

type Config = { before_send: (e: unknown) => unknown; loaded: (ph: unknown) => void; session_recording: Record<string, unknown>; [k: string]: unknown };
const ph = vi.hoisted(() => {
  const fake = {
    imports: 0, __loaded: false, config: undefined as Config | undefined, recording: false,
    init: vi.fn((_t: string, config: Config) => { fake.__loaded = true; fake.recording = true; fake.config = config; config.loaded(fake); }),
    capture: vi.fn(), register: vi.fn(), sessionRecordingStarted: () => fake.recording,
    stopSessionRecording: vi.fn(() => { fake.recording = false; }), startSessionRecording: vi.fn(() => { fake.recording = true; }),
  };
  return fake;
});
vi.mock("posthog-js/full/no-external", () => { ph.imports++; return { default: ph }; });
vi.mock("next/navigation", () => ({ usePathname: () => window.location.pathname }));

import { ConnectExtension } from "@/app/(library)/(browse)/connect-extension/ConnectExtension";
import { Telemetry } from "@/lib/telemetry/Telemetry";

const CODE = "QWER-7788", props = { token: "phc_test", apiHost: "/ingest", privateOrigins: [] as string[] };
const tokens = { tokens: [], pending: [{ pairId: "pair_1", userCode: CODE, clientName: "Saver", browser: "Chrome", expiresAt: new Date(Date.now() + 600_000).toISOString() }] };
const settle = () => act(() => new Promise((r) => setTimeout(r, 50)));
beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => tokens }))));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("never imports or starts on /connect-extension while showing a pair code", async () => {
  window.history.replaceState(null, "", "/connect-extension");
  render(<><Telemetry {...props} /><ConnectExtension /></>);
  expect(await screen.findByText(CODE)).toBeTruthy();
  await settle();
  expect([ph.imports, ph.init.mock.calls.length, ph.capture.mock.calls.length, ph.startSessionRecording.mock.calls.length]).toEqual([0, 0, 0, 0]);
});

it("gates replay across routes, reports errors safely, and reconciles singleton across remounts", async () => {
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
  for (const event of ["$snapshot", "$autocapture", "$pageview", "client_error"]) expect(config.before_send({ event, properties: { $current_url: location.href, $snapshot_data: [{ text: CODE }] } }), event).toBeNull();
  window.history.pushState(null, "", "/boards");
  view.rerender(<Telemetry {...props} />);
  expect(ph.startSessionRecording).toHaveBeenCalledTimes(1);

  ph.capture.mockClear();
  window.history.replaceState(null, "", "/canvas/cv_private");
  const err = new TypeError("could not read node zqprivate of /tmp/secret.png");
  window.dispatchEvent(new ErrorEvent("error", { error: err, message: err.message }));
  window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "zqprivate rejection" }));
  expect(ph.capture.mock.calls).toContainEqual(["client_error", { error_name: "TypeError", route: "/canvas/[canvasId]" }]);
  expect(ph.capture.mock.calls).toContainEqual(["client_error", { error_name: "NonError", route: "/canvas/[canvasId]" }]);
  expect(JSON.stringify(ph.capture.mock.calls)).not.toMatch(/zqprivate|cv_private/);

  cleanup(); vi.clearAllMocks(); window.history.replaceState(null, "", "/connect-agents");
  render(<Telemetry {...props} />); await settle();
  expect([ph.stopSessionRecording.mock.calls.length, ph.recording, ph.init.mock.calls.length]).toEqual([1, false, 0]);
  cleanup(); vi.clearAllMocks(); window.history.replaceState(null, "", "/boards");
  render(<Telemetry {...props} />); await settle();
  expect([ph.startSessionRecording.mock.calls.length, ph.recording]).toEqual([1, true]);
  expect(ph.startSessionRecording).toHaveBeenCalledWith();
  ph.startSessionRecording.mockClear(); ph.recording = false; cleanup(); window.history.replaceState(null, "", "/search");
  render(<Telemetry {...props} />); await settle();
  expect(ph.startSessionRecording).not.toHaveBeenCalled();
});

it("masks private prompt variables and font metadata across real rendered DOM", () => {
  const recorded = (root: Element) => {
    const out: string[] = [];
    const walk = (n: Node) => {
      if (n.nodeType === Node.ELEMENT_NODE) for (const a of Array.from((n as Element).attributes)) out.push(`${a.name}=${REPLAY_MASKING.maskAttributeFn(a.name, a.value, n as Element, location.origin)}`);
      else if (n.nodeType === Node.TEXT_NODE) out.push(n.parentElement?.tagName === "STYLE" ? REPLAY_MASKING.scrubCss(n.textContent ?? "") : REPLAY_MASKING.maskTextFn(n.textContent ?? "", n.parentElement));
      n.childNodes.forEach(walk);
    };
    walk(root); return out.join("\n");
  };
  const renderDetail = (item: StashItem) => { const { Detail } = KIND_RENDERERS[item.kind]; return render(<Detail item={item as never} part={null} />).container; };

  const VAR = "zqprivvar";
  const promptDom = renderDetail({ ...FIXTURES.prompt, payload: { ...FIXTURES.prompt.payload, text: `Write about {{${VAR}}}.`, variables: [{ name: VAR }] } } as StashItem);
  const promptOut = recorded(promptDom), forToken = /\nfor=(x-r\d+)/.exec(promptOut)?.[1];
  expect([promptDom.innerHTML.includes(VAR), promptDom.querySelector("label[for]")!.getAttribute("for"), promptOut.includes(VAR), Boolean(forToken), promptOut.includes(`id=${forToken}`)])
    .toEqual([true, promptDom.querySelector("input[id]")!.id, false, true, true]);

  const base = FIXTURES["font-family"], file = base.payload.files[0]!;
  const fontDom = renderDetail({ ...base, id: "it_zqfontitem", title: "Zqprivate Face", payload: { ...base.payload, family: "Zqprivate Face", cssFamily: "Zqprivate Face", files: [{ ...file, media: { ...file.media, path: "fonts/zqmediadir/face.ttf" } }] } } as StashItem);
  for (const s of ["it_zqfontitem", "Zqprivate Face", "zqmediadir"]) expect(fontDom.innerHTML, s).toContain(s);
  const fontOut = recorded(fontDom);
  for (const s of [VAR, "it_zqfontitem", "zqfontitem", "Zqprivate", "zqmediadir"]) expect(fontOut, s).not.toContain(s);
  expect(fontOut).toMatch(/font-family:"x-f\d+"/);
});
