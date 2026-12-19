import { createCanvasDoc, getLivePanel, listLivePanels, LOCAL, pinWidgetPanel, setLocked } from "@stash/doc";
import type { ComponentArtifact } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(iframe.getAttribute("srcdoc")).toContain("Launch");

    // Toggle Props editor and mutate string, number, boolean, color, enum
    fireEvent.click(screen.getByTestId("widget-toggle-props"));
    const editor = screen.getByTestId("widget-props-editor");

    fireEvent.change(within(editor).getByLabelText("Label"), { target: { value: "Ship It" } });
    expect(onPropsChange).toHaveBeenLastCalledWith(expect.objectContaining({ label: "Ship It" }));
    expect(iframe.getAttribute("srcdoc")).toContain("Ship It");

    fireEvent.change(within(editor).getByLabelText("Speed slider"), { target: { value: "3" } });
    expect(onPropsChange).toHaveBeenLastCalledWith(expect.objectContaining({ speed: 3 }));

    fireEvent.click(within(editor).getByLabelText("Autoplay"));
    expect(onPropsChange).toHaveBeenLastCalledWith(expect.objectContaining({ autoplay: false }));

    fireEvent.click(within(editor).getByRole("button", { name: "Set Accent to #10b981" }));
    expect(onPropsChange).toHaveBeenLastCalledWith(expect.objectContaining({ accent: "#10b981" }));

    fireEvent.change(within(editor).getByLabelText("Variant"), { target: { value: "outline" } });
    expect(onPropsChange).toHaveBeenLastCalledWith(expect.objectContaining({ variant: "outline" }));

    // postMessage from sandbox iframe syncs props without reloading srcDoc, and forwards emit
    const srcDocBeforeMsg = iframe.getAttribute("srcdoc");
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
    expect(iframe.getAttribute("srcdoc")).toBe(srcDocBeforeMsg);
    expect(onEvent).toHaveBeenCalledWith("clicked", { n: 1 });

    // Source / Export toggle & 1-click Copy
    fireEvent.click(screen.getByTestId("widget-toggle-source"));
    expect(screen.getByTestId("widget-source-view").textContent).toContain("#cta");
    fireEvent.click(screen.getByTestId("widget-copy-source"));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]![0]).toContain("<style>");

    // Original MP4 toggle opens side-by-side comparison and loads source item
    fireEvent.click(screen.getByTestId("widget-toggle-compare"));
    const compare = await screen.findByTestId("widget-compare-view");
    expect(within(compare).getByTestId("widget-compare-source")).toBeTruthy();
    expect(within(compare).getByTestId("widget-compare-live")).toBeTruthy();
    await waitFor(() => expect(within(compare).getByText(videoItem.title)).toBeTruthy());
    expect(compare.querySelector("video")).toBeTruthy();
    expect(within(compare).getByText(/420/)).toBeTruthy();
  });

  it("hides Original MP4 toggle when artifact has no sourceItemId", () => {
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
});
