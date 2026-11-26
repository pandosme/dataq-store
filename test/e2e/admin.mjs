// Runs against the disposable MongoDB started by test/e2e/shared.sh.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { MongoClient } from 'mongodb';
import { createApi } from '../../src/api.js';
import { handleMessage } from '../../src/ingest.js';

const client = new MongoClient(process.env.ADMIN_TEST_MONGO_URL || 'mongodb://127.0.0.1:27117');
await client.connect();
const db = client.db(`dataq-store-admin-test-${process.pid}`);
const store = {
  cameras: db.collection('cameras'),
  paths: db.collection('pathevents'),
  snapshots: db.collection('snapshots'),
  occupancy: db.collection('occupancy'),
};
const config = {
  api: { tokens: ['reader'], maxResults: 100, maxTimeMs: 1000 },
  adminPassword: 'admin-test-password', adminCookieSecure: false, readOnly: false,
  retention: { pathDays: 365, snapshotDays: 90 },
  mqtt: { topicPrefix: 'dataq' }, snapshotHistory: true,
};
let server;
try {
  await store.cameras.insertMany([
    { serialNumber: 'CAM1', name: 'Gate', password: 'camera-secret', latestSnapshot: 'image' },
    { serialNumber: 'CAM2', name: 'Other', archivedAt: new Date() },
  ]);
  await store.paths.insertMany([{ serial: 'CAM1' }, { serial: 'CAM2' }]);
  await store.snapshots.insertMany([{ serial: 'CAM1' }, { serial: 'CAM2' }]);
  await store.occupancy.insertMany([{ serial: 'CAM1' }, { serial: 'CAM2' }]);
  await store.paths.createIndex({ createdAt: 1 }, { expireAfterSeconds: 86400 });
  server = createApi(store, config, {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie;
  async function request(path, body) {
    return fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json', 'X-DataQ-Admin': '1' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }
  const login = await request('/admin/api/login', { password: config.adminPassword });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
  const list = await (await request('/admin/api/cameras')).json();
  assert.equal(list.data.length, 2);
  assert.doesNotMatch(JSON.stringify(list), /camera-secret/);
  assert.equal((await (await request('/admin/api/status')).json()).data.ttlIndexes.paths[0].expireAfterSeconds, 86400);
  assert.equal((await request('/admin/api/cameras/CAM1/retention', { retentionDays: 0, snapshotRetentionDays: null })).status, 200);
  assert.equal((await store.cameras.findOne({ serialNumber: 'CAM1' })).retentionDays, 0);
  assert.equal((await request('/admin/api/cameras/CAM1/archive', {})).status, 200);
  assert.equal(await handleMessage(store, config, 'dataq/connect/CAM1', Buffer.from('{"connected":true}')), 'skipped');
  assert.equal((await request('/admin/api/cameras/CAM1/purge', { confirm: 'PURGE CAM1' })).status, 200);
  assert.equal(await store.paths.countDocuments({ serial: 'CAM1' }), 0);
  assert.equal(await store.snapshots.countDocuments({ serial: 'CAM1' }), 0);
  assert.equal(await store.occupancy.countDocuments({ serial: 'CAM1' }), 0);
  assert.equal(await store.paths.countDocuments({ serial: 'CAM2' }), 1);
  const camera = await store.cameras.findOne({ serialNumber: 'CAM1' });
  assert.equal(camera.latestSnapshot, undefined);
  assert.equal(camera.password, 'camera-secret');
  assert.equal((await request('/admin/api/cameras/CAM1/restore', {})).status, 200);
  assert.equal((await store.cameras.findOne({ serialNumber: 'CAM1' })).archivedAt, undefined);
  await store.paths.insertOne({ serial: 'CAM1' });
  await store.snapshots.insertOne({ serial: 'CAM1' });
  await store.occupancy.insertOne({ serial: 'CAM1' });
  assert.equal((await request('/admin/api/cameras/CAM1/delete', { confirm: 'DELETE CAM1' })).status, 200);
  assert.equal(await store.cameras.countDocuments({ serialNumber: 'CAM1' }), 0);
  assert.equal(await store.paths.countDocuments({ serial: 'CAM1' }), 0);
  assert.equal(await store.snapshots.countDocuments({ serial: 'CAM1' }), 0);
  assert.equal(await store.occupancy.countDocuments({ serial: 'CAM1' }), 0);
  assert.equal(await store.paths.countDocuments({ serial: 'CAM2' }), 1);
  assert.equal(await handleMessage(store, config, 'dataq/connect/CAM1', Buffer.from('{"connected":true}')), 'stored');
  assert.equal((await store.cameras.findOne({ serialNumber: 'CAM1' })).connected, true);
  assert.equal((await store.paths.indexes()).find((i) => i.expireAfterSeconds !== undefined).expireAfterSeconds, 86400);
  console.log('admin MongoDB integration test passed');
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.dropDatabase();
  await client.close();
}
