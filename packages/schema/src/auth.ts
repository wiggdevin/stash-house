import { z } from "zod";

/** Required storage context, separate from HTTP/session credentials. */
export const StoreScopeSchema = z.object({
  workspaceId: z.string().min(1),
  userId: z.string().min(1),
});
export type StoreScope = Readonly<z.infer<typeof StoreScopeSchema>>;

export const WorkspaceRoleSchema = z.enum(["owner", "member"]);
export type WorkspaceRole = z.infer<typeof WorkspaceRoleSchema>;
export const WorkspaceMembershipSchema = z.object({
  workspaceId: z.string(),
  name: z.string(),
  role: WorkspaceRoleSchema,
});
export type WorkspaceMembership = z.infer<typeof WorkspaceMembershipSchema>;

/** Only browser sessions in slice 1. Later slices add their own explicit credential kinds. */
export const RequestContextSchema = z.object({
  userId: z.string(),
  workspaceId: z.string(),
  role: WorkspaceRoleSchema,
  credentialKind: z.literal("session"),
  sessionId: z.string(),
});
export type RequestContext = Readonly<z.infer<typeof RequestContextSchema>>;
