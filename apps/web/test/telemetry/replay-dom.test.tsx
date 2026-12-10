/**
 * N7 W6: replay masking over the REAL item views. Renders the saved-prompt detail with a synthetic private variable
 * name and the font-family detail with a synthetic item id, family name and file path, then runs the same functions
 * the recorder is configured with (REPLAY_MASKING, used by Telemetry.tsx) over every attribute, every <style> text
 * and every text node of the DOM. None of the synthetic strings may survive.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { StashItem } from "@stash/schema";
import { FIXTURES, KIND_RENDERERS } from "../kinds/helpers";
import { REPLAY_MASKING } from "@/lib/telemetry/privacy";

const VAR = "zqprivvar";
const FONT_ID = "it_zqfontitem";
const FAMILY = "Zqprivate Face";
const DIR = "zqmediadir";
const SECRETS = [VAR, FONT_ID, "zqfontitem", "Zqprivate", DIR];

afterEach(cleanup);

/** What replay would record from this DOM: attributes through maskAttributeFn, style text through scrubCss (the
 * before_send pass), other text through maskTextFn. */
function recorded(root: Element): string {
  const out: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      for (const a of Array.from(el.attributes)) out.push(`${a.name}=${REPLAY_MASKING.maskAttributeFn(a.name, a.value, el, location.origin)}`);
    } else if (node.nodeType === Node.TEXT_NODE) {
      const parent = node.parentElement;
      out.push(parent?.tagName === "STYLE" ? REPLAY_MASKING.scrubCss(node.textContent ?? "") : REPLAY_MASKING.maskTextFn(node.textContent ?? "", parent));
    }
    node.childNodes.forEach(walk);
  };
  walk(root);
  return out.join("\n");
}

function renderDetail(item: StashItem) {
  const { Detail } = KIND_RENDERERS[item.kind];
  return render(<Detail item={item as never} part={null} />).container;
}

it("a saved prompt's private variable name reaches no recorded attribute or text", () => {
  const base = FIXTURES.prompt;
  const item = { ...base, payload: { ...base.payload, text: `Write about {{${VAR}}}.`, variables: [{ name: VAR }] } } as StashItem;
  const dom = renderDetail(item);
  expect(dom.innerHTML).toContain(VAR); // the raw DOM does hold it (id, for, data-testid, placeholder, text)
  expect(dom.querySelector(`label[for]`)!.getAttribute("for")).toBe(dom.querySelector("input[id]")!.id);
  const out = recorded(dom);
  expect(out).not.toContain(VAR);
  // The label still points at its input in replay: both carry the same opaque token.
  const forToken = /\nfor=(x-r\d+)/.exec(out)?.[1];
  expect(forToken).toBeTruthy();
  expect(out).toContain(`id=${forToken}`);
});

it("a font item's id, family name and media path reach no recorded attribute, style or text", () => {
  const base = FIXTURES["font-family"];
  const file = base.payload.files[0]!;
  const item = {
    ...base, id: FONT_ID, title: FAMILY,
    payload: { ...base.payload, family: FAMILY, cssFamily: FAMILY, files: [{ ...file, media: { ...file.media, path: `fonts/${DIR}/face.ttf` } }] },
  } as StashItem;
  const dom = renderDetail(item);
  const raw = dom.innerHTML;
  for (const s of [FONT_ID, FAMILY, DIR]) expect(raw, s).toContain(s); // present before masking
  const out = recorded(dom);
  for (const s of SECRETS) expect(out, s).not.toContain(s);
  expect(out).toMatch(/font-family:"x-f\d+"/); // the @font-face rule is still there, with an opaque family
});
