"use client";
import { appPath, unscopedPath, type ClientCommand } from "@stash/schema";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { selection } from "@/library/stores";
import { createStore, lsGet, lsSet, useStore } from "./shared";
import { openItem, registerClientCommandExecutor } from "./store";
import { getWorkspaceRevision } from "./workspace-context";

const FOLLOW_KEY = "stash:agent:follow";
const readInitialFollow = () => {
  const stored = lsGet(FOLLOW_KEY);
  return stored === null ? true : stored !== "0";
};

export const followAgent = createStore<boolean>(true);
let followHydrated = false;
function ensureFollowHydrated() {
  if (!followHydrated && typeof window !== "undefined") {
    followHydrated = true;
    followAgent.set(readInitialFollow());
  }
}
export function useFollowAgent(): boolean {
  ensureFollowHydrated();
  return useStore(followAgent, true);
}
export function getFollowAgent(): boolean {
  ensureFollowHydrated();
  return followAgent.get();
}
export function setFollowAgent(on: boolean): void {
  followHydrated = true;
  followAgent.set(on);
  lsSet(FOLLOW_KEY, on ? "1" : "0");
}
export function toggleFollowAgent(): void {
  setFollowAgent(!getFollowAgent());
}
export function __resetClientBridge(): void {
  followHydrated = false;
  followAgent.set(true);
}

export interface ClientCommandAckPayload {
  ok: boolean;
  result?: unknown;
  error?: string;
  revision?: number;
}

export interface ClientCommandEventDetail {
  commandId: string;
  command: ClientCommand;
  respond: (res: { ok: boolean; result?: unknown; error?: string }) => void;
}

export async function postClientAck(commandId: string, payload: ClientCommandAckPayload): Promise<boolean> {
  if (typeof fetch !== "function") return false;
  try {
    const res = await fetch(appPath("/api/agent/client-ack"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        commandId,
        ok: payload.ok,
        ...(payload.result !== undefined ? { result: payload.result } : {}),
        ...(payload.error !== undefined ? { error: payload.error } : {}),
        ...(payload.revision !== undefined ? { revision: payload.revision } : {}),
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function buildFilterHref(query: Record<string, unknown>, currentPath = "/"): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "boolean") {
      if (value) params.set(key, "1");
    } else if (Array.isArray(value)) {
      const joined = value.map((v) => String(v).trim()).filter(Boolean).join(",");
      if (joined) params.set(key, joined);
    } else {
      const text = String(value).trim();
      if (text) params.set(key, text);
    }
  }
  const qs = params.toString();
  const base = /^\/b\/[^/]+$/.test(currentPath) && !params.has("q") && !params.has("board") ? currentPath : "/search";
  return qs ? `${base}?${qs}` : base;
}

const isSafeInternalHref = (href: string): boolean => href.startsWith("/") && !href.startsWith("//") && !href.includes("\\");

export interface CommandRouterLike {
  push: (href: string, options?: { scroll?: boolean }) => void;
  back: () => void;
}

export async function executeClientCommand(
  commandId: string,
  command: ClientCommand,
  env: {
    router: CommandRouterLike;
    pathname: string;
    getRevision?: () => number;
    delegatedTimeoutMs?: number;
  },
): Promise<ClientCommandAckPayload> {
  const revision = env.getRevision?.() ?? getWorkspaceRevision();
  const finish = async (payload: ClientCommandAckPayload) => {
    const full: ClientCommandAckPayload = { ...payload, revision: payload.revision ?? revision };
    await postClientAck(commandId, full);
    return full;
  };

  try {
    switch (command.type) {
      case "navigate": {
        if (!isSafeInternalHref(command.href)) {
          return finish({ ok: false, error: "Only internal workspace paths are allowed." });
        }
        if (!getFollowAgent()) {
          return finish({ ok: true, result: { skipped: true, reason: "follow_off", href: command.href } });
        }
        const target = appPath(unscopedPath(command.href) ?? command.href);
        env.router.push(target);
        return finish({ ok: true, result: { navigated: target } });
      }
      case "apply_filters": {
        const current = unscopedPath(env.pathname) ?? "/";
        const href = buildFilterHref(command.query, current);
        const target = appPath(href);
        env.router.push(target);
        return finish({ ok: true, result: { href: target } });
      }
      case "select_items": {
        const mode = command.mode ?? "replace";
        if (mode === "clear" || (mode === "replace" && command.ids.length === 0)) {
          selection.set({ active: false, ids: [] });
        } else if (mode === "add") {
          selection.set((s) => {
            const next = [...new Set([...s.ids, ...command.ids])];
            return { ...s, active: next.length > 0, ids: next };
          });
        } else {
          const next = [...new Set(command.ids)];
          selection.set({ active: next.length > 0, ids: next });
        }
        return finish({ ok: true, result: { ids: [...selection.get().ids] } });
      }
      case "open_item": {
        const target = appPath(`/i/${encodeURIComponent(command.id)}`);
        env.router.push(target, { scroll: false });
        return finish({ ok: true, result: { id: command.id, href: target } });
      }
      case "close_modal": {
        const current = unscopedPath(env.pathname) ?? "/";
        const modalOpen =
          openItem.get() !== null ||
          (typeof document !== "undefined" && !!document.querySelector('[data-testid="item-modal"]')) ||
          current.startsWith("/i/");
        if (modalOpen) env.router.back();
        return finish({ ok: true, result: { closed: modalOpen } });
      }
      case "focus_nodes":
      case "set_viewport":
      case "open_inspector":
      case "activate_action":
      case "interact_preview": {
        if (typeof window === "undefined") {
          return finish({ ok: false, error: "Window is not available." });
        }
        const timeoutMs = env.delegatedTimeoutMs ?? 4000;
        const response = await new Promise<{ ok: boolean; result?: unknown; error?: string }>((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            resolve({ ok: false, error: `No active workspace view handled ${command.type}.` });
          }, timeoutMs);
          const respond = (res: { ok: boolean; result?: unknown; error?: string }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(res);
          };
          const detail: ClientCommandEventDetail = { commandId, command, respond };
          window.dispatchEvent(new CustomEvent<ClientCommandEventDetail>("stash:client-command", { detail }));
        });
        return finish(response);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Client command failed.";
    return finish({ ok: false, error: message });
  }
}

export function ClientCommandBridge() {
  const router = useRouter();
  const pathname = usePathname() ?? "/";
  const live = useRef({ router, pathname });
  live.current = { router, pathname };

  useEffect(() => {
    return registerClientCommandExecutor((commandId, command) => {
      void executeClientCommand(commandId, command, {
        router: live.current.router,
        pathname: live.current.pathname,
      });
    });
  }, []);

  return null;
}
