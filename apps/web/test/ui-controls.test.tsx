import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ArrowUp, Folder, Images, Loader2, Lock, Pause, Pin, Play, Search, Star, X } from "lucide-react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AgentConnections } from "@/agent-ui/AgentConnections";
import { ThreadHeader, type ChatController } from "@/agent-ui/ChatPanel";
import { MatrixMark } from "@/agent-ui/dock/MatrixMark";

const css = readFileSync(join(__dirname, "../src/app/globals.css"), "utf8").replace(/^@import .*$/gm, "");
const style = document.createElement("style");
function useStyles(touch = false) {
  // jsdom has no layout or pointer. Apply the actual narrow-or-coarse rules to inspect the cascade.
  style.textContent = touch ? css.replace("@media (max-width: 640px), (pointer: coarse)", "@media screen") : css;
  document.head.append(style);
}
afterEach(() => {
  cleanup();
  style.remove();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("keeps layer marks and small panel actions at 16px beside 18px primary controls", () => {
  useStyles();
  const { container } = render(<>
    <nav><label><Search className="size-4" /></label><button aria-pressed><Images className="size-4" /></button></nav>
    <button className="rounded-full size-9"><span><ArrowUp className="size-4" /></span></button>
    <div data-hover-id="one"><button data-kind="section"><Folder className="size-4" /><Lock className="size-3.5" /></button></div>
    <aside><button><Pin className="size-4" /></button><button><X className="size-3.5" /></button></aside>
  </>);
  const icons = [...container.querySelectorAll("svg")].map(icon => getComputedStyle(icon));
  expect(icons.map(s => s.width)).toEqual(["18px", "18px", "18px", "16px", "16px", "16px", "16px"]);
  for (const icon of icons) {
    expect(icon.height).toBe(icon.width);
    expect(icon.strokeWidth).toBe("2.15");
  }
  expect(icons[1]?.translate).toContain("-0.5px");
});

it("leaves artwork, previews, loading and custom marks alone, even inside buttons", () => {
  useStyles();
  const { container } = render(<>
    <div data-testid="canvas-world"><button><X className="size-4" /></button></div>
    <div data-testid="site-preview-host"><button><Search className="size-4" /></button></div>
    <div data-playing="false"><button><Images className="size-4" /></button></div>
    <button data-testid="motion-play" className="rounded-full size-9"><Play className="size-4" /></button>
    <button data-testid="clip-play"><Pause className="size-4" /></button>
    <button><Loader2 className="size-4 animate-spin" /><Star className="size-4 fill-like" /><MatrixMark reduced pattern="idle" /></button>
    <Images className="size-4" />
  </>);
  for (const icon of container.querySelectorAll("svg")) {
    const computed = getComputedStyle(icon);
    expect(computed.strokeWidth).not.toBe("2.15");
    expect(computed.width).toBe("auto");
    expect(computed.translate).toBe("none");
  }
});

it("keeps Connect aligned with the other chat header targets on touch screens", () => {
  useStyles(true);
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
  const ctl = { threadTitle: "New chat", view: "thread" } as ChatController;
  const { container } = render(<ThreadHeader scope={{ type: "library" }} title="Library" ctl={ctl} onNew={vi.fn()} onCollapse={vi.fn()} />);
  fireEvent.click(screen.getByTestId("agent-more"));
  const link = screen.getByRole("link", { name: "Connect your own agent" });
  expect(link.closest("[data-testid=agent-more-options]")).toBeTruthy();
  for (const control of container.querySelectorAll("button, a")) {
    expect(getComputedStyle(control).minHeight).toBe("44px");
    expect(getComputedStyle(control).minWidth).toBe("44px");
  }
});

it("gives Connect controls 44px targets and visible focus before and after pairing", async () => {
  useStyles(true);
  const connection = { id: "test", name: "Laptop", kind: "companion", scope: { type: "library" }, history: [], job: null };
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => Response.json(
    init?.method === "POST" ? { connection, token: "fixture" } : { connections: [connection] },
  )));
  const { container } = render(<div className="theme-dark"><AgentConnections initialCanvas="example" /></div>);
  await screen.findByRole("button", { name: "Chat" });
  const checkbox = screen.getByRole("checkbox");
  const label = checkbox.closest("label")!;
  expect(label.classList.contains("flex")).toBe(true);
  fireEvent.click(label);
  expect(screen.queryByLabelText("Canvas ID")).toBeNull();
  fireEvent.click(label);
  fireEvent.click(screen.getByRole("button", { name: /In-app chat/ }));
  fireEvent.click(screen.getByRole("button", { name: "Create connection" }));
  const download = await screen.findByRole("link", { name: /Download companion/ });
  expect(getComputedStyle(download).display).toBe("inline-flex");
  expect(screen.getByLabelText("Message")).toBeTruthy();
  for (const control of container.querySelectorAll<HTMLElement>("button, a, input, textarea")) {
    const hit = getComputedStyle(control === checkbox ? label : control);
    expect(hit.minWidth).toBe("44px");
    expect(hit.minHeight).toBe("44px");
    if (!control.matches(":disabled")) {
      control.focus();
      expect(getComputedStyle(control).outlineStyle).toBe("solid");
    }
  }
});
