// Minimal Apify API client (no SDK dependency). Starts an actor run, waits for it,
// then downloads the default dataset. Token comes from APIFY_TOKEN and is sent as a
// Bearer header, never in the URL.
const BASE = 'https://api.apify.com/v2';

function token(override) {
  const t = override ?? process.env.APIFY_TOKEN;
  if (!t) throw new Error('APIFY_TOKEN is not set. Copy .env.example to .env and add your token (Apify Console > Settings > Integrations).');
  return t;
}

async function call(path, init = {}, tok) {
  const res = await fetch(`${BASE}${path}`, {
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
