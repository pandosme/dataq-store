import { withCameraLock } from './camera-lock.js';
import { log } from './log.js';

const DAY_MS = 86400000;
const MIN_DATE_MS = -8640000000000000;

export function retentionDays(value, fallback, label) {
  const days = value == null ? fallback : value;
  if (!Number.isSafeInteger(days) || days < 0) {
    throw new Error(`${label} must be a non-negative integer number of days`);
  }
  return days;
}

export async function assertNoTtlIndexes(store) {
  for (const collection of [store.paths, store.snapshots]) {
    const indexes = await collection.indexes();
    const ttl = indexes.filter((index) => index.expireAfterSeconds !== undefined);
    if (ttl.length) throw new Error(`TTL indexes remain on ${collection.collectionName}: ${ttl.map((i) => i.name).join(', ')}`);
  }
}

export async function runRetention(store, defaults, now = new Date()) {
  await assertNoTtlIndexes(store);
  const cameras = await store.cameras.find({}, { projection: { serialNumber: 1 } }).toArray();
  const total = { paths: 0, snapshots: 0 };
  let failures = 0;
  for (const { serialNumber: serial } of cameras) {
    if (typeof serial !== 'string' || !serial) {
      log.warn('Retention skipped camera without a serial number', {});
      continue;
    }
    try {
      await withCameraLock(serial, async () => {
        const camera = await store.cameras.findOne({ serialNumber: serial }, {
          projection: { retentionDays: 1, snapshotRetentionDays: 1, 'speedBackfill.status': 1 },
        });
        if (!camera) {
          log.warn('Retention skipped camera removed during cleanup', { serial });
          return;
        }
        const pathDays = retentionDays(camera.retentionDays, defaults.pathDays, `Camera ${serial} path retention`);
        const snapshotDays = retentionDays(camera.snapshotRetentionDays, defaults.snapshotDays, `Camera ${serial} snapshot retention`);
        let paths = 0;
        let snapshots = 0;
        if (pathDays && camera.speedBackfill?.status !== 'running') {
          const cutoff = now.getTime() - pathDays * DAY_MS;
          paths = (await store.paths.deleteMany({ serial, timestamp: { $lt: cutoff },
            counterPending: { $exists: false }, speedPending: { $exists: false } })).deletedCount;
        }
        if (snapshotDays) {
          const cutoff = now.getTime() - snapshotDays * DAY_MS;
          if (cutoff >= MIN_DATE_MS) {
            snapshots = (await store.snapshots.deleteMany({ serial, timestamp: { $lt: new Date(cutoff) } })).deletedCount;
          }
        }
        total.paths += paths;
        total.snapshots += snapshots;
        log.info('Retention camera cleanup', { serial, pathDays, snapshotDays, paths, snapshots });
      });
    } catch (err) {
      failures++;
      log.error('Retention camera cleanup failed; deletion may be partial', { serial, error: err.message });
    }
  }
  if (failures) throw new Error(`Retention failed for ${failures} camera(s); check the logs`);
  return total;
}

export function nextRetentionRun(now = new Date()) {
  const next = new Date(now);
  next.setUTCHours(3, 0, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

export function startRetention(store, defaults, state) {
  let stopped = false;
  let timer;
  let running = Promise.resolve();
  function schedule() {
    if (stopped) return;
    const next = nextRetentionRun();
    state.nextRunAt = next;
    timer = setTimeout(() => {
      state.lastRunAt = new Date();
      running = runRetention(store, defaults, state.lastRunAt)
        .then((result) => {
          state.lastSuccessAt = new Date();
          state.lastError = null;
          log.info('Retention cleanup complete', result);
        })
        .catch((err) => {
          state.lastError = err.message;
          log.error('Retention cleanup failed', { error: err.message });
        })
        .finally(schedule);
    }, Math.max(0, next.getTime() - Date.now()));
  }
  schedule();
  log.info('Retention cleanup scheduled', { nextRunAt: state.nextRunAt, timezone: 'UTC' });
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
