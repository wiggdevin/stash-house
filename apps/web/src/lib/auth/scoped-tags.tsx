"use client";
import { useContext, type ComponentPropsWithRef } from "react";
import { appPath } from "@stash/schema";
import { WorkspacePathContext } from "./scoped-link";

export function useScopedPath() {
  const workspaceId = useContext(WorkspacePathContext);
  return <T,>(value: T): T => (typeof value === "string" ? (appPath(value, workspaceId ? { workspaceId } : undefined) as T) : value);
}
export function ScopedImg(props: ComponentPropsWithRef<"img">) { return <img {...props} src={useScopedPath()(props.src)} />; }
export function ScopedVideo(props: ComponentPropsWithRef<"video">) { const p = useScopedPath(); return <video {...props} src={p(props.src)} poster={p(props.poster)} />; }
export function ScopedIframe(props: ComponentPropsWithRef<"iframe">) { return <iframe {...props} src={useScopedPath()(props.src)} />; }
export function ScopedAnchor(props: ComponentPropsWithRef<"a">) { return <a {...props} href={useScopedPath()(props.href)} />; }
