// Error kinds an adapter must distinguish (spec: Provider adapters).
export class AdapterError extends Error {
  /** @param {'rate_limited'|'auth'|'transient'|'config'} kind */
  constructor(kind, message, { retryAfterMs } = {}) {
    super(message);
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}
