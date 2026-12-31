// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { canScrollBy, guardSwipeBack, SWIPE_BACK_MS } from "@/canvas/back-swipe";

let off = () => {};
afterEach(() => { off(); vi.useRealTimers(); delete (window as { navigation?: unknown }).navigation; });

function setup() {
  const nav = new EventTarget();
  Object.defineProperty(window, "navigation", { value: nav, configurable: true });
  off = guardSwipeBack();
  return (navigationType = "traverse", cancelable = true, userInitiated = true) => {
    const e = Object.assign(new Event("navigate", { cancelable }), { navigationType, userInitiated });
    nav.dispatchEvent(e);
    return e.defaultPrevented;
  };
}
const slide = (deltaX = -40, deltaY = 2) => document.body.dispatchEvent(new WheelEvent("wheel", { deltaX, deltaY, bubbles: true }));

describe("guardSwipeBack", () => {
  it("refuses a history step that follows a sideways slide, and only that", () => {
    vi.useFakeTimers();
    const step = setup();
    expect(step()).toBe(false);
    slide(); expect([step(), step("push"), step("traverse", true, false)]).toEqual([true, false, false]);
    vi.advanceTimersByTime(SWIPE_BACK_MS + 1); expect(step()).toBe(false);
    slide(2, 40); expect(step()).toBe(false);
  });
  it("lets a real Back through after a key, a press or the pointer leaving the page", () => {
    const step = setup();
    for (const go of [() => window.dispatchEvent(new Event("keydown")), () => window.dispatchEvent(new Event("pointerdown")), () => document.documentElement.dispatchEvent(new Event("mouseleave"))]) {
      slide(); go(); expect(step()).toBe(false);
    }
  });
  it("does nothing where the browser has no Navigation API, and stops when removed", () => {
    off = guardSwipeBack(); slide(); off();
    const step = setup(); off(); slide(); expect(step()).toBe(false);
  });
});

it("canScrollBy finds a strip that still has room, up to the panel", () => {
  const strip = document.createElement("div"), inner = document.createElement("i");
  strip.style.overflowX = "auto"; strip.append(inner); document.body.append(strip);
  Object.defineProperties(strip, { clientWidth: { value: 100 }, scrollWidth: { value: 300 } });
  expect([canScrollBy(inner, "x", 5), canScrollBy(inner, "x", -5), canScrollBy(inner, "y", 5), canScrollBy(inner, "x", 5, inner)]).toEqual([true, false, false, false]);
  strip.remove();
});
