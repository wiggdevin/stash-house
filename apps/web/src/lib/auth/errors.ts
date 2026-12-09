export class RequestScopeError extends Error {
  constructor(readonly status: 401 | 403) {
    super(status === 401 ? "authentication required" : "forbidden");
  }
}
