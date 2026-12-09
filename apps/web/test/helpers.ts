import { ITEM_KINDS, type ItemSummary } from "@stash/schema";
export { ITEM_KINDS };

export function FIXTURES_SUMMARY_SAFE(): ItemSummary {
  return {
    id: "t1",
    kind: "image",
    title: "Test",
    summary: null,
    tags: [],
    colors: [],
    boards: [],
    cover: { media: { root: "library", path: "packets/x/cover.png" }, width: 400, height: 500 },
    playable: null,
    source: "test",
    sourceUrl: null,
    packetType: null,
    assetCount: 0,
    typefaces: [],
    hasPrompt: false,
    commercialUse: false,
    origin: "library",
  };
}
