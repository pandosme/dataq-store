import { MongoClient } from 'mongodb';
import { log } from './log.js';

const MIGRATION_ID = 'ttl-index-migration';
const INDEX_OPTIONS = ['name', 'v', 'unique', 'sparse', 'partialFilterExpression', 'collation', 'hidden', 'storageEngine'];

export async function connectDb(config) {
  const client = new MongoClient(config.mongo.url, { appName: 'dataq-store' });
  await client.connect();
  const db = client.db(config.mongo.db);
  const collections = {
    cameras: db.collection('cameras'),
    paths: db.collection('pathevents'),
    snapshots: db.collection('snapshots'),
    occupancy: db.collection('occupancy'),
    counters: db.collection('counters'),
    counterEvents: db.collection('counter_events'),
    speedReadings: db.collection('speed_readings'),
  };
  try {
    if (config.readOnly) log.warn('READ_ONLY: no ingest, indexes and retention left as they are', {});
    else await ensureIndexes(db, collections, config.retention?.enabled !== false);
  } catch (err) {
    await client.close();
    throw err;
  }
  log.info('MongoDB connected', { db: config.mongo.db });
  return { client, db, ...collections };
}

async function ensureIndexes(db, { paths, snapshots, occupancy, cameras, counters, counterEvents, speedReadings }, retention) {
  // Same query patterns as the Grafana dashboard: per camera, per label, by time.
  await paths.createIndex({ serial: 1, timestamp: -1 });
  await paths.createIndex({ serial: 1, class: 1, timestamp: -1 });
  await paths.createIndex({ serial: 1, _id: 1 });
  await paths.createIndex({ counterPending: 1 }, { sparse: true });
  await paths.createIndex({ speedPending: 1 }, { sparse: true });
  // Makes ingest idempotent: a QoS 1 redelivery of the same path is not stored twice.
  // Only paths with a DataQ tracking id are covered: DataQ Analyzer's history has
  // none, and there (serial, timestamp) is not unique (see identity.js).
  const identityKey = { serial: 1, id: 1, timestamp: 1 };
  const partial = { id: { $exists: true } };
  const existing = await paths.indexes();
  const current = existing.find((i) => i.name === 'path_identity');
  if (current && JSON.stringify(current.partialFilterExpression) !== JSON.stringify(partial)) {
    await paths.dropIndex('path_identity'); // dataq-store 0.1.0 index without the partial filter
  }
  if (!current || JSON.stringify(current.partialFilterExpression) !== JSON.stringify(partial)) {
    if (existing.some((i) => i.name === 'path_identity_nonunique')) await paths.dropIndex('path_identity_nonunique');
    try {
      await paths.createIndex(identityKey, { unique: true, name: 'path_identity', partialFilterExpression: partial });
    } catch (err) {
      if (err.code !== 11000) throw err;
      await paths.createIndex(identityKey, { name: 'path_identity_nonunique' });
      log.warn('pathevents has duplicate paths; using a non-unique identity index. '
        + 'Run `node src/dedupe.js` to remove duplicates, then restart.', {});
    }
  }
  await snapshots.createIndex({ serial: 1, timestamp: -1 });
  await occupancy.createIndex({ serial: 1, timestamp: 1, area: 1 });
  await occupancy.createIndex({ timestamp: 1 });
  await counters.createIndex({ serial: 1 });
  await counters.createIndex({ 'job.status': 1 });
  await counterEvents.createIndex({ counter: 1, version: 1, time: 1 });
  await counterEvents.createIndex({ serial: 1 });
  await speedReadings.createIndex({ serial: 1, timestamp: 1 });
  await cameras.createIndex({ serialNumber: 1 }, { unique: true });

  // Existing TTL indexes only have to go when this instance runs retention cleanup.
  if (retention) await migrateTtlIndexes(db, paths, snapshots);
  else log.warn('RETENTION_ENABLED=false: no cleanup; existing TTL indexes left as they are', {});
}

async function migrateTtlIndexes(db, paths, snapshots) {
  const metadata = db.collection('dataq_store_metadata');
  const collections = { [paths.collectionName]: paths, [snapshots.collectionName]: snapshots };
  const pending = await metadata.findOne({ _id: MIGRATION_ID });

  async function rebuild(migration) {
    const collection = collections[migration.collection];
    if (!collection) throw new Error(`Unknown pending TTL migration collection: ${migration.collection}`);
    const current = (await collection.indexes()).find((index) => index.name === migration.options.name);
    if (current && JSON.stringify(current.key) !== JSON.stringify(migration.key)) {
      throw new Error(`Pending TTL migration conflicts with index ${migration.options.name}`);
    }
    if (current?.expireAfterSeconds !== undefined) {
      log.warn('Removing TTL from index', { collection: collection.collectionName, index: current.name });
      await collection.dropIndex(current.name);
    }
    try {
      await collection.createIndex(migration.key, migration.options);
    } catch (err) {
      log.error('TTL index rebuild failed; startup will retry the recorded migration', {
        collection: collection.collectionName, index: migration.options.name, error: err.message,
      });
      throw err;
    }
    await metadata.deleteOne({ _id: MIGRATION_ID });
    log.info('TTL index rebuilt without expiry', { collection: collection.collectionName, index: migration.options.name });
  }

  if (pending) await rebuild(pending);

  const migrations = [];
  for (const [collection, field] of [[paths, 'createdAt'], [snapshots, 'timestamp']]) {
    for (const index of await collection.indexes()) {
      if (index.expireAfterSeconds === undefined) continue;
      const keys = Object.keys(index.key);
      if (keys.length !== 1 || keys[0] !== field || ![1, -1].includes(index.key[field])) {
        throw new Error(`Unexpected TTL index ${index.name} on ${collection.collectionName}; review it before enabling retention`);
      }
      const unsupported = Object.keys(index).filter((key) =>
        !['key', 'expireAfterSeconds', 'ns', 'background', ...INDEX_OPTIONS].includes(key));
      if (unsupported.length) throw new Error(`Cannot safely rebuild TTL index ${index.name}: unsupported options ${unsupported.join(', ')}`);
      const options = Object.fromEntries(INDEX_OPTIONS.filter((key) => index[key] !== undefined).map((key) => [key, index[key]]));
      migrations.push({ collection: collection.collectionName, key: index.key, options });
    }
  }
  for (const migration of migrations) {
    await metadata.insertOne({ _id: MIGRATION_ID, ...migration });
    await rebuild(migration);
  }
}
