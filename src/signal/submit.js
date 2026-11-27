// POST {API_BASE_URL}/signals with the contract credential. Retries network errors, 500 and 503
// with the same sourceId; never retries 400 / 422; 401 means the credential is dead.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createSubmitter({ apiBaseUrl, fetchImpl = fetch, retryDelaysMs = [1000, 5000, 15000], minIntervalMs = 250 } = {}) {
  if (!apiBaseUrl) throw new Error('API_BASE_URL (or WORTHINGTON_BASE_URL) is required');
  const url = `${apiBaseUrl.replace(/\/+$/, '')}/signals`;
  let lastAt = 0;

  /** @returns {Promise<{status: number, body: any, error?: string}>} status 0 = network failure */
  return async function submit(credential, request) {
    for (let attempt = 0; ; attempt++) {
      const wait = lastAt + minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastAt = Date.now();
      let status = 0; let body = null; let error;
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
        });
        status = res.status;
        body = await res.json().catch(() => null);
      } catch (e) { error = e.message; }
      const retryable = status === 0 || status === 500 || status === 503;
      if (!retryable || attempt >= retryDelaysMs.length) return { status, body, error };
      await sleep(retryDelaysMs[attempt]);
    }
  };
}
