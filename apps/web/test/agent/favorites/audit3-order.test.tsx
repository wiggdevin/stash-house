/**
 * Audit wave 3 (astra-web-small-r1-1): rapid star toggles reach the server in click order, so a double click ends
 * where the screen says, even when the first write is slow.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FavoriteButton } from "@/favorites/FavoriteButton";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("sends the second toggle only after the first has settled, and ends unstarred", async () => {
  let on = false;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const writes: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "GET") return Response.json({ itemIds: on ? ["u_1"] : [] });
    writes.push(method);
    if (method === "PUT") await gate; // the first write is slow
    on = method === "PUT"; // the server applies each write as it arrives
    return Response.json({ itemId: "u_1", favorite: on });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><FavoriteButton itemId="u_1" /></QueryClientProvider>);
  const btn = screen.getByTestId("favorite-u_1");
  await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
  fireEvent.click(btn);
  await waitFor(() => expect(btn.getAttribute("aria-pressed")).toBe("true"));
  fireEvent.click(btn);
  await waitFor(() => expect(btn.getAttribute("aria-pressed")).toBe("false"));
  await new Promise((r) => setTimeout(r, 20));
  expect(writes).toEqual(["PUT"]); // the DELETE waits for the PUT
  await act(async () => release());
  await waitFor(() => expect(writes).toEqual(["PUT", "DELETE"]));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(on).toBe(false);
  expect(btn.getAttribute("aria-pressed")).toBe("false");
});
