// @vitest-environment node
/**
 * Review item 11: the app guide's parallel-runs line states the fenced-run cap in words. FENCED_RUNS_MAX lives here in
 * apps/web, so this test reads the guide's source as text (no import across packages) and checks the number.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOOP_ROUNDS_MAX, LOOP_SEATS_MAX } from "@stash/schema";
import { FENCED_RUNS_MAX } from "@/agent-server/fence";

const guide = readFileSync(fileURLToPath(new URL("../../../../../packages/agent/src/app-guide.ts", import.meta.url)), "utf8");
const WORDS = ["zero", "one", "two", "three", "four", "five"];

describe("app guide: parallel runs", () => {
  it("states the fenced-run cap that fence.ts enforces", () => {
    expect(guide).toContain(`Up to ${WORDS[FENCED_RUNS_MAX]} such runs work on ${WORDS[FENCED_RUNS_MAX]} frames of one canvas at once`);
  });
});

describe("app guide: design loop", () => {
  it("states the seat and round limits of the loop schema", () => {
    expect(guide).toContain(`two or ${WORDS[LOOP_SEATS_MAX]} chat models as seats`);
    expect(guide).toContain(`for up to ${WORDS[LOOP_ROUNDS_MAX]} rounds`);
  });
});
