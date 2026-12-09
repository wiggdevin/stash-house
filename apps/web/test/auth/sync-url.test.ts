// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(()=>{
  vi.stubEnv("STASH_AUTH_MODE","google");
  vi.stubEnv("STASH_WEB_PORT","5540");
  vi.stubEnv("STASH_SYNC_URL","ws://127.0.0.1:5541");
  vi.stubEnv("STASH_PUBLIC_ORIGIN","https://stash.example.test");
  vi.stubEnv("STASH_GOOGLE_CLIENT_ID","fixture");
  vi.stubEnv("STASH_GOOGLE_CLIENT_SECRET","fixture");
  vi.stubEnv("STASH_OWNER_EMAIL","owner@example.test");
  vi.resetModules();
});
afterEach(()=>vi.unstubAllEnvs());

// Both next build and next start read next.config; runtime auth boundaries use the same check.
it.each([undefined,""])("Google Next config refuses missing public sync URL (%s)",async value=>{
  vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL",value);
  await expect(import("../../next.config")).rejects.toThrow("NEXT_PUBLIC_STASH_SYNC_URL is required");
});
it.each(["ws://stash.example.test","https://stash.example.test","not a URL"])("Google Next config refuses unsafe public sync URL (%s)",async value=>{
  vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL",value);
  await expect(import("../../next.config")).rejects.toThrow(/NEXT_PUBLIC_STASH_SYNC_URL must/);
});
it.each(["wss://stash.example.test","ws://127.0.0.1:5541","ws://localhost:5541","ws://[::1]:5541"])("Google Next config accepts %s",async value=>{
  vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL",value);
  await expect(import("../../next.config")).resolves.toHaveProperty("default");
});
it("open Next config allows the local fallback",async()=>{
  vi.stubEnv("STASH_AUTH_MODE","open");
  vi.stubEnv("STASH_PUBLIC_ORIGIN",undefined);
  vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL",undefined);
  await expect(import("../../next.config")).resolves.toHaveProperty("default");
});
