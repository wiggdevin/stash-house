/** Google-mode restart maintenance is not part of a request, and never uses the old canvas peer. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.STASH_AUTH_MODE !== "google" ||
      process.env.NEXT_PHASE === "phase-production-build") return;
  const { getIdentityStore, recoverJobsBeforeServing } = await import("@stash/data");
  recoverJobsBeforeServing(getIdentityStore());
}
