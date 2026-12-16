import { loopbackHostHeader } from "@stash/schema";
import { PERSONAL_WORKSPACE_ID } from "@stash/data";
import { telemetry } from "../../../../packages/data/src/telemetry";
export { telemetry };

// Telemetry must never interrupt a tool, a transaction or run cleanup.
export function record<T>(write: (log: ReturnType<typeof telemetry>) => T, workspace = PERSONAL_WORKSPACE_ID) {
  try { return write(telemetry(workspace)); }
  catch { console.warn("[agent] telemetry unavailable"); return null; }
}

export function localLogHost(host: string|null) {
  return !!host && loopbackHostHeader(host);
}
