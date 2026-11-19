// Copies paths, cameras and snapshots into dataq-store's database.
//
//   node src/migrate.js --from <mongodb-url> --from-db <db> [--format analyzer|store] [--dry-run]
//
// The target is the service's own MONGO_URL / MONGO_DB, so inside the container
// (docker compose run --rm dataq-store node src/migrate.js ...) it writes to the
// database dataq-store uses. Safe to re-run: paths are upserted on
// (serial, id, timestamp), so anything already present is skipped.
//
// --format analyzer  source is a DataQ Analyzer database (default)
// --format store     source is another dataq-store database
import { parseArgs } from 'node:util';
import { MongoClient, Binary } from 'mongodb';
import { connectDb } from './db.js';
import { setLogLevel } from './log.js';

setLogLevel(process.env.LOG_LEVEL || 'info');

const { values: args } = parseArgs({
  options: {
    from: { type: 'string' },
    'from-db': { type: 'string', default: 'dataq-analyzer' },
    format: { type: 'string', default: 'analyzer' },
    'dry-run': { type: 'boolean', default: false },
    batch: { type: 'string', default: '1000' },
  },
});
if (!args.from) {
  console.error('usage: node src/migrate.js --from <mongodb-url> --from-db <db> [--format analyzer|store] [--dry-run]');
  process.exit(2);
}
if (!['analyzer', 'store'].includes(args.format)) {
  console.error('--format must be analyzer or store');
  process.exit(2);
}
const dryRun = args['dry-run'];
const BATCH = Number(args.batch);
const DAY_MS = 86400000;
const retention = {
  pathDays: Number(process.env.PATH_RETENTION_DAYS ?? 365),
  snapshotDays: Number(process.env.SNAPSHOT_RETENTION_DAYS ?? 90),
};
const target = { url: process.env.MONGO_URL || 'mongodb://localhost:27017', db: process.env.MONGO_DB || 'dataq-store' };

// Internal fields of the source app that are not DataQ data.
const DROP = ['_id', '__v', 'updatedAt'];

function toPathDoc(src) {
  if (!Array.isArray(src.path) || !src.serial) return null;
  const doc = { ...src };
  for (const k of DROP) delete doc[k];
  doc.serial = String(doc.serial).toUpperCase();
  if (!(doc.createdAt instanceof Date)) {
    doc.createdAt = typeof doc.timestamp === 'number' ? new Date(doc.timestamp) : new Date();
  }
  return doc;
}

function pathUpsert(doc) {
  const identity = { serial: doc.serial, id: doc.id ?? null, timestamp: doc.timestamp ?? null };
  const insert = { ...doc };
  for (const k of Object.keys(identity)) delete insert[k];
  return { updateOne: { filter: identity, update: { $setOnInsert: insert }, upsert: true } };
}

async function migratePaths(source, store) {
  const cutoff = retention.pathDays ? new Date(Date.now() - retention.pathDays * DAY_MS) : null;
  const stats = { read: 0, inserted: 0, existing: 0, invalid: 0, expired: 0 };
  let oldest = null;
  let ops = [];

  const flush = async () => {
    if (!ops.length) return;
    if (dryRun) {
      // Count what is already in the target, without writing.
      const present = await store.paths.countDocuments({ $or: ops.map((o) => o.updateOne.filter) });
      stats.existing += present;
      stats.inserted += ops.length - present;
    } else {
      const r = await store.paths.bulkWrite(ops, { ordered: false });
      stats.inserted += r.upsertedCount;
      stats.existing += ops.length - r.upsertedCount;
    }
    ops = [];
  };

  const cursor = source.collection('pathevents').find({}, { sort: { _id: 1 }, batchSize: BATCH });
  for await (const src of cursor) {
    stats.read++;
    const doc = toPathDoc(src);
    if (!doc) { stats.invalid++; continue; }
    // TTL would delete these at once; don't copy them.
    if (cutoff && doc.createdAt < cutoff) { stats.expired++; continue; }
    if (!oldest || doc.createdAt < oldest) oldest = doc.createdAt;
    ops.push(pathUpsert(doc));
    if (ops.length >= BATCH) await flush();
    if (stats.read % 50000 === 0) console.log('  paths read', stats.read);
  }
  await flush();
  return { ...stats, oldest };
}

// Camera metadata and latest snapshot. Never copies Analyzer's camera
// credentials (username/password) or its per-camera settings.
function toCamera(src, format) {
  const serialNumber = String(src.serialNumber || '').toUpperCase();
  if (!serialNumber) return null;
  const meta = {};
  for (const k of ['name', 'location', 'model', 'labels']) if (src[k] !== undefined && src[k] !== '') meta[k] = src[k];
  const address = src.address || src.ipAddress;
  if (address) meta.address = address;

  let snapshot = null;
  if (format === 'analyzer' && typeof src.latestSnapshot === 'string' && src.latestSnapshot) {
    snapshot = {
      image: new Binary(Buffer.from(src.latestSnapshot.replace(/^data:image\/\w+;base64,/, ''), 'base64')),
      timestamp: src.latestSnapshotTimestamp || new Date(),
      rotation: src.rotation || 0,
      aspectRatio: src.aspectRatio || '16:9',
    };
  } else if (format === 'store' && src.latestSnapshot?.image) {
    snapshot = src.latestSnapshot;
  }
  return { serialNumber, meta, snapshot, archived: Boolean(src.archivedAt) };
}

async function migrateCameras(source, store, format) {
  const stats = { read: 0, written: 0, archivedSkipped: 0, snapshots: 0 };
  for await (const src of source.collection('cameras').find({})) {
    stats.read++;
    const cam = toCamera(src, format);
    if (!cam) continue;
    if (cam.archived) { stats.archivedSkipped++; continue; }
    if (cam.snapshot) stats.snapshots++;
    if (dryRun) { stats.written++; continue; }
    // Existing target values win: the live service may already have newer data.
    await store.cameras.updateOne(
      { serialNumber: cam.serialNumber },
      { $setOnInsert: { ...cam.meta, firstSeen: src.firstSeen || src.createdAt || new Date() } },
      { upsert: true },
    );
    if (cam.snapshot) {
      await store.cameras.updateOne(
        { serialNumber: cam.serialNumber, $or: [{ latestSnapshot: { $exists: false } },
          { 'latestSnapshot.timestamp': { $lt: cam.snapshot.timestamp } }] },
        { $set: { latestSnapshot: cam.snapshot } },
      );
    }
    stats.written++;
  }
  return stats;
}

// Snapshot history exists only in dataq-store sources.
async function migrateSnapshots(source, store) {
  const stats = { read: 0, inserted: 0, existing: 0 };
  const cutoff = retention.snapshotDays ? new Date(Date.now() - retention.snapshotDays * DAY_MS) : null;
  for await (const src of source.collection('snapshots').find(cutoff ? { timestamp: { $gte: cutoff } } : {})) {
    stats.read++;
    if (dryRun) continue;
    const { _id, ...doc } = src;
    const r = await store.snapshots.updateOne({ serial: doc.serial, timestamp: doc.timestamp },
      { $setOnInsert: doc }, { upsert: true });
    if (r.upsertedCount) stats.inserted++; else stats.existing++;
  }
  return stats;
}

const sourceClient = new MongoClient(args.from, { appName: 'dataq-store-migrate' });
await sourceClient.connect();
const source = sourceClient.db(args['from-db']);
const sourceCount = await source.collection('pathevents').estimatedDocumentCount();
console.log(`source ${args['from-db']} (${args.format}): ~${sourceCount} paths`);
console.log(`target ${target.db}${dryRun ? ' (dry run, nothing is written)' : ''}`);
console.log(`retention: paths ${retention.pathDays || 'forever'} days, snapshots ${retention.snapshotDays || 'forever'} days`);

async function openTarget() {
  if (!dryRun) return connectDb({ mongo: target, retention }); // also creates indexes and TTL
  const client = new MongoClient(target.url, { appName: 'dataq-store-migrate' });
  await client.connect();
  const db = client.db(target.db);
  return { client, cameras: db.collection('cameras'), paths: db.collection('pathevents'), snapshots: db.collection('snapshots') };
}
const store = await openTarget();
const started = Date.now();
console.log('cameras', await migrateCameras(source, store, args.format));
if (args.format === 'store') console.log('snapshots', await migrateSnapshots(source, store));
console.log('paths', await migratePaths(source, store));
console.log(`done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
await sourceClient.close();
await store.client.close();
