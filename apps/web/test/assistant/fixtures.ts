import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function png(width = 1, height = 1): Uint8Array {
  const b = Buffer.alloc(45);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write("IHDR", 12, "ascii"); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  b.set([8, 6, 0, 0, 0], 24);
  Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]).copy(b, 33);
  return new Uint8Array(b);
}
export function gif(w: number, h: number): Uint8Array {
  const b = Buffer.alloc(14);
  b.write("GIF89a", 0, "ascii"); b.writeUInt16LE(w, 6); b.writeUInt16LE(h, 8); b[13] = 0x3b;
  return new Uint8Array(b);
}
export const jpeg = (w: number, h: number) =>
  new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 0x11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xff, 0xd9]);
export function webpVp8x(w: number, h: number): Uint8Array {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "ascii"); b.writeUInt32LE(22, 4); b.write("WEBPVP8X", 8, "ascii"); b.writeUInt32LE(10, 16); b.writeUIntLE(w - 1, 24, 3); b.writeUIntLE(h - 1, 27, 3);
  return new Uint8Array(b);
}
export interface Certs { ca: string; good: { key: string; cert: string }; other: { key: string; cert: string } }
export function makeCerts(): Certs {
  const dir = mkdtempSync(join(tmpdir(), "stash-asst-tls-"));
  const ssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  ssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=stash-test-ca"]);
  const leaf = (name: string) => {
    ssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`]);
    writeFileSync(join(dir, `${name}.ext`), `subjectAltName=DNS:${name}\n`);
    ssl(["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.pem`, "-days", "2", "-extfile", `${name}.ext`]);
    return { key: readFileSync(join(dir, `${name}.key`), "utf8"), cert: readFileSync(join(dir, `${name}.pem`), "utf8") };
  };
  return { ca: readFileSync(join(dir, "ca.pem"), "utf8"), good: leaf("img.test"), other: leaf("other.test") };
}
export type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
export const listen = async (server: http.Server | https.Server) => {
  await new Promise<void>((resolve) => server.listen(0, "::1", resolve));
  return (server.address() as AddressInfo).port;
};
export const httpServer = (h: Handler) => http.createServer(h);
export const httpsServer = (tls: { key: string; cert: string }, h: Handler) => https.createServer(tls, h);
