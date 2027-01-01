import type { ComponentArtifact } from "@stash/schema";

export const SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:";

export type PropFieldKind = "string" | "number" | "boolean" | "color" | "enum" | "json";

export interface PropFieldDescriptor {
  key: string;
  label: string;
  kind: PropFieldKind;
  description?: string;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  defaultValue?: unknown;
}

export interface SandboxDocOptions {
  channelId?: string;
}

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const COLOR_KEY_RE = /(?:color|bg|background|fill|stroke|accent|tint|hex|border|foreground)/i;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isSafePropKey(key: string): boolean {
  return key.length > 0 && key.length <= 120 && !DANGEROUS_KEYS.has(key);
}

export function sanitizePropsRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (isSafePropKey(k) && v !== undefined) out[k] = v;
  }
  return out;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeStyleClose(css: string): string {
  return css.replace(/<\/style/gi, "<\\/style");
}

function escapeScriptClose(js: string): string {
  return js.replace(/<\/script/gi, "<\\/script");
}

function formatPropLabel(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/^\w/, (c) => c.toUpperCase());
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function numOrUndef(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function extractPropFields(
  propsSchema: Record<string, unknown> | undefined,
  defaultProps: Record<string, unknown> | undefined,
  currentProps: Record<string, unknown> | undefined,
): PropFieldDescriptor[] {
  const fields = new Map<string, PropFieldDescriptor>();
  const schemaProps = isRecord(propsSchema?.properties)
    ? (propsSchema.properties as Record<string, unknown>)
    : isRecord(propsSchema) && !("type" in propsSchema && propsSchema.type === "object" && !propsSchema.properties)
      ? Object.fromEntries(
          Object.entries(propsSchema).filter(
            ([k]) => !["type", "$schema", "title", "description", "required", "additionalProperties"].includes(k),
          ),
        )
      : {};

  const allKeys = new Set<string>([
    ...Object.keys(schemaProps),
    ...Object.keys(defaultProps ?? {}),
    ...Object.keys(currentProps ?? {}),
  ]);

  for (const key of allKeys) {
    if (!isSafePropKey(key)) continue;
    const rawSpec = schemaProps[key];
    const spec = isRecord(rawSpec) ? rawSpec : typeof rawSpec === "string" ? { type: rawSpec } : {};
    const sample = currentProps?.[key] !== undefined ? currentProps[key] : spec.default !== undefined ? spec.default : defaultProps?.[key];
    const label = typeof spec.title === "string" && spec.title.trim() ? spec.title.trim() : formatPropLabel(key);
    const description = typeof spec.description === "string" ? spec.description : undefined;

    if (Array.isArray(spec.enum) && spec.enum.length > 0 && spec.enum.every((x) => typeof x === "string" || typeof x === "number")) {
      fields.set(key, {
        key,
        label,
        kind: "enum",
        description,
        options: spec.enum.map(String),
        defaultValue: defaultProps?.[key] ?? spec.default,
      });
      continue;
    }

    const declaredType = typeof spec.type === "string" ? spec.type.toLowerCase() : undefined;
    const format = typeof spec.format === "string" ? spec.format.toLowerCase() : undefined;

    if (declaredType === "boolean" || (declaredType === undefined && typeof sample === "boolean")) {
      fields.set(key, { key, label, kind: "boolean", description, defaultValue: defaultProps?.[key] ?? spec.default });
      continue;
    }

    if (
      declaredType === "number" ||
      declaredType === "integer" ||
      (declaredType === undefined && typeof sample === "number")
    ) {
      const min = numOrUndef(spec.minimum ?? spec.min);
      const max = numOrUndef(spec.maximum ?? spec.max);
      const step = numOrUndef(spec.step ?? spec.multipleOf) ?? (declaredType === "integer" ? 1 : undefined);
      fields.set(key, {
        key,
        label,
        kind: "number",
        description,
        min,
        max,
        step,
        defaultValue: defaultProps?.[key] ?? spec.default,
      });
      continue;
    }

    if (
      declaredType === "color" ||
      format === "color" ||
      (typeof sample === "string" && HEX_COLOR_RE.test(sample.trim())) ||
      (COLOR_KEY_RE.test(key) && (sample === undefined || typeof sample === "string"))
    ) {
      fields.set(key, { key, label, kind: "color", description, defaultValue: defaultProps?.[key] ?? spec.default });
      continue;
    }

    if (
      declaredType === "array" ||
      declaredType === "object" ||
      (declaredType === undefined && sample !== undefined && sample !== null && typeof sample === "object")
    ) {
      fields.set(key, { key, label, kind: "json", description, defaultValue: defaultProps?.[key] ?? spec.default });
      continue;
    }

    fields.set(key, { key, label, kind: "string", description, defaultValue: defaultProps?.[key] ?? spec.default });
  }

  return [...fields.values()];
}

export function formatExportSource(artifact: Pick<ComponentArtifact, "title" | "runtime" | "code" | "css">): string {
  const css = artifact.css?.trim() ?? "";
  if (artifact.runtime === "html") {
    return css ? `<style>\n${css}\n</style>\n\n${artifact.code}` : artifact.code;
  }
  if (artifact.runtime === "react") {
    return css ? `/* Styles for ${artifact.title} */\n/*\n${css}\n*/\n\n${artifact.code}` : artifact.code;
  }
  return css ? `/* CSS */\n${css}\n\n/* Declarative Spec */\n${artifact.code}` : artifact.code;
}

// ---------------------------------------------------------------------------
// Lightweight JSX -> React.createElement transpiler (host-side, no eval in CSP)
// ---------------------------------------------------------------------------

const JSX_PRECEDING_KEYWORDS = new Set([
  "return",
  "yield",
  "await",
  "case",
  "default",
  "else",
  "throw",
  "of",
  "in",
  "typeof",
  "void",
  "delete",
  "new",
]);

function canStartJsx(code: string, pos: number): boolean {
  let i = pos - 1;
  while (i >= 0 && /\s/.test(code[i]!)) i--;
  if (i < 0) return true;
  const ch = code[i]!;
  if ("([{,;:?=!&|+-*/%^~>".includes(ch)) {
    if (ch === "+" && code[i - 1] === "+") return false;
    if (ch === "-" && code[i - 1] === "-") return false;
    return true;
  }
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let start = i;
    while (start > 0 && /[A-Za-z0-9_$]/.test(code[start - 1]!)) start--;
    const word = code.slice(start, i + 1);
    return JSX_PRECEDING_KEYWORDS.has(word);
  }
  return false;
}

function isJsxOpeningAt(code: string, pos: number): boolean {
  if (code[pos] !== "<") return false;
  if (!canStartJsx(code, pos)) return false;
  const next = code[pos + 1];
  if (next === ">") return true; // Fragment <>
  if (!next || !/[A-Za-z_$]/.test(next)) return false;
  let j = pos + 1;
  while (j < code.length && /[A-Za-z0-9_$.:-]/.test(code[j]!)) j++;
  const after = code[j];
  return after === ">" || after === "/" || (after !== undefined && /\s/.test(after));
}

function readBalancedBraces(code: string, start: number): { content: string; end: number } {
  // start points to '{'
  let depth = 0;
  let i = start;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringOrTemplate(code, i);
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      i = code.indexOf("\n", i);
      if (i === -1) return { content: code.slice(start + 1), end: code.length };
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const endComment = code.indexOf("*/", i + 2);
      i = endComment === -1 ? code.length : endComment + 2;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { content: code.slice(start + 1, i), end: i + 1 };
    }
    i++;
  }
  return { content: code.slice(start + 1), end: code.length };
}

function skipStringOrTemplate(code: string, start: number): number {
  const quote = code[start]!;
  let i = start + 1;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && code[i + 1] === "{") {
      const { end } = readBalancedBraces(code, i + 1);
      i = end;
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return code.length;
}

function cleanJsxText(raw: string): string {
  if (!raw.includes("\n")) return raw;
  const lines = raw.split("\n");
  const cleaned: string[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    let line = lines[idx]!;
    if (idx > 0) line = line.replace(/^[ \t]+/, "");
    if (idx < lines.length - 1) line = line.replace(/[ \t]+$/, "");
    if (line.length > 0) cleaned.push(line);
  }
  return cleaned.join(" ");
}

function parseJsxElement(code: string, start: number): { out: string; end: number } | null {
  if (code[start] !== "<") return null;
  let i = start + 1;
  let tag = "";
  let isFragment = false;

  if (code[i] === ">") {
    isFragment = true;
    i++;
  } else {
    const nameStart = i;
    while (i < code.length && /[A-Za-z0-9_$.:-]/.test(code[i]!)) i++;
    tag = code.slice(nameStart, i);
    if (!tag) return null;
  }

  const propParts: Array<{ spread?: string; key?: string; value?: string }> = [];
  let selfClosing = false;

  if (!isFragment) {
    while (i < code.length) {
      while (i < code.length && /\s/.test(code[i]!)) i++;
      if (i >= code.length) return null;
      if (code[i] === "/" && code[i + 1] === ">") {
        selfClosing = true;
        i += 2;
        break;
      }
      if (code[i] === ">") {
        i++;
        break;
      }
      if (code[i] === "{") {
        const { content, end } = readBalancedBraces(code, i);
        i = end;
        const trimmed = content.trim();
        if (trimmed.startsWith("...")) {
          propParts.push({ spread: transformJsxCode(trimmed.slice(3).trim()) });
        }
        continue;
      }
      const attrStart = i;
      while (i < code.length && /[A-Za-z0-9_:-]/.test(code[i]!)) i++;
      const attrName = code.slice(attrStart, i);
      if (!attrName) return null;
      while (i < code.length && /\s/.test(code[i]!)) i++;
      if (code[i] !== "=") {
        propParts.push({ key: attrName, value: "true" });
        continue;
      }
      i++; // skip '='
      while (i < code.length && /\s/.test(code[i]!)) i++;
      if (code[i] === '"' || code[i] === "'") {
        const endStr = skipStringOrTemplate(code, i);
        propParts.push({ key: attrName, value: code.slice(i, endStr) });
        i = endStr;
      } else if (code[i] === "{") {
        const { content, end } = readBalancedBraces(code, i);
        propParts.push({ key: attrName, value: `(${transformJsxCode(content)})` });
        i = end;
      } else {
        return null;
      }
    }
  }

  const children: string[] = [];
  if (!selfClosing) {
    let textStart = i;
    const flushText = (endIdx: number) => {
      if (endIdx <= textStart) return;
      const cleaned = cleanJsxText(code.slice(textStart, endIdx));
      if (cleaned.length > 0) children.push(JSON.stringify(cleaned));
    };

    while (i < code.length) {
      if (code[i] === "<" && code[i + 1] === "/") {
        flushText(i);
        i += 2;
        const closeStart = i;
        while (i < code.length && code[i] !== ">") i++;
        const closeTag = code.slice(closeStart, i).trim();
        if (code[i] === ">") i++;
        if (isFragment ? closeTag === "" : closeTag === tag) {
          break;
        }
        break;
      }
      if (code[i] === "{") {
        flushText(i);
        const { content, end } = readBalancedBraces(code, i);
        const expr = content.trim();
        // Skip JSX comments {/* ... */}
        if (expr.length > 0 && !(expr.startsWith("/*") && expr.endsWith("*/"))) {
          children.push(transformJsxCode(expr));
        }
        i = end;
        textStart = i;
        continue;
      }
      if (code[i] === "<") {
        flushText(i);
        const child = parseJsxElement(code, i);
        if (child) {
          children.push(child.out);
          i = child.end;
          textStart = i;
          continue;
        }
      }
      i++;
    }
  }

  const tagExpr = isFragment
    ? "React.Fragment"
    : /^[a-z]/.test(tag) && !tag.includes(".")
      ? JSON.stringify(tag)
      : tag;

  let propsExpr = "null";
  if (propParts.length > 0) {
    const hasSpread = propParts.some((p) => p.spread !== undefined);
    if (!hasSpread) {
      const pairs = propParts.map((p) => `${JSON.stringify(p.key!)}: ${p.value}`);
      propsExpr = `{ ${pairs.join(", ")} }`;
    } else {
      const chunks: string[] = [];
      let currentPairs: string[] = [];
      const flushPairs = () => {
        if (currentPairs.length) {
          chunks.push(`{ ${currentPairs.join(", ")} }`);
          currentPairs = [];
        }
      };
      for (const p of propParts) {
        if (p.spread !== undefined) {
          flushPairs();
          chunks.push(p.spread);
        } else {
          currentPairs.push(`${JSON.stringify(p.key!)}: ${p.value}`);
        }
      }
      flushPairs();
      propsExpr = `Object.assign({}, ${chunks.join(", ")})`;
    }
  }

  const args = [tagExpr, propsExpr, ...children].join(", ");
  return { out: `React.createElement(${args})`, end: i };
}

function transformJsxCode(code: string): string {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = skipStringOrTemplate(code, i);
      out += code.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i);
      const end = nl === -1 ? code.length : nl + 1;
      out += code.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const endC = code.indexOf("*/", i + 2);
      const end = endC === -1 ? code.length : endC + 2;
      out += code.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "<" && isJsxOpeningAt(code, i)) {
      const parsed = parseJsxElement(code, i);
      if (parsed) {
        out += parsed.out;
        i = parsed.end;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

export function transpileLightJsx(source: string): string {
  // Strip ESM imports (React & hooks are pre-bound in sandbox scope)
  let code = source.replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["']\s*;?\s*$/gm, "");
  code = code.replace(/^\s*import\s+["'][^"']+["']\s*;?\s*$/gm, "");

  // Capture default or named component export
  let hasDefaultExport = false;
  code = code.replace(/export\s+default\s+function\s+([A-Za-z_$][A-Za-z0-9_$]*)/, (_m, name: string) => {
    hasDefaultExport = true;
    return `function ${name}`;
  });
  if (hasDefaultExport) {
    const fnMatch = /\bexport\s+default\s+function\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(source);
    if (fnMatch) code += `\nvar __STASH_COMPONENT__ = ${fnMatch[1]};`;
  } else if (/\bexport\s+default\s+/.test(code)) {
    code = code.replace(/\bexport\s+default\s+/, "var __STASH_COMPONENT__ = ");
  } else {
    code = code.replace(/\bexport\s+(?=(?:function|const|let|var|class)\b)/g, "");
  }

  try {
    return transformJsxCode(code);
  } catch {
    return code;
  }
}

// ---------------------------------------------------------------------------
// Sandbox HTML Document Builder
// ---------------------------------------------------------------------------

function buildBridgeScript(
  artifact: Pick<ComponentArtifact, "id" | "title" | "runtime" | "version">,
  props: Record<string, unknown>,
  channelId: string,
): string {
  const safeProps = safeInlineJson(sanitizePropsRecord(props));
  const safeMeta = safeInlineJson({
    id: artifact.id,
    title: artifact.title,
    runtime: artifact.runtime,
    version: artifact.version,
  });
  const safeChannel = safeInlineJson(channelId);
  const safeArtifactId = safeInlineJson(artifact.id);

  return `(function(){
  var CHANNEL_ID = ${safeChannel};
  var ARTIFACT_ID = ${safeArtifactId};
  var listeners = [];
  window.STASH_ARTIFACT = ${safeMeta};
  window.STASH_PROPS = ${safeProps};

  // A sideways slide nothing here can take must not become the browser's Back.
  window.addEventListener("wheel", function (e) {
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    for (var n = e.target; n && n.nodeType === 1; n = n.parentElement) {
      var max = n.scrollWidth - n.clientWidth;
      if (max > 0 && (e.deltaX > 0 ? n.scrollLeft < max - 0.5 : n.scrollLeft > 0) && (n === document.scrollingElement || /auto|scroll/.test(getComputedStyle(n).overflowX))) return;
    }
    e.preventDefault();
  }, { passive: false, capture: true });

  function cloneProps(obj) {
    var out = {};
    if (obj && typeof obj === "object") {
      var keys = Object.keys(obj);
      for (var i = 0; i < keys.length; i++) out[keys[i]] = obj[keys[i]];
    }
    return out;
  }

  function notify() {
    var snap = cloneProps(window.STASH_PROPS);
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](snap); } catch (err) { reportError(err); }
    }
  }

  function post(msg) {
    try {
      if (window.parent && window.parent !== window) {
        msg.source = "stash-widget";
        msg.channelId = CHANNEL_ID;
        msg.artifactId = ARTIFACT_ID;
        window.parent.postMessage(msg, "*");
      }
    } catch (_) {}
  }

  function reportError(err) {
    var text = err && err.message ? String(err.message) : String(err || "Widget runtime error");
    post({ type: "error", message: text });
    var el = document.getElementById("stash-sandbox-error");
    if (!el) {
      el = document.createElement("div");
      el.id = "stash-sandbox-error";
      el.style.cssText = "margin:8px;padding:8px 10px;border-radius:8px;border:1px solid rgba(248,113,113,.35);background:rgba(127,29,29,.35);color:#fecaca;font:12px/1.4 ui-monospace,monospace;white-space:pre-wrap;";
      document.body.appendChild(el);
    }
    el.textContent = text;
  }

  window.stashWidget = {
    getProps: function() { return cloneProps(window.STASH_PROPS); },
    setProp: function(key, value) {
      if (typeof key !== "string" || !key || key === "__proto__" || key === "constructor" || key === "prototype") return;
      var next = cloneProps(window.STASH_PROPS);
      next[key] = value;
      window.STASH_PROPS = next;
      notify();
      post({ type: "setProp", key: key, value: value });
    },
    setProps: function(patch) {
      if (!patch || typeof patch !== "object") return;
      var next = cloneProps(window.STASH_PROPS);
      var keys = Object.keys(patch);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        next[k] = patch[k];
      }
      window.STASH_PROPS = next;
      notify();
      post({ type: "setProps", props: patch });
    },
    emit: function(event, payload) {
      post({ type: "emit", event: String(event || ""), payload: payload });
    },
    onProps: function(fn) {
      if (typeof fn !== "function") return function() {};
      listeners.push(fn);
      return function() {
        var idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    }
  };

  window.addEventListener("message", function(ev) {
    if (!ev || ev.source !== window.parent) return;
    var d = ev.data;
    if (!d || typeof d !== "object" || d.source !== "stash-host") return;
    if (typeof d.channelId !== "string" || d.channelId !== CHANNEL_ID) return;
    if (d.type === "props" && d.props && typeof d.props === "object") {
      window.STASH_PROPS = cloneProps(d.props);
      notify();
    }
  });

  function sendInteractAck(ev, commandId, ok, tagName, error) {
    var msg = {
      source: "stash-widget",
      channelId: CHANNEL_ID,
      artifactId: ARTIFACT_ID,
      type: "preview-interact-ack",
      commandId: commandId,
      ok: Boolean(ok)
    };
    if (tagName) msg.tagName = tagName;
    if (error) msg.error = String(error);
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(msg, "*");
      } else if (ev && ev.source && typeof ev.source.postMessage === "function") {
        ev.source.postMessage(msg, "*");
      } else if (typeof window.postMessage === "function") {
        window.postMessage(msg, "*");
      }
    } catch (_) {}
  }

  window.addEventListener("message", function(ev) {
    if (!ev || ev.source !== window.parent) return;
    var d = ev.data;
    if (!d || typeof d !== "object" || d.type !== "stash:preview-interact") return;
    if (typeof d.channelId !== "string" || d.channelId !== CHANNEL_ID) return;
    var commandId = d.commandId;
    var action = d.action;
    try {
      if (action === "resize") {
        var resizeEl = null;
        if (typeof d.selector === "string" && d.selector) {
          resizeEl = document.querySelector(d.selector);
          if (!resizeEl) {
            sendInteractAck(ev, commandId, false, undefined, "Selector not found: " + d.selector);
            return;
          }
          if (typeof d.width === "number" && isFinite(d.width)) resizeEl.style.width = d.width + "px";
          if (typeof d.height === "number" && isFinite(d.height)) resizeEl.style.height = d.height + "px";
        } else {
          resizeEl = document.getElementById("stash-root") || document.body || document.documentElement;
        }
        try { window.dispatchEvent(new Event("resize")); } catch (_) {}
        sendInteractAck(ev, commandId, true, resizeEl ? resizeEl.tagName : "WINDOW");
        return;
      }

      var target = null;
      if (typeof d.selector === "string" && d.selector) {
        target = document.querySelector(d.selector);
        if (!target) {
          sendInteractAck(ev, commandId, false, undefined, "Selector not found: " + d.selector);
          return;
        }
      } else if (typeof d.x === "number" && isFinite(d.x) && typeof d.y === "number" && isFinite(d.y)) {
        if (typeof document.elementFromPoint === "function") {
          target = document.elementFromPoint(d.x, d.y);
        }
        if (!target) {
          target = action === "scroll"
            ? (document.scrollingElement || document.documentElement || document.body)
            : (document.getElementById("stash-root") || document.body);
        }
      } else {
        target = action === "scroll"
          ? (document.scrollingElement || document.documentElement || document.body)
          : (document.getElementById("stash-root") || document.body || document.documentElement);
      }

      if (!target) {
        sendInteractAck(ev, commandId, false, undefined, "No target element found");
        return;
      }

      var rect = typeof target.getBoundingClientRect === "function"
        ? target.getBoundingClientRect()
        : { left: 0, top: 0, width: 0, height: 0 };
      var cx = typeof d.x === "number" && isFinite(d.x) ? d.x : rect.left + rect.width / 2;
      var cy = typeof d.y === "number" && isFinite(d.y) ? d.y : rect.top + rect.height / 2;

      if (action === "hover") {
        if (typeof PointerEvent === "function") {
          target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
          target.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false, cancelable: false, clientX: cx, clientY: cy }));
        } else {
          target.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        }
        target.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        target.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, cancelable: false, clientX: cx, clientY: cy }));
        target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
      } else if (action === "click") {
        if (typeof PointerEvent === "function") {
          target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        }
        target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        if (typeof PointerEvent === "function") {
          target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        }
        target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        if (typeof target.click === "function") {
          target.click();
        } else {
          target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        }
      } else if (action === "type") {
        var text = d.text !== undefined && d.text !== null ? String(d.text) : "";
        if (typeof target.focus === "function") target.focus();
        var tag = String(target.tagName || "").toUpperCase();
        if (tag === "INPUT" || tag === "TEXTAREA") {
          var proto = Object.getPrototypeOf(target);
          var desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
          if (desc && typeof desc.set === "function") desc.set.call(target, text);
          else target.value = text;
          target.dispatchEvent(new Event("input", { bubbles: true }));
          target.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (tag === "SELECT") {
          target.value = text;
          target.dispatchEvent(new Event("input", { bubbles: true }));
          target.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (target.isContentEditable) {
          target.textContent = text;
          target.dispatchEvent(new Event("input", { bubbles: true }));
        }
        var lastKey = text.length ? text.charAt(text.length - 1) : "Unidentified";
        target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: lastKey }));
        target.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: lastKey }));
      } else if (action === "scroll") {
        var sx = typeof d.x === "number" && isFinite(d.x) ? d.x : 0;
        var sy = typeof d.y === "number" && isFinite(d.y) ? d.y : 0;
        if (typeof d.selector === "string" && d.selector) {
          if (typeof target.scrollBy === "function") {
            try { target.scrollBy(sx, sy); } catch (_) { target.scrollLeft = sx; target.scrollTop = sy; }
          } else if (typeof target.scrollTo === "function") {
            try { target.scrollTo(sx, sy); } catch (_) { target.scrollLeft = sx; target.scrollTop = sy; }
          } else {
            target.scrollLeft = sx;
            target.scrollTop = sy;
          }
        } else {
          if (typeof window.scrollBy === "function") {
            try { window.scrollBy(sx, sy); } catch (_) {}
          } else if (typeof window.scrollTo === "function") {
            try { window.scrollTo(sx, sy); } catch (_) {}
          }
          try {
            if ("scrollLeft" in target) target.scrollLeft = sx;
            if ("scrollTop" in target) target.scrollTop = sy;
          } catch (_) {}
        }
        target.dispatchEvent(new Event("scroll", { bubbles: true }));
      } else {
        sendInteractAck(ev, commandId, false, undefined, "Unsupported action: " + String(action));
        return;
      }

      sendInteractAck(ev, commandId, true, target.tagName);
    } catch (err) {
      sendInteractAck(ev, commandId, false, undefined, err && err.message ? err.message : String(err));
    }
  });

  window.addEventListener("error", function(ev) { reportError(ev.error || ev.message); });
  window.addEventListener("unhandledrejection", function(ev) { reportError(ev.reason); });
  window.__stashReportError = reportError;
})();`;
}

const MICRO_REACT_RUNTIME = `(function(){
  var SVG_TAGS = { svg:1, path:1, circle:1, rect:1, line:1, polyline:1, polygon:1, ellipse:1, g:1, defs:1,
    linearGradient:1, radialGradient:1, stop:1, text:1, tspan:1, clipPath:1, mask:1 };
  var UNITLESS = /^(opacity|zIndex|fontWeight|lineHeight|flex|flexGrow|flexShrink|order|scale)$/;
  var Fragment = Symbol("Fragment");
  var rootComponent = null, rootContainer = null, rootInst = null;
  var currentInst = null, hookIdx = 0, pendingEffects = [], renderScheduled = false;
  var pendingRefDetach = [], pendingRefAttach = [];

  function flatten(arr, out) {
    for (var i = 0; i < arr.length; i++) {
      var item = arr[i];
      if (Array.isArray(item)) flatten(item, out);
      else if (item !== null && item !== undefined && item !== false && item !== true) out.push(item);
    }
    return out;
  }

  function createElement(type, props) {
    var children = [];
    for (var i = 2; i < arguments.length; i++) children.push(arguments[i]);
    var nextProps = {};
    var key = null;
    if (props && typeof props === "object") {
      var keys = Object.keys(props);
      for (var k = 0; k < keys.length; k++) {
        if (keys[k] === "key" && props.key !== undefined && props.key !== null) key = String(props.key);
        else nextProps[keys[k]] = props[keys[k]];
      }
    }
    nextProps.children = flatten(children, []);
    return { $$vnode: true, type: type, key: key, props: nextProps };
  }

  function scheduleRender() {
    if (renderScheduled) return;
    renderScheduled = true;
    Promise.resolve().then(function() { renderScheduled = false; renderRoot(); });
  }

  function useState(initial) {
    var inst = currentInst, idx = hookIdx++;
    if (inst.hooks.length <= idx) inst.hooks[idx] = typeof initial === "function" ? initial() : initial;
    var setState = function(next) {
      var prev = inst.hooks[idx];
      var resolved = typeof next === "function" ? next(prev) : next;
      if (resolved !== prev) { inst.hooks[idx] = resolved; scheduleRender(); }
    };
    return [inst.hooks[idx], setState];
  }

  function useRef(initial) {
    var inst = currentInst, idx = hookIdx++;
    if (inst.hooks.length <= idx) inst.hooks[idx] = { current: initial };
    return inst.hooks[idx];
  }

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    for (var i = 0; i < prev.length; i++) if (prev[i] !== next[i]) return true;
    return false;
  }

  function useMemo(factory, deps) {
    var inst = currentInst, idx = hookIdx++, entry = inst.hooks[idx];
    if (!entry || depsChanged(entry.deps, deps)) {
      entry = { value: factory(), deps: deps };
      inst.hooks[idx] = entry;
    }
    return entry.value;
  }

  function useCallback(fn, deps) { return useMemo(function() { return fn; }, deps); }

  function useEffect(fn, deps) {
    var inst = currentInst, idx = hookIdx++, entry = inst.hooks[idx];
    if (!entry || deps === undefined || depsChanged(entry.deps, deps)) {
      inst.hooks[idx] = { deps: deps };
      pendingEffects.push({ inst: inst, idx: idx, fn: fn });
    }
  }

  function toKebab(str) { return str.replace(/[A-Z]/g, function(m) { return "-" + m.toLowerCase(); }); }

  function isEmpty(v) { return v === null || v === undefined || v === false || v === true; }

  function normVNode(v) {
    if (isEmpty(v)) return { kind: "text", key: null, text: "" };
    if (typeof v === "string" || typeof v === "number") return { kind: "text", key: null, text: String(v) };
    if (Array.isArray(v)) return { kind: "frag", key: null, children: flatten(v, []) };
    if (!v.$$vnode) return { kind: "text", key: null, text: String(v) };
    if (v.type === Fragment) return { kind: "frag", key: v.key, children: v.props.children || [] };
    if (typeof v.type === "function") return { kind: "comp", key: v.key, type: v.type, props: v.props };
    return { kind: "host", key: v.key, type: String(v.type), props: v.props || {} };
  }

  function eventNameFor(k, tag, props) {
    var ev = k.slice(2).toLowerCase();
    if (ev === "change" && (tag === "input" || tag === "textarea") && props.type !== "checkbox" && props.type !== "radio") {
      return "input";
    }
    return ev;
  }

  function applyStyle(el, prev, next) {
    var p = prev && typeof prev === "object" ? prev : {}, n = next && typeof next === "object" ? next : {};
    var pkeys = Object.keys(p);
    for (var i = 0; i < pkeys.length; i++) {
      if (n[pkeys[i]] === undefined || n[pkeys[i]] === null) {
        if (pkeys[i].indexOf("--") === 0) el.style.removeProperty(pkeys[i]);
        else el.style.removeProperty(toKebab(pkeys[i]));
      }
    }
    var nkeys = Object.keys(n);
    for (var j = 0; j < nkeys.length; j++) {
      var sk = nkeys[j], sv = n[sk];
      if (sv === undefined || sv === null) continue;
      if (sk.indexOf("--") === 0) el.style.setProperty(sk, String(sv));
      else el.style.setProperty(toKebab(sk), typeof sv === "number" && !UNITLESS.test(sk) ? sv + "px" : String(sv));
    }
  }

  function setRef(ref, val, ownerNode) {
    if (typeof ref === "function") ref(val);
    else if (ref && typeof ref === "object") {
      if (val !== null || !ownerNode || ref.current === ownerNode) ref.current = val;
    }
  }

  function patchProps(el, tag, prev, next, listeners) {
    var pkeys = Object.keys(prev);
    for (var i = 0; i < pkeys.length; i++) {
      var pk = pkeys[i];
      if (
        pk === "children" ||
        pk === "key" ||
        prev[pk] === undefined ||
        prev[pk] === null ||
        (next[pk] !== undefined && next[pk] !== null)
      ) {
        continue;
      }
      if (pk === "ref") {
        pendingRefDetach.push({ ref: prev[pk], node: el });
      } else if (pk === "className") {
        if (SVG_TAGS[tag]) el.removeAttribute("class");
        else el.className = "";
      } else if (pk === "htmlFor") el.removeAttribute("for");
      else if (pk === "style") applyStyle(el, prev.style, null);
      else if (pk === "dangerouslySetInnerHTML") el.innerHTML = "";
      else if (pk.indexOf("on") === 0 && listeners[pk]) {
        el.removeEventListener(listeners[pk].ev, listeners[pk].fn);
        delete listeners[pk];
      } else if (pk === "value" && (tag === "input" || tag === "textarea" || tag === "select")) el.value = "";
      else if (pk === "checked" && tag === "input") el.checked = false;
      else el.removeAttribute(pk);
    }
    var nkeys = Object.keys(next);
    for (var j = 0; j < nkeys.length; j++) {
      var k = nkeys[j], val = next[k];
      if (k === "children" || k === "key" || val === undefined || val === null) continue;
      if (k === "ref") {
        if (val !== prev.ref) {
          if (prev.ref !== undefined && prev.ref !== null) {
            pendingRefDetach.push({ ref: prev.ref, node: el });
          }
          pendingRefAttach.push({ ref: val, node: el });
        }
      } else if (k === "className") {
        if (val !== prev.className) {
          if (SVG_TAGS[tag]) el.setAttribute("class", String(val));
          else el.className = String(val);
        }
      } else if (k === "htmlFor") {
        if (val !== prev.htmlFor) el.setAttribute("for", String(val));
      } else if (k === "style" && typeof val === "object") {
        applyStyle(el, prev.style, val);
      } else if (k === "dangerouslySetInnerHTML" && val && typeof val.__html === "string") {
        if (!prev[k] || prev[k].__html !== val.__html) el.innerHTML = val.__html;
      } else if (k.indexOf("on") === 0) {
        var old = listeners[k];
        if (typeof val === "function") {
          var evName = eventNameFor(k, tag, next);
          if (!old || old.fn !== val || old.ev !== evName) {
            if (old) el.removeEventListener(old.ev, old.fn);
            el.addEventListener(evName, val);
            listeners[k] = { ev: evName, fn: val };
          }
        } else if (old) {
          el.removeEventListener(old.ev, old.fn);
          delete listeners[k];
        }
      } else if (k === "value" && (tag === "input" || tag === "textarea" || tag === "select")) {
        var strVal = String(val);
        if (el.value !== strVal) el.value = strVal;
      } else if (k === "checked" && tag === "input") {
        var boolVal = Boolean(val);
        if (el.checked !== boolVal) el.checked = boolVal;
      } else if (typeof val === "boolean") {
        if (val) el.setAttribute(k, "");
        else el.removeAttribute(k);
      } else if (val !== prev[k]) {
        el.setAttribute(k, String(val));
      }
    }
  }

  function nodesOf(inst) {
    if (!inst) return [];
    if (inst.kind === "text" || inst.kind === "host") return [inst.node];
    if (inst.kind === "comp") return nodesOf(inst.child);
    var out = [];
    for (var i = 0; i < inst.children.length; i++) {
      var sub = nodesOf(inst.children[i]);
      for (var j = 0; j < sub.length; j++) out.push(sub[j]);
    }
    return out;
  }

  function removeNodes(inst) {
    var drop = nodesOf(inst);
    for (var d = 0; d < drop.length; d++) {
      if (drop[d].parentNode) drop[d].parentNode.removeChild(drop[d]);
    }
  }

  function unmount(inst) {
    if (!inst) return;
    if (inst.kind === "comp") {
      unmount(inst.child);
      for (var i = 0; i < inst.cleanups.length; i++) {
        if (typeof inst.cleanups[i] === "function") {
          try { inst.cleanups[i](); } catch (_) {}
        }
      }
      inst.cleanups = [];
    } else if (inst.kind === "host") {
      for (var h = 0; h < inst.children.length; h++) unmount(inst.children[h]);
      if (inst.props && inst.props.ref) pendingRefDetach.push({ ref: inst.props.ref, node: inst.node });
    } else if (inst.children) {
      for (var c = 0; c < inst.children.length; c++) unmount(inst.children[c]);
    }
  }

  function sameKind(inst, spec) {
    if (!inst || inst.kind !== spec.kind || inst.key !== spec.key) return false;
    if (spec.kind === "host" || spec.kind === "comp") return inst.type === spec.type;
    return true;
  }

  function matchChildren(oldList, rawNext) {
    var oldByKey = Object.create(null), oldUnkeyed = [], used = [];
    for (var i = 0; i < oldList.length; i++) {
      used[i] = false;
      var ok = oldList[i].key;
      if (ok !== null) {
        if (!oldByKey[ok]) oldByKey[ok] = [];
        oldByKey[ok].push(i);
      } else {
        oldUnkeyed.push(i);
      }
    }
    var plan = [], uIdx = 0;
    for (var j = 0; j < rawNext.length; j++) {
      var spec = normVNode(rawNext[j]), matchIdx = -1;
      if (spec.key !== null && oldByKey[spec.key]) {
        var bucket = oldByKey[spec.key];
        for (var b = 0; b < bucket.length; b++) {
          if (!used[bucket[b]]) { matchIdx = bucket[b]; break; }
        }
      } else if (spec.key === null) {
        while (uIdx < oldUnkeyed.length && used[oldUnkeyed[uIdx]]) uIdx++;
        if (uIdx < oldUnkeyed.length) matchIdx = oldUnkeyed[uIdx++];
      }
      var matched = matchIdx >= 0 && sameKind(oldList[matchIdx], spec) ? oldList[matchIdx] : null;
      if (matched) used[matchIdx] = true;
      plan.push({ matched: matched, spec: spec });
    }
    // Unmount removed instances before mounting replacements so shared refs are never cleared after assignment.
    for (var u = 0; u < oldList.length; u++) {
      if (!used[u]) {
        removeNodes(oldList[u]);
        unmount(oldList[u]);
      }
    }
    var nextList = [];
    for (var p = 0; p < plan.length; p++) {
      nextList.push(reconcile(plan[p].matched, plan[p].spec));
    }
    return nextList;
  }

  function reconcileChildren(parentEl, oldList, rawNext, anchor) {
    var nextList = matchChildren(oldList, rawNext);
    var cursor = anchor || null;
    for (var r = nextList.length - 1; r >= 0; r--) {
      var doms = nodesOf(nextList[r]);
      for (var n = doms.length - 1; n >= 0; n--) {
        if (doms[n].parentNode !== parentEl || (doms[n] !== cursor && doms[n].nextSibling !== cursor)) {
          parentEl.insertBefore(doms[n], cursor);
        }
        cursor = doms[n];
      }
    }
    return nextList;
  }

  function reconcile(inst, spec) {
    if (inst && !sameKind(inst, spec)) { removeNodes(inst); unmount(inst); inst = null; }
    if (spec.kind === "text") {
      if (!inst) return { kind: "text", key: spec.key, node: document.createTextNode(spec.text) };
      if (inst.node.nodeValue !== spec.text) inst.node.nodeValue = spec.text;
      return inst;
    }
    if (spec.kind === "frag") {
      if (!inst) inst = { kind: "frag", key: spec.key, children: [] };
      inst.children = matchChildren(inst.children, spec.children);
      return inst;
    }
    if (spec.kind === "comp") {
      if (!inst) inst = { kind: "comp", key: spec.key, type: spec.type, hooks: [], cleanups: [], child: null };
      var prevInst = currentInst, prevIdx = hookIdx;
      currentInst = inst; hookIdx = 0;
      var rendered;
      try { rendered = inst.type(spec.props); } finally { currentInst = prevInst; hookIdx = prevIdx; }
      inst.child = reconcile(inst.child, normVNode(rendered));
      return inst;
    }
    var tag = spec.type;
    if (!inst) {
      var el = SVG_TAGS[tag] ? document.createElementNS("http://www.w3.org/2000/svg", tag) : document.createElement(tag);
      inst = { kind: "host", key: spec.key, type: tag, node: el, props: {}, listeners: {}, children: [] };
    }
    patchProps(inst.node, tag, inst.props, spec.props, inst.listeners);
    inst.props = spec.props;
    if (!spec.props.dangerouslySetInnerHTML) {
      inst.children = reconcileChildren(inst.node, inst.children, spec.props.children || [], null);
    } else if (inst.children.length) {
      for (var k = 0; k < inst.children.length; k++) unmount(inst.children[k]);
      inst.children = [];
    }
    return inst;
  }

  function renderRoot() {
    if (!rootComponent || !rootContainer) return;
    pendingEffects = [];
    pendingRefDetach = [];
    pendingRefAttach = [];
    try {
      var props = window.stashWidget.getProps();
      var merged = Object.assign({}, props, {
        props: props,
        setProp: window.stashWidget.setProp,
        setProps: window.stashWidget.setProps,
        emit: window.stashWidget.emit
      });
      var nextTree = reconcileChildren(rootContainer, rootInst ? [rootInst] : [], [createElement(rootComponent, merged)], null);
      rootInst = nextTree[0] || null;
      var detaches = pendingRefDetach, attaches = pendingRefAttach, effects = pendingEffects;
      pendingRefDetach = []; pendingRefAttach = []; pendingEffects = [];
      for (var d = 0; d < detaches.length; d++) setRef(detaches[d].ref, null, detaches[d].node);
      for (var a = 0; a < attaches.length; a++) setRef(attaches[a].ref, attaches[a].node, null);
      for (var i = 0; i < effects.length; i++) {
        var eff = effects[i];
        if (typeof eff.inst.cleanups[eff.idx] === "function") {
          try { eff.inst.cleanups[eff.idx](); } catch (_) {}
        }
        var cleanup = eff.fn();
        eff.inst.cleanups[eff.idx] = typeof cleanup === "function" ? cleanup : null;
      }
    } catch (err) {
      if (window.__stashReportError) window.__stashReportError(err);
    }
  }

  window.React = {
    createElement: createElement, Fragment: Fragment,
    useState: useState, useEffect: useEffect, useMemo: useMemo, useRef: useRef, useCallback: useCallback
  };
  window.h = createElement;
  window.Fragment = Fragment;
  window.useState = useState;
  window.useEffect = useEffect;
  window.useMemo = useMemo;
  window.useRef = useRef;
  window.useCallback = useCallback;
  window.__stashMountReact = function(comp, container) {
    rootComponent = comp;
    rootContainer = container;
    rootInst = null;
    container.innerHTML = "";
    renderRoot();
    window.stashWidget.onProps(function() { renderRoot(); });
  };
})();`;

const DECLARATIVE_RUNTIME = `(function(){
  function interpolate(val, props) {
    if (typeof val !== "string") return val;
    return val.replace(/\\{\\{\\s*([A-Za-z0-9_.-]+)\\s*\\}\\}/g, function(_, key) {
      return props[key] !== undefined && props[key] !== null ? String(props[key]) : "";
    });
  }

  function applyStyle(el, style) {
    if (!style || typeof style !== "object") return;
    var keys = Object.keys(style);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i], v = style[k];
      if (v !== undefined && v !== null) el.style[k] = String(v);
    }
  }

  function renderNode(node, props) {
    if (node === null || node === undefined) return document.createTextNode("");
    if (typeof node === "string" || typeof node === "number") return document.createTextNode(interpolate(String(node), props));
    if (Array.isArray(node)) {
      var frag = document.createDocumentFragment();
      for (var i = 0; i < node.length; i++) frag.appendChild(renderNode(node[i], props));
      return frag;
    }
    if (typeof node !== "object") return document.createTextNode(String(node));
    var t = String(node.type || node.kind || "box").toLowerCase();
    var el;
    if (t === "heading" || t === "title") {
      el = document.createElement("h2");
      el.style.cssText = "margin:0;font-size:15px;font-weight:600;color:#f5f5f5;";
      el.textContent = interpolate(String(node.text ?? node.label ?? node.title ?? ""), props);
    } else if (t === "text" || t === "subtitle" || t === "label") {
      el = document.createElement("p");
      el.style.cssText = "margin:0;font-size:12px;color:#d4d4d8;line-height:1.45;";
      el.textContent = interpolate(String(node.text ?? node.label ?? node.value ?? ""), props);
    } else if (t === "badge" || t === "tag") {
      el = document.createElement("span");
      el.style.cssText = "display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11px;border:1px solid #3f3f46;background:#27272a;color:#e4e4e7;";
      el.textContent = interpolate(String(node.text ?? node.label ?? ""), props);
    } else if (t === "button") {
      el = document.createElement("button");
      el.type = "button";
      el.style.cssText = "padding:6px 12px;border-radius:8px;border:1px solid #3f3f46;background:#f4f4f5;color:#111113;font-size:12px;font-weight:500;cursor:pointer;";
      el.textContent = interpolate(String(node.label ?? node.text ?? "Action"), props);
      el.addEventListener("click", function() {
        if (node.setProp && typeof node.setProp === "object") {
          window.stashWidget.setProps(node.setProp);
        } else if (typeof node.prop === "string" && "value" in node) {
          window.stashWidget.setProp(node.prop, node.value);
        } else if (typeof node.toggleProp === "string") {
          window.stashWidget.setProp(node.toggleProp, !window.stashWidget.getProps()[node.toggleProp]);
        }
        if (typeof node.emit === "string") {
          window.stashWidget.emit(node.emit, node.payload);
        }
      });
    } else if (t === "input" || t === "text-input") {
      el = document.createElement("input");
      el.type = "text";
      var bindKey = node.prop || node.bind;
      el.value = bindKey && props[bindKey] !== undefined ? String(props[bindKey]) : interpolate(String(node.value ?? ""), props);
      if (node.placeholder) el.placeholder = String(node.placeholder);
      el.style.cssText = "width:100%;padding:6px 8px;border-radius:6px;border:1px solid #3f3f46;background:#18181b;color:#f4f4f5;font-size:12px;";
      if (bindKey) el.addEventListener("input", function(e) { window.stashWidget.setProp(bindKey, e.target.value); });
    } else if (t === "slider" || t === "range") {
      el = document.createElement("input");
      el.type = "range";
      var rKey = node.prop || node.bind;
      if (node.min !== undefined) el.min = String(node.min);
      if (node.max !== undefined) el.max = String(node.max);
      if (node.step !== undefined) el.step = String(node.step);
      el.value = rKey && props[rKey] !== undefined ? String(props[rKey]) : String(node.value ?? 50);
      el.style.cssText = "width:100%;accent-color:#a1a1aa;";
      if (rKey) el.addEventListener("input", function(e) { window.stashWidget.setProp(rKey, Number(e.target.value)); });
    } else if (t === "toggle" || t === "switch" || t === "checkbox") {
      el = document.createElement("label");
      el.style.cssText = "display:inline-flex;align-items:center;gap:8px;font-size:12px;color:#e4e4e7;cursor:pointer;";
      var cb = document.createElement("input");
      cb.type = "checkbox";
      var tKey = node.prop || node.bind;
      cb.checked = tKey ? Boolean(props[tKey]) : Boolean(node.checked);
      if (tKey) cb.addEventListener("change", function(e) { window.stashWidget.setProp(tKey, Boolean(e.target.checked)); });
      el.appendChild(cb);
      if (node.label) el.appendChild(document.createTextNode(interpolate(String(node.label), props)));
    } else if (t === "swatch" || t === "color") {
      el = document.createElement("div");
      var rawHex = interpolate(String(node.color ?? node.value ?? "#6366f1"), props).trim();
      var safeColorRe = /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|hsl)a?\\([0-9.,%\\s/+-]+\\)|var\\(--[a-zA-Z0-9_-]+\\)|[a-zA-Z]{3,32})$/;
      var hex = safeColorRe.test(rawHex) ? rawHex : "#6366f1";
      el.style.cssText = "display:inline-flex;align-items:center;gap:6px;font-size:11px;color:#d4d4d8;";
      var dot = document.createElement("span");
      dot.style.cssText = "display:inline-block;width:16px;height:16px;border-radius:4px;border:1px solid rgba(255,255,255,.2);";
      dot.style.background = hex;
      el.appendChild(dot);
      el.appendChild(document.createTextNode(interpolate(String(node.label ?? rawHex), props)));
    } else if (t === "progress") {
      el = document.createElement("div");
      el.style.cssText = "width:100%;height:6px;border-radius:999px;background:#27272a;overflow:hidden;";
      var bar = document.createElement("div");
      var pct = Math.max(0, Math.min(100, Number(node.prop ? props[node.prop] : node.value) || 0));
      bar.style.cssText = "height:100%;background:#e4e4e7;width:" + pct + "%;transition:width .15s ease;";
      el.appendChild(bar);
    } else if (t === "divider") {
      el = document.createElement("hr");
      el.style.cssText = "border:0;border-top:1px solid #27272a;margin:4px 0;width:100%;";
    } else if (t === "metric" || t === "stat") {
      el = document.createElement("div");
      el.style.cssText = "display:flex;flex-direction:column;gap:2px;padding:8px;border-radius:8px;background:#18181b;border:1px solid #27272a;";
      var ml = document.createElement("span");
      ml.style.cssText = "font-size:10px;text-transform:uppercase;letter-spacing:.06em;color:#a1a1aa;";
      ml.textContent = interpolate(String(node.label ?? ""), props);
      var mv = document.createElement("strong");
      mv.style.cssText = "font-size:18px;font-weight:600;color:#fafafa;";
      mv.textContent = interpolate(String(node.value ?? ""), props);
      el.appendChild(ml);
      el.appendChild(mv);
    } else {
      el = document.createElement("div");
      if (t === "row" || t === "hstack") {
        el.style.cssText = "display:flex;flex-direction:row;flex-wrap:wrap;align-items:center;gap:8px;";
      } else if (t === "grid") {
        var cols = Math.max(1, Math.min(12, Math.floor(Number(node.columns) || 2)));
        el.style.cssText = "display:grid;grid-template-columns:repeat(" + cols + ",minmax(0,1fr));gap:8px;";
      } else if (t === "card") {
        el.style.cssText = "display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:10px;border:1px solid #27272a;background:#141417;";
      } else {
        el.style.cssText = "display:flex;flex-direction:column;gap:8px;";
      }
      if (node.title) {
        var h = document.createElement("h3");
        h.style.cssText = "margin:0;font-size:13px;font-weight:600;color:#f4f4f5;";
        h.textContent = interpolate(String(node.title), props);
        el.appendChild(h);
      }
      if (Array.isArray(node.children)) {
        for (var c = 0; c < node.children.length; c++) el.appendChild(renderNode(node.children[c], props));
      }
    }
    if (node.className) el.className = String(node.className);
    applyStyle(el, node.style);
    return el;
  }

  function patchNode(cur, next) {
    if (!cur || cur.nodeType !== next.nodeType) {
      if (cur && cur.parentNode) cur.parentNode.replaceChild(next, cur);
      return;
    }
    if (cur.nodeType === 3) {
      if (cur.textContent !== next.textContent) cur.textContent = next.textContent;
      return;
    }
    if (cur.nodeType !== 1 || cur.tagName !== next.tagName) {
      if (cur.parentNode) cur.parentNode.replaceChild(next, cur);
      return;
    }
    if (cur.className !== next.className) cur.className = next.className;
    if (cur.style.cssText !== next.style.cssText) cur.style.cssText = next.style.cssText;
    if (cur.tagName === "INPUT") {
      if (cur.type !== next.type) {
        if (cur.parentNode) cur.parentNode.replaceChild(next, cur);
        return;
      }
      if (cur.type === "checkbox") {
        if (cur.checked !== next.checked) cur.checked = next.checked;
      } else if (cur.value !== next.value) {
        cur.value = next.value;
      }
      return;
    }
    var curKids = cur.childNodes;
    var nextKids = Array.prototype.slice.call(next.childNodes);
    for (var i = 0; i < nextKids.length; i++) {
      if (i < curKids.length) patchNode(curKids[i], nextKids[i]);
      else cur.appendChild(nextKids[i]);
    }
    while (cur.childNodes.length > nextKids.length) cur.removeChild(cur.lastChild);
  }

  window.__stashMountDeclarative = function(spec, container) {
    function draw() {
      var next = renderNode(spec, window.stashWidget.getProps());
      if (container.childNodes.length === 1) patchNode(container.firstChild, next);
      else {
        container.innerHTML = "";
        container.appendChild(next);
      }
    }
    draw();
    window.stashWidget.onProps(draw);
  };
})();`;

function readTemplatePath(props: Record<string, unknown>, path: string): { found: boolean; value: string } {
  const format = (cur: unknown) => {
    if (cur === null || cur === undefined) return { found: true, value: "" };
    if (typeof cur === "object" && !Array.isArray(cur)) {
      try { return { found: true, value: JSON.stringify(cur) }; } catch { return { found: true, value: "" }; }
    }
    return { found: true, value: String(cur) };
  };
  if (path !== "__proto__" && path !== "constructor" && path !== "prototype" && Object.prototype.hasOwnProperty.call(props, path)) {
    return format(props[path]);
  }
  const parts = path.split(".");
  let cur: unknown = props;
  for (const k of parts) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") return { found: false, value: "" };
    if (cur === null || cur === undefined || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, k)) {
      return { found: false, value: "" };
    }
    cur = (cur as Record<string, unknown>)[k];
  }
  return format(cur);
}

function interpolateHtmlTemplate(html: string, props: Record<string, unknown>): string {
  return html.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_m, key: string) => {
    const res = readTemplatePath(props, key);
    return res.found ? escapeHtml(res.value) : _m;
  });
}

function unwrapFullHtmlDocument(code: string): { bodyHtml: string; extraCss: string } {
  const styles: string[] = [];
  let stripped = code.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_m, css: string) => {
    styles.push(css);
    return "";
  });
  // Remove any untrusted <meta> or <base> tags so strict CSP is never weakened
  stripped = stripped.replace(/<(?:meta|base)\b[^>]*>/gi, "");
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(stripped);
  const bodyHtml = bodyMatch ? bodyMatch[1]! : stripped.replace(/<\/?(?:!doctype|html|head|body)\b[^>]*>/gi, "");
  return { bodyHtml, extraCss: styles.join("\n") };
}

const BASE_SANDBOX_CSS = `*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;overscroll-behavior-x:none;width:100%;min-height:100%;background:#111113;color:#e4e4e7;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:13px;line-height:1.45;-webkit-font-smoothing:antialiased}
#stash-root{width:100%;min-height:100%;padding:12px}`;

const HTML_TEMPLATE_PLACEHOLDER = /\{\{\s*[A-Za-z0-9_.-]+\s*\}\}/;

function buildHtmlTemplateBindingScript(rawTemplateHtml: string): string {
  return `(function(rawTpl){
  var root = document.getElementById("stash-root");
  if (!root || !window.stashWidget || typeof window.stashWidget.onProps !== "function") return;
  var RE = /\\{\\{\\s*([A-Za-z0-9_.-]+)\\s*\\}\\}/g;
  var URL_ATTR = /^(href|src|action|formaction|xlink:href)$/i;
  function safeUrl(v) {
    var s = String(v || "").trim();
    if (/^(?:javascript|vbscript):/i.test(s)) return false;
    if (/^data:/i.test(s) && !/^data:image\\/(?:png|jpeg|jpg|gif|webp|avif);/i.test(s)) return false;
    return true;
  }
  function readPath(obj, path) {
    function fmt(v) {
      if (v == null) return { found: true, value: "" };
      if (typeof v === "object" && !Array.isArray(v)) { try { return { found: true, value: JSON.stringify(v) }; } catch (_) { return { found: true, value: "" }; } }
      return { found: true, value: String(v) };
    }
    if (obj != null && typeof obj === "object" && path !== "__proto__" && path !== "constructor" && path !== "prototype" && Object.prototype.hasOwnProperty.call(obj, path)) {
      return fmt(obj[path]);
    }
    var parts = path.split("."), cur = obj;
    for (var i = 0; i < parts.length; i++) {
      var k = parts[i];
      if (k === "__proto__" || k === "constructor" || k === "prototype") return { found: false, value: "" };
      if (cur == null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, k)) return { found: false, value: "" };
      cur = cur[k];
    }
    return fmt(cur);
  }
  function interp(str, props) {
    return String(str).replace(RE, function(m, path) {
      var res = readPath(props, path);
      return res.found ? res.value : m;
    });
  }
  var tpl = document.createElement("template");
  tpl.innerHTML = rawTpl;
  var bindings = [];
  function walk(tParent, lParent) {
    var tKids = tParent.childNodes;
    var lIdx = 0;
    for (var i = 0; i < tKids.length; i++) {
      var tn = tKids[i];
      var ln = lParent.childNodes[lIdx];
      if (tn.nodeType === 3) {
        var tv = tn.nodeValue || "";
        if (RE.test(tv)) {
          RE.lastIndex = 0;
          if (!ln || ln.nodeType !== 3) {
            ln = document.createTextNode(interp(tv, window.STASH_PROPS || {}));
            lParent.insertBefore(ln, lParent.childNodes[lIdx] || null);
          }
          bindings.push({ kind: "text", node: ln, tpl: tv });
        }
        if (ln && ln.nodeType === 3) lIdx++;
      } else if (tn.nodeType === 1) {
        while (ln && ln.nodeType !== 1) { lIdx++; ln = lParent.childNodes[lIdx]; }
        if (!ln || ln.tagName !== tn.tagName) continue;
        lIdx++;
        if (tn.tagName === "SCRIPT" || tn.tagName === "STYLE") continue;
        for (var a = 0; a < tn.attributes.length; a++) {
          var attr = tn.attributes[a];
          if (/^on/i.test(attr.name) || /^srcdoc$/i.test(attr.name)) continue;
          if (RE.test(attr.value)) {
            RE.lastIndex = 0;
            bindings.push({ kind: "attr", node: ln, name: attr.name, tpl: attr.value, isUrl: URL_ATTR.test(attr.name) });
          }
        }
        walk(tn, ln);
      } else if (ln && ln.nodeType === tn.nodeType) {
        lIdx++;
      }
    }
  }
  walk(tpl.content, root);
  if (!bindings.length) return;
  window.stashWidget.onProps(function(props) {
    var p = props || {};
    for (var i = 0; i < bindings.length; i++) {
      var b = bindings[i];
      var val = interp(b.tpl, p);
      if (b.kind === "text") {
        if (b.node.nodeValue !== val) b.node.nodeValue = val;
      } else {
        if (b.isUrl && !safeUrl(val)) continue;
        if (b.node.getAttribute(b.name) !== val) b.node.setAttribute(b.name, val);
        if (b.name === "value" && "value" in b.node && b.node.value !== val) b.node.value = val;
      }
    }
  });
})(${safeInlineJson(rawTemplateHtml)});`;
}

export function buildSandboxSrcDoc(
  artifact: Pick<ComponentArtifact, "id" | "title" | "runtime" | "code" | "css" | "version">,
  props: Record<string, unknown> = {},
  options: SandboxDocOptions = {},
): string {
  const safeProps = sanitizePropsRecord(props);
  const channelId = options.channelId ?? `ch_${artifact.id}`;
  const bridge = buildBridgeScript(artifact, safeProps, channelId);

  let extraCss = artifact.css ?? "";
  let bodyContent = `<div id="stash-root"></div>`;
  let runtimeScript = "";

  if (artifact.runtime === "html") {
    const looksFullDoc = /<(?:!doctype|html|head|body)\b/i.test(artifact.code);
    const extracted = looksFullDoc
      ? unwrapFullHtmlDocument(artifact.code)
      : { bodyHtml: artifact.code.replace(/<(?:meta|base)\b[^>]*>/gi, ""), extraCss: "" };
    if (extracted.extraCss) extraCss = `${extraCss}\n${extracted.extraCss}`;
    const renderedHtml = interpolateHtmlTemplate(extracted.bodyHtml, safeProps);
    bodyContent = `<div id="stash-root">${renderedHtml}</div>`;
    if (HTML_TEMPLATE_PLACEHOLDER.test(extracted.bodyHtml)) {
      runtimeScript = buildHtmlTemplateBindingScript(extracted.bodyHtml);
    }
  } else if (artifact.runtime === "declarative") {
    let parsedSpec: unknown = null;
    try {
      parsedSpec = JSON.parse(artifact.code);
    } catch {
      parsedSpec = null;
    }
    if (parsedSpec !== null && typeof parsedSpec === "object") {
      runtimeScript = `${DECLARATIVE_RUNTIME}
(function(){
  var spec = ${safeInlineJson(parsedSpec)};
  var root = document.getElementById("stash-root");
  if (root) window.__stashMountDeclarative(spec, root);
})();`;
    } else {
      const rendered = interpolateHtmlTemplate(artifact.code, safeProps);
      const isMarkup = rendered.trim().startsWith("<");
      bodyContent = `<div id="stash-root">${isMarkup ? rendered : `<pre style="margin:0;white-space:pre-wrap;font-family:inherit;">${escapeHtml(rendered)}</pre>`}</div>`;
      if (HTML_TEMPLATE_PLACEHOLDER.test(artifact.code)) {
        const rawTpl = isMarkup ? artifact.code : `<pre style="margin:0;white-space:pre-wrap;font-family:inherit;">${escapeHtml(artifact.code)}</pre>`;
        runtimeScript = buildHtmlTemplateBindingScript(rawTpl);
      }
    }
  } else {
    // "react" runtime: host-transpiled light JSX + inline micro-React runtime (no eval, strict CSP)
    const transpiled = escapeScriptClose(transpileLightJsx(artifact.code));
    runtimeScript = `${MICRO_REACT_RUNTIME}
(function(){
  var React = window.React, h = window.h, Fragment = window.Fragment;
  var useState = window.useState, useEffect = window.useEffect, useMemo = window.useMemo, useRef = window.useRef, useCallback = window.useCallback;
  var stashWidget = window.stashWidget;
  var __STASH_COMPONENT__ = null;
  try {
${transpiled}
    var Comp = __STASH_COMPONENT__
      || (typeof Component === "function" ? Component : null)
      || (typeof Widget === "function" ? Widget : null)
      || (typeof App === "function" ? App : null);
    var root = document.getElementById("stash-root");
    if (Comp && root) window.__stashMountReact(Comp, root);
  } catch (err) {
    if (window.__stashReportError) window.__stashReportError(err);
  }
})();`;
  }

  const combinedCss = escapeStyleClose(`${BASE_SANDBOX_CSS}\n${extraCss}`);
  const safeTitle = escapeHtml(artifact.title || "Interactive Widget");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>${combinedCss}</style>
<script>${escapeScriptClose(bridge)}</script>
</head>
<body>
${bodyContent}
${runtimeScript ? `<script>${escapeScriptClose(runtimeScript)}</script>` : ""}
</body>
</html>`;
}
