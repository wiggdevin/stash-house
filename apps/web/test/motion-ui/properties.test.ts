import { expect, it } from "vitest";
import { buildPreview } from "@/motion-ui/preview";
import { properties } from "@/motion-ui/properties";
import { toggles } from "../../../../packages/maker/test/fixtures/motion-studio";

it("edits the words of an owned part as they show, at rest, while the playhead is in one of its states", () => {
  const spec = toggles();
  spec.brand = { name: "Acme", colors: {}, fonts: {} };
  spec.html = spec.html.replace('aria-label="One"></button>', 'aria-label="One"></button><p data-part="word">Off</p>');
  spec.styles.word = { width: 60, height: 20 };
  spec.fit = { word: { mode: "shrink" } };
  spec.tracks.push({ id: "say", target: { part: "word" }, prop: "text", keys: [{ t: 0, v: "Acme off" }, { t: 800, v: "{brand.name} on" }], source: { status: "estimated" } });
  spec.interactions[1]!.owns = ["one", "word"];
  const row = properties(buildPreview({ spec, urls: {} }), ["word"], 1000).find(r => r.id === "copy-word")!;
  expect(row.fields[0]!.value).toBe("Acme off");
  // The words at rest have the name typed out, and those of the state are linked to the brand.
  expect(row.edit(["Acme no"])).toMatchObject({ op: "copy", target: { part: "word" }, value: "Acme no" });
});
