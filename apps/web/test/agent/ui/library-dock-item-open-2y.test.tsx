import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ItemAgentActions } from "@/agent-ui/ItemAgentActions";
import { LibraryAgentDock } from "@/agent-ui/LibraryAgentDock";
import { __resetAgentStores } from "@/agent-ui/store";
import { clearSelection } from "@/library/stores";
import { json, mockFetch } from "./helpers";

beforeEach(() => {
  __resetAgentStores();
  clearSelection();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const IMAGE = FIXTURES.image;
const pillHidden = () => !!screen.getByTestId("agent-pill").closest("[inert]");

function setup(withItem: boolean) {
  mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["item", IMAGE.id], IMAGE);
  return render(
    <QueryClientProvider client={client}>
      {withItem ? <ItemAgentActions item={IMAGE} /> : null}
      <LibraryAgentDock />
    </QueryClientProvider>,
  );
}

describe("library dock with an item open (review design/2y BLOCK 3)", () => {
  it("shows the rest capsule on the grid", () => {
    setup(false);
    expect(pillHidden()).toBe(false);
  });

  it("hides the rest capsule while the item view is open, and shows it again when it closes", () => {
    const view = setup(true);
    expect(pillHidden()).toBe(true);
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <LibraryAgentDock />
      </QueryClientProvider>,
    );
    expect(pillHidden()).toBe(false);
  });

  it("Ask in the item view still opens the dock over it", async () => {
    setup(true);
    act(() => fireEvent.click(screen.getByTestId("item-ask")));
    await screen.findByTestId("agent-dock");
    expect(pillHidden()).toBe(false);
  });
});
