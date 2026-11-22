import { MongoClient } from 'mongodb';
import { log } from './log.js';

const DAY = 86400;

export async function connectDb(config) {
  const client = new MongoClient(config.mongo.url, { appName: 'dataq-store' });
  await client.connect();
  const db = client.db(config.mongo.db);
  const collections = {
    cameras: db.collection('cameras'),
    paths: db.collection('pathevents'),
    snapshots: db.collection('snapshots'),
  };
  if (config.readOnly) log.warn('READ_ONLY: no ingest, indexes and retention left as they are', {});
  else await ensureIndexes(db, collections, config.retention);
  log.info('MongoDB connected', { db: config.mongo.db });
  return { client, db, ...collections };
}

async function ensureIndexes(db, { paths, snapshots, cameras }, retention) {
  // Same query patterns as the Grafana dashboard: per camera, per label, by time.
  await paths.createIndex({ serial: 1, timestamp: -1 });
  await paths.createIndex({ serial: 1, class: 1, timestamp: -1 });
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
  await cameras.createIndex({ serialNumber: 1 }, { unique: true });

  await ensureTtl(db, paths, 'createdAt', retention.pathDays);
  await ensureTtl(db, snapshots, 'timestamp', retention.snapshotDays);
}

// TTL index on a Date field; changing the retention later updates it in place.
async function ensureTtl(db, collection, field, days) {
  const name = `ttl_${field}`;
  const indexes = await collection.indexes();
  // Reuse a plain single-field index on the same key (another app may have one).
  const existing = indexes.find((i) => i.name === name)
    || indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ [field]: 1 }));
  if (!days) {
    // Only drop our own TTL index; a borrowed one just loses its expiry.
    if (existing?.name === name) await collection.dropIndex(name);
    else if (existing?.expireAfterSeconds !== undefined) {
      log.warn('Index has a TTL that dataq-store did not create; left as is', { index: existing.name });
    }
    return;
  }
  const seconds = days * DAY;
  if (!existing) {
    await collection.createIndex({ [field]: 1 }, { name, expireAfterSeconds: seconds });
  } else if (existing.expireAfterSeconds !== seconds) {
    // collMod also turns a plain single-field index into a TTL index.
    await db.command({ collMod: collection.collectionName, index: { name: existing.name, expireAfterSeconds: seconds } });
  }
  log.info('Retention', { collection: collection.collectionName, days });
}
