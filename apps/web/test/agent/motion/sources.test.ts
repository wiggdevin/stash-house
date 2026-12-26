// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildUserItem, getStore, saveUpload, uploadExists } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import { CreateItemInputSchema } from "@stash/schema";
import { createMotionProject, type MotionCreateEvent } from "@/agent-server/motion/create";
import { videoFromItem, videoFromLink } from "@/agent-server/motion/sources";
import { OWNER_UI_SLOT } from "@/app/api/uploads/from-url/handler";
import { POST as create } from "@/app/api/motion/projects/route";
import { DELETE as dropLook, POST as sendLook } from "@/app/api/motion/projects/[id]/looks/route";
import { isBlockedAddress, takeFetchSlot, type FetchDeps } from "@/assistant-server/fetch-image";
import { httpServer, listen } from "../../assistant/fixtures";
import { BASE, post } from "../server/helpers";
import { motion, project, removeTemps, run, scope, send, temp, tempStores } from "./kit";

tempStores("motion-sources");
/** A library with one video, read only as the real one is. */
const FILED = "clip-in-library";
let library = "";
beforeAll(() => {
  library = mkdtempSync(join(tmpdir(), "stash-motion-lib-")); writeFileSync(join(library, "library.json"), JSON.stringify({
    version: 1, generated: "2026-01-01T00:00:00.000Z", boards: [],
    items: [{ id: FILED, source: "test", boards: [], title: "Filed slide", tags: [], kind: "video", file: "clip.mp4", remote: null, poster: null, width: 320, height: 180, sourceUrl: "" }],
  }));
});
beforeEach(() => { vi.stubEnv("STASH_DATA_HOME", library); }); afterEach(() => { removeTemps(); vi.unstubAllEnvs(); }); afterAll(() => rmSync(library, { recursive: true, force: true }));
const quit = () => new AbortController().signal, none = () => {};
const png = (colour = "#3355ff", side = 40) => sharp({ create: { width: side, height: side, channels: 3, background: colour } }).png().toBuffer();
/** A block that slides, so that there is motion to measure. */
function slide(): Buffer {
  const f = join(temp(), "v.mp4");
  execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x202020:s=320x180:r=25:d=2", "-f", "lavfi", "-i", "color=c=0xe0e0e0:s=60x40:r=25:d=2", "-filter_complex", "[0][1]overlay=x='40+160*min(1,max(0,(t-0.5)/0.8))':y=70:shortest=1", "-pix_fmt", "yuv420p", f]);
  return readFileSync(f);
}
/** A video of the person's own, as an item of the library. */
function videoItem(bytes: Uint8Array): string {
  const store = getStore(scope()), path = saveUpload(bytes, store).path;
  return store.putItem(buildUserItem(CreateItemInputSchema.parse({ kind: "video", title: "Card slide", payload: { media: { root: "store", path } } }))).id;
}
async function start(parts: Record<string, string | Blob | Blob[]>) {
  const form = new FormData();
  for (const [name, value] of Object.entries(parts)) for (const one of [value].flat()) if (typeof one === "string") form.append(name, one); else form.append(name, one, "look.png");
  const res = await create(new Request(`${BASE}/api/motion/projects`, { method: "POST", body: form }));
  return { status: res.status, lines: (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as MotionCreateEvent & { error?: string; code?: string }) };
}

describe.skipIf(!resolveFfmpeg())("a project from an item", () => {
  it("takes a copy of the item's video and the pictures for the look", async () => {
    const id = videoItem(slide()), { status, lines } = await start({ item: id, request: "", look: [new Blob([new Uint8Array(await png())])] }), end = lines.at(-1)!;
    if (end.type !== "project") throw new Error(JSON.stringify(end));
    expect([status, lines[0]]).toEqual([200, { type: "progress", phase: "fetch", ratio: null, waiting: false }]);
    expect(end.project).toMatchObject({ title: "Card slide", looks: [{ name: "look.png", url: expect.stringMatching(/^\/media\/store\/uploads\/u_/) }] });
    const store = getStore(scope()), item = store.getItem(id)!; if (item.kind !== "video") throw new Error(item.kind);
    expect(item.payload.media).not.toMatchObject({ path: motion().project(end.project.id)!.source.file });
  }, 60_000);
  it("reads a video of the library, and says so when its file is gone", async () => {
    const bytes = slide(), file = join(library, "clip.mp4"); writeFileSync(file, bytes);
    const got = await videoFromItem(scope(), FILED, quit(), none);
    expect([got.name, Buffer.from(got.bytes).equals(bytes)]).toEqual(["Filed slide", true]);
    rmSync(file);
    await expect(videoFromItem(scope(), FILED, quit(), none)).rejects.toMatchObject({ code: "missing", message: "The video file of this item was not found." });
  });
});

describe("what is not a video to use", () => {
  it("says so for an item that is something else, or is not there", async () => {
    const store = getStore(scope()), path = saveUpload(await png(), store).path;
    const image = store.putItem(buildUserItem(CreateItemInputSchema.parse({ kind: "image", title: "Still", payload: { media: { root: "store", path } } }))).id;
    await expect(videoFromItem(scope(), image, quit(), none)).rejects.toMatchObject({ code: "not_video", message: "This item has no video. Choose another one." });
    await expect(videoFromItem(scope(), "nothing-here", quit(), none)).rejects.toMatchObject({ code: "missing" });
    expect((await start({ item: image, request: "" })).lines.at(-1)).toMatchObject({ type: "error", code: "not_video" });
    expect(motion().projects()).toEqual([]);
  });
  it("wants exactly one video, and pictures that can be read", async () => {
    const picture = new Blob([new Uint8Array(await png())]), junk = new Blob(["not a picture"]), cut = new Blob([new Uint8Array((await png()).subarray(0, 60))]);
    const bad: Record<string, string | Blob | Blob[]>[] = [{ request: "" }, { item: "a", url: "b" }, { file: "text" }, { item: "a", look: Array<Blob>(5).fill(picture) }, { item: "a", look: junk }, { item: "a", look: cut }];
    expect(await Promise.all(bad.map(async (p) => (await start(p)).status))).toEqual([400, 400, 400, 400, 415, 415]);
  });
});

describe("a link", () => {
  let server: http.Server, port = 0;
  beforeAll(async () => {
    server = httpServer((req, res) => { const [status, type] = req.url === "/clip.mp4" ? [200, "video/mp4"] : req.url === "/page" ? [200, "text/html"] : [Number(req.url!.slice(1)), "text/plain"]; res.writeHead(status, { "content-type": type }).end("bytes"); });
    port = await listen(server);
  });
  afterAll(() => { server.closeAllConnections(); server.close(); });
  const deps = (): FetchDeps => ({ resolve: async () => [{ address: "::1", family: 6 }], isBlocked: (ip) => ip !== "::1" && isBlockedAddress(ip), connectPort: () => port });
  const link = (path: string) => videoFromLink(`http://img.test${path}`, quit(), none, deps());

  it("says plainly when it needs a sign-in, opens a page or gives nothing", async () => {
    vi.stubEnv("STASH_ASSISTANT_SAVE_URL", "1");
    expect(await link("/clip.mp4")).toMatchObject({ name: "clip.mp4" });
    await expect(link("/403")).rejects.toMatchObject({ code: "sign_in", message: "This link needs a sign-in, or its site does not let other programs open it. Download the video, then add the file." });
    await expect(link("/page")).rejects.toMatchObject({ code: "not_video", message: "This link opens a web page, not a video file. Download the video, then add the file." });
    await expect(link("/404")).rejects.toMatchObject({ code: "link", message: "This link could not be fetched: the server answered 404, not 200." });
    await expect(videoFromLink("http://127.0.0.1/clip.mp4", quit(), none)).rejects.toMatchObject({ code: "link", message: expect.stringContaining("not public") });
  });
  it("shares the switch and the places of the other fetches by address", async () => {
    vi.stubEnv("STASH_ASSISTANT_SAVE_URL", "");
    await expect(link("/clip.mp4")).rejects.toMatchObject({ code: "links_off" });
    vi.stubEnv("STASH_ASSISTANT_SAVE_URL", "1");
    const held = [takeFetchSlot(OWNER_UI_SLOT)!, takeFetchSlot(OWNER_UI_SLOT)!];
    try { await expect(link("/clip.mp4")).rejects.toMatchObject({ code: "busy" }); } finally { held.forEach((give) => give()); }
  });
});

describe("pictures for the look", () => {
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const add = async (id: string, bytes: Uint8Array) => { const form = new FormData(); form.set("file", new Blob([new Uint8Array(bytes)]), "Mood.png"); return sendLook(new Request(`${BASE}/api/motion/projects/${id}/looks`, { method: "POST", body: form }), ctx(id)); };
  const drop = (id: string, look: string) => { const { headers } = post("/", {}); return dropLook(new Request(`${BASE}/api/motion/projects/${id}/looks`, { method: "DELETE", headers, body: JSON.stringify({ look }) }), ctx(id)); };

  it("can be added and taken away, four at most", async () => {
    const p = project();
    for (let i = 0; i < 4; i++) expect((await add(p.id, await png())).status).toBe(201);
    expect((await add(p.id, await png())).status).toBe(422);
    expect((await add(p.id, Buffer.from("no picture"))).status).toBe(415);
    const [first] = motion().looks(p.id), res = await drop(p.id, first!.id);
    expect([res.status, ((await res.json()) as { looks: unknown[] }).looks.length, uploadExists(first!.file, getStore(scope()))]).toEqual([200, 3, false]);
    expect((await drop(p.id, first!.id)).status).toBe(404);
  });
  it("reach the maker with its first page as pictures no larger than it can use, and never the auditor", async () => {
    const p = project(); await add(p.id, await png("#ff0000", 3000));
    const r = run(p.id), one = await send(r, "motion_get_brief", { page: 1 }), two = await send(r, "motion_get_brief", { page: 2 });
    expect([one.images?.length, two.images?.length ?? 0]).toEqual([1, 0]);
    expect(one.text).toMatch(/look from them and the motion from the video/); expect(two.text).not.toMatch(/motion from the video\. They/);
    expect(await sharp(Buffer.from(one.images![0]!.data, "base64")).metadata()).toMatchObject({ format: "jpeg", width: 1536 });
  });
});
