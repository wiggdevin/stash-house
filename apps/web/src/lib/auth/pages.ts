import { NextResponse } from "next/server";
import { actorMemberships, requestSession } from "./context";
import { authError, csrfToken, googleRequest, privateResponse, tokenSchema } from "./http";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const field = (name: string, value: string) => `<input type="hidden" name="${name}" value="${esc(value)}">`;
const csrfField = (req: Request) => field("csrf", csrfToken(req));
const loginLink = (invite?: string) => `<a href="/api/auth/google/start${invite ? "?invite=" + encodeURIComponent(invite) : ""}">Sign in with Google</a>`;

function html(title: string, content: string, hasForm = false) {
  const res = privateResponse(new NextResponse(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} — Stash House</title></head><body><main><h1>${title}</h1>${content}</main></body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  ));
  if (hasForm) res.headers.set("referrer-policy", "strict-origin");
  res.headers.set("content-security-policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  return res;
}
function memberList(req: Request, session: NonNullable<ReturnType<typeof requestSession>>) {
  const list = actorMemberships(session);
  return !list.length ? "<p>No workspace memberships yet.</p>" : "<ul>" + list.map((m) => `<li><a href="/w/${encodeURIComponent(m.workspaceId)}">${esc(m.name)}</a> — ${m.role}${
    m.role === "member" ? `<form action="/api/auth/memberships/leave" method="post">${csrfField(req)}${field("workspaceId", m.workspaceId)}<button>Leave workspace</button></form>` : ""
  }</li>`).join("") + "</ul>";
}

export function signInPage(req: Request) {
  const r = googleRequest(req);
  return r.ok ? html("Sign in to Stash House", loginLink()) : r.res;
}
export function accountPage(req: Request) {
  const r = googleRequest(req);
  if (!r.ok) return r.res;
  const session = requestSession(req);
  if (!session) return privateResponse(NextResponse.redirect(r.cfg.origin + "/auth/sign-in", 303));
  const forms = actorMemberships(session).filter((m) => m.role === "owner").map((m) =>
    `<form action="/api/auth/invitations" method="post">${csrfField(req)}${field("workspaceId", m.workspaceId)}<label>Invite a member to ${esc(m.name)} <input type="email" name="email" required></label><button>Create invitation link</button></form>`).join("");
  return html("Your workspaces", memberList(req, session) + forms + `<form action="/api/auth/logout" method="post">${csrfField(req)}<button>Sign out</button></form>`, true);
}
export function acceptPage(req: Request) {
  const r = googleRequest(req);
  if (!r.ok) return r.res;
  const params = new URL(req.url).searchParams.getAll("invite"), token = tokenSchema.safeParse(params.length === 1 ? params[0] : null);
  if (!token.success) return authError(400);
  const session = requestSession(req);
  return !session ? html("Accept invitation", loginLink(token.data)) : html("Accept invitation", memberList(req, session) +
    `<form method="post" action="/api/auth/invitations/accept">${csrfField(req)}${field("token", token.data)}<button>Accept invitation</button></form><p>${loginLink(token.data)} again if your invitation was created after your last sign-in.</p><p><a href="/auth/account">Your account</a></p>`, true);
}
