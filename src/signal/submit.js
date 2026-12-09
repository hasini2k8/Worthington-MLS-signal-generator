// POST {API_BASE_URL}/signals with the contract credential. Retries network errors, timeouts, 500
// and 503 with the same sourceId; never retries 400 / 422; 401 means the credential is dead.
// A 503 with Retry-After waits at least that long (capped at maxRetryAfterMs).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Retry-After as seconds or an HTTP date, in ms from now; null when absent or unreadable. */
export function retryAfterMs(header, now = Date.now()) {
  if (header == null || header === '') return null;
  const s = String(header).trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const at = Date.parse(s);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

export function createSubmitter({
  apiBaseUrl, fetchImpl = fetch, retryDelaysMs = [1000, 5000, 15000], minIntervalMs = 250,
  timeoutMs = 30_000, maxRetryAfterMs = 60_000,
} = {}) {
  if (!apiBaseUrl) throw new Error('API_BASE_URL (or WORTHINGTON_BASE_URL) is required');
  const url = `${apiBaseUrl.replace(/\/+$/, '')}/signals`;
  let lastAt = 0;

  /** @returns {Promise<{status: number, body: any, error?: string}>} status 0 = network failure or timeout */
  return async function submit(credential, request) {
    for (let attempt = 0; ; attempt++) {
      const wait = lastAt + minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastAt = Date.now();
      let status = 0; let body = null; let error; let after = null;
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = res.status;
        if (status === 503) after = retryAfterMs(res.headers?.get?.('retry-after'));
        body = await res.json().catch(() => null);
      } catch (e) {
        status = 0; body = null;
        error = e.name === 'TimeoutError' ? `no answer within ${timeoutMs} ms` : e.message;
      }
      const retryable = status === 0 || status === 500 || status === 503;
      if (!retryable || attempt >= retryDelaysMs.length) return { status, body, error };
      await sleep(Math.max(retryDelaysMs[attempt], Math.min(after ?? 0, maxRetryAfterMs)));
    }
  };
}
