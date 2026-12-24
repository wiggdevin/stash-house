import { createPortal } from "react-dom";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Bookmark } from "lucide-react";
import { cn } from "@/lib/cn";
import { WorkspacePathContext } from "@/lib/auth/scoped-link";
import { ICON_BTN, PILL_BTN, PRIMARY_PILL } from "@/agent-ui/shared";
import { renderUI } from "./render";
import { Field, HintSide, Row, Surface, Button, IconButton, MediaCard, Prose, TooltipProvider } from "@/ui";
import { Markdown } from "@/lib/Markdown";
import DesignPage from "@/app/design/page";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("disables busy buttons without losing their name", () => {
  const save = vi.fn();
  render(<Button busy onClick={save}>Save</Button>);
  const button = screen.getByRole("button", { name: "Save" });
  fireEvent.click(button);
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(save).not.toHaveBeenCalled();
});

it("lets presses through the hint and opens it beside a vertical toolbar", async () => {
  render(<TooltipProvider><HintSide value="right"><IconButton icon={Bookmark} label="Mark" /></HintSide></TooltipProvider>);
  act(() => screen.getByRole("button", { name: "Mark" }).focus());
  const hint = (await screen.findByRole("tooltip")).closest<HTMLElement>(".ui-tooltip")!;
  expect(hint.classList.contains("pointer-events-none")).toBe(true);
  expect(hint.dataset.side).toBe("right");
});

it("names the toggle and portals its keyboard hint out of the canvas in the trigger theme", async () => {
  render(<TooltipProvider>{createPortal(
    <div className="theme-light"><IconButton icon={Bookmark} pressed label="Save" shortcut="S" /></div>, document.body,
  )}</TooltipProvider>);
  const button = screen.getByRole("button", { name: "Save", pressed: true });
  expect(button.hasAttribute("title")).toBe(false);
  expect(button.classList.contains("bg-pressed")).toBe(true);
  expect(button.classList.contains("text-paper")).toBe(true);
  expect(button.classList.contains("ring-1")).toBe(true);
  act(() => button.focus());
  const hint = await screen.findByRole("tooltip");
  expect(hint.textContent).toContain("Save");
  expect(hint.textContent).toContain("S");
  expect(hint.closest(".ui-tooltip")?.classList.contains("theme-light")).toBe(true);
  expect(button.parentElement?.contains(hint)).toBe(false);
  fireEvent.blur(button);
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("reuses safe Markdown and sized previews, with no raw HTML or remote markdown images", () => {
  render(<><Prose>{"## Notes\n\n- [Link](javascript:alert)\n\n![image](https://example.org/a.png)\n\n<script>bad()</script>"}</Prose>
    <MediaCard label="Sketch" media={{ media: { root: "store", path: "example.jpg" }, width: 1000, height: 800 }} /></>);
  expect(screen.getByRole("heading").textContent).toBe("Notes");
  expect(document.querySelector("script,a")).toBeNull();
  const images = document.querySelectorAll("img");
  expect(images).toHaveLength(1);
  expect(images[0]?.sizes).toContain("314px");
  expect(images[0]?.srcset).toContain("640w");
});

it("gives every Markdown block the shared prose style, with fenced code and quotes", () => {
  render(<Markdown testId="step">{"Run `it`:\n\n```sh\nffmpeg -i in.mp4 out.mp4\n```\n\n> Keep the original."}</Markdown>);
  const root = screen.getByTestId("step");
  expect(root.className).toBe("ui-prose");
  expect(root.querySelector("pre > code")?.textContent).toBe("ffmpeg -i in.mp4 out.mp4\n");
  expect(root.querySelector("blockquote")?.textContent?.trim()).toBe("Keep the original.");
});

it("exercises both themes, search, filter focus and field errors", () => {
  const scroll = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
  try {
    const { container } = render(<TooltipProvider><DesignPage /></TooltipProvider>);
    for (const theme of ["dark", "light"]) {
      const specimen = container.querySelector<HTMLElement>(`.theme-${theme}`);
      if (!specimen) throw new Error(theme);
      const page = within(specimen);
      const filter = page.getByRole("button", { name: "Motion" });
      fireEvent.focus(filter);
      fireEvent.click(filter);
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(page.getByLabelText("Website").getAttribute("aria-describedby")).toBe(page.getByRole("alert").id);
      expect(page.getByRole("table")).toBeTruthy();
      fireEvent.change(page.getByRole("searchbox"), { target: { value: "missing" } });
      expect(page.getByText("No matching boards")).toBeTruthy();
    }
    expect(scroll).toHaveBeenCalledTimes(2);
  } finally { Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView"); }
});

it("ignores touch, opens within 80ms and skips the delay between neighbours", () => {
  vi.useFakeTimers();
  try {
    render(<TooltipProvider>
      <IconButton icon={Bookmark} label="First" />
      <IconButton icon={Bookmark} label="Next" />
    </TooltipProvider>);
    const first = screen.getByLabelText("First"), next = screen.getByLabelText("Next");
    fireEvent.pointerMove(first, { pointerType: "touch" });
    fireEvent.pointerDown(first, { pointerType: "touch" });
    fireEvent.focus(first);
    act(() => vi.advanceTimersByTime(100));
    expect(first.dataset.state).toBe("closed");
    fireEvent.pointerUp(first, { pointerType: "touch" });
    fireEvent.blur(first);
    fireEvent.pointerMove(first, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(80));
    expect(first.dataset.state).toBe("delayed-open");
    fireEvent.pointerLeave(first);
    fireEvent.pointerMove(next, { pointerType: "mouse" });
    expect(next.dataset.state).toBe("instant-open");
  } finally { vi.useRealTimers(); }
});

it("merges token sizes independently of ink, padding and radii", () => {
  render(<Surface className="p-2 rounded-row"><Button className="text-sm2">Token</Button></Surface>);
  const button = screen.getByText("Token");
  expect(button.classList.contains("text-black")).toBe(true);
  expect(button.classList.contains("text-sm2")).toBe(true);
  expect(button.parentElement?.className).not.toMatch(/p-panel|rounded-card/);
  expect(cn("text-sm2 font-medium", "text-gray-400")).toContain("text-sm2");
  expect(cn("text-4xl2 text-white", "text-10xl")).toBe("text-white text-10xl");
});

it("styles hover on existing agent links without requiring :enabled", () => {
  expect(PILL_BTN).toContain("hover:bg-gray-800");
  expect(PILL_BTN).not.toContain("enabled:");
});

it("keeps disabled quiet icons and pills dim and unframed", () => {
  for (const classes of [ICON_BTN, PILL_BTN]) {
    expect(classes).toContain("disabled:opacity-");
    expect(classes).not.toMatch(/disabled:(bg-raised|inner-rim)/);
  }
  expect(PRIMARY_PILL).toContain("disabled:bg-raised");
});

it.each([["M", "M"], ["Meta+.", "⌘."], ["Escape", "Esc"]])("formats %s in hints and preserves the ARIA shortcut", async (shortcut, hint) => {
  renderUI(<IconButton icon={Bookmark} label="Mark" shortcut={shortcut} />);
  const trigger = screen.getByLabelText("Mark");
  act(() => trigger.focus());
  expect((await screen.findByRole("tooltip")).textContent).toContain(hint);
  expect(trigger.getAttribute("aria-keyshortcuts")).toBe(shortcut);
});

it("drops the hint while the button's own menu is open", async () => {
  const at = (open: boolean) => <TooltipProvider><IconButton icon={Bookmark} label="More" aria-haspopup="dialog" aria-expanded={open} /></TooltipProvider>;
  const { rerender } = render(at(false));
  act(() => screen.getByLabelText("More").focus());
  await screen.findByRole("tooltip");
  rerender(at(true));
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("keeps the hint of a show or hide button while its section is open", async () => {
  renderUI(<IconButton icon={Bookmark} label="Hide sidebar" aria-expanded />);
  act(() => screen.getByLabelText("Hide sidebar").focus());
  expect((await screen.findByRole("tooltip")).textContent).toContain("Hide sidebar");
});

it("lets one Escape dismiss the hint and reach a dialog", async () => {
  const close = vi.fn();
  render(<TooltipProvider><div role="dialog" onKeyDown={e => {
    if (!e.defaultPrevented && e.key === "Escape") close();
  }}><IconButton icon={Bookmark} label="Mark" /></div></TooltipProvider>);
  const trigger = screen.getByLabelText("Mark");
  act(() => trigger.focus());
  await screen.findByRole("tooltip");
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(close).toHaveBeenCalledOnce();
});

it("ignores focus restored without a keyboard focus indicator", () => {
  render(<TooltipProvider><IconButton icon={Bookmark} label="Mark" /></TooltipProvider>);
  const trigger = screen.getByLabelText("Mark");
  vi.spyOn(trigger, "matches").mockReturnValue(false);
  fireEvent.focus(trigger);
  expect(trigger.dataset.state).toBe("closed");
});

it("retains focus while busy and prevents click and submit", () => {
  const submit = vi.fn(), click = vi.fn();
  const form = (busy: boolean) => <form onSubmit={submit}><Button type="submit" busy={busy} onClick={click}>Send</Button></form>;
  const { rerender } = render(form(false));
  const button = screen.getByText("Send");
  button.focus();
  rerender(form(true));
  expect(button.matches(":disabled")).toBe(false);
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  expect(click).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("keeps the focus outline separate from field errors", () => {
  render(<Field label="Address" error="Invalid" />);
  const field = screen.getByLabelText("Address");
  expect(field.className).not.toContain("aria-invalid:outline");
  expect(field.className).toContain("focus-visible:outline-2");
  expect(field.className).toContain("aria-invalid:border-destructive");
});

it("scopes link variants and labels multiline and choice fields", () => {
  render(<TooltipProvider><WorkspacePathContext.Provider value="studio">
    <Button href="/boards">Boards</Button><Row href="/canvas">Canvas</Row>
    <IconButton href="/new" label="New" icon={Bookmark} />
    <Field as="textarea" label="Notes" rows={3} error="Missing" />
    <Field as="select" label="Type"><option>Logo</option></Field>
  </WorkspacePathContext.Provider></TooltipProvider>);
  expect(screen.getAllByRole("link").map(a => a.getAttribute("href"))).toEqual(["/w/studio/boards", "/w/studio/canvas", "/w/studio/new"]);
  expect(screen.getByLabelText("Notes").tagName).toBe("TEXTAREA");
  expect(screen.getByLabelText("Notes").getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
  expect(screen.getByRole("combobox", { name: "Type" }).textContent).toBe("Logo");
});

it("clips edge-to-edge media, exposes overlay slots and preserves native table layout", () => {
  render(<><MediaCard label="Sample" media={null} badge={1} actions={<Button>Pin</Button>} />
    <Prose>{"| Label | Value |\n| --- | --- |\n| A | B |"}</Prose></>);
  const figure = screen.getByRole("figure");
  expect(figure.className).toContain("overflow-hidden");
  expect(figure.className).not.toContain("p-stack");
  expect(within(figure).getByText("1")).toBeTruthy();
  expect(within(figure).getByText("Pin")).toBeTruthy();
  expect(screen.getByRole("table").parentElement?.className).toContain("overflow-x-auto");
});

it("moves the filter fade with the scroll position", () => {
  const { container } = renderUI(<DesignPage />);
  const row = container.querySelector(".ui-filters");
  if (!row) throw new Error("Missing filters");
  Object.defineProperties(row, { clientWidth: { value: 120 }, scrollWidth: { value: 320 } });
  fireEvent.scroll(row);
  expect(row.hasAttribute("data-right")).toBe(true);
  expect(row.hasAttribute("data-left")).toBe(false);
  row.scrollLeft = 200;
  fireEvent.scroll(row);
  expect(row.hasAttribute("data-right")).toBe(false);
  expect(row.hasAttribute("data-left")).toBe(true);
});

it("shows a hint inside the element that fills the screen", async () => {
  render(<TooltipProvider><div data-testid="stage"><IconButton icon={Bookmark} label="Replay" /></div></TooltipProvider>);
  const stage = screen.getByTestId("stage");
  Object.defineProperty(document, "fullscreenElement", { configurable: true, value: stage });
  try {
    const button = screen.getByRole("button", { name: "Replay" });
    fireEvent.pointerMove(button, { pointerType: "mouse" });
    const hint = await screen.findByRole("tooltip");
    expect(stage.contains(hint)).toBe(true);
  } finally { Reflect.deleteProperty(document, "fullscreenElement"); }
});
