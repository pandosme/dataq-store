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
  await ensureIndexes(db, collections, config.retention);
  log.info('MongoDB connected', { db: config.mongo.db });
  return { client, db, ...collections };
}

async function ensureIndexes(db, { paths, snapshots, cameras }, retention) {
  // Same query patterns as the Grafana dashboard: per camera, per label, by time.
  await paths.createIndex({ serial: 1, timestamp: -1 });
  await paths.createIndex({ serial: 1, class: 1, timestamp: -1 });
  // Makes ingest idempotent: a QoS 1 redelivery of the same path is not stored twice.
  await paths.createIndex({ serial: 1, id: 1, timestamp: 1 }, { unique: true, name: 'path_identity' });
  await snapshots.createIndex({ serial: 1, timestamp: -1 });
  await cameras.createIndex({ serialNumber: 1 }, { unique: true });

  await ensureTtl(db, paths, 'createdAt', retention.pathDays);
  await ensureTtl(db, snapshots, 'timestamp', retention.snapshotDays);
}

// TTL index on a Date field; changing the retention later updates it in place.
async function ensureTtl(db, collection, field, days) {
  const name = `ttl_${field}`;
  const existing = (await collection.indexes()).find((i) => i.name === name);
  if (!days) {
    if (existing) await collection.dropIndex(name);
    return;
  }
  const seconds = days * DAY;
  if (!existing) {
    await collection.createIndex({ [field]: 1 }, { name, expireAfterSeconds: seconds });
  } else if (existing.expireAfterSeconds !== seconds) {
    await db.command({ collMod: collection.collectionName, index: { name, expireAfterSeconds: seconds } });
  }
  log.info('Retention', { collection: collection.collectionName, days });
}
