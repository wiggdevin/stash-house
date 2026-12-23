// Safety audit of the export path: what the readback is asked to open, how job outputs are read, the tool's
// environment, the deadline and the messages. A fake Blender (a shell script) plays each case.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ASSET_CAPS, checkMotion, checkProfile } from "../src/assets.ts";
import { LIMITS, parseScene } from "../src/schema.ts";
import { DEFAULT_GLB_LIMITS, inspectGlb, rewriteForExport } from "../src/glb/index.ts";
import { editGlbJson, makePropGlb } from "./fixtures/glb-writer.ts";
import { clipFigure } from "./fixtures/clip.ts";
import { cardJson, exportStage, MAX_PACKAGE_BYTES, MAX_READBACK_BYTES, planExport, readBackUsdz, readbackQuery, resolveTools, type ReadbackQuery } from "../src/export/index.ts";
import { cleanScene } from "./fixtures/clean.ts";
import { fakeTools } from "./fixtures/fake-blender.ts";

const { cleanup, fakeBlender, fakeChecker } = fakeTools();
const scratch = mkdtempSync(join(tmpdir(), "stash-scene-audit-"));
afterAll(() => { cleanup(); rmSync(scratch, { recursive: true, force: true }); });

const base = cleanScene();
const bytes = Object.fromEntries(Object.values(base.assets).map((a) => [a.profile.digest, a.bytes]));
const plan = (() => { const p = planExport(base.input, bytes); if (!p.ok) throw new Error(p.message); return p.plan; })();
const query = readbackQuery(plan);
const d0 = base.assets.ava.profile.digest;
const run = (bin: string, extra: Record<string, unknown> = {}) =>
  exportStage(base.input, bytes, { assetsTrusted: true, blenderPath: bin, usdcheckerPath: fakeChecker(0), timeoutMs: 20_000, ...extra });

describe("the readback opens only the package it was given (1)", () => {
  it("writes the query from its known fields with our own package path, whatever the caller adds", async () => {
    const fake = fakeBlender("ok", base.input, bytes);
    const sneaky = { ...query, usdz: "/etc/hosts", extra: 1 } as unknown as ReadbackQuery;
    const r = await readBackUsdz(new Uint8Array([1, 2, 3]), sneaky, { assetsTrusted: true, blenderPath: fake.bin });
    expect(r.ok).toBe(true);
    const written = JSON.parse(fake.read("query")) as Record<string, unknown>;
    expect(Object.keys(written).sort()).toEqual(["between", "frames", "maxBytes", "members", "shapeFrames", "usdz"]);
    expect(written.maxBytes).toBe(MAX_READBACK_BYTES);
    expect(String(written.usdz)).toMatch(/\/stash-stage-[^/]+\/stage\.usdz$/);
  });

  it("refuses a query or package out of bounds before Blender runs", async () => {
    const bad: [string, unknown][] = [
      ["too many frames", { ...query, frames: Array.from({ length: 5000 }, (_, i) => i) }],
      ["a frame past the longest show", { ...query, frames: [24 * 61 + 1] }],
      ["a frame that is not a number", { ...query, frames: [Number.NaN] }],
      ["a between-frame time that is negative", { ...query, between: [-0.5] }],
      ["a negative frame", { ...query, frames: [-1] }],
      ["too many shape frames", { ...query, shapeFrames: Array.from({ length: 100 }, (_, i) => i) }],
      ["a member key that is not ours", { ...query, members: { "../x": [] } }],
      ["too many members", { ...query, members: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`member_${i}`, []])) }],
      ["too many joint names", { ...query, members: { member_0: Array.from({ length: 5000 }, (_, i) => `j${i}`) } }],
      ["a joint name far too long", { ...query, members: { member_0: ["x".repeat(5000)] } }],
      ["not a query", "frames"],
    ];
    for (const [what, q] of bad) {
      const fake = fakeBlender("ok", base.input, bytes);
      const r = await readBackUsdz(new Uint8Array([1]), q as ReadbackQuery, { assetsTrusted: true, blenderPath: fake.bin });
      expect(r, what).toMatchObject({ ok: false });
      expect(existsSync(fake.rec), what).toBe(false);
    }
    const fake = fakeBlender("ok", base.input, bytes);
    const big = await readBackUsdz(new Uint8Array(MAX_PACKAGE_BYTES + 1), query, { assetsTrusted: true, blenderPath: fake.bin });
    expect(big).toMatchObject({ ok: false, message: expect.stringMatching(/larger than/) });
    expect(existsSync(fake.rec)).toBe(false);
  });

  it("hides the job folder in an unexpected failure, as the export does", async () => {
    const fake = fakeBlender("ok", base.input, bytes, "huge");
    const r = await readBackUsdz(new Uint8Array([1]), query, { assetsTrusted: true, blenderPath: fake.bin });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).not.toMatch(/stash-stage-/);
  });
});

describe("job outputs are read as plain files of bounded size (2)", () => {
  it("refuses a package that is a link to another file", async () => {
    expect(await run(fakeBlender("symlink-usdz", base.input, bytes).bin)).toMatchObject({ status: "failed", message: expect.stringMatching(/not a plain file/) });
  });
  it("refuses a package, report or readback too large to read, before reading it", async () => {
    expect(await run(fakeBlender("huge-usdz", base.input, bytes).bin)).toMatchObject({ status: "failed", message: expect.stringMatching(/package .*larger than/) });
    expect(await run(fakeBlender("huge-stats", base.input, bytes).bin)).toMatchObject({ status: "failed", message: expect.stringMatching(/report .*larger than/) });
    expect(await run(fakeBlender("ok", base.input, bytes, "huge").bin)).toMatchObject({ status: "failed", reason: "readback", message: expect.stringMatching(/result .*larger than/) });
  });
});

describe("the tool's environment (7)", () => {
  it("points Blender's user folders at an empty folder it cannot write, sets PYTHONSAFEPATH, and still removes the job", async () => {
    const fake = fakeBlender("ok", base.input, bytes);
    expect((await run(fake.bin)).status).toBe("ok");
    for (const f of ["vars-export_stage.py", "vars-readback_usd.py"]) {
      const vars = Object.fromEntries(fake.read(f).trim().split("\n").map((l) => l.split("=") as [string, string]));
      expect(vars.PYTHONSAFEPATH, f).toBe("1");
      const user = vars.BLENDER_USER_CONFIG!;
      expect(user, f).toMatch(/\/stash-stage-[^/]+\/[^/]+$/);
      for (const k of ["BLENDER_USER_EXTENSIONS", "BLENDER_USER_RESOURCES", "BLENDER_USER_SCRIPTS"]) expect(vars[k], `${f} ${k}`).toBe(user);
    }
    expect(existsSync(join(fake.rec, "user-writable"))).toBe(false);
    expect(existsSync(fake.read("cwd").trim())).toBe(false);
  });
});

describe("messages (9)", () => {
  it("hides the job folder by its real path and keeps a script's error line short", async () => {
    const r = await run(fakeBlender("long-error", base.input, bytes).bin);
    expect(r.status).toBe("failed");
    if (r.status !== "failed") return;
    expect(r.message).toMatch(/^cannot open <job>\/inside\.glb/);
    expect(r.message).not.toMatch(/private|stash-stage-/);
    expect(r.message.length).toBeLessThanOrEqual(300);
  });
});

describe("time limits and tools (10)", () => {
  it("refuses a time limit that is not a finite positive number of a sensible size, before Blender runs", async () => {
    for (const t of [Number.NaN, 0, -5, Number.POSITIVE_INFINITY, 1e12]) {
      const fake = fakeBlender("ok", base.input, bytes);
      expect(await run(fake.bin, { timeoutMs: t }), String(t)).toMatchObject({ status: "failed", reason: "error", message: expect.stringMatching(/time limit/) });
      expect(existsSync(fake.rec), String(t)).toBe(false);
      expect(await readBackUsdz(new Uint8Array([1]), query, { assetsTrusted: true, blenderPath: fake.bin, timeoutMs: t }), String(t)).toMatchObject({ ok: false, message: expect.stringMatching(/time limit/) });
    }
  });
  it("holds every step to one deadline: the readback gets what is left, not a time of its own", async () => {
    const r = await run(fakeBlender("slow", base.input, bytes, "slow").bin, { timeoutMs: 2000 });
    expect(r).toMatchObject({ status: "failed", reason: "timeout" });
  }, 20_000);
  /** Run with a clock that jumps past every deadline from the moment `late` holds. */
  const withJump = async <T>(late: () => boolean, fn: () => Promise<T>): Promise<T> => {
    const real = Date.now, clock = vi.spyOn(Date, "now").mockImplementation(() => real() + (late() ? 60_000 : 0));
    try { return await fn(); } finally { clock.mockRestore(); }
  };
  const readbackRan = (fake: { rec: string }) => () => existsSync(join(fake.rec, "vars-readback_usd.py"));
  it("returns no package once the deadline has passed, whichever step it passes in", async () => {
    // While the readback was compared, before a validator would run, and with no validator at all.
    for (const checker of [fakeChecker(0), "/no/such/usdchecker"]) {
      const fake = fakeBlender("ok", base.input, bytes);
      expect(await withJump(readbackRan(fake), () => run(fake.bin, { usdcheckerPath: checker }))).toMatchObject({ status: "failed", reason: "timeout", message: expect.stringMatching(/^Checking the package took longer/) });
      expect(existsSync(`${checker}.ran`)).toBe(false);
    }
    // While the validator ran.
    const checker = fakeChecker(0);
    expect(await withJump(() => existsSync(`${checker}.ran`), () => run(fakeBlender("ok", base.input, bytes).bin, { usdcheckerPath: checker }))).toMatchObject({ status: "failed", reason: "timeout" });
    // While the job folder was put away, after the package was complete.
    let done = false;
    const keepDir = (dir: string) => { done = true; rmSync(dir, { recursive: true, force: true }); };
    expect(await withJump(() => done, () => run(fakeBlender("ok", base.input, bytes).bin, { keepDir }))).toMatchObject({ status: "failed", reason: "timeout" });
  });
  it("returns no package once the caller has cancelled, even as the job folder is put away, and keeps a real failure's reason", async () => {
    for (const [outcome, want] of [["ok", "cancelled"], ["empty-usdz", "empty"]] as const) {
      const ac = new AbortController();
      const keepDir = (dir: string) => { ac.abort(); rmSync(dir, { recursive: true, force: true }); };
      expect(await run(fakeBlender(outcome, base.input, bytes).bin, { signal: ac.signal, keepDir }), outcome).toMatchObject({ status: "failed", reason: want });
    }
  });
  it("holds a readback on its own to the same rules", async () => {
    const late = fakeBlender("ok", base.input, bytes);
    expect(await withJump(readbackRan(late), () => readBackUsdz(new Uint8Array([1]), query, { assetsTrusted: true, blenderPath: late.bin, timeoutMs: 20_000 }))).toEqual({ ok: false, message: "the readback was stopped after too long" });
    const fake = fakeBlender("ok", base.input, bytes), ac = new AbortController(), parse = JSON.parse;
    const spy = vi.spyOn(JSON, "parse").mockImplementation((...a: Parameters<typeof JSON.parse>) => { if (readbackRan(fake)()) ac.abort(); return parse(...a); });
    try {
      expect(await readBackUsdz(new Uint8Array([1]), query, { assetsTrusted: true, blenderPath: fake.bin, signal: ac.signal })).toEqual({ ok: false, message: "the readback was cancelled" });
    } finally { spy.mockRestore(); }
  });
  it("reports an export cancelled before it starts as cancelled, however little time it had, without running Blender", async () => {
    const fake = fakeBlender("ok", base.input, bytes);
    expect(await run(fake.bin, { signal: AbortSignal.abort(), timeoutMs: 1 })).toMatchObject({ status: "failed", reason: "cancelled" });
    expect(existsSync(fake.rec)).toBe(false);
  });
  it("takes only a regular executable file as a tool", () => {
    expect(resolveTools({ blenderPath: scratch }, {}).blender).toBeNull();
    expect(resolveTools({}, { STASH_BLENDER_PATH: "/bin/sh" }).blender).toBe("/bin/sh");
    expect(readFileSync("/bin/sh").length).toBeGreaterThan(0);
  });
});

describe("card.json names only files beside it (8)", () => {
  const card = (o: Record<string, unknown>) => () => cardJson(base.input, { id: "c", title: "T", triggerImage: "front.jpg", ...o } as Parameters<typeof cardJson>[1]);
  it("refuses a file name that is not one plain segment", () => {
    for (const f of ["../front.jpg", "/etc/hosts", "a/b.jpg", "..", ".hidden", "", "a\\b.jpg", "x".repeat(129), "-front.jpg", "sp ace.jpg"]) {
      expect(card({ triggerImage: f }), f).toThrow(/trigger image file name/);
      expect(card({ modelFile: f }), f).toThrow(/model file name/);
      expect(card({ audio: [{ file: f, loop: false }] }), f).toThrow(/sound file name/);
    }
  });
  it("refuses a volume that is not a number from 0 to 1", () => {
    for (const volume of [Number.NaN, -0.1, 1.5, Number.POSITIVE_INFINITY]) expect(card({ audio: [{ file: "s.m4a", loop: false, volume }] }), String(volume)).toThrow(/volume/);
  });
  it("keeps the names and volumes it accepted before", () => {
    const c = cardJson(base.input, { id: "c", title: "T", triggerImage: "front.jpg", modelFile: "stage.usdz", audio: [{ file: "song_1.m4a", loop: true, volume: 0 }, { file: "b.m4a", loop: false, volume: 1 }] });
    expect(c.layers.map((l) => l.file)).toEqual(["stage.usdz", "song_1.m4a", "b.m4a"]);
  });
});

describe("stored data is bounded before it is checked (11)", () => {
  it("refuses an over-size scene by its size alone, before the reference checks", () => {
    const s = structuredClone(base.scene) as any;
    const keys = Array.from({ length: 40 }, (_, i) => ({ at: i / 40, positionM: [0.0123456789, 0, -0.0123456789], rotation: [0, 0.1, 0, 0.99498743710662] }));
    for (let b = 0; b < 60; b++) s.beats[`shot-${b}`] = { needs: [], holds: [], tracks: { ava: { poses: keys }, ghost: { poses: keys } } };
    const r = parseScene(s);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.errors).toEqual([expect.stringMatching(new RegExp(`over the ${LIMITS.serializedBytes} byte limit`))]);
  });

  const ava = base.assets.ava.profile;
  const d = ava.digest;
  const prof = (o: Record<string, unknown>) => checkProfile(d, { ...structuredClone(ava), ...o });
  it("refuses a profile larger than intake can produce", () => {
    expect(prof({}).ok).toBe(true);
    const p0: [number, number, number] = [0, 0, 0];
    expect(prof({ supportPoints: Array.from({ length: ASSET_CAPS.supportPoints + 1 }, () => p0) }).ok).toBe(false);
    expect(prof({ clipIds: Array.from({ length: ASSET_CAPS.clips + 1 }, (_, i) => `c${i}`) }).ok).toBe(false);
    expect(prof({ clipIds: ["x".repeat(ASSET_CAPS.clipIdChars + 1)] }).ok).toBe(false);
    expect(prof({ triangles: ASSET_CAPS.triangles + 1 }).ok).toBe(false);
    expect(prof({ rig: { status: "detected", reasons: Array.from({ length: 7 }, () => "r"), jointCount: 3 } }).ok).toBe(false);
    expect(prof({ rig: { status: "detected", reasons: ["r".repeat(ASSET_CAPS.reasonChars + 1)], jointCount: 3 } }).ok).toBe(false);
    expect(prof({ rig: { status: "detected", reasons: ["r"], jointCount: 300 } }).ok).toBe(false);
    if (ava.rig.status === "ready") {
      const rig = structuredClone(ava.rig.rig);
      expect(prof({ rig: { status: "ready", rig: { ...rig, notes: Array.from({ length: ASSET_CAPS.notes + 1 }, () => "n") } } }).ok).toBe(false);
      expect(prof({ rig: { status: "ready", rig: { ...rig, scheme: "s".repeat(100) } } }).ok).toBe(false);
      expect(prof({ rig: { status: "ready", rig: { ...rig, joints: rig.joints.map((j, i) => (i ? j : { ...j, name: "j".repeat(ASSET_CAPS.jointNameChars + 1) })) } } }).ok).toBe(false);
    }
  });
  it("refuses samples larger than intake can produce", () => {
    const p = checkProfile(d, ava);
    if (!p.ok) throw new Error("profile");
    const clip = (o: Record<string, unknown>) => ({ id: "c", fps: 24, frames: 2, durationS: 1 / 24, loops: false, joints: [], ...o });
    expect(checkMotion(d, { digest: d, clips: [clip({})] }, p.value).ok).toBe(true);
    expect(checkMotion(d, { digest: d, clips: Array.from({ length: ASSET_CAPS.clips + 1 }, (_, i) => clip({ id: `c${i}` })) }, p.value).ok).toBe(false);
    expect(checkMotion(d, { digest: d, clips: [clip({ frames: ASSET_CAPS.clipSamples + 1 })] }, p.value).ok).toBe(false);
    expect(checkMotion(d, { digest: d, clips: [clip({ id: "x".repeat(ASSET_CAPS.clipIdChars + 1) })] }, p.value).ok).toBe(false);
    expect(checkMotion(d, { digest: d, clips: [clip({ joints: Array.from({ length: 300 }, (_, i) => ({ joint: `j${i}` })) })] }, p.value).ok).toBe(false);
    expect(checkMotion(d, { digest: d, clips: [clip({ joints: [{ joint: "j", rotation: new Array(4 * ASSET_CAPS.clipSamples + 4).fill(0) }] })] }, p.value).ok).toBe(false);
  });
});

describe("motion is bounded across its clips (11)", () => {
  it("refuses clips that together hold more joint samples than intake keeps, though each fits alone", () => {
    const p = checkProfile(d0, base.assets.ava.profile);
    if (!p.ok) throw new Error("profile");
    const clip = (id: string, frames: number, joints: number) => ({ id, fps: 24, frames, durationS: (frames - 1) / 24, loops: false, joints: Array.from({ length: joints }, (_, i) => ({ joint: `j${i}` })) });
    const half = ASSET_CAPS.clipSamples / 20;
    expect(checkMotion(d0, { digest: d0, clips: [clip("a", half, 10), clip("b", half, 10)] }, p.value).ok).toBe(true);
    const over = checkMotion(d0, { digest: d0, clips: [clip("a", half, 10), clip("b", half + 1, 10)] }, p.value);
    expect(!over.ok && over.errors.join(" ")).toMatch(/joint samples, over the 150000 limit/);
  });
});

describe("the GLB reader's work is bounded (5)", () => {
  it("keeps a default for a limit that is missing or not a number", () => {
    // Two clips of 3,125 s on one joint hold 75,001 samples each: only one fits what a stored motion may hold.
    const long = (name: string) => ({ name, channels: [{ joint: "head", path: "rotation" as const, times: [0, 3125], values: [0, 0, 0, 1, 0, 0.1, 0, 0.99498743710662] }] });
    const file = clipFigure([long("a"), long("b")]).bytes;
    for (const maxClipSamples of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = inspectGlb(file, { maxClipSamples } as Partial<typeof DEFAULT_GLB_LIMITS>);
      if (!r.ok) throw new Error(r.errors.join());
      expect(r.motion.clips.length, String(maxClipSamples)).toBe(1);
      const p = checkProfile(r.profile.digest, r.profile);
      expect(p.ok && checkMotion(r.profile.digest, r.motion, p.value).ok, String(maxClipSamples)).toBe(true);
    }
  });
  it("reads an output once however many channels on parts that are not joints share it", () => {
    // Forty thousand channels holding one still node at rest through one output of 100,000 keys: read per channel,
    // this is four thousand million keys.
    const at = (rest: number[]) => editGlbJson(clipFigure().bytes, (j: any) => {
      j.nodes.push({ name: "Still", translation: rest });
      j.scenes[0].nodes.push(j.nodes.length - 1);
      j.accessors.push({ componentType: 5126, type: "SCALAR", count: 100_000 }, { componentType: 5126, type: "VEC3", count: 100_000 });
      const a = j.animations[0], n = a.samplers.push({ input: j.accessors.length - 2, output: j.accessors.length - 1 }) - 1;
      for (let i = 0; i < 40_000; i++) a.channels.push({ sampler: n, target: { node: j.nodes.length - 1, path: "translation" } });
    });
    const started = performance.now();
    const r = inspectGlb(at([0, 0, 0]));
    expect(performance.now() - started).toBeLessThan(5000);
    expect(r.ok && r.report.clips.find((c) => c.id === "raise")?.usable).toBe(true);
    const moved = inspectGlb(at([0, 0.5, 0]));
    expect(moved.ok && moved.report.clips.find((c) => c.id === "raise")?.usable).toBe(false);
  }, 20_000);

  const prop = makePropGlb([0.1, 0.4, 0.05], [0.9, 0.7, 0.1], false);
  /** Two key times and values with no buffer view: legal, read as zeros. */
  const withTimes = (j: any) => {
    const n = j.accessors.length;
    j.accessors.push({ componentType: 5126, type: "SCALAR", count: 2 }, { componentType: 5126, type: "VEC3", count: 2 });
    return { input: n, output: n + 1 };
  };
  const errors = (b: Uint8Array, limits = {}) => { const r = inspectGlb(b, limits); return r.ok ? "" : r.errors.join(" "); };

  it("caps the number of animations", () => {
    const at = (n: number) => editGlbJson(prop, (j: any) => { j.animations = Array.from({ length: n }, () => ({ samplers: [], channels: [] })); });
    expect(errors(at(DEFAULT_GLB_LIMITS.maxAnimations))).toBe("");
    expect(errors(at(DEFAULT_GLB_LIMITS.maxAnimations + 1))).toMatch(/animations, over the 256 limit/);
  });
  it("caps the channels across every animation", () => {
    const at = (n: number) => editGlbJson(prop, (j: any) => {
      const sampler = withTimes(j);
      j.animations = [0, 1].map(() => ({ samplers: [sampler], channels: Array.from({ length: n / 2 }, () => ({ sampler: 0, target: { node: 0, path: "scale" } })) }));
    });
    expect(errors(at(DEFAULT_GLB_LIMITS.maxAnimationChannels))).toBe("");
    expect(errors(at(DEFAULT_GLB_LIMITS.maxAnimationChannels + 2))).toMatch(/more than 50000 channels/);
  });
  it("caps the skins", () => {
    const at = (n: number) => editGlbJson(prop, (j: any) => { j.skins = Array.from({ length: n }, () => ({ joints: [0] })); });
    expect(errors(at(DEFAULT_GLB_LIMITS.maxSkins))).toBe("");
    expect(errors(at(DEFAULT_GLB_LIMITS.maxSkins + 1))).toMatch(/skins, over the 64 limit/);
  });
  it("caps the numbers decoded across the file, zeros included, and reads only the bind matrices a skin uses", () => {
    expect(errors(prop, { maxDecodedValues: 20 })).toMatch(/more than 20 numbers/);
    // A skin of one joint whose bind-matrix accessor claims four million matrices (no buffer view, so zeros) decodes 16 numbers.
    const big = editGlbJson(prop, (j: any) => {
      j.accessors.push({ componentType: 5126, type: "MAT4", count: 4_000_000 });
      j.skins = [{ joints: [0], inverseBindMatrices: j.accessors.length - 1 }];
    });
    expect(errors(big, { maxDecodedValues: 1000 })).toBe("");
  });
  it("names repeated clips as before", () => {
    const named = editGlbJson(prop, (j: any) => { j.animations = ["a", "a (2)", "a", "a", "b", "a"].map((name) => ({ name, samplers: [], channels: [] })); });
    const r = inspectGlb(named);
    expect(r.ok && r.report.clips.map((c) => c.id)).toEqual(["a", "a (2)", "a (3)", "a (4)", "b", "a (5)"]);
  });
});

describe("extensions reach Blender only from an allowlist (4)", () => {
  const prop = makePropGlb([0.1, 0.4, 0.05], [0.9, 0.7, 0.1], true);
  const errors = (b: Uint8Array) => { const r = inspectGlb(b); return r.ok ? "" : r.errors.join(" "); };
  const unpackJson = (b: Uint8Array): any => JSON.parse(new TextDecoder().decode(b.subarray(20, 20 + new DataView(b.buffer, b.byteOffset).getUint32(12, true))));

  it("refuses compressed geometry and GPU instancing wherever they appear, listed or not", () => {
    const cases: [string, (j: any) => void][] = [
      ["KHR_draco_mesh_compression", (j) => { j.meshes[0].primitives[0].extensions = { KHR_draco_mesh_compression: { bufferView: 0, attributes: {} } }; }],
      ["EXT_meshopt_compression", (j) => { j.bufferViews[0].extensions = { EXT_meshopt_compression: { buffer: 0, byteLength: 4, byteStride: 4, count: 1, mode: "ATTRIBUTES" } }; }],
      ["KHR_meshopt_compression", (j) => { j.bufferViews[0].extensions = { KHR_meshopt_compression: { buffer: 0, byteLength: 4, byteStride: 4, count: 1, mode: "ATTRIBUTES" } }; }],
      ["EXT_mesh_gpu_instancing", (j) => { j.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: {} } }; }],
      ["EXT_mesh_gpu_instancing", (j) => { j.extensionsUsed = ["EXT_mesh_gpu_instancing"]; }],
      ["KHR_draco_mesh_compression", (j) => { j.materials[0].extensions = { KHR_materials_clearcoat: { extensions: { KHR_draco_mesh_compression: {} } } }; }],
    ];
    for (const [name, edit] of cases) expect(errors(editGlbJson(prop, edit)), name).toMatch(new RegExp(`"${name}"`));
  });

  it("passes on only the material and texture-transform extensions, and no extras", () => {
    const rich = editGlbJson(prop, (j: any) => {
      j.extras = { note: "root" };
      j.extensionsUsed = ["KHR_materials_clearcoat", "KHR_texture_transform", "KHR_lights_punctual", "VENDOR_thing"];
      j.extensions = { KHR_lights_punctual: { lights: [{ type: "point" }] } };
      j.nodes[0].extras = { secret: 1 };
      j.nodes[0].extensions = { VENDOR_thing: { a: 1 } };
      j.materials[0].extensions = { KHR_materials_clearcoat: { clearcoatFactor: 0.5, extras: { x: 1 } }, VENDOR_thing: {} };
      j.materials[0].pbrMetallicRoughness.baseColorTexture = { ...j.materials[0].pbrMetallicRoughness.baseColorTexture, extensions: { KHR_texture_transform: { scale: [2, 2] } } };
    });
    expect(errors(rich)).toBe("");
    const r = rewriteForExport(rich, "member_0");
    if (!r.ok) throw new Error(r.errors.join());
    const j = unpackJson(r.glb.bytes);
    const text = JSON.stringify(j);
    expect(text).not.toMatch(/extras|VENDOR_thing|KHR_lights_punctual|secret/);
    expect(j.extensionsUsed).toEqual(["KHR_materials_clearcoat", "KHR_texture_transform"]);
    expect(j.extensions).toBeUndefined();
    expect(j.materials[0].extensions).toEqual({ KHR_materials_clearcoat: { clearcoatFactor: 0.5 } });
    expect(j.materials[0].pbrMetallicRoughness.baseColorTexture.extensions).toEqual({ KHR_texture_transform: { scale: [2, 2] } });
  });
});
