export const REQUEST_SCOPE_ERROR_BRAND = Symbol.for("stash.RequestScopeError");

export function requestScopeMessage(status: 401 | 403): "authentication required" | "forbidden" {
  return status === 401 ? "authentication required" : "forbidden";
}

export class RequestScopeError extends Error {
  readonly [REQUEST_SCOPE_ERROR_BRAND] = true;
  override readonly name = "RequestScopeError";
  constructor(readonly status: 401 | 403) {
    super(requestScopeMessage(status));
  }
}

export function isRequestScopeError(e: unknown): e is RequestScopeError {
  if (e instanceof RequestScopeError) return true;
  if (!(e instanceof Error)) return false;
  const candidate = e as Error & { status?: unknown; [REQUEST_SCOPE_ERROR_BRAND]?: unknown };
  return candidate[REQUEST_SCOPE_ERROR_BRAND] === true && (candidate.status === 401 || candidate.status === 403);
}
