// Cadence: every watch is due promptly after accept, then 7 days after its last successful
// scrape (jittered). Failed scrapes back off inside the engine. Paused, expired and
// credential-rejected watches are skipped.
export function startScheduler(engine, { tickMs = 30e3 } = {}) {
  const tick = () => {
    const now = engine.now();
    for (const w of engine.store.all()) {
      engine.expireIfDue(w);
      if (!engine.isActive(w) || w.credentialRejected) continue;
      if (w.nextDueAt && Date.parse(w.nextDueAt) > now) continue;
      engine.startScrape(w.contractId, 'cadence');
    }
  };
  const timer = setInterval(tick, tickMs);
  timer.unref?.();
  setImmediate(tick);
  return { tick, stop: () => clearInterval(timer) };
}
