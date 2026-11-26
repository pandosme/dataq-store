// Runs against the disposable MongoDB started by test/e2e/shared.sh.
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { connectDb } from '../../src/db.js';
import { runRetention } from '../../src/retention.js';

const url = process.env.RETENTION_TEST_MONGO_URL || 'mongodb://127.0.0.1:27117';
const client = new MongoClient(url);
await client.connect();
const name = `dataq-store-retention-test-${process.pid}`;
const db = client.db(name);
const paths = db.collection('pathevents');
const snapshots = db.collection('snapshots');
const cameras = db.collection('cameras');
const now = new Date('2026-01-31T12:00:00Z');
const day = 86400000;
const old = (days) => now.getTime() - days * day;
let store;
try {
  await cameras.insertMany([
    { serialNumber: 'A', archivedAt: new Date(), retentionDays: 10, snapshotRetentionDays: 20 },
    { serialNumber: 'B', retentionDays: 0, snapshotRetentionDays: 0 },
    { serialNumber: 'C' },
  ]);
  await paths.insertMany([
    { serial: 'A', timestamp: old(11), createdAt: new Date() },
    { serial: 'A', timestamp: old(10), createdAt: new Date() },
    { serial: 'B', timestamp: old(500), createdAt: new Date() },
    { serial: 'C', timestamp: old(31), createdAt: new Date() },
    { serial: 'ORPHAN', timestamp: old(500), createdAt: new Date() },
    { serial: 'A', timestamp: 'invalid', createdAt: new Date() },
  ]);
  await snapshots.insertMany([
    { serial: 'A', timestamp: new Date(old(21)) },
    { serial: 'A', timestamp: new Date(old(20)) },
    { serial: 'B', timestamp: new Date(old(500)) },
    { serial: 'C', timestamp: new Date(old(41)) },
    { serial: 'ORPHAN', timestamp: new Date(old(500)) },
  ]);
  await paths.createIndex({ createdAt: 1 }, {
    name: 'shared_createdAt', expireAfterSeconds: 1000000000,
    partialFilterExpression: { serial: { $exists: true } },
  });
  await snapshots.createIndex({ timestamp: 1 }, { name: 'ttl_timestamp', expireAfterSeconds: 1000000000 });
  const readonly = await connectDb({ mongo: { url, db: name }, readOnly: true });
  assert.equal((await paths.indexes()).find((i) => i.name === 'shared_createdAt').expireAfterSeconds, 1000000000);
  assert.equal(await db.listCollections({ name: 'dataq_store_metadata' }).hasNext(), false);
  await readonly.client.close();
  store = await connectDb({ mongo: { url, db: name }, readOnly: false });
  const pathIndex = (await paths.indexes()).find((i) => i.name === 'shared_createdAt');
  assert.equal(pathIndex.expireAfterSeconds, undefined);
  assert.deepEqual(pathIndex.partialFilterExpression, { serial: { $exists: true } });
  assert.equal((await snapshots.indexes()).find((i) => i.name === 'ttl_timestamp').expireAfterSeconds, undefined);
  assert.equal(await db.collection('dataq_store_metadata').countDocuments(), 0);

  const result = await runRetention(store, { pathDays: 30, snapshotDays: 40 }, now);
  assert.deepEqual(result, { paths: 2, snapshots: 2 });
  assert.equal(await paths.countDocuments({ serial: 'A' }), 2, 'cutoff boundary and invalid timestamp remain');
  assert.equal(await paths.countDocuments({ serial: 'B' }), 1, 'zero keeps data');
  assert.equal(await paths.countDocuments({ serial: 'ORPHAN' }), 1, 'unknown devices are not deleted');
  assert.equal(await snapshots.countDocuments({ serial: 'A' }), 1);
  assert.equal(await snapshots.countDocuments({ serial: 'B' }), 1);
  assert.equal(await snapshots.countDocuments({ serial: 'ORPHAN' }), 1);

  await cameras.updateOne({ serialNumber: 'A' }, { $set: { retentionDays: -1 } });
  await paths.insertOne({ serial: 'C', timestamp: old(31) });
  await assert.rejects(runRetention(store, { pathDays: 30, snapshotDays: 40 }, now), /Retention failed for 1 camera/);
  assert.equal(await paths.countDocuments({ serial: 'C' }), 0, 'other cameras still receive cleanup');
  await cameras.updateOne({ serialNumber: 'A' }, { $set: { retentionDays: 10 } });

  await paths.dropIndex('shared_createdAt');
  await db.collection('dataq_store_metadata').insertOne({
    _id: 'ttl-index-migration', collection: 'pathevents', key: { createdAt: 1 },
    options: { name: 'shared_createdAt', partialFilterExpression: { serial: { $exists: true } } },
  });
  await store.client.close();
  store = await connectDb({ mongo: { url, db: name }, readOnly: false });
  assert.ok((await paths.indexes()).some((i) => i.name === 'shared_createdAt'));
  assert.equal(await db.collection('dataq_store_metadata').countDocuments(), 0);

  await paths.dropIndex('shared_createdAt');
  await paths.createIndex({ createdAt: 1 }, { name: 'shared_createdAt', expireAfterSeconds: 1000000000 });
  await paths.createIndex({ otherDate: 1 }, { name: 'unexpected_ttl', expireAfterSeconds: 1000000000 });
  await assert.rejects(runRetention(store, { pathDays: 30, snapshotDays: 40 }, now), /TTL indexes remain/);
  await store.client.close();
  store = null;
  await assert.rejects(connectDb({ mongo: { url, db: name }, readOnly: false }), /Unexpected TTL index/);
  assert.ok((await paths.indexes()).some((i) => i.name === 'unexpected_ttl' && i.expireAfterSeconds !== undefined));
  assert.ok((await paths.indexes()).some((i) => i.name === 'shared_createdAt' && i.expireAfterSeconds !== undefined),
    'preflight fails before migrating any index');
  // RETENTION_ENABLED=false: startup leaves every TTL index as it is.
  const off = await connectDb({ mongo: { url, db: name }, readOnly: false, retention: { enabled: false } });
  await off.client.close();
  for (const index of ['unexpected_ttl', 'shared_createdAt']) {
    assert.ok((await paths.indexes()).some((i) => i.name === index && i.expireAfterSeconds !== undefined),
      `retention disabled keeps ${index}`);
  }
  console.log('retention MongoDB integration test passed');
} finally {
  if (store) await store.client.close();
  await db.dropDatabase();
  await client.close();
}
