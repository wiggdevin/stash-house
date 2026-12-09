/**
 * The shipped manifest (slice 2x, integrator decision 2F-a): Chrome 121 or later, the capture-region command, hover
 * hosts only as optional permissions, and a build target that matches the minimum version.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
const build = readFileSync(new URL("../build.mjs", import.meta.url), "utf8");

test("needs Chrome 121 and builds for it", () => {
  assert.equal(manifest.minimum_chrome_version, "121");
  assert.match(build, /target: "chrome121"/);
});

test("declares the capture-region command and keeps hover hosts optional", () => {
  assert.ok(manifest.commands["capture-region"]);
  assert.deepEqual(manifest.optional_host_permissions, ["https://*/*"]);
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);
});
