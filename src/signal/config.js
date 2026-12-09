// Generator configuration from the environment, validated once. Used by the server (refuses to
// start on errors) and by `npm run doctor` (prints every problem). Blank values count as unset, so
// an empty `API_BASE_URL=` line in .env does not silently become "".

const DEFAULTS = {
  PORT: '8791',
  GENERATOR_WATCH_FILE: 'data/watches.json',
  GENERATOR_SNAPSHOT_DIR: 'data/mls-snapshots',
  REALTOR_CA_MAX_LISTINGS: '500',
  REALTOR_CA_MAX_SPLITS: '2',
  MLS_CACHE_TTL_MS: String(12 * 3600e3),
  SHUTDOWN_TIMEOUT_MS: '60000',
  SIGNALS_TIMEOUT_MS: '30000',
  MLS_MAX_INVENTORY: '0',
  MLS_INVENTORY_PAGE_SIZE: '100',
  MLS_INVENTORY_PAGE_INTERVAL_MS: '600000',
};

export function loadConfig(env = process.env) {
  const v = (k) => (env[k] ?? '').trim() || DEFAULTS[k] || undefined;
  const int = (k) => Number(v(k));
  const errors = [];
  const warnings = [];

  const fixtureFile = v('MLS_FIXTURE_FILE');
  const config = {
    port: int('PORT'),
    assignSecret: v('SIGNAL_GENERATOR_ASSIGN_SECRET'),
    apiBaseUrl: v('API_BASE_URL') ?? v('WORTHINGTON_BASE_URL'),
    watchFile: v('GENERATOR_WATCH_FILE'),
    snapshotDir: v('GENERATOR_SNAPSHOT_DIR'),
    fixtureFile,
    defaultAdapter: v('MLS_DEFAULT_ADAPTER') ?? (fixtureFile ? 'fixture' : 'realtor_ca'),
    realtorCa: { maxListings: int('REALTOR_CA_MAX_LISTINGS'), maxSplits: int('REALTOR_CA_MAX_SPLITS'), hasToken: !!(v('REALTOR_CA_APIFY_TOKEN') ?? v('APIFY_TOKEN')) },
    // Geocodio is the production geocoder: picked whenever its key is set, unless GEOCODER says otherwise.
    geocoder: v('GEOCODER') ?? (v('GEOCODIO_API_KEY') ? 'geocodio' : 'none'),
    geocoderUserAgent: v('GEOCODER_USER_AGENT'),
    geocodioApiKey: v('GEOCODIO_API_KEY'),
    // 0 = no cap (the contract has none); see engine.maxInventory
    maxInventory: int('MLS_MAX_INVENTORY'),
    inventoryPageSize: int('MLS_INVENTORY_PAGE_SIZE'),
    inventoryPageIntervalMs: int('MLS_INVENTORY_PAGE_INTERVAL_MS'),
    mergeCrossListings: v('MLS_MERGE_CROSS_LISTINGS') === 'true',
    cacheTtlMs: int('MLS_CACHE_TTL_MS'),
    shutdownTimeoutMs: int('SHUTDOWN_TIMEOUT_MS'),
    signalsTimeoutMs: int('SIGNALS_TIMEOUT_MS'),
  };

  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) errors.push(`PORT must be 1-65535 (got "${v('PORT')}")`);
  if (!config.assignSecret) errors.push('SIGNAL_GENERATOR_ASSIGN_SECRET is not set; every Worthington call would get 401');
  else if (config.assignSecret.length < 24) warnings.push('SIGNAL_GENERATOR_ASSIGN_SECRET is shorter than 24 characters; use a long random value');
  if (!config.apiBaseUrl) errors.push('API_BASE_URL (or WORTHINGTON_BASE_URL) is not set; signals have nowhere to go');
  else {
    try {
      const u = new URL(config.apiBaseUrl);
      if (!/^https?:$/.test(u.protocol)) errors.push('API_BASE_URL must be http(s)');
      else if (u.protocol === 'http:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) warnings.push('API_BASE_URL is plain http; signal bodies and credentials would travel unencrypted');
      if (u.pathname !== '/' && u.pathname !== '') warnings.push(`API_BASE_URL has a path ("${u.pathname}"); the spec expects Worthington's origin, and /signals is appended`);
    } catch { errors.push(`API_BASE_URL is not a valid URL ("${config.apiBaseUrl}")`); }
  }
  if (!['realtor_ca', 'fixture'].includes(config.defaultAdapter)) errors.push(`MLS_DEFAULT_ADAPTER "${config.defaultAdapter}" is not an installed adapter (realtor_ca, fixture)`);
  if (config.defaultAdapter === 'fixture' && !fixtureFile) errors.push('MLS_DEFAULT_ADAPTER=fixture needs MLS_FIXTURE_FILE');
  if (config.defaultAdapter === 'realtor_ca' && !config.realtorCa.hasToken) errors.push('realtor_ca adapter has no feed credential: set REALTOR_CA_APIFY_TOKEN (or APIFY_TOKEN)');
  if (fixtureFile && config.defaultAdapter === 'fixture') warnings.push('running on fixture data (MLS_FIXTURE_FILE), not a live source');
  if (!Number.isInteger(config.realtorCa.maxListings) || config.realtorCa.maxListings < 10) errors.push('REALTOR_CA_MAX_LISTINGS must be an integer >= 10');
  if (!Number.isInteger(config.realtorCa.maxSplits) || config.realtorCa.maxSplits < 0 || config.realtorCa.maxSplits > 4) errors.push('REALTOR_CA_MAX_SPLITS must be 0-4');
  if (!['none', 'nominatim', 'geocodio'].includes(config.geocoder)) errors.push(`GEOCODER must be none, nominatim or geocodio (got "${config.geocoder}")`);
  if (config.geocoder === 'geocodio' && !config.geocodioApiKey) errors.push('GEOCODER=geocodio needs GEOCODIO_API_KEY');
  if (!Number.isInteger(config.maxInventory) || config.maxInventory < 0) errors.push('MLS_MAX_INVENTORY must be 0 (no cap) or a positive integer');
  if (!Number.isInteger(config.inventoryPageSize) || config.inventoryPageSize < 0) errors.push('MLS_INVENTORY_PAGE_SIZE must be 0 (no paging) or a positive integer');
  if (!Number.isInteger(config.inventoryPageIntervalMs) || config.inventoryPageIntervalMs < 1000) errors.push('MLS_INVENTORY_PAGE_INTERVAL_MS must be an integer >= 1000');
  if (config.inventoryPageSize > 0 && config.cacheTtlMs < config.inventoryPageIntervalMs) warnings.push('MLS_CACHE_TTL_MS is shorter than MLS_INVENTORY_PAGE_INTERVAL_MS: each inventory page re-reads the source and costs Apify credit');
  if (config.geocoder === 'nominatim' && !config.geocoderUserAgent) errors.push('GEOCODER=nominatim needs GEOCODER_USER_AGENT (OSM usage policy)');
  if (config.geocoder === 'none') warnings.push('no geocoder (set GEOCODIO_API_KEY): address watches need address.lat/lng on the hire, and "St"/"Street" hires are not deduped');
  if (!Number.isFinite(config.cacheTtlMs) || config.cacheTtlMs < 0) errors.push('MLS_CACHE_TTL_MS must be >= 0');
  if (!Number.isFinite(config.shutdownTimeoutMs) || config.shutdownTimeoutMs < 0) errors.push('SHUTDOWN_TIMEOUT_MS must be >= 0');
  if (!Number.isInteger(config.signalsTimeoutMs) || config.signalsTimeoutMs < 1000) errors.push('SIGNALS_TIMEOUT_MS must be an integer >= 1000');
  if (config.mergeCrossListings) warnings.push('MLS_MERGE_CROSS_LISTINGS=true: one signal per home, not per board listing (beyond the spec)');

  return { config, errors, warnings };
}
