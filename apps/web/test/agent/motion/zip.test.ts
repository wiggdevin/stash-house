// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { zipFiles } from "@/lib/zip";
import { removeTemps, temp } from "./kit";

afterEach(removeTemps);

it("makes an archive that other programs open, with the same bytes in it", () => {
  const dir = temp(), media = new Uint8Array(70_000).map((_, i) => (i * 7) % 256), zip = Buffer.concat(zipFiles([{ path: "Piece.tsx", content: "export const é = 1;\n" }, { path: "public/motion/piece/slot-photo.png", content: media }, { path: "public/größe.txt", content: "" }]));
  writeFileSync(join(dir, "a.zip"), zip); mkdirSync(join(dir, "out"));
  // Python checks each file against its checksum and reads the names as UTF-8.
  const names = execFileSync("python3", ["-I", "-c", "import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nz.extractall(sys.argv[2])\nsys.stdout.buffer.write('|'.join(z.namelist()).encode())", join(dir, "a.zip"), join(dir, "out")]).toString();
  expect(names).toBe("Piece.tsx|public/motion/piece/slot-photo.png|public/größe.txt");
  expect(readFileSync(join(dir, "out", "Piece.tsx"), "utf8")).toBe("export const é = 1;\n");
  expect(readFileSync(join(dir, "out", "public/motion/piece/slot-photo.png")).equals(Buffer.from(media))).toBe(true);
});
it("refuses a path that leaves the folder, and one that is there twice", () => {
  for (const path of ["", "/etc/x", "../x", "a/../../x", "a\\b", "a/."]) expect(() => zipFiles([{ path, content: "" }]), path).toThrow("plain path");
  expect(() => zipFiles([{ path: "a", content: "" }, { path: "a", content: "" }])).toThrow("plain path");
});
