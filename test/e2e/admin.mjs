// Runs against the disposable MongoDB started by test/e2e/shared.sh.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { MongoClient } from 'mongodb';
import { createApi } from '../../src/api.js';
import { handleMessage } from '../../src/ingest.js';
import { collectSpeeds } from '../../src/speed.js';
import { runRetention } from '../../src/retention.js';

const client = new MongoClient(process.env.ADMIN_TEST_MONGO_URL || 'mongodb://127.0.0.1:27117');
await client.connect();
const db = client.db(`dataq-store-admin-test-${process.pid}`);
const store = {
  cameras: db.collection('cameras'),
  paths: db.collection('pathevents'),
  snapshots: db.collection('snapshots'),
  occupancy: db.collection('occupancy'),
  speedReadings: db.collection('speed_readings'),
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
  async function request(path, body, bearer) {
    return fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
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

  const at = Date.parse('2026-06-07T22:15:00Z'); // Monday 00:15 in Stockholm.
  const from = at - 86400000;
  const to = at + 86400000;
  let track = 0;
  const record = (maxSpeed, overrides) => ({ serial: 'CAM1', id: `track-${++track}`, timestamp: at, class: 'Car', maxSpeed, ...overrides });
  await store.paths.insertMany([
    record(10), record(10.01), record(39), record(40), record(0, { timestamp: from }),
    record(12, { timestamp: at + 3600000, class: 'Truck' }),
    record(99, { class: 'Human' }), record(99, { serial: 'CAM2' }),
    record(11, { timestamp: from - 1 }), record(11, { timestamp: to }),
    record(-1), record(NaN), record(Infinity), record('12'), record(null), record([12]),
  ]);
  const options = '/api/speed/devices';
  const history = (view) => `/api/speed/${view}?serial=CAM1&from=${from}&to=${to}`;
  const read = async (path) => {
    const response = await request(path, undefined, 'reader');
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };
  assert.equal((await request(history('hours'))).status, 401);
  assert.deepEqual(await read(options), []);
  const speed = '/admin/api/cameras/CAM1/speed';
  const settings = { limitKph: 36, unit: 'm/s', timeZone: 'Europe/Stockholm' };
  assert.equal((await request(`${speed}-backfill`, {})).status, 409);
  assert.equal((await request('/admin/api/cameras/UNKNOWN/speed', settings)).status, 404);
  for (const invalid of [{ limitKph: 0 }, { unit: 'mph' }, { timeZone: 'Not/A/Zone' }]) {
    assert.equal((await request(speed, { ...settings, ...invalid })).status, 400);
  }
  assert.equal((await request(speed, settings)).status, 200);
  assert.deepEqual((await read(options)).map(({ value }) => value), ['CAM1']);
  assert.ok((await read(history('distribution'))).every(({ count }) => count === 0));
  assert.equal((await request(`${speed}-backfill`, {})).status, 200);
  assert.equal((await request(`${speed}-backfill`, {})).status, 409);
  await collectSpeeds(store);
  assert.equal((await store.cameras.findOne({ serialNumber: 'CAM1' })).speedBackfill.status, 'complete');
  assert.equal((await request(`${speed}-backfill`, {})).status, 200);
  await collectSpeeds(store);
  const distribution = await read(history('distribution'));
  assert.deepEqual(distribution.map(({ category }) => category), Array.from({ length: 140 }, (_, i) => String(i + 1)));
  assert.deepEqual(distribution.filter((bin) => bin.count), [
    { category: '36', count: 2 }, { category: '43', count: 1 }, { category: '140', count: 1 },
  ]);
  const hours = await read(history('hours'));
  assert.equal(hours.length, 24);
  assert.deepEqual(hours.slice(0, 3), [
    { category: '00:00', count: 3 }, { category: '01:00', count: 1 }, { category: '02:00', count: 0 },
  ]);
  const weekdays = await read(history('weekdays'));
  assert.equal(weekdays.length, 7);
  assert.deepEqual(weekdays.filter((bin) => bin.count), [{ category: 'Monday', count: 4 }]);
  assert.equal((await request(speed, { ...settings, limitKph: 40 })).status, 200);
  assert.deepEqual((await read(history('weekdays'))).filter((bin) => bin.count), [{ category: 'Monday', count: 3 }]);

  const live = Buffer.from(JSON.stringify({ ...record(15, { timestamp: at + 7200000 }), path: [] }));
  const ingest = () => handleMessage(store, config, 'dataq/path/CAM1', live);
  assert.equal(await ingest(), 'stored');
  assert.equal(await ingest(), 'duplicate');
  await store.paths.dropIndex('createdAt_1');
  const cleanup = () => runRetention(store, { pathDays: 1, snapshotDays: 0 }, new Date(to + 86400000 * 2));
  await cleanup();
  assert.equal(await store.paths.countDocuments({ speedPending: true }), 1);
  await collectSpeeds(store);
  await cleanup();
  assert.equal(await store.paths.countDocuments({ serial: 'CAM1', timestamp: { $exists: true } }), 0);
  assert.equal((await read(history('hours'))).find((bin) => bin.category === '02:00').count, 1);
  // The same MQTT event can be stored again after retention, but not counted again.
  assert.equal(await ingest(), 'stored');
  await collectSpeeds(store);
  assert.equal((await read(history('hours'))).find((bin) => bin.category === '02:00').count, 1);

  assert.equal((await request(speed, { ...settings, unit: 'km/h', limitKph: 10 })).status, 200);
  assert.equal((await read(history('distribution'))).find((bin) => bin.category === '10').count, 2);
  assert.equal((await request('/admin/api/cameras/CAM1/archive', {})).status, 200);
  assert.deepEqual(await read(options), []);
  assert.equal((await request(history('hours'), undefined, 'reader')).status, 404);
  assert.equal((await request('/admin/api/cameras/CAM1/restore', {})).status, 200);
  assert.equal((await request(speed, { limitKph: null })).status, 200);
  assert.deepEqual(await read(options), []);
  await handleMessage(store, config, 'dataq/path/CAM1', Buffer.from(JSON.stringify({ ...record(16), path: [] })));
  await collectSpeeds(store);
  assert.equal((await request(speed, { ...settings, unit: 'km/h' })).status, 200);
  assert.equal((await read(history('distribution'))).find((bin) => bin.category === '16').count, 0);
  assert.equal((await read(history('distribution'))).find((bin) => bin.category === '10').count, 2);
  assert.equal((await request('/admin/api/cameras/CAM1/archive', {})).status, 200);
  assert.equal((await request('/admin/api/cameras/CAM1/purge', { confirm: 'PURGE CAM1' })).status, 200);
  assert.equal(await store.speedReadings.countDocuments({ serial: 'CAM1' }), 0);
  console.log('admin and vehicle speed MongoDB integration tests passed');
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.dropDatabase();
  await client.close();
}
