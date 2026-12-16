/**
 * Audit wave 3 (agent-ui): Agent Connect keeps the shown-once token unless its own connection is revoked, and a slow
 * list poll still loads the list.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentConnections } from "@/agent-ui/AgentConnections";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const conn = (id: string) => ({ id, name: id, kind: "mcp", scope: { type: "canvas", canvasId: "cv" }, expires: Date.now() + 3600_000, lastSeen: null });

describe("the shown-once token (opus-agent-ui-top-r3-0)", () => {
  async function withToken(revoke: () => Response) {
    let list = [conn("older")];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ connections: list });
      const body = JSON.parse(String(init.body));
      if (body.action === "create") {
        list = [...list, conn("fresh")];
        return Response.json({ token: "tok-secret-value", connection: conn("fresh") });
      }
      return revoke();
    }));
    render(<AgentConnections initialCanvas="cv" />);
    const create = await screen.findByRole("button", { name: /Create connection/ });
    await waitFor(() => expect(create.hasAttribute("disabled")).toBe(false));
    fireEvent.click(create);
    await screen.findByLabelText("Connection token");
  }
  const tokenShown = () => screen.queryByLabelText("Connection token") !== null;

  it("stays after another connection is revoked", async () => {
    await withToken(() => Response.json({}));
    fireEvent.click(screen.getByRole("button", { name: "Revoke older" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm revoke" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Confirm revoke" })).toBeNull());
    expect(tokenShown()).toBe(true);
  });

  it("stays when a revoke fails", async () => {
    await withToken(() => Response.json({ error: "Revoke failed" }, { status: 500 }));
    fireEvent.click(screen.getByRole("button", { name: "Revoke older" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm revoke" }));
    await screen.findByText("Revoke failed");
    expect(tokenShown()).toBe(true);
  });

  it("stays when the selected kind is clicked again", async () => {
    await withToken(() => Response.json({}));
    fireEvent.click(screen.getByRole("button", { pressed: true }));
    expect(tokenShown()).toBe(true);
  });

  it("goes when its own connection is revoked", async () => {
    await withToken(() => Response.json({}));
    fireEvent.click(await screen.findByRole("button", { name: "Revoke fresh" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm revoke" }));
    await waitFor(() => expect(tokenShown()).toBe(false));
  });
});

describe("a slow list poll (astra-agent-ui-top-r1-0)", () => {
  it("loads the list when every answer takes longer than the 1.5 s poll", async () => {
    vi.useFakeTimers();
    const get = vi.fn(() => new Promise<Response>((done) => setTimeout(() => done(Response.json({ connections: [conn("slow")] })), 2000)));
    vi.stubGlobal("fetch", get);
    render(<AgentConnections initialCanvas="cv" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.getByRole("button", { name: /Create connection/ }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByText("slow")).toBeTruthy();
    // One list request at a time: 10 s of 2 s answers is at most 6 requests, not one every 1.5 s plus the first.
    expect(get.mock.calls.length).toBeLessThanOrEqual(6);
  });
});

describe("a hung list request (astra-agent-ui-top-r1-0, review r1)", () => {
  /** A GET that never answers until it is aborted, then the rest answer at once; counts list GETs open at the same time. */
  function stalledThenFine(opts: { getMs?: number } = {}) {
    let list = [conn("older")];
    let open = 0;
    let most = 0;
    let gets = 0;
    const fetch = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        list = [...list, conn("fresh")];
        return Promise.resolve(Response.json({ token: "tok-secret-value", connection: conn("fresh") }));
      }
      gets += 1;
      open += 1;
      most = Math.max(most, open);
      const first = gets === 1;
      return new Promise<Response>((done, fail) => {
        const end = () => { open -= 1; };
        init?.signal?.addEventListener("abort", () => { end(); fail(new DOMException("aborted", "AbortError")); });
        if (first) return;
        const snapshot = list;
        setTimeout(() => { end(); done(Response.json({ connections: snapshot })); }, opts.getMs ?? 0);
      });
    });
    vi.stubGlobal("fetch", fetch);
    return { most: () => most, gets: () => gets, open: () => open };
  }

  it("gives up on a stalled request and loads the list on a later poll", async () => {
    vi.useFakeTimers();
    const net = stalledThenFine();
    render(<AgentConnections initialCanvas="cv" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(screen.getByText("older")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Create connection/ }).hasAttribute("disabled")).toBe(false);
    expect(net.most()).toBe(1);
  });

  it("aborts the open request on unmount", async () => {
    vi.useFakeTimers();
    const net = stalledThenFine();
    const view = render(<AgentConnections initialCanvas="cv" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(net.open()).toBe(1);
    view.unmount();
    expect(net.open()).toBe(0);
  });

  it("reads the list again after a change without overlapping a poll", async () => {
    vi.useFakeTimers();
    const net = stalledThenFine({ getMs: 1000 });
    render(<AgentConnections initialCanvas="cv" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    const create = screen.getByRole("button", { name: /Create connection/ });
    expect(create.hasAttribute("disabled")).toBe(false);
    // Click while a poll is in flight: the fresh read waits for it instead of running beside it.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    fireEvent.click(create);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByLabelText("Connection token")).toBeTruthy();
    expect(screen.getByText("fresh")).toBeTruthy();
    expect(net.most()).toBe(1);
  });
});
