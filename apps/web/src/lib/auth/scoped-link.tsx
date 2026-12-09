"use client";
import Link from "next/link";
import { createContext, useContext, type ComponentProps } from "react";
import { appPath } from "@stash/schema";

export const WorkspacePathContext = createContext<string | null>(null);

export default function ScopedLink({href, ...props}: ComponentProps<typeof Link>) {
  const workspaceId = useContext(WorkspacePathContext);
  const target = typeof href === "string" ? appPath(href, workspaceId ? {workspaceId} : undefined) : href;
  return <Link {...props} href={target}/>;
}
