// @vitest-environment node
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { editProject, readVersion } from "@/agent-server/motion/projects";
import { deleteUploads, getStore, MotionStore, saveUpload, buildUserItem } from "@stash/data";
import { MOTION_CALL_MAX_BYTES, UPLOAD_MAX_BYTES, type MotionStudioEdit, type MotionStudioSpec } from "@stash/schema";
import { EXPORT_LIMITS, exportProject } from "@/agent-server/motion/exports";
import { GET as listRoute } from "@/app/api/motion/projects/route";
import { GET as openRoute } from "@/app/api/motion/projects/[id]/route";
import { POST as editRoute } from "@/app/api/motion/projects/[id]/edit/route";
import { POST as mediaRoute } from "@/app/api/motion/projects/[id]/media/route";
import { POST as restoreRoute } from "@/app/api/motion/projects/[id]/restore/route";
import { POST as undoRoute } from "@/app/api/motion/projects/[id]/undo/route";
import { GET as versionRoute } from "@/app/api/motion/projects/[id]/versions/[revision]/route";
import { GET as exportRoute } from "@/app/api/motion/projects/[id]/versions/[revision]/export/route";
import { GET as modelsRoute } from "@/app/api/motion/models/route";
import { remoteTemplateDecision } from "@/lib/auth/remote-routes";
import { policyForMethod, routePolicies } from "@/lib/auth/route-policy";
import { BASE, post } from "../server/helpers";
import { informed, motion, picture, project, removeTemps, run, scope, send, SIZE, spec, tempStores, withMedia } from "./kit";

tempStores("motion-projects"); afterEach(removeTemps);

type View = { revision: number; maker: string; score: unknown; canUndo: boolean; warnings: string[] };
type Answer = View & { error?: string; code?: string };
const ctx = (id: string) => ({ params: Promise.resolve({ id }) }), at = (id: string, revision: number | string) => ({ params: Promise.resolve({ id, revision: String(revision) }) });
const get = (path = "") => new Request(`${BASE}/api/motion/projects${path}`);
const read = async (res: Response) => ({ status: res.status, ...((await res.json()) as Answer) });
const colour = (value: string): MotionStudioEdit => ({ op: "color", parts: ["other"], prop: "color", value });
const edit = async (id: string, baseRevision: number, e: unknown = colour("#ff0000")) => read(await editRoute(post(`/api/motion/projects/${id}/edit`, { baseRevision, edit: e }), ctx(id)));
const undo = async (id: string, baseRevision: number) => read(await undoRoute(post(`/api/motion/projects/${id}/undo`, { baseRevision }), ctx(id)));
const restore = async (id: string, revision: number, baseRevision?: number) => read(await restoreRoute(post(`/api/motion/projects/${id}/restore`, { revision, ...(baseRevision === undefined ? {} : { baseRevision }) }), ctx(id)));
const open = async (id: string) => (await openRoute(get(`/${id}`), ctx(id))).json() as Promise<{ revision: number; versions: View[]; run: unknown; source: Record<string, unknown>; request: string; shots: unknown[] }>;
const text = (id: string, revision: number) => motion().version(id, revision)!.specJson;
/** A project whose first version a model handed in. */
async function started(s: MotionStudioSpec = spec()) { const p = project(); expect((await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: s })).text).toContain("revision 1"); return p; }
const png = (width = 4) => sharp({ create: { width, height: 4, channels: 3, background: "#ffffff" } }).png().toBuffer();
const upload = async (id: string, bytes: Uint8Array, name = "file") => { const form = new FormData(); form.set("file", new Blob([bytes as Uint8Array<ArrayBuffer>]), name); return mediaRoute(new Request(`${BASE}/api/motion/projects/${id}/media`, { method: "POST", body: form }), ctx(id)); };

describe("reading projects", () => {
  it("lists, opens and reads what is stored", async () => {
    const p = await started(), empty = project(), list = await (await listRoute(get())).json() as { projects: unknown[] };
    expect(list.projects).toEqual(expect.arrayContaining([p, empty].map((x, i) => ({ id: x.id, title: "Clip", revision: 1 - i, request: "Rebuild it", mode: "recreate", source: { url: `/media/store/${x.source.file}`, poster: null, durationMs: SIZE.durationMs } }))));
    const { file, ...size } = p.source, seen = await open(p.id); expect(size).toMatchObject(SIZE);
    expect(seen).toMatchObject({ revision: 1, request: "Rebuild it", source: { ...size, url: `/media/store/${file}`, poster: null }, shots: [], unmeasured: [], run: null });
    expect(seen.versions).toEqual([{ revision: 1, maker: "Claude Opus 5.6", score: null, originalFootage: 0, canUndo: false, warnings: expect.any(Array), check: null, audit: null }]);
    const v = await versionRoute(get(), at(p.id, 1)), body = await v.json() as { spec: unknown; urls: unknown };
    expect([v.status, v.headers.get("cache-control"), body.spec, body.urls]).toEqual([200, "no-store", spec(), {}]);
    expect((await (await modelsRoute(new Request(`${BASE}/api/motion/models`))).json() as { models: { roles: string[] }[] }).models.length).toBeGreaterThan(3);
  });
  it("says what is not there", async () => {
    const p = await started(), other = `mp_${"0".repeat(32)}`;
    for (const res of [await openRoute(get(), ctx(other)), await openRoute(get(), ctx("../x")), await versionRoute(get(), at(p.id, 9)), await upload(other, await png()), await exportRoute(get("?kind=html"), at(p.id, 4)), await exportRoute(get("?kind=mp4"), at(p.id, 4))]) expect(res.status).toBe(404);
    for (const bad of ["0", "1.5", "x"]) expect((await versionRoute(get(), at(p.id, bad))).status).toBe(400);
  });
  it("lists a project whose source can't be read as unreadable, and the others as usual", async () => {
    const p = project(), broken = project(); getStore(scope()).prepare("UPDATE motion_projects SET source_json = '{\"file\":1}' WHERE workspace_id = :workspace AND id = ?").run(broken.id);
    const { projects } = await (await listRoute(get())).json() as { projects: { id: string; title: string; source: unknown }[] };
    expect(projects).toHaveLength(2); expect(projects.find((x) => x.id === broken.id)).toMatchObject({ title: "Clip", source: null }); expect(projects.find((x) => x.id === p.id)!.source).not.toBeNull();
    const res = await openRoute(get(`/${broken.id}`), ctx(broken.id)); expect([res.status, await res.json()]).toMatchObject([422, { code: "unreadable", error: expect.stringContaining("can’t be read") }]);
  });
  it("shows the run that is at work, and none when it has ended", async () => {
    // A row left open by another process is not a live run: nothing is working on it.
    const p = await started(); run(p.id, { baseRevision: 1 });
    expect((await open(p.id)).run).toBeNull();
  });
  it("opens and changes a piece with a word cut into letters, stored before the check remarked on that", async () => {
    const letters = ["O", "R", "L", "A"], base = spec(), cut = spec({
      html: base.html + letters.map((_, i) => `<p data-part="cut-${i}" data-slot="cut-${i}"></p>`).join(""), slots: [...base.slots, ...letters.map((value, i) => ({ id: `cut-${i}`, kind: "text", value }))],
      styles: { ...base.styles, ...Object.fromEntries(letters.map((_, i) => [`cut-${i}`, { x: i * 40, y: 0, width: 36, height: 40 }])) }, fit: { ...base.fit, ...Object.fromEntries(letters.map((_, i) => [`cut-${i}`, { mode: "stretch" }])) },
    }), id = withMedia(cut);
    expect((await open(id)).versions).toMatchObject([{ revision: 1, warnings: [] }]);
    const v = await versionRoute(get(), at(id, 1)); expect([v.status, (await v.json() as { spec: unknown }).spec]).toEqual([200, cut]);
    expect(await edit(id, 1, { op: "copy", target: { slot: "cut-0" }, value: "E" })).toMatchObject({ status: 201, revision: 2, warnings: [] }); expect(String(exportProject(scope(), id, 2, "html").parts[0])).toContain('data-part="cut-0"');
    expect(await undo(id, 2)).toMatchObject({ status: 201, revision: 3 }); expect(text(id, 3)).toBe(text(id, 1));
  });
});

describe("the title of an export", () => {
  it("is the project's, which is called after the video, but never for a piece with another brand", async () => {
    const page = (id: string) => String(exportProject(scope(), id, 1, "html").parts[0]), rebrand = (over: object) => started({ ...spec(), rebranded: true, ...over });
    expect(page((await started()).id)).toContain("<title>Clip</title>");
    expect(page((await rebrand({ brand: { name: "Marl", colors: {}, fonts: {} } })).id)).toContain("<title>Marl</title>");
    const plain = page((await rebrand({})).id); expect(plain).toContain("<title>Motion</title>"); expect(plain).not.toContain("Clip");
  });
});

describe("a person's change", () => {
  it("is a new version, and leaves the older one as it was", async () => {
    const p = await started(), before = text(p.id, 1), done = await edit(p.id, 1);
    expect(done).toMatchObject({ status: 201, revision: 2, maker: "You", canUndo: true });
    expect([text(p.id, 1), (JSON.parse(text(p.id, 2)) as MotionStudioSpec).styles.other!.color, motion().version(p.id, 2)!.origin]).toEqual([before, "#ff0000", { kind: "edit", op: "color" }]);
  });
  it("gets 409 when it was made on a version that is no longer the current one, and changes nothing", async () => {
    const p = await started(); await edit(p.id, 1);
    for (const late of [await edit(p.id, 1), await undo(p.id, 1), await restore(p.id, 1, 1)]) expect(late).toMatchObject({ status: 409, code: "stale", error: "The project is now at revision 2, and this change was made on revision 1. Nothing was changed. Load the current version and try again." });
    expect(motion().project(p.id)!.revision).toBe(2);
  });
  it("gets the engine's own words when it cannot be made, and a plain list when it was not understood", async () => {
    const p = await started();
    expect(await edit(p.id, 1, { ...colour("#ff0000"), parts: ["nobody"] })).toMatchObject({ status: 422, code: "refused", error: expect.stringContaining("nobody") });
    expect(await edit(p.id, 1, { op: "retime", tracks: "x" })).toMatchObject({ status: 400, error: expect.stringContaining("This call was not understood:\n- ") });
    expect((await edit(p.id, 1, { ...colour("#ff0000"), value: "x".repeat(MOTION_CALL_MAX_BYTES) })).status).toBe(413);
    expect((await editRoute(new Request(`${BASE}/x`, { method: "POST", body: "{}" }), ctx(p.id))).status).toBe(415);
    expect((await edit(project().id, 0)).status).toBe(422);
    expect(motion().project(p.id)!.revision).toBe(1);
  });
  it("ends the authority of a run that worked from the version before", async () => {
    const p = await started(), r = informed(p.id, { baseRevision: 1 }); await edit(p.id, 1);
    expect(await send(r, "motion_submit_spec", { baseRevision: 1, spec: spec() })).toMatchObject({ status: 409, code: "stale" });
    expect(motion().project(p.id)!.revision).toBe(2);
  });
});

describe("undo and restore", () => {
  const undoable = async (id: string) => (await open(id)).versions.map((v) => v.canUndo);
  it("goes one step further back each time, never forward, and stops at the first version", async () => {
    const p = await started(); await edit(p.id, 1, colour("#ff0000")); await edit(p.id, 2, colour("#00ff00"));
    expect([await undo(p.id, 3), await undo(p.id, 4)]).toMatchObject([{ status: 201, revision: 4, canUndo: true }, { status: 201, revision: 5, canUndo: false }]);
    expect([text(p.id, 4), text(p.id, 5)]).toEqual([text(p.id, 2), text(p.id, 1)]);
    expect(await undo(p.id, 5)).toMatchObject({ status: 422, error: "There is nothing left to undo." });
    expect([motion().project(p.id)!.revision, await undoable(p.id)]).toEqual([5, [false, true, true, true, false]]);
    // The store is read again each time, as after a reload of the page or the server.
    expect(new MotionStore(getStore(scope())).version(p.id, 5)!.origin).toEqual({ kind: "undo", of: 2, to: 1 });
  });
  it("skips what was already taken back when a new change follows an undo", async () => {
    const p = await started(); await edit(p.id, 1, colour("#ff0000")); await undo(p.id, 2); await edit(p.id, 3, colour("#0000ff"));
    expect(await undo(p.id, 4)).toMatchObject({ revision: 5, canUndo: false });
    expect(text(p.id, 5)).toBe(text(p.id, 1));
  });
  it("takes a restore back like any other change, then goes on from what was there", async () => {
    const p = await started(); await edit(p.id, 1, colour("#ff0000")); await edit(p.id, 2, colour("#00ff00"));
    expect(await restore(p.id, 1)).toMatchObject({ status: 201, revision: 4, maker: "You", canUndo: true });
    expect([text(p.id, 4), motion().version(p.id, 4)!.origin]).toEqual([text(p.id, 1), { kind: "restore", from: 1 }]);
    await undo(p.id, 4); expect(text(p.id, 5)).toBe(text(p.id, 3));
    await undo(p.id, 5); expect(text(p.id, 6)).toBe(text(p.id, 2));
  });
  it("takes back a model's version too", async () => {
    const p = await started(); await send(informed(p.id, { baseRevision: 1 }), "motion_submit_spec", { baseRevision: 1, spec: spec({ background: "#000000" }) });
    expect(await undo(p.id, 2)).toMatchObject({ revision: 3, maker: "You", canUndo: false }); expect(text(p.id, 3)).toBe(text(p.id, 1));
  });
  it("does not bring back a version it cannot read", async () => {
    const p = project(), r = informed(p.id); motion().commitVersion(r.run.id, r.token, "motion_submit_spec", 0, { originalFootage: 0, specJson: "{}" }); motion().commitVersion(r.run.id, r.token, "motion_submit_spec", 1, { originalFootage: 0, specJson: JSON.stringify(spec()) });
    for (const res of [await undo(p.id, 2), await restore(p.id, 1)]) expect(res).toMatchObject({ status: 422, code: "unreadable" });
    expect((await restore(p.id, 9)).status).toBe(404); expect(motion().project(p.id)!.revision).toBe(2);
  });
});

describe("media and exports", () => {
  it("takes a picture for a slot and keeps it while a version shows it", async () => {
    const p = await started(picture(null)), res = await upload(p.id, await png()), { media, kind, url } = await res.json() as { media: { root: "store"; path: string }; kind: string; url: string };
    expect([res.status, kind, url.endsWith(media.path.split("/").pop()!)]).toEqual([201, "image", true]);
    expect(await edit(p.id, 1, { op: "media", slot: "photo", swap: { media, alt: "A cup" } })).toMatchObject({ status: 201, revision: 2 });
    const { urls } = await (await versionRoute(get(), at(p.id, 2))).json() as { urls: Record<string, string> };
    expect(Object.values(urls)).toHaveLength(1);
    await undo(p.id, 2); expect(deleteUploads([media.path], getStore(scope()))).toBe(0);
  });
  it("describes new media by the library item it is from, never by what was there before", async () => {
    const p = await started(picture(null)), add = async () => saveUpload(await png(), getStore(scope())).path, alt = (n: number) => (readVersion(scope(), p.id, n).spec.slots.find((s) => s.id === "photo") as { alt: string }).alt, store = (path: string) => ({ root: "store" as const, path });
    const [known, loose] = [await add(), await add()]; getStore(scope()).putItem(buildUserItem({ kind: "image", title: "A red door", payload: { media: store(known), width: 9, height: 9 } }));
    expect(editProject(scope(), p.id, 1, { op: "media", slot: "photo", swap: { media: store(known) } }).warnings.join()).not.toContain("alt text"); expect(alt(2)).toBe("A red door");
    expect(editProject(scope(), p.id, 2, { op: "media", slot: "photo", swap: { media: store(loose) } }).warnings.join()).toContain('"photo" has no alt text'); expect(alt(3)).toBe("");
    editProject(scope(), p.id, 3, { op: "media", slot: "photo", swap: { media: store(known), alt: "Mine" } }); expect(alt(4)).toBe("Mine");
    editProject(scope(), p.id, 4, { op: "media", slot: "photo", swap: { media: store(loose) } }); editProject(scope(), p.id, 5, { op: "rebrand", media: { photo: { media: store(known) } } }); expect([alt(5), alt(6)]).toEqual(["", "A red door"]);
  });
  it("refuses what a slot cannot show", async () => {
    const p = await started(), frame = (background: string) => ({ create: { width: 4, height: 4, channels: 3 as const, background } });
    const moving = await sharp([frame("#ffffff"), frame("#000000")].map((c) => c) as never, { join: { animated: true } } as never).gif().toBuffer();
    const mov = Buffer.from([0, 0, 0, 20, ...Buffer.from("ftypqt  "), 0, 0, 0, 0, ...Buffer.from("qt  "), 0, 0, 0, 8, ...Buffer.from("moov")]);
    for (const bytes of [Buffer.from("plain text"), moving, mov]) expect((await upload(p.id, bytes)).status).toBe(415);
    const box = (name: string, ...inside: Buffer[]) => { const body = Buffer.concat(inside), size = Buffer.alloc(4); size.writeUInt32BE(body.length + 8); return Buffer.concat([size, Buffer.from(name), body]); };
    const mp4 = (track: string) => Buffer.concat([box("ftyp", Buffer.from("isom"), Buffer.alloc(4), Buffer.from("isommp42")), box("moov", box("trak", box("mdia", box("hdlr", Buffer.alloc(8), Buffer.from(track), Buffer.alloc(13)))))]);
    const webm = (codec: string) => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84]), Buffer.from("webm"), Buffer.from(codec)]);
    for (const silent of [mp4("soun"), webm("A_OPUS")]) { const res = await upload(p.id, silent); expect([res.status, await res.json()]).toEqual([415, { code: "media", error: expect.stringContaining("no picture") }]); }
    for (const seen of [mp4("vide"), webm("V_VP9")]) expect((await upload(p.id, seen)).status).toBe(201);
    const long = new Request(`${BASE}/x`, { method: "POST", headers: { "content-length": String(UPLOAD_MAX_BYTES * 2) }, body: "x" });
    expect((await mediaRoute(long, ctx(p.id))).status).toBe(413);
  });
  it("exports one file with the media inside, as a download", async () => {
    const path = saveUpload(await png(), getStore(scope())).path, id = withMedia(picture({ root: "store", path }));
    for (const [kind, type, part] of [["html", "text/html", "<!doctype html>"], ["react", "text/plain", "export"]] as const) {
      const res = await exportRoute(get(`?kind=${kind}`), at(id, 1)), body = await res.text();
      expect([res.status, res.headers.get("content-type")!.split(";")[0], res.headers.get("x-content-type-options"), res.headers.get("content-security-policy")]).toEqual([200, type, "nosniff", "sandbox; default-src 'none'"]);
      expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="[\w.-]+"$/);
      expect(body).toContain(part); expect(body).toContain("data:image/png;base64,"); expect(body).not.toContain("uploads/");
    }
    expect((await exportRoute(get("?kind=zip"), at(id, 1))).status).toBe(400);
    expect(() => exportProject(scope(), id, 1, "html", { ...EXPORT_LIMITS, html: 10 })).toThrow("Export it as React");
    expect(() => exportProject(scope(), id, 1, "react", { ...EXPORT_LIMITS, reactFolder: 10 })).toThrow("Use smaller files");
  });
  it("sends a component as a folder when its media is too large for one file", async () => {
    const noise = await sharp({ create: { width: 700, height: 700, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 60 } } }).png().toBuffer();
    expect(noise.length).toBeGreaterThan(EXPORT_LIMITS.reactFile);
    const id = withMedia(picture({ root: "store", path: saveUpload(noise, getStore(scope())).path })), res = await exportRoute(get("?kind=react"), at(id, 1)), body = Buffer.from(await res.arrayBuffer());
    expect([res.status, res.headers.get("content-type"), res.headers.get("content-disposition")]).toEqual([200, "application/zip", expect.stringMatching(/^attachment; filename="\w+\.zip"$/)]);
    expect(body.includes(noise)).toBe(true); expect(body.includes(Buffer.from("public/motion/"))).toBe(true); expect(body.includes(Buffer.from("Put the public folder in your project"))).toBe(true); expect(body.includes(Buffer.from("data:image"))).toBe(false);
  });
});

it("keeps every project route to the operator of this machine", async () => {
  const paths = Object.keys(routePolicies).filter((x) => x.startsWith("/api/motion/projects")); expect(paths).toHaveLength(10);
  for (const path of paths) for (const verb of Object.keys(routePolicies[path]!)) expect([policyForMethod(path, verb), remoteTemplateDecision(path, verb)], path).toEqual(["operator", "deny"]);
  for (const headers of [{ host: "example.com" }, { "sec-fetch-site": "cross-site" }, { origin: "https://example.com" }] as Record<string, string>[]) expect((await listRoute(new Request(`${BASE}/api/motion/projects`, { headers }))).status).toBe(403);
});

describe("a person's edit of a piece that lacks what was asked for", () => {
  it("still says that the interaction is missing, once, until it is no longer asked for", async () => {
    const p = motion().createProject({ title: "Clip", request: "Lift the card on hover", source: project().source, brief: [] }), r = informed(p.id), lacks = "A hover interaction was asked for, but the piece has none.";
    await send(r, "motion_submit_spec", { baseRevision: 0, spec: spec() }); motion().endRun(r.run.id, "done");
    const said = async (base: number, e: unknown) => (await edit(p.id, base, e)).warnings.filter((w) => w === lacks).length;
    expect(await said(1, { op: "copy", target: { slot: "words" }, value: "Mine" })).toBe(1); expect(await said(2, { op: "offset", parts: ["title"], by: { x: 4, y: 0 } })).toBe(1);
    const withdrawn = informed(p.id, { baseRevision: 3, instruction: "Remove the hover" }); motion().endRun(withdrawn.run.id, "done");
    expect(await said(3, colour("#00ff00"))).toBe(0);
  });
});
