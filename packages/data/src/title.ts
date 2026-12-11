/**
 * Conversation titles (W1-C fix batch 1, NIT 1): the one cleaner the store, the rename route and the dock share.
 * C0 and C1 controls become spaces; zero-width, bidi and other invisible format characters go; whitespace folds to one
 * space; at most 80 characters. "" means the title is blank. No imports, so the browser bundle can use it.
 */
const CONTROLS = /[\u0000-\u001F\u007F-\u009F]/g;
const INVISIBLE = /[​-‏‪-‮⁠-⁩﻿]/g;
export const cleanTitle = (title: string): string =>
  title.replace(CONTROLS, " ").replace(INVISIBLE, "").replace(/\s+/g, " ").trim().slice(0, 80);
