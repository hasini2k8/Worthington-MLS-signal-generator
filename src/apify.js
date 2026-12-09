// Minimal Apify API client (no SDK dependency). Starts an actor run, waits for it,
// then downloads the default dataset. Token comes from APIFY_TOKEN and is sent as a
// Bearer header, never in the URL.
const BASE = 'https://api.apify.com/v2';

function token(override) {
  const t = override ?? process.env.APIFY_TOKEN;
  if (!t) throw new Error('APIFY_TOKEN is not set. Copy .env.example to .env and add your token (Apify Console > Settings > Integrations).');
  return t;
}

// Each REST call gets 2 minutes (run polling asks Apify to hold the request up to 60 s).
const CALL_TIMEOUT_MS = 120_000;

async function call(path, init = {}, tok) {
  const res = await fetch(`${BASE}${path}`, {
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    ...init,
    headers: { Authorization: `Bearer ${token(tok)}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`Apify ${init.method ?? 'GET'} ${path} -> ${res.status}: ${(await res.text()).slice(0, 500)}`);
  return res.json();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs an actor and returns its dataset items.
 * @param {string} actorId e.g. "scrapemind/realtor-ca-scraper"
 * @param {object} input actor input JSON
 * @param {{timeoutSec?: number, log?: (s: string) => void, token?: string}} opts  token overrides APIFY_TOKEN
 */
export async function runActor(actorId, input, { timeoutSec = 1800, log = console.error, token: tok } = {}) {
  const id = actorId.replace('/', '~');
  const { data: run } = await call(`/acts/${encodeURIComponent(id)}/runs`, { method: 'POST', body: JSON.stringify(input) }, tok);
  log(`Started ${actorId} run ${run.id}`);

  const deadline = Date.now() + timeoutSec * 1000;
  let current = run;
  while (!['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`Run ${run.id} still ${current.status} after ${timeoutSec}s; fetch later with: mls fetch-run ${run.id}`);
    await sleep(5000);
    ({ data: current } = await call(`/actor-runs/${run.id}?waitForFinish=60`, {}, tok));
    log(`  ${current.status}`);
  }
  if (current.status !== 'SUCCEEDED') throw new Error(`Run ${run.id} ended with ${current.status}`);
  return datasetItems(current.defaultDatasetId, tok);
}

/** Downloads items from a finished run (useful when a run outlived the CLI timeout). */
export async function runItems(runId) {
  const { data: run } = await call(`/actor-runs/${runId}`);
  if (run.status !== 'SUCCEEDED') throw new Error(`Run ${runId} is ${run.status}`);
  return datasetItems(run.defaultDatasetId);
}

export async function datasetItems(datasetId, tok) {
  const items = [];
  const limit = 1000;
  for (let offset = 0; ; offset += limit) {
    const page = await call(`/datasets/${datasetId}/items?format=json&clean=true&offset=${offset}&limit=${limit}`, {}, tok);
    items.push(...page);
    if (page.length < limit) break;
  }
  return items;
}

/**
 * Recent runs of an actor (newest first) with their inputs, so a caller can reuse a run it already
 * paid for instead of starting the same one again (e.g. after the process was interrupted).
 * Only runs that succeeded or are still going are returned.
 */
export async function recentRunsWithInput(actorId, { sinceMs = 48 * 3600e3, limit = 200, token: tok } = {}) {
  const id = actorId.replace('/', '~');
  const { data } = await call(`/acts/${encodeURIComponent(id)}/runs?desc=1&limit=${limit}`, {}, tok);
  const since = Date.now() - sinceMs;
  const runs = data.items.filter((r) => Date.parse(r.startedAt) >= since && ['SUCCEEDED', 'RUNNING', 'READY'].includes(r.status));
  const out = [];
  for (const r of runs) {
    try {
      const res = await fetch(`${BASE}/key-value-stores/${r.defaultKeyValueStoreId}/records/INPUT`, { headers: { Authorization: `Bearer ${token(tok)}` }, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
      if (res.ok) out.push({ id: r.id, status: r.status, datasetId: r.defaultDatasetId, input: await res.json() });
    } catch { /* skip a run whose input cannot be read */ }
  }
  return out;
}

/** Waits for a run that is already going, then returns its dataset items. */
export async function waitForRunItems(runId, { timeoutSec = 3600, token: tok } = {}) {
  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    const { data: run } = await call(`/actor-runs/${runId}?waitForFinish=60`, {}, tok);
    if (run.status === 'SUCCEEDED') return datasetItems(run.defaultDatasetId, tok);
    if (['FAILED', 'ABORTED', 'TIMED-OUT'].includes(run.status)) throw new Error(`Run ${runId} ended with ${run.status}`);
    if (Date.now() > deadline) throw new Error(`Run ${runId} still ${run.status} after ${timeoutSec}s`);
  }
}
