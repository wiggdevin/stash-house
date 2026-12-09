/**
 * S3b-1 site actions (brief decisions 11 and 13): "Build again" rebuilds the stored description, "Replace from canvas"
 * regenerates from frames and asks with the count of targeted changes (section rebuilds included), each confirmation
 * belongs to the action that opened it, and a needs_rebuild refusal is the named state with its one action.
 */
import type { SiteSpec, SiteState, SiteVersion } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { useSiteCommands } from "@/maker/site/controller";
import { SiteEditor } from "@/maker/site/SiteEditor";
import { __resetFrameStarts } from "@/maker/site/start";
import { siteKey } from "@/maker/site/useSite";
import { editsSinceBuild } from "@/maker/site/versions";

const MAKE = `m_${"c".repeat(32)}`;
const PAGE = { path: "index", title: "Home", file: "index.html" };
const SPEC: SiteSpec = { title: "Drop", lang: "en", mode: "static", palette: [], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<h1>Hi</h1>" }] }] } as SiteSpec;
const version = (rev: number, kind: SiteVersion["kind"], extra: Partial<SiteVersion> = {}): SiteVersion => ({
  rev,
  kind,
  createdAt: new Date(Date.now() - rev * 60_000).toISOString(),
  note: kind === "build" ? "Built 1 page" : "Edited 1 text",
  pages: [PAGE],
  bytes: 1000,
  fromRev: null,
  warnings: [],
  source: kind === "build" ? "canvas" : null,
  ...extra,
});
const state = (rev: number, versions: SiteVersion[]): SiteState => ({ makeId: MAKE, title: "Drop", canvasId: "c1", frameId: "f1", rev, pages: [PAGE], versions, spec: SPEC, lastExport: null });
/** Built from frames, then a text edit and a section rebuild, both written by the spec-first engine. */
const SYNCED = state(3, [version(3, "section", { specSync: true }), version(2, "edit", { specSync: true }), version(1, "build", { specSync: true })]);

type Call = { url: string; method: string; body: unknown };
function mockFetch(handler: (c: Call) => { status?: number; body: unknown; text?: string }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = { url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(call);
      const r = handler(call);
      return new Response(r.text ?? JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": r.text ? "text/html" : "application/json" } });
    }),
  );
  return calls;
}
const posts = (calls: Call[], suffix: string) => calls.filter((c) => c.method === "POST" && c.url.endsWith(suffix));
const built = (rev: number) => ({ body: { state: state(rev, [version(rev, "build", { specSync: true }), ...SYNCED.versions]), version: version(rev, "build", { specSync: true }) } });
function setup(seed: SiteState) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
  qc.setQueryData(siteKey(seed.makeId), seed);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  return { qc, wrapper };
}

afterEach(() => {
  cleanup();
  __resetAgentStores();
  __resetFrameStarts();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("S3b-1 decision 13: Build again and Replace from canvas", () => {
  it("editsSinceBuild counts section rebuilds as well as text edits", () => {
    expect(editsSinceBuild(SYNCED)).toBe(2);
  });

  it("Build again on a specSync version rebuilds the stored description at once: no question, edits are in it", async () => {
    const calls = mockFetch((c) => (c.method === "POST" ? built(4) : { body: SYNCED }));
    const { wrapper } = setup(SYNCED);
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    await act(async () => void (await bar.result.current.press(3)));
    expect(posts(calls, "/site/build").map((c) => c.body)).toEqual([{ source: "spec", spec: SPEC, expectRev: 3 }]);
  });

  it("Build again on a version without specSync still asks, because its stored description lacks the hand edits", async () => {
    const legacy = state(2, [version(2, "edit"), version(1, "build")]);
    const calls = mockFetch(() => ({ body: legacy }));
    const { wrapper } = setup(legacy);
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    let out: unknown;
    await act(async () => void (out = await bar.result.current.press(2)));
    expect(out).toBe("confirm");
    expect(bar.result.current).toMatchObject({ confirm: 1, confirmFor: "again" });
    expect(posts(calls, "/site/build")).toHaveLength(0);
  });

  it("Replace from canvas asks with the count (a section rebuild counted), then builds from frames on the yes", async () => {
    vi.useFakeTimers();
    const calls = mockFetch((c) => (c.method === "POST" ? built(4) : { body: SYNCED }));
    const { wrapper } = setup(SYNCED);
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    let out: unknown;
    await act(async () => void (out = await bar.result.current.press(3, undefined, "replace")));
    expect(out).toBe("confirm");
    expect(bar.result.current).toMatchObject({ confirm: 2, confirmFor: "replace" });
    act(() => vi.advanceTimersByTime(500));
    await act(async () => void (await bar.result.current.press(3, undefined, "replace")));
    expect(posts(calls, "/site/build").map((c) => c.body)).toEqual([{ source: "canvas", expectRev: 3 }]);
  });

  it("a Build again press while Replace from canvas is asking never replaces from canvas", async () => {
    vi.useFakeTimers();
    const calls = mockFetch((c) => (c.method === "POST" ? built(4) : { body: SYNCED }));
    const { wrapper } = setup(SYNCED);
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    await act(async () => void (await bar.result.current.press(3, undefined, "replace")));
    act(() => vi.advanceTimersByTime(500));
    await act(async () => void (await bar.result.current.press(3)));
    const sent = posts(calls, "/site/build").map((c) => c.body as { source: string });
    expect(sent.map((b) => b.source)).toEqual(["spec"]);
    expect(bar.result.current.confirmFor).toBeNull();
  });
});

describe("S3b-1 decision 11: the named state", () => {
  it("a 409 needs_rebuild is the named state, not a refresh; its one action rebuilds the stored description", async () => {
    const calls = mockFetch((c) =>
      c.url.endsWith("/site/edit")
        ? { status: 409, body: { error: "This version cannot be edited in place: …", code: "needs_rebuild", state: "This version cannot be edited in place", action: "Rebuild from the stored description" } }
        : c.method === "POST"
          ? built(4)
          : c.url.endsWith(".html")
            ? { body: null, text: "<h1 data-stash-id=\"s1\">Hi</h1>" }
            : { body: SYNCED },
    );
    const { wrapper } = setup(SYNCED);
    const bar = renderHook(() => useSiteCommands(MAKE), { wrapper });
    await act(async () => void (await bar.result.current.run({ kind: "edit", edits: [{ op: "text", page: "index", stashId: "s1", text: "x" }] })));
    expect(bar.result.current.needsRebuild).toBe(true);
    const gets = calls.filter((c) => c.method === "GET" && c.url.endsWith("/site")).length;
    // The editor shows the named state with exactly one action (jsdom stubs as in editor.test.tsx).
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    render(<SiteEditor makeId={MAKE} variant="panel" />, { wrapper });
    const box = await screen.findByTestId("site-needs-rebuild");
    expect(box.textContent).toContain("This version cannot be edited in place");
    expect(box.querySelectorAll("button[data-testid='site-needs-rebuild-action']")).toHaveLength(1);
    expect(screen.getByTestId("site-needs-rebuild-action").textContent).toBe("Rebuild from the stored description");
    expect(gets).toBe(0); // no conflict refresh ran for the refusal
    fireEvent.click(screen.getByTestId("site-needs-rebuild-action"));
    await waitFor(() => expect(posts(calls, "/site/build").map((c) => c.body)).toEqual([{ source: "spec", spec: SPEC, expectRev: 3 }]));
    await waitFor(() => expect(screen.queryByTestId("site-needs-rebuild")).toBeNull());
  });
});

describe("fix-R1: a count the listed rows cannot finish is unknown and asks", () => {
  /** What the client lists of the fix-B5 history (r1 build, r2 edit, r3..r200 builds, r201 and r202 restores of r2): the newest 200 rows, r3..r202. */
  const listed = state(
    202,
    Array.from({ length: 200 }, (_, k) => 202 - k).map((rev) => (rev > 200 ? version(rev, "restore", { fromRev: 2, specSync: true }) : version(rev, "build", { specSync: true }))),
  );

  it("Replace from canvas asks without a number and builds nothing", async () => {
    expect(editsSinceBuild(listed)).toBeNull();
    const calls = mockFetch(() => ({ body: listed }));
    const { wrapper } = setup(listed);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    render(<SiteEditor makeId={MAKE} variant="panel" />, { wrapper });
    fireEvent.click(await screen.findByTestId("site-replace"));
    await waitFor(() => expect(screen.getByTestId("site-replace").textContent).toBe("Replace the edits?"));
    expect(posts(calls, "/site/build")).toHaveLength(0);
  });
});
