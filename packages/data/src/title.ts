const CONTROLS = /[\u0000-\u001F\u007F-\u009F]/g;
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
export const cleanTitle = (title: string): string =>
  title.replace(CONTROLS, " ").replace(INVISIBLE, "").replace(/\s+/g, " ").trim().slice(0, 80);
