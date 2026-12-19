import { createElement, type ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

export const button = (name: string | RegExp) => screen.getByRole("button", { name });
export const click = (name: string | RegExp) => fireEvent.click(button(name));
export const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
export const id = (n: number) => String(n).padStart(32, "0");
export function pendingResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}
export function setupUiHooks(onBefore?: () => void) {
  beforeEach(() => { vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1"); localStorage.clear(); sessionStorage.clear(); onBefore?.(); });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
}
export function mockClipboard(writeText = vi.fn(async (_v: string) => {})) {
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  return writeText;
}
export function renderWithQuery(ui: ReactElement, staleTime?: number) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, ...(staleTime === undefined ? {} : { staleTime }) } } });
  return render(createElement(QueryClientProvider, { client }, ui));
}
