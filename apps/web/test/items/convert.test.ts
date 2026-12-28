// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/uploads/convert/route";
import { CONVERT_MAX_BYTES, needsConvert, readablePicture } from "@/library/convert-picture";
import { conversionBusy, convertStill, CROP_MAX_SOURCE_BYTES, foreignStill, resolveMagick } from "@/library/server/crop";

const MAGICK = resolveMagick(), dir = mkdtempSync(join(tmpdir(), "convert-test-"));
const writes = (f: string) => !!MAGICK && new RegExp(`^\\s*${f}\\b.*\\brw`, "m").test(execFileSync(MAGICK, ["-list", "format"]).toString());
const sample = (ext: string, ...args: string[]) => { const f = join(dir, `s.${ext}`); execFileSync(MAGICK!, ["-size", "60x40", ...args, f]); return new Uint8Array(readFileSync(f)); };
const send = (bytes: Uint8Array) => { const form = new FormData(); form.set("file", new File([bytes as Uint8Array<ArrayBuffer>], "a.heic")); return POST(new Request("http://127.0.0.1:5680/api/uploads/convert", { method: "POST", body: form })); };
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("pictures in formats that have to be converted", () => {
  for (const ext of ["heic", "tiff", "bmp"]) (writes(ext.toUpperCase()) ? it : it.skip)(`turns ${ext} into a JPEG of the same size, leaving no file behind`, async () => {
    const temps = () => readdirSync(tmpdir()).filter((f) => f.startsWith("stash-convert-")), before = temps();
    const bytes = sample(ext, "xc:#c81e1e"), res = await send(bytes);
    expect([foreignStill(bytes), res.status, res.headers.get("content-type")]).toEqual([ext, 200, "image/jpeg"]);
    const made = Buffer.from(await res.arrayBuffer()), [r, g] = await sharp(made).raw().toBuffer();
    expect(await sharp(made).metadata()).toMatchObject({ format: "jpeg", width: 60, height: 40 });
    expect([Math.abs(r! - 0xc8) < 12, Math.abs(g! - 0x1e) < 12]).toEqual([true, true]);
    expect(temps()).toEqual(before);
  });

  (writes("TIFF") ? it : it.skip)("keeps transparency as a PNG, turns the picture upright and drops its metadata", async () => {
    expect(await sharp((await convertStill(sample("tiff", "xc:#00ff0080"))).bytes).metadata()).toMatchObject({ format: "png", hasAlpha: true });
    const turned = new Uint8Array(await sharp({ create: { width: 60, height: 40, channels: 3, background: "#123456" } }).withExif({ IFD0: { Artist: "Sample" } }).withMetadata({ orientation: 6 }).tiff().toBuffer());
    const meta = await sharp((await convertStill(turned)).bytes).metadata();
    expect([meta.width, meta.height, meta.exif]).toEqual([40, 60, undefined]);
  });

  (writes("TIFF") ? it : it.skip)("turns print colours into screen colours", async () => {
    const made = Buffer.from((await convertStill(sample("tiff", "xc:#c81e1e", "-colorspace", "CMYK"))).bytes), [r, g] = await sharp(made).raw().toBuffer();
    expect((await sharp(made).metadata()).space).toBe("srgb");
    expect([Math.abs(r! - 0xc8) < 20, Math.abs(g! - 0x1e) < 20]).toEqual([true, true]);
  });

  (writes("TIFF") ? it : it.skip)("reads the print colours of a CMYK TIFF through its own profile and does not keep it, and keeps a screen profile", async () => {
    const green = sharp({ create: { width: 60, height: 40, channels: 3, background: "#1ea03c" } });
    const convert = async (tiff: Buffer) => { const made = Buffer.from((await convertStill(new Uint8Array(tiff))).bytes); return { meta: await sharp(made).metadata(), pixel: [...(await sharp(made).raw().toBuffer()).subarray(0, 3)] }; };
    const print = await green.clone().toColourspace("cmyk").withIccProfile("cmyk").tiff().toBuffer();
    const space = execFileSync(MAGICK!, ["identify", "-format", "%[colorspace]", "tiff:-"], { input: print }).toString();
    expect([space, print.includes("CMYKLab ")]).toEqual(["CMYK", true]); // the profile's own header says print colours
    const { meta, pixel } = await convert(print);
    expect(meta).toMatchObject({ format: "jpeg", space: "srgb", channels: 3, hasProfile: false });
    for (const [i, want] of [0x1e, 0xa0, 0x3c].entries()) expect(Math.abs(pixel[i]! - want), `${pixel}`).toBeLessThan(24); // without the profile: 63, 221, 22
    expect((await convert(await green.clone().withIccProfile("p3").tiff().toBuffer())).meta).toMatchObject({ space: "srgb", hasProfile: true });
  });

  (writes("TIFF") ? it : it.skip)("does not read print colours through a profile that is not one, or is damaged", async () => {
    const print = await sharp({ create: { width: 60, height: 40, channels: 3, background: "#ffffff" } }).toColourspace("cmyk").withIccProfile("cmyk").tiff().toBuffer();
    const at = print.indexOf("CMYKLab "), screen = Buffer.from(print), damaged = Buffer.from(print);
    const rgb = (await sharp(await sharp({ create: { width: 1, height: 1, channels: 3, background: "#000" } }).withIccProfile("p3").png().toBuffer()).metadata()).icc!;
    rgb.copy(screen, at - 16); // an RGB profile on CMYK pixels, as some tools write
    damaged.fill(0, at + 384); // the profile ends the file: its header and list are whole, its tables are gone
    for (const tiff of [screen, damaged]) expect(Math.min(...(await sharp((await convertStill(new Uint8Array(tiff))).bytes).raw().toBuffer()).subarray(0, 3))).toBeGreaterThan(245);
  });

  (writes("TIFF") ? it : it.skip)("keeps the colours of a TIFF that holds them in separate planes, and a grey one grey", async () => {
    const convert = async (...args: string[]) => { const { bytes } = await convertStill(sample("tiff", ...args)); return { channels: (await sharp(bytes).metadata()).channels, pixel: [...(await sharp(bytes).raw().toBuffer()).subarray(0, 3)] }; };
    const planes = await convert("xc:#1ea03c", "-interlace", "plane");
    for (const [i, want] of [0x1e, 0xa0, 0x3c].entries()) expect(Math.abs(planes.pixel[i]! - want), `${planes.pixel}`).toBeLessThan(6);
    expect(await convert("xc:#777777", "-colorspace", "Gray")).toEqual({ channels: 1, pixel: [0x77, 0x77, 0x77] });
  });

  (writes("BMP") ? it : it.skip)("refuses while others are converted, before it reads the picture", async () => {
    const bytes = sample("bmp", "xc:#c81e1e"), busy = [convertStill(bytes), convertStill(bytes)];
    expect(conversionBusy()).toBe(true);
    const req = new Request("http://127.0.0.1:5680/api/uploads/convert", { method: "POST", body: new FormData() }), res = await POST(req);
    expect([res.status, req.bodyUsed]).toEqual([429, false]);
    await Promise.all(busy);
    expect(conversionBusy()).toBe(false);
  });

  it("refuses what it does not convert, and a broken file", async () => {
    expect((await send(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).status).toBe(415);
    if (MAGICK) expect((await send(new Uint8Array([0x42, 0x4d, ...new Array(60).fill(7)]))).status).toBe(422);
  });
});

describe("picking a picture in the browser", () => {
  const made = (type: string, body = "x") => vi.fn(async () => new Response(body, { headers: { "content-type": type } }));
  it("converts by type or by name, one at a time, and leaves readable files alone", async () => {
    expect([["a.heic", ""], ["a.tif", "image/x-tiff"], ["a.bmp", "image/x-ms-bmp"], ["a.HEIC", "application/x-odd"]].map(([n, type]) => needsConvert(new File(["x"], n!, { type })))).toEqual([true, true, true, true]);
    expect([["a.png", "image/png"], ["a.heic", "image/jpeg"], ["a.mp4", "video/mp4"], ["a.txt", "text/plain"]].map(([n, type]) => needsConvert(new File(["x"], n!, { type })))).toEqual([false, false, false, false]);
    let open = 0, most = 0;
    vi.stubGlobal("fetch", vi.fn(async () => { most = Math.max(most, ++open); await new Promise((r) => setTimeout(r, 5)); open--; return new Response("x", { headers: { "content-type": "image/jpeg" } }); }));
    const out = await Promise.all([1, 2, 3, 4].map((n) => readablePicture(new File(["x"], `p${n}.heic`))));
    expect([most, out.map((f) => `${f.name} ${f.type}`)]).toEqual([1, [1, 2, 3, 4].map((n) => `p${n}.jpg image/jpeg`)]);
  });
  it("does not send a file the server would refuse for its size", async () => {
    expect(CONVERT_MAX_BYTES).toBe(CROP_MAX_SOURCE_BYTES);
    const fetcher = made("image/jpeg"), big = new File(["x"], "big.tif"); vi.stubGlobal("fetch", fetcher);
    Object.defineProperty(big, "size", { value: CONVERT_MAX_BYTES + 1 });
    await expect(readablePicture(big)).rejects.toThrow(/big\.tif.*100 MB/);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("refuses an answer that is not a picture", async () => {
    vi.stubGlobal("fetch", made("text/html")); await expect(readablePicture(new File(["x"], "a.heic"))).rejects.toThrow(/Could not convert a\.heic/);
    vi.stubGlobal("fetch", made("image/png", "")); await expect(readablePicture(new File(["x"], "a.heic"))).rejects.toThrow(/Could not convert/);
    vi.unstubAllGlobals();
  });
});
