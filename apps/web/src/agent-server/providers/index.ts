import type { GenProvider } from "@stash/schema";
import { codexProvider } from "./codex";
import { higgsfieldProvider } from "./higgsfield";
import { kieProvider } from "./kie";
import { mockProvider } from "./mock";
import type { ImageProvider } from "./types";

const PROVIDERS: Record<GenProvider, ImageProvider> = { mock: mockProvider, higgsfield: higgsfieldProvider, kie: kieProvider, codex: codexProvider };
export const getProvider = (name: GenProvider): ImageProvider => PROVIDERS[name];

export type { ImageProvider, ProviderResult } from "./types";
export { ProviderError } from "./types";
