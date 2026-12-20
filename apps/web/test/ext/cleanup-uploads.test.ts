// @vitest-environment node
// Cleanup that cannot remove an upload must not replace the error being reported, nor skip the rest of the cleanup
// (the integrator follow-up from #11: deleteUploads throws on a stored row it cannot read).
import { describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ release: vi.fn(), deleteUploads: vi.fn(() => { throw new Error("unreadable stored row"); }) }));
vi.mock("@stash/data", async (orig) => ({
  ...(await orig<typeof import("@stash/data")>()),
  getStore: () => ({ getBoard: () => null, listItems: () => [] }),
  touchCredential: () => true,
  reserveCredentialBytes: () => true,
  releaseCredentialBytes: m.release,
  sniffUpload: () => ({ kind: "image", ext: "png", mime: "image/png" }),
  saveUpload: () => ({ path: "u/ab/cleanup.png" }),
  buildUserItem: () => { throw new Error("build failed"); },
  deleteUploads: m.deleteUploads,
}));
const { saveFromExtension } = await import("@/ext-server/saves");

describe("upload cleanup", () => {
  it("reports the original error and still releases the quota when the upload cannot be removed", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const meta = { kind: "image", pageUrl: "https://example.test/p", pageTitle: "P", method: "menu", clientSaveId: crypto.randomUUID(), extVersion: "1.0.0" } as const;
    expect(() => saveFromExtension("personal" as never, { id: "tok" } as never, meta, new Uint8Array([1, 2, 3]))).toThrow("build failed");
    expect(m.deleteUploads).toHaveBeenCalledWith(["u/ab/cleanup.png"], expect.anything());
    expect(m.release).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not remove uploads u/ab/cleanup.png"), expect.any(Error));
    warn.mockRestore();
  });

  it("reports the original error when giving back the quota fails as well (review of 6fa1183, W4)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    m.release.mockImplementationOnce(() => { throw new Error("quota release failed"); });
    const meta = { kind: "image", pageUrl: "https://example.test/p", pageTitle: "P", method: "menu", clientSaveId: crypto.randomUUID(), extVersion: "1.0.0" } as const;
    expect(() => saveFromExtension("personal" as never, { id: "tok" } as never, meta, new Uint8Array([1, 2, 3]))).toThrow("build failed");
    expect(warn.mock.calls.map(([text]) => String(text))).toEqual([
      expect.stringContaining("could not remove uploads u/ab/cleanup.png"), expect.stringContaining("could not give back the upload quota"),
    ]);
    warn.mockRestore();
  });
});
