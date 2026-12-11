/** W2-4a D1: the sidebar's stored state and its Cmd/Ctrl+\ guard (pure). */
import { beforeEach, describe, expect, it } from "vitest";
import { SIDEBAR_KEY, isSidebarShortcut, readSidebar, typingTarget, writeSidebar } from "@/canvas/sidebar/state";

const key = (o: Partial<KeyboardEventInit> & { target?: EventTarget | null } = {}) => ({ key: "\\", code: "Backslash", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: document.body, ...o });

describe("isSidebarShortcut", () => {
  it("takes Cmd+\\ on macOS and Ctrl+\\ elsewhere", () => {
    expect(isSidebarShortcut(key({ metaKey: true }), true)).toBe(true);
    expect(isSidebarShortcut(key({ ctrlKey: true }), true)).toBe(false);
    expect(isSidebarShortcut(key({ ctrlKey: true }), false)).toBe(true);
    expect(isSidebarShortcut(key({ metaKey: true }), false)).toBe(false);
    expect(isSidebarShortcut(key(), true)).toBe(false);
    expect(isSidebarShortcut(key({ metaKey: true, altKey: true }), true)).toBe(false);
    // A layout where the key is not "\\" still has the Backslash code.
    expect(isSidebarShortcut(key({ key: "#", metaKey: true }), true)).toBe(true);
  });

  it("is ignored while typing in an input, a textarea (the chat box) or a text layer", () => {
    const input = document.createElement("input");
    const area = document.createElement("textarea");
    const edit = document.createElement("div");
    edit.setAttribute("contenteditable", "true");
    const inner = document.createElement("span");
    edit.append(inner);
    document.body.append(input, area, edit);
    for (const t of [input, area, edit, inner]) {
      expect(typingTarget(t)).toBe(true);
      expect(isSidebarShortcut(key({ metaKey: true, target: t }), true)).toBe(false);
    }
    expect(typingTarget(document.createElement("button"))).toBe(false);
  });
});

describe("readSidebar / writeSidebar", () => {
  beforeEach(() => localStorage.clear());
  it("starts closed on Layers, keeps what was written, and rejects junk", () => {
    expect(readSidebar()).toEqual({ open: false, tab: "layers", pinned: false });
    writeSidebar({ open: true, tab: "chats", pinned: true });
    expect(readSidebar()).toEqual({ open: true, tab: "chats", pinned: true });
    localStorage.setItem(SIDEBAR_KEY, '{"open":"yes","tab":"nope"}');
    expect(readSidebar()).toEqual({ open: false, tab: "layers", pinned: false });
    localStorage.setItem(SIDEBAR_KEY, "{not json");
    expect(readSidebar().open).toBe(false);
  });
});
