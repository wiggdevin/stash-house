/**
 * Audit 2026-12-15 (wave 3) on /new and /connect-extension: the newest media pick wins over a slow earlier read; a
 * screenshot or video picked after a fetch by address drops the fetched source address; the Saver page survives a
 * JSON error answer and clears its error once polling recovers.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KindForm } from "@/app/(library)/(browse)/new/_components/kind-forms";
import { emptyDraft, type Draft, type LocalMedia } from "@/app/(library)/(browse)/new/_lib/draft";
import { ConnectExtension } from "@/app/connect-extension/ConnectExtension";

const router = vi.hoisted(() => ({ replace: () => undefined, push: () => undefined, refresh: () => undefined }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const read = vi.hoisted(() => ({ fn: null as null | ((f: File) => Promise<unknown>) }));
vi.mock("@/app/(library)/(browse)/new/_lib/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/app/(library)/(browse)/new/_lib/client")>();
  return { ...real, readLocalMedia: (f: File) => (read.fn ? read.fn(f) : real.readLocalMedia(f)) };
});

beforeEach(() => {
  read.fn = null;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const media = (name: string, kind: "image" | "video"): LocalMedia => ({
  file: new File([new Uint8Array([1])], name, { type: kind === "video" ? "video/mp4" : "image/png" }),
  previewUrl: `blob:test/${name}`,
  kind,
  width: 640,
  height: 360,
  durationS: kind === "video" ? 2 : null,
  poster: kind === "video" ? { file: new File([new Uint8Array([1])], "p.jpg"), previewUrl: `blob:test/p-${name}` } : null,
});

function harness(kind: "video" | "site-template" | "image", initial: Draft = emptyDraft()) {
  const ref: { last: Draft } = { last: initial };
  function Harness() {
    const [draft, setDraft] = useState<Draft>(initial);
    ref.last = draft;
    return <KindForm kind={kind} draft={draft} set={setDraft} saveByAddress={false} />;
  }
  render(<Harness />);
  return ref;
}

describe("MediaPicker: the newest pick wins", () => {
  it("a slow read of an earlier video does not replace a later pick", async () => {
    const pending = new Map<string, (m: LocalMedia) => void>();
    read.fn = (f) => new Promise<LocalMedia>((r) => pending.set(f.name, r));
    const ref = harness("video");
    const input = () => screen.getByTestId("new-media-file");
    await act(async () => {
      fireEvent.change(input(), { target: { files: [new File([new Uint8Array([1])], "a.mp4", { type: "video/mp4" })] } });
    });
    await act(async () => {
      fireEvent.change(input(), { target: { files: [new File([new Uint8Array([1])], "b.mp4", { type: "video/mp4" })] } });
    });
    await act(async () => pending.get("b.mp4")!(media("b.mp4", "video")));
    await waitFor(() => expect(ref.last.media?.file.name).toBe("b.mp4"));
    await act(async () => pending.get("a.mp4")!(media("a.mp4", "video")));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(ref.last.media?.file.name).toBe("b.mp4");
  });
});

describe("MediaPicker: a read from a picker that is gone is dropped", () => {
  it("a slow video read does not land after the kind switches to Site and a screenshot is picked", async () => {
    const pending = new Map<string, (m: LocalMedia) => void>();
    read.fn = (f) => new Promise<LocalMedia>((r) => pending.set(f.name, r));
    const ref: { last: Draft } = { last: emptyDraft() };
    function Switcher() {
      const [kind, setKind] = useState<"video" | "site-template">("video");
      const [draft, setDraft] = useState<Draft>(emptyDraft());
      ref.last = draft;
      return (
        <>
          <button type="button" onClick={() => setKind("site-template")}>to site</button>
          <KindForm kind={kind} draft={draft} set={setDraft} saveByAddress={false} />
        </>
      );
    }
    render(<Switcher />);
    await act(async () => {
      fireEvent.change(screen.getByTestId("new-media-file"), { target: { files: [new File([new Uint8Array([1])], "a.mp4", { type: "video/mp4" })] } });
    });
    fireEvent.click(screen.getByRole("button", { name: "to site" }));
    await act(async () => {
      fireEvent.change(screen.getByTestId("new-site-shot"), { target: { files: [new File([new Uint8Array([1])], "b.png", { type: "image/png" })] } });
    });
    await act(async () => pending.get("b.png")!(media("b.png", "image")));
    await waitFor(() => expect(ref.last.media?.file.name).toBe("b.png"));
    await act(async () => pending.get("a.mp4")!(media("a.mp4", "video")));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(ref.last.media?.file.name).toBe("b.png");
  });
});

describe("a fetched source address does not follow a different picture", () => {
  const fetched = (): Draft => ({
    ...emptyDraft(),
    media: media("fetched.png", "image"),
    sourceUrl: "https://a.example/fetched.png",
    fetchedSourceUrl: "https://a.example/fetched.png",
  });

  it("a screenshot picked on the Site form clears the address the fetch filled in", async () => {
    read.fn = async () => media("local.png", "image");
    const ref = harness("site-template", fetched());
    await act(async () => {
      fireEvent.change(screen.getByTestId("new-site-shot"), { target: { files: [new File([new Uint8Array([1])], "local.png", { type: "image/png" })] } });
    });
    await waitFor(() => expect(ref.last.media?.file.name).toBe("local.png"));
    expect(ref.last.sourceUrl).toBe("");
    expect(ref.last.fetchedSourceUrl).toBeNull();
  });

  it("removing the screenshot also clears it, but an address the person edited stays", async () => {
    const ref = harness("site-template", { ...fetched(), sourceUrl: "https://a.example/edited" });
    fireEvent.click(screen.getByRole("button", { name: "Remove Choose a screenshot" }));
    expect(ref.last.media).toBeNull();
    expect(ref.last.sourceUrl).toBe("https://a.example/edited");
    expect(ref.last.fetchedSourceUrl).toBeNull();
  });

  it("a video picked on the Video form clears it too", async () => {
    read.fn = async () => media("clip.mp4", "video");
    const ref = harness("video", fetched());
    await act(async () => {
      fireEvent.change(screen.getByTestId("new-media-file"), { target: { files: [new File([new Uint8Array([1])], "clip.mp4", { type: "video/mp4" })] } });
    });
    await waitFor(() => expect(ref.last.media?.file.name).toBe("clip.mp4"));
    expect(ref.last.sourceUrl).toBe("");
    expect(ref.last.fetchedSourceUrl).toBeNull();
  });
});

describe("ConnectExtension polling", () => {
  it("a JSON error answer shows the error instead of crashing the page", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "internal error" }, { status: 500 }));
    render(<ConnectExtension />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Extension connections are not available."));
    expect(screen.getByText("Waiting for approval")).toBeTruthy();
  });

  it("the error clears when a later poll succeeds", async () => {
    let fail = true;
    vi.stubGlobal("fetch", async () => (fail ? new Response("Bad gateway", { status: 502 }) : Response.json({ pending: [], tokens: [] })));
    render(<ConnectExtension />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    fail = false;
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull(), { timeout: 4000 });
  });
});

describe("ConnectExtension action errors", () => {
  it("an Approve failure stays on screen after the poll that follows it", async () => {
    const pending = [{ pairId: "p1", userCode: "ABCD-EFGH", clientName: "Saver", browser: "chrome", expiresAt: "2027-01-01T00:00:00Z" }];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) =>
      init?.method === "POST" ? Response.json({ error: "That code expired." }, { status: 409 }) : Response.json({ pending, tokens: [] }));
    render(<ConnectExtension />);
    await waitFor(() => expect(screen.getByTestId("pair-request")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("That code expired."));
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(screen.getByRole("alert").textContent).toBe("That code expired.");
  });
});
