import { acceptInvitation, createInvitation, getIdentityStore, leaveWorkspace, removeWorkspaceMember, revokeInvitation } from "@stash/data";
import { NextResponse } from "next/server";
import { z } from "zod";
import { actorMemberships, requestSession } from "./context";
import { authError, authJson, authPost, csrfToken, googleRequest, privateResponse, tokenSchema } from "./http";

const workspaceId = z.string().min(1).max(128);
const okOrRedirect = (r: { form: boolean; cfg: { origin: string } }) =>
  r.form ? privateResponse(NextResponse.redirect(r.cfg.origin + "/auth/account", 303)) : authJson({ ok: true });

export function memberships(req: Request) {
  const r = googleRequest(req);
  if (!r.ok) return r.res;
  const session = requestSession(req);
  return session ? authJson({ memberships: actorMemberships(session), csrfToken: csrfToken(req) }) : authError(401);
}
export async function invite(req: Request) {
  const r = await authPost(req, z.strictObject({ workspaceId, email: z.email().max(254) }));
  if (!r.ok) return r.res;
  const created = createInvitation(getIdentityStore(), r.session, r.body.workspaceId, r.body.email);
  if (!created) return authError(403);
  const link = new URL("/auth/accept", r.cfg.origin);
  link.searchParams.set("invite", created.token);
  return authJson({ id: created.id, link: link.href }, 201);
}
export const revoke = async (req: Request) => {
  const r = await authPost(req, z.strictObject({ id: z.uuid() }));
  return !r.ok ? r.res : revokeInvitation(getIdentityStore(), r.session, r.body.id) ? authJson({ ok: true }) : authError(403);
};
export const accept = async (req: Request) => {
  const r = await authPost(req, z.strictObject({ token: tokenSchema }));
  return !r.ok ? r.res : acceptInvitation(getIdentityStore(), r.session, r.body.token) ? okOrRedirect(r) : authError(403);
};
export const leave = async (req: Request) => {
  const r = await authPost(req, z.strictObject({ workspaceId }));
  return !r.ok ? r.res : leaveWorkspace(getIdentityStore(), r.session, r.body.workspaceId) ? okOrRedirect(r) : authError(403);
};
export const remove = async (req: Request) => {
  const r = await authPost(req, z.strictObject({ workspaceId, userId: workspaceId }));
  return !r.ok ? r.res : removeWorkspaceMember(getIdentityStore(), r.session, r.body.workspaceId, r.body.userId) ? authJson({ ok: true }) : authError(403);
};
