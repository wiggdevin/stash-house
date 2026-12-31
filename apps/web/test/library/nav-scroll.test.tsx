import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Nav } from "@/library/Nav";

vi.mock("next/navigation", () => ({
  usePathname: () => location.pathname, useSearchParams: () => new URLSearchParams(location.search), useRouter: () => ({}),
}));
vi.mock("next/link", () => ({ default: (props: Record<string, unknown>) => <a {...props} /> }));
vi.mock("@/library/Inbox", () => ({ InboxCount: () => null }));

let max = 1000;
const hidden = () => screen.getByRole("banner").hasAttribute("data-hidden");
const frame = () => act(() => vi.advanceTimersToNextFrame());
function scroll(y: number) {
  window.scrollY = y;
  fireEvent.scroll(window);
  frame();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("scrollY", 0);
  max = 1000;
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => window.innerHeight + max);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(82);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

it("accumulates each direction separately and ignores small reversals", () => {
  render(<Nav />);
  scroll(82);
  scroll(88);
  scroll(86);
  scroll(94);
  expect(hidden()).toBe(false);
  scroll(96);
  expect(hidden()).toBe(true);
  scroll(92);
  scroll(93);
  scroll(89);
  expect(hidden()).toBe(true);
  scroll(87);
  expect(hidden()).toBe(false);
});

it("ignores bounce at both edges and a shrinking page, but always shows at the top", () => {
  render(<Nav />);
  scroll(-40);
  scroll(0);
  expect(hidden()).toBe(false);
  scroll(1000);
  scroll(1070);
  scroll(1000);
  expect(hidden()).toBe(true);
  max = 85;
  scroll(85);
  expect(hidden()).toBe(true);
  max = 82;
  scroll(82);
  expect(hidden()).toBe(false);
});

it("pins the phone menu and starts fresh when it closes", () => {
  render(<Nav />);
  const button = screen.getByTestId("nav-menu");
  fireEvent.click(button);
  scroll(300);
  expect(hidden()).toBe(false);
  fireEvent.click(button);
  scroll(302);
  expect(hidden()).toBe(false);
  scroll(314);
  expect(hidden()).toBe(true);
});

it("reveals and holds for visible focus, but a mouse-focused link can scroll away", () => {
  render(<Nav />);
  scroll(150);
  const link = screen.getByTestId("nav-home");
  expect(hidden()).toBe(true);
  expect(link.tabIndex).toBe(0);
  const matches = vi.spyOn(link, "matches").mockImplementation(selector => selector === ":focus-visible");
  act(() => link.focus());
  expect(hidden()).toBe(false);
  scroll(300);
  expect(hidden()).toBe(false);
  matches.mockReturnValue(false);
  scroll(400);
  expect(hidden()).toBe(true);
});

it("resets on path and query changes, including a scroll restored on the same frame", () => {
  const view = render(<Nav />);
  for (const url of ["/boards", "/boards?q=test"]) {
    scroll(200);
    expect(hidden()).toBe(true);
    history.replaceState(null, "", url);
    view.rerender(<Nav />);
    expect(hidden()).toBe(false);
    scroll(400);
    expect(hidden()).toBe(false);
    scroll(0);
  }
});

it("clears the entire header and tray hit area and raises Inbox actions together", () => {
  render(<div className="browse-shell">
    <style>{readFileSync("src/library/tray.css", "utf8")}</style>
    <Nav />
    <main>
      <div className="browse-tray"><div className="tray-triggers" /><div className="tray-panel" /></div>
      <div className="inbox-actions" data-testid="actions" />
    </main>
  </div>);
  const stack = document.querySelectorAll(".browse-nav, .tray-triggers, .tray-panel");
  expect(stack.length).toBe(3);
  scroll(200);
  for (const el of stack) expect(getComputedStyle(el).pointerEvents).toBe("none");
  expect(getComputedStyle(screen.getByTestId("actions")).top).toBe("0px");
  scroll(180);
  for (const el of stack) expect(getComputedStyle(el).pointerEvents).toBe("auto");
});

it("rebases after history, layout and focus jumps without ignoring a return to zero", () => {
  render(<><Nav /><button type="button">Restored item</button></>);
  fireEvent.popState(window);
  scroll(200);
  expect(hidden()).toBe(false);
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(390);
  scroll(500);
  expect(hidden()).toBe(false);
  scroll(530);
  act(() => screen.getByText("Restored item").focus());
  scroll(130);
  expect(hidden()).toBe(true);
  fireEvent.popState(window);
  scroll(0);
  expect(hidden()).toBe(false);
});

it("coalesces scroll events and cancels a pending frame on unmount", () => {
  const view = render(<Nav />);
  const schedule = vi.spyOn(window, "requestAnimationFrame");
  const cancel = vi.spyOn(window, "cancelAnimationFrame");
  fireEvent.scroll(window);
  fireEvent.scroll(window);
  expect(schedule).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(cancel).toHaveBeenCalledWith(schedule.mock.results[0]?.value);
  fireEvent.scroll(window);
  expect(schedule).toHaveBeenCalledTimes(1);
});
