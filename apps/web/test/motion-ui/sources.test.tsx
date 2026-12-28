import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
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

it("plays the videos on screen in the picker, and none off screen or with reduced motion", async () => {
  const seen = new Map<Element, (on: boolean) => void>();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private report: (entries: { isIntersecting: boolean }[]) => void) {}
    private watched: Element[] = [];
    observe(el: Element) { this.watched.push(el); seen.set(el, on => this.report([{ isIntersecting: on }])); }
    disconnect() { for (const el of this.watched) seen.delete(el); }
  });
  const motion = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => motion);
  const reduce = (on: boolean) => act(() => { motion.matches = on; motion.dispatchEvent(new Event("change")); });
  const cover = { media: { root: "store", path: "uploads/u_1.jpg" }, width: 800, height: 600 };
  vi.spyOn(api, "items").mockResolvedValue({ items: [{ id: "v1", title: "Card slide", playable: media, cover }, { id: "v2", title: "No cover", playable: { root: "store", path: "uploads/u_2.mp4" }, cover: null }], pageInfo: { nextCursor: null } } as never);
  const home = renderUI(<MotionHome client={memoryClient()} />);
  click("From your library");
  await screen.findByRole("button", { name: "Card slide" });
  const playing = () => (screen.queryAllByTestId("card-player") as HTMLVideoElement[]).map(p => p.getAttribute("src"));
  // The tiles are in the page a moment before their effects run and watch them.
  await waitFor(() => expect(seen.size).toBe(2));
  expect(playing()).toEqual([]);
  act(() => { for (const report of seen.values()) report(true); });
  expect(playing()).toEqual(["/media/store/uploads/u_1.mp4", "/media/store/uploads/u_2.mp4"]);
  expect((screen.getAllByTestId("card-player") as HTMLVideoElement[]).every(p => p.autoplay && p.loop && p.muted)).toBe(true);
  act(() => [...seen.values()][0]!(false));
  expect(playing()).toEqual(["/media/store/uploads/u_2.mp4"]);
  reduce(true);
  expect(playing()).toEqual([]);
  reduce(false);
  expect(playing()).toEqual(["/media/store/uploads/u_2.mp4"]);
  home.unmount();
  expect(seen.size).toBe(0);
});

it("shows only covers in the picker when the browser cannot tell what is on screen", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("IntersectionObserver", undefined);
  vi.spyOn(api, "items").mockResolvedValue({ items: [{ id: "v1", title: "Card slide", playable: media, cover: null }], pageInfo: { nextCursor: null } } as never);
  renderUI(<MotionHome client={memoryClient()} />);
  click("From your library");
  await screen.findByRole("button", { name: "Card slide" });
  expect(screen.queryByTestId("card-player")).toBeNull();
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
  fireEvent.change(screen.getByLabelText("Pictures for the look"), { target: { files: ["a", "b", "c", "d", "e.png"].map(picture) } });
  expect(screen.getByRole("alert").textContent).toMatch(/Skipped e\.png.*at most 4/);
  click("Remove a");
  fireEvent.click(make());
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

it("retries the failed page, skips false empty states and drops an old search cursor", async () => {
  const items = vi.spyOn(api, "items")
    .mockResolvedValueOnce({ items: [], pageInfo: { nextCursor: "more" } } as never)
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce({ items: [{ id: "v1", title: "Next video", playable: media, cover: null }], pageInfo: { nextCursor: "old" } } as never)
    .mockResolvedValueOnce({ items: [], pageInfo: { nextCursor: null } } as never);
  renderUI(<MotionHome client={memoryClient()} />);
  click("From your library");
  fireEvent.click(await screen.findByText("Show more"));
  expect(screen.queryByText("No videos found.")).toBeNull();
  await screen.findByText(/Offline/);
  click("Show more");
  await screen.findByText("Next video");
  expect(items.mock.calls[2]?.[1]).toBe("more");
  fireEvent.change(screen.getByLabelText("Search your videos"), { target: { value: "none" } });
  expect(screen.queryByText("Show more")).toBeNull();
  await screen.findByText("No videos found.");
  expect(items.mock.calls[3]?.[1]).toBeNull();
});

it("keeps a newer video choice when the initial item arrives and blocks unavailable makers", async () => {
  let release!: () => void;
  vi.spyOn(api, "item").mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return { id: "old", title: "Older", kind: "video", payload: { media } } as never;
  });
  const client = memoryClient();
  client.models = async () => [];
  renderUI(<MotionHome client={client} item="old" />);
  fireEvent.change(screen.getByLabelText("Reference video"), { target: { files: [new File([], "New.mp4", { type: "video/mp4" })] } });
  await act(async () => release());
  expect(screen.getByText("New.mp4")).toBeTruthy();
  expect(screen.getByText(/No maker is available/)).toBeTruthy();
  expect(make().disabled).toBe(true);
});
