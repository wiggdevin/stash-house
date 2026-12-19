import { listCredentials, revokeCredential } from "@stash/data";
import { z } from "zod";
import { readAuthConfig } from "@/lib/auth/config";
import { notFound, parseJson, requestStoreScope, safeDecode, scopedGuarded, storeOf } from "@/lib/api-kit";
import { cancelPair, decidePair, pendingPairs, pollPair, startPair, type PairKind } from "./pairing";

export const PairId = z.string().regex(/^pr_[a-f0-9]{32}$/);
const Challenge = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const PollCancelBody = z.strictObject({ pairId: PairId, verifier: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/) });
const ExtStartBody = z.strictObject({ clientName: z.string().trim().min(1).max(60), browser: z.enum(["chrome", "edge", "brave", "chromium"]), challenge: Challenge });
const AsstStartBody = z.strictObject({ clientName: z.string().trim().min(1).max(60), challenge: Challenge });

export const pairStartRoute = (path: string, kind: PairKind, guard: (req: Request) => Response | null) =>
  scopedGuarded(path, "POST", async (req) => {
    const denied = guard(req);
    if (denied) return denied;
    const body = await parseJson(req, kind === "extension" ? ExtStartBody : AsstStartBody);
    if (!body.ok) return body.res;
    const out = kind === "extension"
      ? startPair(body.data as z.infer<typeof ExtStartBody>)
      : startPair({ clientName: body.data.clientName, browser: "", challenge: body.data.challenge, kind: "assistant", storeScope: requestStoreScope(req) });
    if (!out.ok) return Response.json({ error: "too many pairing requests; wait a minute" }, { status: 429 });
    const { pair } = out, cfg = readAuthConfig();
    const base = kind === "extension" && cfg.mode === "open" && cfg.remote?.host === req.headers.get("host") ? cfg.remote.origin! : req.url;
    const approveUrl = new URL(kind === "extension" ? "/connect-extension" : `/connect-assistant?pair=${pair.id}`, base).toString();
    return Response.json(
      { pairId: pair.id, userCode: pair.userCode, approveUrl, expiresAt: new Date(pair.expiresAt).toISOString() },
      kind === "assistant" ? { status: 201, headers: { "cache-control": "no-store" } } : { status: 201 },
    );
  });

export const pairPollRoute = (path: string, kind: PairKind, guard: (req: Request) => Response | null, pendingNoStore = false) =>
  scopedGuarded(path, "POST", async (req) => {
    const denied = guard(req);
    if (denied) return denied;
    const body = await parseJson(req, PollCancelBody);
    if (!body.ok) return body.res;
    const out = pollPair(requestStoreScope(req), body.data.pairId, body.data.verifier, Date.now(), kind);
    if (out.status === 200) return Response.json({ token: out.token, tokenId: out.tokenId, scopes: out.scopes, expiresAt: out.expiresAt }, { headers: { "cache-control": "no-store" } });
    if (out.status === 202) return Response.json({ status: "pending" }, pendingNoStore ? { status: 202, headers: { "cache-control": "no-store" } } : { status: 202 });
    if (out.status === 403) return Response.json({ error: "forbidden: wrong verifier" }, { status: 403 });
    return out.status === 404 ? notFound("unknown pairing request") : Response.json({ error: "pairing request is closed" }, { status: 410 });
  });

export const pairCancelRoute = (path: string, kind: PairKind, guard: (req: Request) => Response | null) =>
  scopedGuarded(path, "POST", async (req) => {
    const denied = guard(req);
    if (denied) return denied;
    const body = await parseJson(req, PollCancelBody);
    if (!body.ok) return body.res;
    const s = cancelPair(body.data.pairId, body.data.verifier, Date.now(), kind);
    if (s === 200) return Response.json({ status: "cancelled" });
    if (s === 403) return Response.json({ error: "forbidden: wrong verifier" }, { status: 403 });
    return s === 404 ? notFound("unknown pairing request") : Response.json({ error: "pairing request is closed" }, { status: 410 });
  });

export const pairDecideRoute = <S extends z.ZodObject<{ pairId: typeof PairId; approve: z.ZodBoolean } & z.ZodRawShape>>(
  path: string,
  kind: PairKind,
  guard: (req: Request) => Response | null,
  schema: S,
  scopesOf?: (data: z.infer<S>) => readonly string[],
) => scopedGuarded(path, "POST", async (req) => {
  const denied = guard(req);
  if (denied) return denied;
  const body = await parseJson(req, schema);
  if (!body.ok) return body.res;
  const data = body.data as { pairId: string; approve: boolean } & z.infer<S>;
  const s = decidePair(data.pairId, data.approve, Date.now(), kind, scopesOf?.(data));
  return s === 404 ? notFound("unknown pairing request") : s === 410 ? Response.json({ error: "pairing request is closed" }, { status: 410 }) : Response.json({ ok: true });
});

export const tokenListRoute = (path: string, kind: PairKind, guard: (req: Request) => Response | null) =>
  scopedGuarded(path, "GET", (req) => {
    const denied = guard(req);
    if (denied) return denied;
    const tokens = listCredentials(storeOf(req), kind).map(({ id, name, browser, scopes, createdAt, lastUsedAt, expiresAt, revokedAt }) =>
      kind === "extension" ? { id, name, browser, createdAt, lastUsedAt, expiresAt, revokedAt } : { id, name, scopes, createdAt, lastUsedAt, expiresAt, revokedAt },
    );
    const pending = pendingPairs(Date.now(), kind).map((p) => ({
      pairId: p.id, userCode: p.userCode, clientName: p.clientName, ...(kind === "extension" ? { browser: p.browser } : {}), expiresAt: new Date(p.expiresAt).toISOString(),
    }));
    return Response.json({ tokens, pending }, { headers: { "cache-control": "no-store" } });
  });

export const tokenRevokeRoute = (path: string, kind: PairKind, guard: (req: Request) => Response | null, missingMsg: string) =>
  scopedGuarded(path, "POST", async (req, ctx: { params: Promise<{ id: string }> }) => {
    const denied = guard(req);
    if (denied) return denied;
    const id = safeDecode((await ctx.params).id), store = storeOf(req);
    if (!listCredentials(store, kind).some((t) => t.id === id)) return notFound(missingMsg);
    revokeCredential(store, id);
    return Response.json({ ok: true });
  });
