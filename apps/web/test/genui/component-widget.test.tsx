import { createRequire } from "node:module";
import { createCanvasDoc, getLivePanel, listLivePanels, LOCAL, pinWidgetPanel, setLocked } from "@stash/doc";
import type { ComponentArtifact, ComponentRuntime } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface JsdomVirtualConsole {
  on(event: "jsdomError", listener: (err: Error) => void): this;
}

interface JsdomInstance {
  window: Window & typeof globalThis & { STASH_PROPS: Record<string, unknown> };
}

interface JsdomModule {
  JSDOM: new (
    html: string,
    options?: { runScripts?: "dangerously" | "outside-only"; pretendToBeVisual?: boolean; virtualConsole?: JsdomVirtualConsole },
  ) => JsdomInstance;
  VirtualConsole: new () => JsdomVirtualConsole;
}

const { JSDOM, VirtualConsole } = createRequire(import.meta.url)("jsdom") as JsdomModule;
import { buildSandboxSrcDoc, ComponentWidgetFrame, SANDBOX_CSP } from "@/genui/canvas/ComponentWidgetFrame";
import { extractPropFields, transpileLightJsx } from "@/genui/canvas/widget-sandbox";
import { GeneratedBlock } from "@/genui/GeneratedBlock";
import { mountLivePanel, renderCanvasHost, stubNotFoundFetch } from "./helpers";

const NOW = "2026-12-19T08:00:00.000Z";

function makeArtifact(overrides: Partial<ComponentArtifact> = {}): ComponentArtifact {
  return {
    id: "cmp_hero_btn",
    title: "Pulse CTA Button",
    version: 1,
    runtime: "html",
    code: '<button id="cta">{{label}}</button><script>document.getElementById("cta").onclick = () => window.stashWidget.setProp("clicks", (window.STASH_PROPS.clicks || 0) + 1);</script>',
    css: "#cta { padding: 8px 16px; border-radius: 999px; }",
    propsSchema: {
      type: "object",
      properties: {
        label: { type: "string", title: "Label", default: "Launch" },
        speed: { type: "number", title: "Speed", minimum: 0.5, maximum: 4, step: 0.5, default: 1.5 },
        autoplay: { type: "boolean", title: "Autoplay", default: true },
        accent: { type: "string", format: "color", title: "Accent", default: "#6366f1" },
        variant: { type: "string", title: "Variant", enum: ["solid", "outline", "ghost"], default: "solid" },
      },
    },
    defaultProps: {
      label: "Launch",
      speed: 1.5,
      autoplay: true,
      accent: "#6366f1",
      variant: "solid",
    },
    sourceItemId: null,
    interactionModel: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => { fetchSpy = stubNotFoundFetch(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("buildSandboxSrcDoc & sandbox helpers", () => {
  it("builds a strict CSP document for html, declarative, and react runtimes without eval", () => {
    const htmlArt = makeArtifact({
      code: '<meta http-equiv="Content-Security-Policy" content="default-src *"><base href="https://evil.example"><h1>{{label}}</h1>',
      css: "h1 { color: red; }</style><script>alert(1)</script>",
    });
    const htmlDoc = buildSandboxSrcDoc(htmlArt, { label: 'Hello </script><img src=x>' });
    expect(htmlDoc).toContain(`<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`);
    expect(htmlDoc).not.toContain("default-src *");
    expect(htmlDoc).not.toContain("<base ");
    expect(htmlDoc).toContain("window.STASH_PROPS");
    expect(htmlDoc).toContain("window.stashWidget");
    expect(htmlDoc).toContain("&lt;/script&gt;");
    expect(htmlDoc).toContain("<\\/style>");

    const declArt = makeArtifact({
      id: "cmp_decl",
      runtime: "declarative",
      code: JSON.stringify({
        type: "card",
        title: "{{label}}",
        children: [{ type: "button", label: "Toggle", toggleProp: "autoplay", emit: "toggled" }],
      }),
    });
    const declDoc = buildSandboxSrcDoc(declArt, { label: "Card Title", autoplay: false });
    expect(declDoc).toContain(SANDBOX_CSP);
    expect(declDoc).toContain("__stashMountDeclarative");
    expect(declDoc).toContain('"toggleProp":"autoplay"');

    const reactArt = makeArtifact({
      id: "cmp_react",
      runtime: "react",
      code: `import React, { useState } from "react";
export default function Counter({ label = "Count", accent = "#10b981" }) {
  const [n, setN] = useState(0);
  const below = n < 10;
  return (
    <div className="wrap" style={{ borderColor: accent }}>
      <>
        <span>{label}: {n}</span>
        <button disabled={!below} onClick={() => { setN(n + 1); window.stashWidget.setProp("count", n + 1); }}>+</button>
      </>
    </div>
  );
}`,
    });
    const reactDoc = buildSandboxSrcDoc(reactArt, { label: "Votes", accent: "#10b981" });
    expect(reactDoc).toContain(SANDBOX_CSP);
    expect(reactDoc).toContain("__stashMountReact");
    expect(reactDoc).not.toMatch(/\beval\s*\(/);
    expect(reactDoc).not.toMatch(/\bnew Function\b/);

    const transpiled = transpileLightJsx(reactArt.code);
    expect(transpiled).not.toContain("import React");
    expect(transpiled).toContain("n < 10");
    expect(transpiled).toContain('React.createElement("div"');
    expect(transpiled).toContain("React.createElement(React.Fragment, null");
    expect(transpiled).toContain("var __STASH_COMPONENT__ = Counter;");
  });

  it("extracts typed fields from propsSchema and infers missing fields from defaultProps", () => {
    const fields = extractPropFields(
      { properties: { title: { type: "string" }, opacity: { type: "number", minimum: 0, maximum: 1 } } },
      { title: "Hi", opacity: 0.8, active: true, tintColor: "#ff00aa" },
      undefined,
    );
    expect(fields.map((f) => [f.key, f.kind])).toEqual([
      ["title", "string"],
      ["opacity", "number"],
      ["active", "boolean"],
      ["tintColor", "color"],
    ]);
  });

  const RUNTIME_FIXTURES: Record<ComponentRuntime, { code: string; css: string; defaultProps: Record<string, unknown> }> = {
    react: {
      code: `export default function InteractiveCard({ label = "Initial", active = false }) {
  const [clicks, setClicks] = useState(0);
  const [hovered, setHovered] = useState(false);
  return (
    <div className="card">
      <h2 className="title">{label}</h2>
      <span className="status">{active ? "ON" : "OFF"} · {clicks} · {hovered ? "hover" : "idle"}</span>
      <button
        type="button"
        className="action-btn"
        onMouseOver={() => setHovered(true)}
        onClick={() => {
          setClicks((c) => c + 1);
          window.stashWidget.setProp("active", !active);
        }}
      >
        Toggle
      </button>
      <input
        type="text"
        className="label-input"
        value={label}
        onChange={(e) => window.stashWidget.setProp("label", e.target.value)}
      />
    </div>
  );
}`,
      css: ".card { display: flex; flex-direction: column; gap: 8px; }",
      defaultProps: { label: "Initial", active: false },
    },
    html: {
      code: `<div class="card">
  <h2 class="title" id="title"></h2>
  <span class="status" id="status"></span>
  <button type="button" class="action-btn" id="btn">Toggle</button>
  <input type="text" class="label-input" id="inp" />
</div>
<script>
(function() {
  var titleEl = document.getElementById("title");
  var statusEl = document.getElementById("status");
  var btnEl = document.getElementById("btn");
  var inpEl = document.getElementById("inp");
  var hovered = false;
  function render(p) {
    titleEl.textContent = String(p.label || "");
    statusEl.textContent = (p.active ? "ON" : "OFF") + " · " + (hovered ? "hover" : "idle");
    if (inpEl.value !== String(p.label || "")) inpEl.value = String(p.label || "");
  }
  btnEl.addEventListener("mouseover", function() {
    hovered = true;
    render(window.stashWidget.getProps());
  });
  btnEl.addEventListener("click", function() {
    var cur = window.stashWidget.getProps();
    window.stashWidget.setProp("active", !cur.active);
  });
  inpEl.addEventListener("input", function(e) {
    window.stashWidget.setProp("label", e.target.value);
  });
  render(window.stashWidget.getProps());
  window.stashWidget.onProps(render);
})();
</script>`,
      css: ".card { display: flex; flex-direction: column; gap: 8px; }",
      defaultProps: { label: "Initial", active: false },
    },
    declarative: {
      code: JSON.stringify({
        type: "card",
        className: "card",
        children: [
          { type: "heading", className: "title", text: "{{label}}" },
          { type: "text", className: "status", text: "Active: {{active}}" },
          { type: "button", className: "action-btn", label: "Toggle", toggleProp: "active", emit: "toggled" },
          { type: "input", className: "label-input", prop: "label", placeholder: "Edit label" },
        ],
      }),
      css: ".card { padding: 8px; }",
      defaultProps: { label: "Initial", active: false },
    },
  };

  it.each(["react", "html", "declarative"] as const)(
    "executes %s runtime in JSDOM with zero errors, live props updates, interactive controls, and verified stash:preview-interact acks",
    async (runtime) => {
      const fixture = RUNTIME_FIXTURES[runtime];
      const channelId = `ch_test_${runtime}`;
      const artifact = makeArtifact({
        id: `cmp_rt_${runtime}`,
        title: `Runtime ${runtime}`,
        runtime,
        code: fixture.code,
        css: fixture.css,
        defaultProps: fixture.defaultProps,
      });
      const srcDoc = buildSandboxSrcDoc(artifact, fixture.defaultProps, { channelId });
      expect(srcDoc).toContain(`<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`);

      const jsdomErrors: string[] = [];
      const virtualConsole = new VirtualConsole();
      virtualConsole.on("jsdomError", (err) => jsdomErrors.push(err.message));

      const dom = new JSDOM(srcDoc, {
        runScripts: "dangerously",
        pretendToBeVisual: true,
        virtualConsole,
      });

      try {
        const win = dom.window;
        const doc = win.document;
        const scrollByCalls: Array<[number, number]> = [];
        win.scrollBy = ((x?: number | ScrollToOptions, y?: number) => {
          scrollByCalls.push([typeof x === "number" ? x : (x?.left ?? 0), typeof y === "number" ? y : (typeof x === "object" ? (x?.top ?? 0) : 0)]);
        }) as typeof win.scrollBy;
        win.scrollTo = (() => {}) as typeof win.scrollTo;
        const runtimeErrors: string[] = [];
        const acks: Array<Record<string, unknown>> = [];

        win.addEventListener("error", (ev) => {
          runtimeErrors.push(String(ev.error?.message ?? ev.message ?? "error"));
        });
        win.addEventListener("message", (ev) => {
          const data = ev.data as Record<string, unknown> | null;
          if (data && data.source === "stash-widget" && data.type === "preview-interact-ack") {
            acks.push(data);
          }
        });

        const sendInteract = async (payload: Record<string, unknown>, opts?: { channelId?: string | null; source?: Window | null }) => {
          const before = acks.length;
          const msg: Record<string, unknown> = { type: "stash:preview-interact", ...payload };
          const ch = opts && "channelId" in opts ? opts.channelId : channelId;
          if (ch !== null && ch !== undefined) msg.channelId = ch;
          const src = opts && "source" in opts ? opts.source : win.parent;
          win.dispatchEvent(new win.MessageEvent("message", { data: msg, source: src }));
          await new Promise((r) => setTimeout(r, 15));
          return acks.slice(before).find((m) => m.commandId === payload.commandId);
        };

        // 1. Zero syntax/runtime errors and initial DOM rendered
        expect(jsdomErrors).toEqual([]);
        expect(runtimeErrors).toEqual([]);
        expect(doc.getElementById("stash-sandbox-error")).toBeNull();
        expect(doc.querySelector(".title")?.textContent).toContain("Initial");
        expect(doc.querySelector(".action-btn")).toBeTruthy();
        expect(doc.querySelector(".label-input")).toBeTruthy();

        // 1b. Security: spoofed props & interact messages with missing/wrong channelId or missing ev.source MUST be rejected
        win.dispatchEvent(
          new win.MessageEvent("message", {
            data: { source: "stash-host", type: "props", props: { label: "Spoof Missing Channel", active: true } },
            source: win.parent,
          }),
        );
        win.dispatchEvent(
          new win.MessageEvent("message", {
            data: { source: "stash-host", channelId: "wrong_channel", type: "props", props: { label: "Spoof Wrong Channel", active: true } },
            source: win.parent,
          }),
        );
        win.dispatchEvent(
          new win.MessageEvent("message", {
            data: { source: "stash-host", channelId, type: "props", props: { label: "Spoof Missing Source", active: true } },
            source: null,
          }),
        );
        await new Promise((r) => setTimeout(r, 15));
        expect(doc.querySelector(".title")?.textContent).toContain("Initial");
        expect(win.STASH_PROPS.active).toBe(false);

        const spoofMissingChAck = await sendInteract(
          { commandId: `cmd_spoof_missing_${runtime}`, action: "click", selector: ".action-btn" },
          { channelId: null },
        );
        const spoofWrongChAck = await sendInteract(
          { commandId: `cmd_spoof_wrong_${runtime}`, action: "click", selector: ".action-btn" },
          { channelId: "wrong_channel" },
        );
        const spoofMissingSrcAck = await sendInteract(
          { commandId: `cmd_spoof_src_${runtime}`, action: "click", selector: ".action-btn" },
          { source: null },
        );
        expect(spoofMissingChAck).toBeUndefined();
        expect(spoofWrongChAck).toBeUndefined();
        expect(spoofMissingSrcAck).toBeUndefined();
        expect(win.STASH_PROPS.active).toBe(false);

        // 2. Host props update with matching source & channelId propagates cleanly into rendered DOM
        win.dispatchEvent(
          new win.MessageEvent("message", {
            data: { source: "stash-host", channelId, type: "props", props: { label: "Updated Label", active: false } },
            source: win.parent,
          }),
        );
        await new Promise((r) => setTimeout(r, 15));
        expect(doc.querySelector(".title")?.textContent).toContain("Updated Label");

        // 3. Verified stash:preview-interact: hover, click, type, scroll, resize
        const hoverAck = await sendInteract({ commandId: `cmd_hover_${runtime}`, action: "hover", selector: ".action-btn" });
        expect(hoverAck).toMatchObject({ source: "stash-widget", type: "preview-interact-ack", commandId: `cmd_hover_${runtime}`, ok: true, tagName: "BUTTON" });

        const clickAck = await sendInteract({ commandId: `cmd_click_${runtime}`, action: "click", selector: ".action-btn" });
        expect(clickAck).toMatchObject({ source: "stash-widget", type: "preview-interact-ack", commandId: `cmd_click_${runtime}`, ok: true, tagName: "BUTTON" });
        await new Promise((r) => setTimeout(r, 15));
        expect(win.STASH_PROPS.active).toBe(true);

        const typeAck = await sendInteract({ commandId: `cmd_type_${runtime}`, action: "type", selector: ".label-input", text: "Typed Title" });
        expect(typeAck).toMatchObject({ source: "stash-widget", type: "preview-interact-ack", commandId: `cmd_type_${runtime}`, ok: true, tagName: "INPUT" });
        await new Promise((r) => setTimeout(r, 15));
        expect(win.STASH_PROPS.label).toBe("Typed Title");
        expect(doc.querySelector(".title")?.textContent).toContain("Typed Title");

        const scrollAck = await sendInteract({ commandId: `cmd_scroll_${runtime}`, action: "scroll", x: 0, y: 40 });
        expect(scrollAck).toMatchObject({ source: "stash-widget", type: "preview-interact-ack", commandId: `cmd_scroll_${runtime}`, ok: true });
        expect(scrollByCalls).toEqual([[0, 40]]);

        const resizeAck = await sendInteract({ commandId: `cmd_resize_${runtime}`, action: "resize", width: 480, height: 320 });
        expect(resizeAck).toMatchObject({ source: "stash-widget", type: "preview-interact-ack", commandId: `cmd_resize_${runtime}`, ok: true });

        // 4. Missing selector returns ok: false with error
        const missingAck = await sendInteract({ commandId: `cmd_miss_${runtime}`, action: "click", selector: ".does-not-exist" });
        expect(missingAck).toMatchObject({ source: "stash-widget", type: "preview-interact-ack", commandId: `cmd_miss_${runtime}`, ok: false });
        expect(typeof missingAck?.error).toBe("string");

        // Still zero errors after all interactions
        expect(jsdomErrors).toEqual([]);
        expect(runtimeErrors).toEqual([]);
        expect(doc.getElementById("stash-sandbox-error")).toBeNull();
      } finally {
        dom.window.close();
      }
    },
  );
});

describe("ComponentWidgetFrame", () => {
  it("fetches artifact by id, renders sandboxed iframe, and auto-reloads on stash:component-updated", async () => {
    let version = 1;
    fetchSpy.mockImplementation(async (url: string) => {
      if (String(url) === "/api/components/cmp_live") {
        return Response.json({
          artifact: makeArtifact({
            id: "cmp_live",
            title: `Widget v${version}`,
            version,
            code: `<div>Body v${version}</div>`,
          }),
        });
      }
      return new Response("{}", { status: 404 });
    });

    render(<ComponentWidgetFrame artifactId="cmp_live" />);
    const iframe = (await screen.findByTestId("widget-iframe")) as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("data-stash-preview")).toBe("widget");
    expect(iframe.dataset.stashChannel).toBeTruthy();
    expect(iframe.getAttribute("title")).toBe("Widget v1");
    expect(iframe.getAttribute("srcdoc")).toContain("Body v1");
    expect(iframe.getAttribute("srcdoc")).toContain(SANDBOX_CSP);

    // Event for another artifact does not trigger reload
    version = 2;
    act(() => {
      window.dispatchEvent(new CustomEvent("stash:component-updated", { detail: { artifactId: "cmp_other" } }));
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Event for this artifact reloads automatically
    act(() => {
      window.dispatchEvent(new CustomEvent("stash:component-updated", { detail: { artifactId: "cmp_live" } }));
    });
    await waitFor(() => expect(screen.getByTestId("widget-iframe").getAttribute("srcdoc")).toContain("Body v2"));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("edits props live, handles postMessage bridge, copies source, and toggles Original MP4 comparison", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    const videoItem = FIXTURES.video;
    fetchSpy.mockImplementation(async (url: string) => {
      if (String(url) === `/api/items/${encodeURIComponent(videoItem.id)}`) {
        return Response.json({ item: videoItem });
      }
      return new Response("{}", { status: 404 });
    });

    const artifact = makeArtifact({
      sourceItemId: videoItem.id,
      interactionModel: { states: ["idle", "hover", "pressed"], durationMs: 420, keyframes: 6 },
    });
    const onPropsChange = vi.fn();
    const onEvent = vi.fn();

    render(<ComponentWidgetFrame artifact={artifact} onPropsChange={onPropsChange} onEvent={onEvent} />);

    // Inline artifact renders without fetching /api/components
    const iframe = screen.getByTestId("widget-iframe") as HTMLIFrameElement;
    const initialSrcDoc = iframe.getAttribute("srcdoc");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(initialSrcDoc).toContain("Launch");

    // Toggle Props editor and mutate string, number, boolean, color, enum
    fireEvent.click(screen.getByTestId("widget-toggle-props"));
    const editor = screen.getByTestId("widget-props-editor");

    fireEvent.change(within(editor).getByLabelText("Label"), { target: { value: "Ship It" } });
    expect(onPropsChange).toHaveBeenLastCalledWith(expect.objectContaining({ label: "Ship It" }));
    // Ordinary live prop edits keep the iframe srcDoc stable instead of reloading the sandbox.
    expect(iframe.getAttribute("srcdoc")).toBe(initialSrcDoc);

    fireEvent.change(within(editor).getByLabelText("Speed slider"), { target: { value: "3" } });
    expect(onPropsChange).toHaveBeenLastCalledWith(expect.objectContaining({ speed: 3 }));

    fireEvent.click(within(editor).getByLabelText("Autoplay"));
    expect(onPropsChange).toHaveBeenLastCalledWith(expect.objectContaining({ autoplay: false }));

    fireEvent.click(within(editor).getByRole("button", { name: "Set Accent to #10b981" }));
    expect(onPropsChange).toHaveBeenLastCalledWith(expect.objectContaining({ accent: "#10b981" }));

    fireEvent.change(within(editor).getByLabelText("Variant"), { target: { value: "outline" } });
    expect(onPropsChange).toHaveBeenLastCalledWith(expect.objectContaining({ variant: "outline" }));

    // postMessage from sandbox iframe syncs props into docProps too (so compare mode preserves them), and forwards emit
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { source: "stash-widget", artifactId: artifact.id, type: "setProp", key: "label", value: "From Sandbox" },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { source: "stash-widget", artifactId: artifact.id, type: "setProp", key: "__proto__", value: "bad" },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { source: "stash-widget", artifactId: artifact.id, type: "emit", event: "clicked", payload: { n: 1 } },
        }),
      );
    });
    expect(onPropsChange).toHaveBeenLastCalledWith(expect.objectContaining({ label: "From Sandbox" }));
    expect(iframe.getAttribute("srcdoc")).toBe(initialSrcDoc);
    expect(onEvent).toHaveBeenCalledWith("clicked", { n: 1 });

    // Source / Export toggle & 1-click Copy
    fireEvent.click(screen.getByTestId("widget-toggle-source"));
    expect(screen.getByTestId("widget-source-view").textContent).toContain("#cta");
    fireEvent.click(screen.getByTestId("widget-copy-source"));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]![0]).toContain("<style>");

    // Original MP4 toggle opens side-by-side comparison, loads source item, and preserves sandbox-updated props
    fireEvent.click(screen.getByTestId("widget-toggle-compare"));
    const compare = await screen.findByTestId("widget-compare-view");
    expect(within(compare).getByTestId("widget-compare-source")).toBeTruthy();
    expect(within(compare).getByTestId("widget-compare-live")).toBeTruthy();
    expect(within(compare).getByTestId("widget-iframe").getAttribute("srcdoc")).toContain("From Sandbox");
    await waitFor(() => expect(within(compare).getByText(videoItem.title)).toBeTruthy());
    expect(compare.querySelector("video")).toBeTruthy();
    expect(within(compare).getByText(/420/)).toBeTruthy();
  });

  it("picks the higher version between inlineArtifact and fetchedArtifact and clears/catches sourceItem failures cleanly", async () => {
    const v1Inline = makeArtifact({ id: "cmp_ver", version: 1, code: "<div>Inline v1</div>", sourceItemId: FIXTURES.video.id });
    const v2Fetched = makeArtifact({ id: "cmp_ver", version: 2, code: "<div>Fetched v2</div>", sourceItemId: FIXTURES.video.id });
    const v3Inline = makeArtifact({ id: "cmp_ver", version: 3, code: "<div>Inline v3</div>", sourceItemId: "item_broken_source" });

    fetchSpy.mockImplementation(async (url: string) => {
      if (String(url) === "/api/components/cmp_ver") {
        return Response.json({ artifact: v2Fetched });
      }
      if (String(url) === `/api/items/${encodeURIComponent(FIXTURES.video.id)}`) {
        return Response.json({ item: FIXTURES.video });
      }
      if (String(url) === "/api/items/item_broken_source") {
        throw new Error("network down");
      }
      return new Response("{}", { status: 404 });
    });

    const view = render(<ComponentWidgetFrame artifactId="cmp_ver" artifact={v1Inline} />);
    expect(screen.getByTestId("widget-iframe").getAttribute("srcdoc")).toContain("Inline v1");

    // Trigger reload -> fetched v2 > inline v1 so v2 wins
    act(() => {
      window.dispatchEvent(new CustomEvent("stash:component-updated", { detail: { artifactId: "cmp_ver" } }));
    });
    await waitFor(() => expect(screen.getByTestId("widget-iframe").getAttribute("srcdoc")).toContain("Fetched v2"));

    // Open compare mode and load video source item
    fireEvent.click(screen.getByTestId("widget-toggle-compare"));
    const compare = await screen.findByTestId("widget-compare-view");
    await waitFor(() => expect(within(compare).getByText(FIXTURES.video.title)).toBeTruthy());

    // Parent passes newer inlineArtifact v3 (with failing sourceItemId) -> v3 wins over fetched v2,
    // stale sourceItem from previous video is cleared, and rejected fetch is caught cleanly.
    view.rerender(<ComponentWidgetFrame artifactId="cmp_ver" artifact={v3Inline} />);
    expect(screen.getByTestId("widget-iframe").getAttribute("srcdoc")).toContain("Inline v3");
    await waitFor(() => expect(within(screen.getByTestId("widget-compare-view")).queryByText(FIXTURES.video.title)).toBeNull());
    expect(within(screen.getByTestId("widget-compare-view")).getByText("item_broken_source")).toBeTruthy();
  });

  it("says when the source could not be copied", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    render(<ComponentWidgetFrame artifact={makeArtifact()} />);
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy source" }));
    expect(await screen.findByRole("button", { name: "Copy failed" })).toBeTruthy();
  });

  it("hides the original toggle when artifact has no sourceItemId", () => {
    render(<ComponentWidgetFrame artifact={makeArtifact({ sourceItemId: null })} />);
    expect(screen.queryByTestId("widget-toggle-compare")).toBeNull();
  });
});

describe("LivePanelNode & GeneratedBlock widget integration", () => {
  it("renders artifact-backed LivePanelNode, syncs props to Yjs, respects chip LOD and lock", async () => {
    const artifact = makeArtifact({ id: "cmp_canvas_1", title: "Spring Toggle" });
    fetchSpy.mockImplementation(async (url: string) =>
      String(url) === "/api/components/cmp_canvas_1" ? Response.json({ artifact }) : new Response("{}", { status: 404 }),
    );

    const doc = createCanvasDoc();
    const id = pinWidgetPanel(
      doc,
      { title: "Spring Toggle", artifactId: "cmp_canvas_1", props: { label: "Initial" }, x: 200, y: 100, width: 400, height: 320 },
      LOCAL,
    );

    mountLivePanel(doc, getLivePanel(doc, id)!);
    const iframe = await screen.findByTestId("widget-iframe");
    expect(iframe.getAttribute("srcdoc")).toContain("Initial");

    // Editing a prop in the widget syncs live back into Yjs LivePanelNode.props
    fireEvent.click(screen.getByTestId("widget-toggle-props"));
    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Synced to Yjs" } });
    expect(getLivePanel(doc, id)!.props).toMatchObject({ label: "Synced to Yjs" });

    // postMessage from iframe also syncs into Yjs
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { source: "stash-widget", artifactId: "cmp_canvas_1", type: "setProp", key: "autoplay", value: false },
        }),
      );
    });
    expect(getLivePanel(doc, id)!.props).toMatchObject({ label: "Synced to Yjs", autoplay: false });

    // Locked widget does not write back to Yjs
    cleanup();
    setLocked(doc, [id], true, LOCAL);
    mountLivePanel(doc, getLivePanel(doc, id)!);
    await screen.findByTestId("widget-iframe");
    fireEvent.click(screen.getByTestId("widget-toggle-props"));
    expect((screen.getByLabelText("Label") as HTMLInputElement).disabled).toBe(true);

    // Chip LOD when zoomed out (w * zoom < 140)
    cleanup();
    setLocked(doc, [id], false, LOCAL);
    renderCanvasHost(doc, 0.2);
    const node = screen.getByTestId(`canvas-live-panel-${id}`);
    expect(node.dataset.lod).toBe("chip");
    expect(within(node).queryByTestId("widget-iframe")).toBeNull();
    expect(node.textContent).toContain("Spring Toggle");
  });

  it("renders ComponentWidgetFrame in GeneratedBlock chat panels and pins to canvas", async () => {
    const artifact = makeArtifact({ id: "cmp_chat_1", title: "Chat Widget" });
    fetchSpy.mockImplementation(async (url: string) =>
      String(url) === "/api/components/cmp_chat_1" ? Response.json({ artifact }) : new Response("{}", { status: 404 }),
    );

    const doc = createCanvasDoc();
    renderCanvasHost(doc, 1);

    render(<GeneratedBlock libraryId="component" version={1} source="cmp_chat_1" />);
    const iframe = await screen.findByTestId("widget-iframe");
    expect(iframe.getAttribute("title")).toBe("Chat Widget");

    // Pin to canvas from chat block
    fireEvent.click(screen.getByTestId("genui-pin-to-canvas"));
    const pinned = listLivePanels(doc);
    expect(pinned).toHaveLength(1);
    expect(pinned[0]!.artifactId).toBe("cmp_chat_1");
    cleanup();

    // Direct artifactId prop works even with non-"component" libraryId
    render(<GeneratedBlock libraryId="chat" version={1} source="" artifactId="cmp_chat_1" title="Custom Title" />);
    const iframe2 = await screen.findByTestId("widget-iframe");
    expect(iframe2.getAttribute("title")).toBe("Custom Title");
    cleanup();

    // JSON { artifactId } & DSL root = Component("...") formats also render ComponentWidgetFrame
    render(<GeneratedBlock libraryId="component" version={1} source={JSON.stringify({ artifactId: "cmp_chat_1", title: "JSON Ref" })} />);
    expect((await screen.findByTestId("widget-iframe")).getAttribute("title")).toBe("JSON Ref");
    cleanup();

    render(<GeneratedBlock libraryId="component" version={1} source='root = Component("cmp_chat_1")' />);
    expect((await screen.findByTestId("widget-iframe")).getAttribute("title")).toBe("Chat Widget");
  });

  it("supports drag, resize, and Backspace delete for artifact-backed LivePanelNode in CanvasHost", async () => {
    const artifact = makeArtifact({ id: "cmp_drag", title: "Draggable Widget" });
    fetchSpy.mockImplementation(async (url: string) =>
      String(url) === "/api/components/cmp_drag" ? Response.json({ artifact }) : new Response("{}", { status: 404 }),
    );
    const doc = createCanvasDoc();
    const id = pinWidgetPanel(
      doc,
      { title: "Draggable Widget", artifactId: "cmp_drag", x: 300, y: 0, width: 380, height: 300 },
      LOCAL,
    );
    renderCanvasHost(doc, 1);
    const host = screen.getByTestId("canvas-host");
    const node = screen.getByTestId(`canvas-live-panel-${id}`);
    await within(node).findByTestId("widget-iframe");

    // Drag
    fireEvent.pointerDown(node, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 150, clientY: 120, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 150, clientY: 120, pointerId: 1 });
    expect(getLivePanel(doc, id)).toMatchObject({ left: 350, top: 20 });

    // Resize
    fireEvent.pointerDown(screen.getByTestId(`canvas-live-panel-resize-${id}`), { button: 0, clientX: 0, clientY: 0, pointerId: 2 });
    fireEvent.pointerMove(host, { clientX: 40, clientY: 50, pointerId: 2 });
    fireEvent.pointerUp(host, { clientX: 40, clientY: 50, pointerId: 2 });
    expect(getLivePanel(doc, id)).toMatchObject({ width: 420, height: 350 });

    // Delete with Backspace
    fireEvent.keyDown(host, { key: "Backspace" });
    expect(getLivePanel(doc, id)).toBeNull();
  });

  it("micro-React preserves keyed state, runs unmount cleanups, keeps input focus, and guards swatch/grid", async () => {
    const reactArt = makeArtifact({
      id: "cmp_reconcile",
      runtime: "react",
      code: `
function Row({ name }) {
  const [val, setVal] = useState(name);
  useEffect(() => {
    window.__mounts = (window.__mounts || 0) + 1;
    return () => { window.__cleanups = (window.__cleanups || 0) + 1; };
  }, []);
  return h("input", { "data-row": name, value: val, onChange: (e) => setVal(e.target.value) });
}
function Widget() {
  const [showA, setShowA] = useState(true);
  const [text, setText] = useState("");
  return h("div", null,
    h("button", { id: "drop", onClick: () => setShowA(false) }, "Drop A"),
    h("input", { id: "ctrl", value: text, onChange: (e) => setText(e.target.value) }),
    showA ? h(Row, { key: "a", name: "First" }) : null,
    h(Row, { key: "b", name: "Second" }),
  );
}`,
    });
    const html = buildSandboxSrcDoc(reactArt, {});
    const vc = new VirtualConsole();
    const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc });
    const win = dom.window as typeof dom.window & { __mounts?: number; __cleanups?: number };
    await new Promise((r) => setTimeout(r, 10));

    // P1-05: typing into controlled input preserves the exact DOM node and focus
    const ctrl = win.document.getElementById("ctrl") as HTMLInputElement;
    ctrl.focus();
    ctrl.value = "a";
    ctrl.dispatchEvent(new win.Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(win.document.getElementById("ctrl")).toBe(ctrl);
    expect(win.document.activeElement).toBe(ctrl);

    // P1-03 + P1-04: removing keyed A runs A's cleanup and keeps B's own state ("Second")
    const beforeCleanups = win.__cleanups ?? 0;
    (win.document.getElementById("drop") as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 10));
    expect(win.__cleanups).toBe(beforeCleanups + 1);
    expect(win.document.querySelector('[data-row="First"]')).toBeNull();
    expect((win.document.querySelector('[data-row="Second"]') as HTMLInputElement).value).toBe("Second");

    // Self-02: declarative swatch rejects CSS injection and grid clamps columns
    const declArt = makeArtifact({
      id: "cmp_decl_guard",
      runtime: "declarative",
      code: JSON.stringify({
        type: "grid",
        columns: 999,
        children: [{ type: "swatch", color: "red;position:fixed;inset:0", label: "Bad" }],
      }),
    });
    const ddom = new JSDOM(buildSandboxSrcDoc(declArt, {}), { runScripts: "dangerously", virtualConsole: vc });
    const grid = ddom.window.document.querySelector("#stash-root > div") as HTMLElement;
    expect(grid.style.cssText).toContain("repeat(12,");
    const dot = ddom.window.document.querySelector("#stash-root span") as HTMLElement;
    expect(dot.style.position).toBe("");
    expect(dot.style.background).toBe("rgb(99, 102, 241)");
  });

  it("micro-React handles keyed fragments, remounts on key change, clears null props, and resets refs", async () => {
    const reactArt = makeArtifact({
      id: "cmp_reconcile_edge",
      runtime: "react",
      code: `
function Row({ name }) {
  const [val] = useState(name);
  useEffect(() => {
    return () => { window.__cleaned = (window.__cleaned || []).concat(name); };
  }, []);
  return h("span", { "data-row": name }, val);
}
function Widget() {
  const [phase, setPhase] = useState(0);
  const sharedRef = useRef(null);
  const cbCalls = useRef([]);
  const cbRef = useCallback((el) => {
    cbCalls.current.push(el ? el.tagName : null);
    window.__cbRef = cbCalls.current.slice();
  }, []);
  window.__sharedRef = sharedRef;
  window.__setPhase = setPhase;
  return h("div", null,
    h(Fragment, null,
      phase === 0 ? h(Row, { key: "a", name: "A" }) : null,
      h(Row, { key: phase < 2 ? "b" : "b2", name: phase < 2 ? "B" : "B2" }),
    ),
    h("input", { id: "nullval", value: null }),
    h("button", {
      id: "act",
      className: phase === 0 ? "active" : null,
      onClick: phase === 0 ? () => { window.__hits = (window.__hits || 0) + 1; } : null,
    }, "Act"),
    h("div", { id: "early" }, phase === 1 ? h("em", { ref: cbRef }, "moved") : null),
    h("div", { id: "late" }, phase === 0 ? h("span", { ref: cbRef }, "orig") : null),
    phase === 0
      ? h("span", { id: "r1", ref: sharedRef }, "one")
      : phase === 1
        ? h("em", { id: "r2", ref: sharedRef }, "two")
        : null,
  );
}`,
    });
    const vc = new VirtualConsole();
    const dom = new JSDOM(buildSandboxSrcDoc(reactArt, {}), { runScripts: "dangerously", virtualConsole: vc });
    const win = dom.window as typeof dom.window & {
      __cleaned?: string[];
      __hits?: number;
      __sharedRef?: { current: Element | null };
      __cbRef?: (string | null)[];
      __setPhase?: (n: number) => void;
    };
    const tick = () => new Promise((r) => setTimeout(r, 10));
    await tick();

    const nullInput = win.document.getElementById("nullval") as HTMLInputElement;
    nullInput.value = "typed";
    const act = win.document.getElementById("act") as HTMLButtonElement;
    expect(act.className).toBe("active");
    act.click();
    expect(win.__hits).toBe(1);
    expect(win.__sharedRef?.current?.id).toBe("r1");

    // Phase 1: remove keyed A inside Fragment, null out onClick & className, keep typed value with value={null},
    // replace shared object ref host, and move shared callback ref from later parent to earlier parent
    win.__setPhase!(1);
    await tick();
    expect(win.__cleaned).toEqual(["A"]);
    expect(win.document.querySelector('[data-row="B"]')?.textContent).toBe("B");
    expect(nullInput.value).toBe("typed");
    expect(act.className).toBe("");
    act.click();
    expect(win.__hits).toBe(1);
    expect(win.__sharedRef?.current?.id).toBe("r2");
    expect(win.__cbRef).toEqual(["SPAN", null, "EM"]);

    // Phase 2: change surviving Row's key (remounts) and unmount sharedRef & cbRef hosts
    win.__setPhase!(2);
    await tick();
    expect(win.__cleaned).toEqual(["A", "B"]);
    expect(win.document.querySelector('[data-row="B2"]')?.textContent).toBe("B2");
    expect(win.__sharedRef?.current).toBeNull();
    expect(win.__cbRef).toEqual(["SPAN", null, "EM", null]);
  });
});
