import { NextResponse } from "next/server";
import { actorMemberships, requestSession } from "./context";
import { authError, csrfToken, googleRequest, privateResponse, tokenSchema } from "./http";

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function html(title: string, content: string, hasForm = false) {
  const res = privateResponse(new NextResponse(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} — Stash House</title></head><body><main><h1>${title}</h1>${content}</main></body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  ));
  // Chromium sends Origin: null for native POST forms from a no-referrer page. With strict-origin
  // it sends only the origin (never the invite URL), so exact-origin CSRF remains enforceable.
  if (hasForm) res.headers.set("referrer-policy", "strict-origin");
  res.headers.set("content-security-policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  return res;
}
const field = (name: string, value: string) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
const csrfField = (req: Request) => field("csrf", csrfToken(req));
const loginLink = (invite?: string) => `<a href="/api/auth/google/start${invite ? "?invite=" + encodeURIComponent(invite) : ""}">Sign in with Google</a>`;

function memberList(req: Request, session: NonNullable<ReturnType<typeof requestSession>>) {
  const list = actorMemberships(session);
  if (!list.length) return "<p>No workspace memberships yet.</p>";
  return "<ul>" + list.map(m => `<li><a href="/w/${encodeURIComponent(m.workspaceId)}">${escapeHtml(m.name)}</a> — ${m.role}${
    m.role === "member" ? `<form action="/api/auth/memberships/leave" method="post">${csrfField(req)}${field("workspaceId", m.workspaceId)}<button>Leave workspace</button></form>` : ""
  }</li>`).join("") + "</ul>";
}

export function signInPage(req: Request) {
  const result = googleRequest(req);
  if (!result.ok) return result.res;
  return html("Sign in to Stash House", loginLink());
}

export function accountPage(req: Request) {
  const result = googleRequest(req);
  if (!result.ok) return result.res;
  const session = requestSession(req);
  if (!session) return privateResponse(NextResponse.redirect(result.cfg.origin + "/auth/sign-in", 303));
  const members = actorMemberships(session);
  const forms = members.filter(m => m.role === "owner").map(m =>
    `<form action="/api/auth/invitations" method="post">${csrfField(req)}${field("workspaceId", m.workspaceId)}
      <label>Invite a member to ${escapeHtml(m.name)} <input type="email" name="email" required></label>
      <button>Create invitation link</button></form>`).join("");
  return html("Your workspaces", memberList(req, session) + forms +

    `<form action="/api/auth/logout" method="post">${csrfField(req)}<button>Sign out</button></form>`, true);
}

/** GET never reads or consumes an invitation; it presents only the current actor's memberships. */
export function acceptPage(req: Request) {
  const result = googleRequest(req);
  if (!result.ok) return result.res;
  const params = new URL(req.url).searchParams.getAll("invite");
  const token = tokenSchema.safeParse(params.length === 1 ? params[0] : null);
  if (!token.success) return authError(400);
  const session = requestSession(req);
  if (!session) return html("Accept invitation", loginLink(token.data));
  return html("Accept invitation", memberList(req, session) +
    `<form method="post" action="/api/auth/invitations/accept">${csrfField(req)}${field("token", token.data)}<button>Accept invitation</button></form>
     <p>${loginLink(token.data)} again if your invitation was created after your last sign-in.</p>
     <p><a href="/auth/account">Your account</a></p>`, true);
}
