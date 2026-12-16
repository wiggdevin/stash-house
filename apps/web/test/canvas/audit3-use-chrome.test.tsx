/**
 * Bug audit 2026-12-15, wave 3, neon-canvas-r1-6: the dock aside's inline visibility is set by DockShell's own state,
 * a React commit after the sheet attribute changed. useChrome must measure again when only that style changes.
 */
import { cleanup, render, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, it } from "vitest";
import { useChrome, type ChromeMeasure } from "@/canvas/useChrome";

afterEach(() => {
  cleanup();
  document.querySelectorAll("[data-agent-dock-root]").forEach((n) => n.remove());
});

const rect = (left: number, top: number, width: number, height: number) => () =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

it("measures the band again when the dock aside's visibility alone changes", async () => {
  const root = document.createElement("div");
  root.setAttribute("data-agent-dock-root", "");
  const aside = document.createElement("aside");
  aside.style.visibility = "hidden";
  const pill = document.createElement("div");
  pill.dataset.testid = "agent-pill";
  pill.getBoundingClientRect = rect(300, 700, 200, 40);
  aside.appendChild(pill);
  root.appendChild(aside);
  document.body.appendChild(root);

  let seen: ChromeMeasure | null = null;
  function Probe() {
    const ref = useRef<HTMLDivElement>(null);
    seen = useChrome(ref);
    return <div ref={(el) => { ref.current = el; if (el) el.getBoundingClientRect = rect(0, 0, 1000, 800); }} />;
  }
  render(<Probe />);
  // Let the first measure run: the hidden dock counts for nothing.
  await new Promise((r) => setTimeout(r, 60));
  expect(seen!.chrome).toBeNull();
  // DockShell's commit shows the dock: only the aside's style attribute changes.
  aside.style.visibility = "";
  await waitFor(() => expect(seen!.chrome).toEqual({ left: 300, right: 500, top: 700 }), { timeout: 500 });
});
