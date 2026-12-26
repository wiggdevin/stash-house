import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SCROLL_RUNTIME_DIR } from "../runtime/hashes";
import { IOS_ICON_NAMES } from "./names";

export { IOS_ICON_NAMES } from "./names";
export const IOS_ICON_CLASS = "ios-icon";
export const IOS_ICON_HASH = "a42aa071915d1b8f135ee790f6dae197b115f39f858e19da41a5a9eca3efd6f4";
export const IOS_ICON_MEDIA = `f-ios-icons-${IOS_ICON_HASH.slice(0, 12)}.woff2`;
const FAMILY = "Stash iOS Icons";
export const iosIconFile = (): string => join(/*turbopackIgnore: true*/ dirname(SCROLL_RUNTIME_DIR), "icons", "ios-icons.woff2");

/** Emitted only for a site that uses the class. */
export const IOS_ICON_UTILITY = `@utility ${IOS_ICON_CLASS} {
  font-family: "${FAMILY}";
  font-style: normal;
  font-weight: 400;
  font-feature-settings: "liga";
  line-height: 1;
  letter-spacing: normal;
  text-transform: none;
  white-space: nowrap;
  direction: ltr;
  display: inline-block;
  flex-shrink: 0;
  width: 1em;
  height: 1em;
  overflow: hidden;
  user-select: none;
}`;
export const IOS_ICON_FACE = `
/* Icons: Framework7 Icons, MIT License, Copyright (c) 2016 Vladimir Kharlampidi

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE. */
@font-face {
  font-family: "${FAMILY}";
  src: url("media/${IOS_ICON_MEDIA}") format("woff2");
  font-style: normal;
  font-weight: 400;
  font-display: block;
}
`;

/** The font file, checked against its pinned hash, or an error that names it. */
export function verifiedIosIconFile(): string {
  const file = iosIconFile();
  if (createHash("sha256").update(readFileSync(file)).digest("hex") !== IOS_ICON_HASH) throw new Error("the icon font does not match its pinned hash");
  return file;
}

/** Up to three real names that share the most words with an unknown one. */
export function nearIconNames(name: string): string[] {
  const words = [...new Set(name.slice(0, 80).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean))];
  return [...IOS_ICON_NAMES].map((n) => ({ n, hits: words.filter((w) => n.split("_").includes(w)).length })).filter((x) => x.hits)
    .sort((a, b) => b.hits - a.hits || a.n.length - b.n.length || (a.n < b.n ? -1 : 1)).slice(0, 3).map((x) => x.n);
}
