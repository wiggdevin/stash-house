// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { buildPreview } from "@/motion-ui/preview";
import { card } from "../../../../packages/maker/test/fixtures/motion-studio";

// Execute only the fixed, repository-owned fixture. No external resources.
const { JSDOM } = createRequire(import.meta.url)("jsdom");

it("boots the generated player, follows the host clock and measures parts after seeking", async () => {
  const { html } = buildPreview({ spec: card(), urls: {} });
  const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true });
  const win = dom.window as Window & typeof globalThis;
  const send = (message: object) => win.dispatchEvent(new win.MessageEvent("message", {
    source: win, data: { channel: "test", ...message },
  }));
  const post = vi.spyOn(win, "postMessage").mockImplementation(() => {});
  try {
    send({ type: "init" });
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith({ type: "ready", channel: "test" }, "*"));
    const count = win.document.querySelector('[data-part="count"]')!;
    expect(count.textContent).toBe("0");
    send({ type: "watch", ids: ["count"] });
    send({ type: "seek", t: 1200, seq: 1 });
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({
      type: "bounds", channel: "test", seq: 1, boxes: [expect.objectContaining({ id: "count" })],
    }), "*"));
    expect(count.textContent).toBe("1");
    const style = (count as HTMLElement).style;
    const initial = style.translate;
    send({ type: "offset", ids: ["count"], x: 12, y: -4 });
    expect(style.translate).toBe("12px -4px");
    send({ type: "offset", ids: ["unknown"], x: 1, y: 0 });
    send({ type: "offset", ids: ["count"], x: Infinity, y: 1 });
    send({ type: "offset", ids: ["count"], x: 16385, y: 0 });
    send({ type: "offset", ids: ["count"], x: 1, y: 1, channel: "old" });
    expect(style.translate).toBe("12px -4px");
    send({ type: "offset", ids: [], x: 0, y: 0 });
    expect(style.translate).toBe(initial);
    send({ type: "seek", t: 0, seq: 2, channel: "old" });
    expect(count.textContent).toBe("1");
  } finally {
    win.close();
  }
});

it("clips editor selection bounds to CSS clip-path inset values", async () => {
  const spec = card();
  spec.styles.count = { ...spec.styles.count, clipLeft: 50 };
  const { html } = buildPreview({ spec, urls: {} });
  const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true });
  const win = dom.window as Window & typeof globalThis;
  const send = (message: object) => win.dispatchEvent(new win.MessageEvent("message", {
    source: win, data: { channel: "test", ...message },
  }));
  const post = vi.spyOn(win, "postMessage").mockImplementation(() => {});
  try {
    send({ type: "init" });
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith({ type: "ready", channel: "test" }, "*"));
    const count = win.document.querySelector<HTMLElement>('[data-part="count"]')!;
    const stage = win.document.querySelector<HTMLElement>(".sm-stage")!;
    vi.spyOn(stage.parentElement!, "getBoundingClientRect").mockReturnValue(new (win.DOMRect ?? DOMRect)(0, 0, 400, 300));
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new (win.DOMRect ?? DOMRect)(0, 0, 400, 300));
    vi.spyOn(count, "getBoundingClientRect").mockReturnValue(new (win.DOMRect ?? DOMRect)(100, 200, 80, 40));
    Object.defineProperty(count, "offsetWidth", { value: 80 });
    Object.defineProperty(count, "offsetHeight", { value: 40 });
    count.style.clipPath = "inset(0% 0% 0% 50%)";
    send({ type: "watch", ids: ["count"] });
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({
      type: "bounds", channel: "test", boxes: [{ id: "count", x: 140, y: 200, width: 40, height: 40 }],
    }), "*"));

    post.mockClear();
    count.style.clipPath = "inset(0% 0% 0% 100%)";
    send({ type: "watch", ids: ["count"] });
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({
      type: "bounds", channel: "test", boxes: [],
    }), "*"));
  } finally {
    win.close();
  }
});
