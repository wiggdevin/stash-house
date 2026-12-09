/** Provider registry (owner: Agent-A). STASH_GEN_PROVIDER picks one; tests always get mock. */
import type { GenProvider } from "@stash/schema";
import { higgsfieldProvider } from "./higgsfield";
import { kieProvider } from "./kie";
import { mockProvider } from "./mock";
import type { ImageProvider } from "./types";

export function getProvider(name: GenProvider): ImageProvider {
  switch (name) {
    case "mock":
      return mockProvider;
    case "higgsfield":
      return higgsfieldProvider;
    case "kie":
      return kieProvider;
  }
}

export type { ImageProvider, ProviderResult } from "./types";
export { ProviderError } from "./types";
