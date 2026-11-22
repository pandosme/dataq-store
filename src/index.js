import { loadConfig } from './config.js';
import { connectDb } from './db.js';
import { startIngest } from './ingest.js';
import { createApi } from './api.js';
import { log, setLogLevel } from './log.js';

const config = loadConfig();
setLogLevel(config.logLevel);

const stats = { startedAt: new Date(), readOnly: config.readOnly, mqttConnected: false, messages: {}, lastStoredAt: null };
const store = await connectDb(config);
const mqttClient = config.readOnly ? null : startIngest(store, config, stats);
const server = createApi(store, config, stats).listen(config.api.port, () => {
  log.info('API listening', { port: config.api.port });
});

async function shutdown(signal) {
  log.info('Shutting down', { signal });
  server.close();
  if (mqttClient) await new Promise((resolve) => mqttClient.end(false, {}, resolve));
  await store.client.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
