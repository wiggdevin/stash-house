import { acceptInvitation, createInvitation, getIdentityStore, leaveWorkspace, removeWorkspaceMember, revokeInvitation } from "@stash/data";
import { NextResponse } from "next/server";
import { z } from "zod";
import { actorMemberships, requestSession } from "./context";
import { authError, authJson, authPost, csrfToken, googleRequest, privateResponse, tokenSchema } from "./http";

const workspaceId = z.string().min(1).max(128);
export function memberships(req: Request) {
  const result = googleRequest(req);
  if (!result.ok) return result.res;
  const session = requestSession(req);
  if (!session) return authError(401);
  return authJson({ memberships: actorMemberships(session), csrfToken: csrfToken(req) });
}

export async function invite(req: Request) {
  const result = await authPost(req, z.strictObject({ workspaceId, email: z.email().max(254) }));
  if (!result.ok) return result.res;
  const created = createInvitation(getIdentityStore(), result.session, result.body.workspaceId, result.body.email);
  if (!created) return authError(403);
  const link = new URL("/auth/accept", result.cfg.origin);
  link.searchParams.set("invite", created.token);
  return authJson({ id: created.id, link: link.href }, 201);
}

export async function revoke(req: Request) {
  const result = await authPost(req, z.strictObject({ id: z.uuid() }));
  if (!result.ok) return result.res;
  return revokeInvitation(getIdentityStore(), result.session, result.body.id) ? authJson({ ok: true }) : authError(403);
}

export async function accept(req: Request) {
  const result = await authPost(req, z.strictObject({ token: tokenSchema }));
  if (!result.ok) return result.res;
  if (!acceptInvitation(getIdentityStore(), result.session, result.body.token)) return authError(403);
  return result.form ? privateResponse(NextResponse.redirect(result.cfg.origin + "/auth/account", 303)) : authJson({ ok: true });
}

export async function leave(req: Request) {
  const result = await authPost(req, z.strictObject({ workspaceId }));
  if (!result.ok) return result.res;
  if (!leaveWorkspace(getIdentityStore(), result.session, result.body.workspaceId)) return authError(403);
  return result.form ? privateResponse(NextResponse.redirect(result.cfg.origin + "/auth/account", 303)) : authJson({ ok: true });
}


export async function remove(req: Request) {
  const result = await authPost(req, z.strictObject({workspaceId, userId: z.string().min(1).max(128)}));
  if (!result.ok) return result.res;
  return removeWorkspaceMember(getIdentityStore(),result.session,result.body.workspaceId,result.body.userId)
    ? authJson({ok:true}) : authError(403);
}
