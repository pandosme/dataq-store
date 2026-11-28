import { loadConfig } from './config.js';
import { connectDb } from './db.js';
import { startIngest } from './ingest.js';
import { createApi } from './api.js';
import { log, setLogLevel } from './log.js';
import { startRetention } from './retention.js';
import { startCounters } from './counters.js';
import { startSpeeds } from './speed.js';

const config = loadConfig();
setLogLevel(config.logLevel);

const stats = { startedAt: new Date(), readOnly: config.readOnly, mqttConnected: false, messages: {}, lastStoredAt: null };
const store = await connectDb(config);
stats.retention = { nextRunAt: null, lastRunAt: null, lastSuccessAt: null, lastError: null };
const stopRetention = config.readOnly || !config.retention.enabled ? null : startRetention(store, config.retention, stats.retention);
const mqttClient = config.readOnly ? null : startIngest(store, config, stats);
const stopCounters = config.readOnly ? null : startCounters(store);
const stopSpeeds = config.readOnly ? null : startSpeeds(store);
const server = createApi(store, config, stats).listen(config.api.port, () => {
  log.info('API listening', { port: config.api.port });
});

async function shutdown(signal) {
  log.info('Shutting down', { signal });
  server.close();
  if (mqttClient) await new Promise((resolve) => mqttClient.end(false, {}, resolve));
  if (stopRetention) await stopRetention();
  if (stopCounters) await stopCounters();
  if (stopSpeeds) await stopSpeeds();
  await store.client.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
