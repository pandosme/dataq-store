// All configuration comes from environment variables (see .env.example).

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (Number.isNaN(value)) throw new Error(`${name} must be an integer, got "${raw}"`);
  return value;
}

function list(name) {
  return (process.env[name] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function retentionInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a non-negative integer number of days`);
  }
  return value;
}

export function loadConfig() {
  const config = {
    mqtt: {
      url: process.env.MQTT_URL || 'mqtt://localhost:1883',
      username: process.env.MQTT_USERNAME || undefined,
      password: process.env.MQTT_PASSWORD || undefined,
      clientId: process.env.MQTT_CLIENT_ID || `dataq-store-${Math.random().toString(16).slice(2, 10)}`,
      // DataQ publishes on <prefix>/path/<serial>, <prefix>/image/<serial>, <prefix>/connect/<serial>.
      topicPrefix: (process.env.MQTT_TOPIC_PREFIX || 'dataq').replace(/\/+$/, ''),
    },
    mongo: {
      url: process.env.MONGO_URL || 'mongodb://localhost:27017',
      db: process.env.MONGO_DB || 'dataq-store',
    },
    api: {
      port: int('PORT', 3310),
      // Bearer tokens accepted by the read-only API. At least one is required.
      tokens: list('API_TOKENS'),
      maxResults: int('API_MAX_RESULTS', 50000),
      maxTimeMs: int('API_MAX_TIME_MS', 30000),
    },
    retention: {
      // false: no daily cleanup and no TTL index changes, so the database is left as it is.
      enabled: (process.env.RETENTION_ENABLED || 'true') !== 'false',
      // 0 = keep forever.
      pathDays: retentionInt('PATH_RETENTION_DAYS', 365),
      snapshotDays: retentionInt('SNAPSHOT_RETENTION_DAYS', 90),
    },
    // Keep every snapshot in the `snapshots` collection, not only the latest per camera.
    snapshotHistory: (process.env.SNAPSHOT_HISTORY || 'true') !== 'false',
    logLevel: process.env.LOG_LEVEL || 'info',
    adminPassword: process.env.DATAQ_ADMIN_PASSWORD || '',
    adminCookieSecure: process.env.ADMIN_COOKIE_SECURE === 'true',
    // API only: no MQTT ingest and no index/TTL changes, so a read-only MongoDB user is enough.
    // For a development instance that reads production's database.
    readOnly: process.env.READ_ONLY === 'true',
  };
  if (config.api.tokens.length === 0) {
    throw new Error('API_TOKENS is empty: set at least one token for the read-only API');
  }
  return config;
}
