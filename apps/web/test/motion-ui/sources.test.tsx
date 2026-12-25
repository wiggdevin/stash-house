import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/library/api-client";
import { MotionHome } from "@/motion-ui/MotionHome";
import { MotionStudio } from "@/motion-ui/MotionStudio";
import { renderUI } from "../ui/render";
import { memoryClient } from "./memory";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const make = () => screen.getByRole("button", { name: "Make component" }) as HTMLButtonElement;
const picture = (name: string) => new File(["x"], name, { type: "image/png" });
const media = { root: "store" as const, path: "uploads/u_1.mp4" };
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  URL.createObjectURL = () => "blob:local"; URL.revokeObjectURL = () => {};
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); push.mockClear(); });

it("starts from a video of the library", async () => {
  const items = vi.spyOn(api, "items").mockResolvedValue({ items: [{ id: "v1", title: "Card slide", playable: media, cover: null }, { id: "v2", title: "No file", playable: null, cover: null }], pageInfo: { nextCursor: null } } as never);
  const client = memoryClient(), create = vi.spyOn(client, "create");
  renderUI(<MotionHome client={client} />);
  expect(make().disabled).toBe(true);
  click("From your library");
  const dialog = screen.getByRole("dialog", { name: "Choose a video" });
  fireEvent.click(await within(dialog).findByRole("button", { name: /Card slide/ }));
  expect(items.mock.calls[0]?.[0]).toMatchObject({ kinds: "video,motion" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("No file")).toBeNull();
  expect(screen.getByLabelText("First frame").getAttribute("src")).toBe("/media/store/uploads/u_1.mp4");
  fireEvent.click(make());
  await waitFor(() => expect(push).toHaveBeenCalled());
  expect(create.mock.calls[0]?.[0]).toEqual({ source: { item: "v1" }, request: "", looks: [] });
});

it("opens with the item it was sent, and says so when that is no video", async () => {
  const item = vi.spyOn(api, "item").mockResolvedValueOnce({ id: "v1", kind: "video", title: "Card slide", payload: { media } } as never);
  const home = renderUI(<MotionHome client={memoryClient()} item="v1" />);
  await screen.findByText("Card slide");
  expect(make().disabled).toBe(false);
  home.unmount();
  item.mockResolvedValueOnce({ id: "i1", kind: "image", title: "Still", payload: { media } } as never);
  renderUI(<MotionHome client={memoryClient()} item="i1" />);
  expect((await screen.findByRole("alert")).textContent).toBe("This item has no video. Choose another one.");
});

it("sends a link with the pictures for the look, and offers no link where they are off", async () => {
  const client = memoryClient(), create = vi.spyOn(client, "create");
  const home = renderUI(<MotionHome client={client} />);
  fireEvent.change(screen.getByLabelText("Or a link to a video file"), { target: { value: " https://example.test/a.mp4 " } });
  fireEvent.change(screen.getByLabelText("Pictures for the look"), { target: { files: ["a", "b", "c", "d", "e"].map(picture) } });
  expect(screen.getByRole("alert").textContent).toMatch(/at most 4/);
  click("Remove a");
  click("Retry");
  await waitFor(() => expect(create).toHaveBeenCalled());
  expect(create.mock.calls[0]?.[0]).toMatchObject({ source: { url: "https://example.test/a.mp4" }, looks: [{ name: "b" }, { name: "c" }, { name: "d" }] });
  home.unmount();
  renderUI(<MotionHome client={memoryClient()} links={false} />);
  expect(screen.queryByLabelText("Or a link to a video file")).toBeNull();
});

it("changes the pictures of a project in the studio", async () => {
  const client = memoryClient();
  const { id } = await client.create({ source: { item: "v1" }, request: "" , looks: [picture("Mood")] }, () => {}, new AbortController().signal);
  await client.run(id, { fixRounds: 1, lineup: [{ model: "claude", role: "maker" }], instruction: "", baseRevision: 0, selection: null }, () => {}, new AbortController().signal);
  renderUI(<MotionStudio id={id} client={client} />);
  await screen.findByRole("button", { name: /^V1 ·/ });
  click("Pictures for the look");
  expect(screen.getByAltText("Mood")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Pictures for the look", { selector: "input" }), { target: { files: [picture("Second")] } });
  await screen.findByAltText("Second");
  click("Remove Mood");
  await waitFor(() => expect(screen.queryByAltText("Mood")).toBeNull());
  expect((await client.open(id)).looks.map(l => l.name)).toEqual(["Second"]);
});
