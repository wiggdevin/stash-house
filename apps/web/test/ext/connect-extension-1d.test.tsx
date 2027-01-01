/** WARN 17 (design/1d): two paired browsers with the same name can be told apart; rows and buttons use the shared radii. */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectExtension } from "@/app/(library)/(browse)/connect-extension/ConnectExtension";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("each paired browser shows when it was paired, and Revoke names it by that time", async () => {
  const tok = (id: string, createdAt: string) => ({ id, name: "Stash House Saver", browser: "chrome", createdAt, lastUsedAt: null, expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(), revokedAt: null });
  vi.stubGlobal("fetch", async () => Response.json({ pending: [], tokens: [tok("cr_a", "2026-12-08T02:09:00Z"), tok("cr_b", "2026-12-08T02:11:00Z")] }));
  render(<ConnectExtension />);
  await waitFor(() => expect(screen.getAllByTestId("paired-browser")).toHaveLength(2));
  const rows = screen.getAllByTestId("paired-browser");
  const lines = rows.map((r) => r.textContent ?? "");
  expect(lines[0]).toContain(`Paired ${new Date("2026-12-08T02:09:00Z").toLocaleString()}`);
  expect(lines[0]).not.toBe(lines[1]);
  const revokes = screen.getAllByRole("button", { name: /^Revoke Stash House Saver, paired / });
  expect(new Set(revokes.map((b) => b.getAttribute("aria-label"))).size).toBe(2);
  for (const r of rows) expect(r.className).toContain("rounded-row");
  for (const b of revokes) expect(b.className).toContain("ui-control");
  expect(lines.join(" ")).not.toMatch(/cr_a|cr_b/);
});
