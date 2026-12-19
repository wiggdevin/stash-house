export const REQUEST_SCOPE_ERROR_BRAND = Symbol.for("stash.RequestScopeError");
export const requestScopeMessage = (status: 401 | 403): "authentication required" | "forbidden" => status === 401 ? "authentication required" : "forbidden";

export class RequestScopeError extends Error {
  readonly [REQUEST_SCOPE_ERROR_BRAND] = true;
  override readonly name = "RequestScopeError";
  constructor(readonly status: 401 | 403) { super(requestScopeMessage(status)); }
}

export function isRequestScopeError(e: unknown): e is RequestScopeError {
  if (e instanceof RequestScopeError) return true;
  if (!(e instanceof Error)) return false;
  const c = e as Error & { status?: unknown; [REQUEST_SCOPE_ERROR_BRAND]?: unknown };
  return c[REQUEST_SCOPE_ERROR_BRAND] === true && (c.status === 401 || c.status === 403);
}
