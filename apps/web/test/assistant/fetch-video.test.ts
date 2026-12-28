// @vitest-environment node
import type http from "node:http";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { UPLOAD_MAX_BYTES } from "@stash/schema";
import { FetchRefused, fetchPublicVideo, isBlockedAddress, type FetchDeps } from "@/assistant-server/fetch-image";
import { httpServer, listen } from "./fixtures";

const BODY = Buffer.from("pretend video bytes");
let server: http.Server, port = 0;
beforeAll(async () => {
  server = httpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://img.test"), send = (status: number, type: string, body: Buffer | string = "", h: Record<string, string> = {}) => void res.writeHead(status, { "content-type": type, ...h }).end(body);
    switch (url.pathname) {
      case "/a%20clip.mp4": return send(200, "video/mp4", BODY, { "content-length": String(BODY.length) });
      case "/page": case "/accounts/login": return send(200, "text/html; charset=utf-8", "<p>hello</p>");
      case "/private": return send(302, "text/plain", "", { location: "/accounts/login?next=/private" });
      case "/inside": return send(302, "text/plain", "", { location: "http://127.0.0.1/clip.mp4" });
      case "/huge": return send(200, "video/mp4", "", { "content-length": String(UPLOAD_MAX_BYTES + 1) });
      case "/slow": res.writeHead(200, { "content-type": "video/mp4" }); return void res.write(BODY);
      default: return send(Number(url.pathname.slice(1)) || 404, "text/plain");
    }
  });
  port = await listen(server);
});
afterAll(() => { server.closeAllConnections(); server.close(); });
const deps = (over: Partial<FetchDeps> = {}): FetchDeps => ({ resolve: async () => [{ address: "::1", family: 6 }], isBlocked: (ip) => ip !== "::1" && isBlockedAddress(ip), connectPort: () => port, ...over });
const refused = async (path: string, over?: Partial<FetchDeps>) => { try { await fetchPublicVideo(`http://img.test${path}`, deps(over)); } catch (e) { if (e instanceof FetchRefused) return [e.status, e.reason]; throw e; } return "accepted"; };

it("brings a video file with its name and says how much has arrived", async () => {
  const seen: (number | null)[] = [], got = await fetchPublicVideo("http://img.test/a%20clip.mp4", deps({ onProgress: (r) => seen.push(r) }));
  expect([Buffer.from(got.bytes).equals(BODY), got.name, seen.at(-1)]).toEqual([true, "a clip.mp4", 1]);
});
it("tells a sign-in from a web page and from anything else", async () => {
  expect(await Promise.all(["/401", "/403", "/private", "/page", "/404", "/huge"].map((p) => refused(p)))).toEqual([[502, "sign_in"], [502, "sign_in"], [422, "sign_in"], [422, "page"], [502, undefined], [413, undefined]]);
});
it("keeps the address checks of the image fetch, on every step", async () => {
  expect(await refused("/inside")).toEqual([422, undefined]);
  expect(await refused("/a%20clip.mp4", { resolve: async () => [{ address: "127.0.0.1", family: 4 }] })).toEqual([422, undefined]);
  await expect(fetchPublicVideo("file:///etc/hosts", deps())).rejects.toBeInstanceOf(FetchRefused);
});
it("ends when it takes too long, and when whoever asked stops it", async () => {
  expect(await refused("/slow", { deadlineMs: 150 })).toEqual([504, undefined]);
  const quit = new AbortController(), got = fetchPublicVideo("http://img.test/slow", deps({ signal: quit.signal })).catch((e: unknown) => e);
  setTimeout(() => quit.abort(new Error("stopped")), 100);
  expect(await got).toMatchObject({ message: "stopped" });
  const timer = vi.spyOn(globalThis, "setTimeout");
  try { await expect(fetchPublicVideo("http://img.test/slow", deps({ signal: quit.signal }))).rejects.toThrow("stopped"); expect(timer).not.toHaveBeenCalled(); } finally { timer.mockRestore(); }
});
