"use client";
import type { ComponentPropsWithRef } from "react";
import { useContext } from "react";
import { appPath } from "@stash/schema";
import { WorkspacePathContext } from "./scoped-link";

/** Scope URL-bearing tags during SSR as well as in the browser. Remote and already-scoped URLs pass through. */
export function useScopedPath() {
  const workspaceId=useContext(WorkspacePathContext);
  return <T,>(value: T): T => typeof value === "string" ? appPath(value,workspaceId?{workspaceId}:undefined) as T : value;
}
export function ScopedImg(props: ComponentPropsWithRef<"img">) {
  const path=useScopedPath();
  return <img {...props} src={path(props.src)}/>;
}
export function ScopedVideo(props: ComponentPropsWithRef<"video">) {
  const path=useScopedPath();
  return <video {...props} src={path(props.src)} poster={path(props.poster)}/>;
}
export function ScopedAudio(props: ComponentPropsWithRef<"audio">) {
  const path=useScopedPath();
  return <audio {...props} src={path(props.src)}/>;
}
export function ScopedSource(props: ComponentPropsWithRef<"source">) {
  const path=useScopedPath();
  return <source {...props} src={path(props.src)}/>;
}
export function ScopedIframe(props: ComponentPropsWithRef<"iframe">) {
  const path=useScopedPath();
  return <iframe {...props} src={path(props.src)}/>;
}
export function ScopedAnchor(props: ComponentPropsWithRef<"a">) {
  const path=useScopedPath();
  return <a {...props} href={path(props.href)}/>;
}
