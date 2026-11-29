import { createHash } from 'node:crypto';
import { Decimal128 } from 'mongodb';
import { withCameraLock } from './camera-lock.js';
import { pathIdentity } from './identity.js';
import { log } from './log.js';

const VEHICLES = ['Car', 'Vehicle', 'Bus', 'Truck'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const BINS = {
  distribution: Array.from({ length: 140 }, (_, i) => String(i + 1)),
  hours: Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, '0')}:00`),
  weekdays: WEEKDAYS,
};
const KPH_PER_MPS = Decimal128.fromString('3.6');

export function speedSettings(body) {
  if (!Number.isFinite(body?.limitKph) || body.limitKph <= 0 ||
      !['m/s', 'km/h'].includes(body.unit) || typeof body.timeZone !== 'string' ||
      !/^[a-zA-Z][a-zA-Z0-9_+/-]{0,99}$/.test(body.timeZone)) return null;
  try {
    const timeZone = new Intl.DateTimeFormat('en', { timeZone: body.timeZone }).resolvedOptions().timeZone;
    return { limitKph: body.limitKph, unit: body.unit, timeZone };
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    return null;
  }
}

export function speedReading(path) {
  const { serial, class: label, timestamp, maxSpeed } = path;
  if (!VEHICLES.includes(label) || !Number.isFinite(timestamp) || timestamp < 0 ||
      timestamp > 8640000000000000 || !Number.isFinite(maxSpeed) || maxSpeed < 0) return null;
  // Use the ingest identity, not Mongo's path _id, so a replay after retention is not counted twice.
  const _id = createHash('sha256').update(JSON.stringify(pathIdentity(path))).digest('hex');
  return { _id, serial, timestamp, maxSpeed };
}

function readingUpsert(reading) {
  const { _id, ...fields } = reading;
  return { filter: { _id }, update: { $setOnInsert: fields }, upsert: true };
}

export async function collectSpeeds(store) {
  const pending = await store.paths.find({ speedPending: true }).project({ serial: 1 }).limit(200).toArray();
  for (const { _id, serial } of pending) await withCameraLock(serial, async () => {
    const path = await store.paths.findOne({ _id, speedPending: true });
    if (!path) return;
    const reading = speedReading(path);
    if (reading) {
      const { filter, update, upsert } = readingUpsert(reading);
      await store.speedReadings.updateOne(filter, update, { upsert });
    }
    await store.paths.updateOne({ _id }, { $unset: { speedPending: '' } });
  });

  const jobs = await store.cameras.find({ 'speedBackfill.status': 'running' }).project({ serialNumber: 1 }).toArray();
  for (const { serialNumber: serial } of jobs) await withCameraLock(serial, async () => {
    const camera = await store.cameras.findOne({ serialNumber: serial, 'speedBackfill.status': 'running' });
    if (!camera || camera.archivedAt || !speedSettings(camera.speedSettings)) return;
    const { end, after } = camera.speedBackfill;
    try {
      const batch = await store.paths.find({ serial, _id: { $lte: end, ...(after != null && { $gt: after }) } })
        .project({ serial: 1, id: 1, timestamp: 1, class: 1, bx: 1, by: 1, maxSpeed: 1 })
        .sort({ _id: 1 }).limit(500).toArray();
      const writes = batch.map(speedReading).filter(Boolean).map((reading) => ({ updateOne: readingUpsert(reading) }));
      if (writes.length) await store.speedReadings.bulkWrite(writes);
      await store.cameras.updateOne({ serialNumber: serial }, { $set: {
        'speedBackfill.status': batch.length < 500 ? 'complete' : 'running',
        ...(batch.length && { 'speedBackfill.after': batch.at(-1)._id }),
      }, $inc: { 'speedBackfill.scanned': batch.length } });
    } catch (err) {
      log.error('Speed backfill failed', { serial, error: err.message });
      await store.cameras.updateOne({ serialNumber: serial }, { $set: { 'speedBackfill.status': 'failed' } });
    }
  });
}

export function startSpeeds(store) {
  let stopped = false;
  let timer;
  let work;
  const schedule = (delay) => {
    if (!stopped) timer = setTimeout(() => {
      work = collectSpeeds(store).catch((err) => log.error('Speed collection failed; will retry', { error: err.message }))
        .finally(() => schedule(1000));
    }, delay);
  };
  schedule(0);
  return async () => { stopped = true; clearTimeout(timer); await work; };
}

export async function querySpeed(readings, { serial, from, to, settings, view, maxTimeMS }) {
  const { unit, limitKph, timeZone } = settings;
  const speed = { $toDecimal: '$maxSpeed' };
  const localDate = { date: { $toDate: '$timestamp' }, timezone: timeZone };
  const pipeline = [
    { $match: { serial, timestamp: { $gte: from, $lt: to } } },
    { $project: { timestamp: 1, kph: unit === 'm/s' ? { $multiply: [speed, KPH_PER_MPS] } : speed } },
  ];
  if (view === 'summary') {
    pipeline.push({ $group: {
      _id: null,
      totalVehicles: { $sum: 1 },
      speedingVehicles: { $sum: { $cond: [{ $gt: ['$kph', Decimal128.fromString(String(limitKph))] }, 1, 0] } },
    } });
    const [summary] = await readings.aggregate(pipeline, { maxTimeMS }).toArray();
    const totalVehicles = summary?.totalVehicles ?? 0;
    const speedingVehicles = summary?.speedingVehicles ?? 0;
    return [{
      totalVehicles,
      speedingVehicles,
      speedingPercentage: totalVehicles ? speedingVehicles / totalVehicles * 100 : 0,
    }];
  }
  if (view === 'distribution') {
    pipeline.push({ $match: { kph: { $gte: Decimal128.fromString('1'), $lt: Decimal128.fromString('141') } } });
  } else {
    pipeline.push({ $match: { kph: { $gt: Decimal128.fromString(String(limitKph)) } } });
  }
  const bin = view === 'distribution' ? { $toInt: { $floor: '$kph' } }
    : view === 'hours' ? { $hour: localDate }
    : { $subtract: [{ $isoDayOfWeek: localDate }, 1] };
  pipeline.push({ $group: { _id: bin, count: { $sum: 1 } } });
  const rows = await readings.aggregate(pipeline, { maxTimeMS }).toArray();
  const counts = new Map(rows.map(({ _id, count }) => [_id, count]));
  const result = BINS[view].map((category, i) => ({ category, count: counts.get(view === 'distribution' ? i + 1 : i) ?? 0 }));
  if (view === 'hours') result.sort((a, b) => b.count - a.count);
  return result;
}
