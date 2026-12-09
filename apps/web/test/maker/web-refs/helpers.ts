/** Shared by the web-reference tests: recorded Awwwards fixtures (trimmed, MIT) and fake responses. Nothing goes online. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const fixture = (name: string) => readFileSync(resolve(process.cwd(), "test/maker/web-refs/fixtures", name), "utf8");
export const LISTING = () => fixture("listing.html");
export const DETAIL = () => fixture("detail.html");
export const DETAIL_2026_12 = () => fixture("detail-2026-12.html");

/** A minimal complete JPEG (SOF0 header only) that inspectImage reads as `w` x `h`, padded to `size` bytes. */
export function jpeg(w = 880, h = 660, size = 256): Uint8Array {
  const head = [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255];
  const b = new Uint8Array(Math.max(size, head.length + 2));
  b.set(head);
  b.set([0xff, 0xd9], b.length - 2);
  return b;
}

export function html(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", ...headers } });
}

export function image(bytes: Uint8Array, type = "image/jpeg", status = 200, headers: Record<string, string> = {}): Response {
  return new Response(Buffer.from(bytes), { status, headers: { "content-type": type, ...headers } });
}
