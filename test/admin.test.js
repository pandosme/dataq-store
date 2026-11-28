import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApi } from '../src/api.js';
import { handleMessage } from '../src/ingest.js';

function fakeStore() {
  const cameras = [
    { serialNumber: 'CAM1', name: 'Gate', password: 'camera-secret', latestImage: 'image' },
    { serialNumber: 'CAM2', name: 'Other', archivedAt: new Date(), latestSnapshot: 'image' },
  ];
  const paths = [{ serial: 'CAM1' }, { serial: 'CAM2' }];
  const snapshots = [{ serial: 'CAM1' }, { serial: 'CAM2' }];
  const occupancy = [{ serial: 'CAM1' }, { serial: 'CAM2' }];
  function collection(docs, indexes = []) {
    return {
      async indexes() { return indexes; },
      find(_query, { projection }) {
        return { sort() { return this; }, async toArray() {
          return docs.map((doc) => Object.fromEntries(Object.keys(projection)
            .filter((key) => projection[key] && key in doc).map((key) => [key, doc[key]])));
        } };
      },
      async findOne(query) { return docs.find((doc) => doc.serialNumber === query.serialNumber) || null; },
      async updateOne(query, update, options = {}) {
        let doc = docs.find((d) => d.serialNumber === query.serialNumber);
        if (!doc && options.upsert) {
          doc = { serialNumber: query.serialNumber, ...update.$setOnInsert };
          docs.push(doc);
        }
        if (!doc) throw new Error('unexpected update');
        Object.assign(doc, update.$set);
        for (const key of Object.keys(update.$unset || {})) delete doc[key];
      },
      async deleteMany(query) {
        const before = docs.length;
        for (let i = docs.length - 1; i >= 0; i--) if (docs[i].serial === query.serial) docs.splice(i, 1);
        return { deletedCount: before - docs.length };
      },
      async deleteOne(query) {
        const index = docs.findIndex((doc) => doc.serialNumber === query.serialNumber);
        if (index < 0) return { deletedCount: 0 };
        docs.splice(index, 1);
        return { deletedCount: 1 };
      },
    };
  }
  return {
    cameras: collection(cameras),
    paths: collection(paths, [{ name: 'ttl_createdAt', key: { createdAt: 1 }, expireAfterSeconds: 86400 }]),
    snapshots: collection(snapshots),
    occupancy: collection(occupancy),
    docs: { cameras, paths, snapshots, occupancy },
  };
}

async function setup(t, overrides = {}) {
  const store = fakeStore();
  const config = {
    api: { tokens: ['reader'], maxResults: 100, maxTimeMs: 1000 },
    adminPassword: 'admin-secret', adminCookieSecure: false, readOnly: false,
    retention: { pathDays: 365, snapshotDays: 90 }, ...overrides,
  };
  const server = createApi(store, config, {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, { method = 'GET', body, cookie, header = true } = {}) => fetch(base + path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(method === 'POST' && header ? { 'X-DataQ-Admin': '1' } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  async function login() {
    const response = await request('/admin/api/login', { method: 'POST', body: { password: 'admin-secret' } });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  }
  return { store, request, login };
}

test('admin requires a password and a session, and does not expose camera credentials', async (t) => {
  const { request, login } = await setup(t);
  assert.equal((await request('/admin')).status, 200);
  assert.equal((await request('/admin/api/cameras')).status, 401);
  assert.equal((await request('/admin/api/login', { method: 'POST', body: { password: 'wrong' } })).status, 401);
  assert.equal((await request('/admin/api/login', { method: 'POST', header: false, body: { password: 'admin-secret' } })).status, 403);
  const cookie = await login();
  const cameras = await (await request('/admin/api/cameras', { cookie })).json();
  assert.equal(cameras.data.length, 2);
  assert.doesNotMatch(JSON.stringify(cameras), /camera-secret/);
  const status = await (await request('/admin/api/status', { cookie })).json();
  assert.equal(status.data.ttlIndexes.paths[0].expireAfterSeconds, 86400);
  assert.equal((await request('/admin/api/logout', { method: 'POST', cookie, body: {} })).status, 200);
  assert.equal((await request('/admin/api/cameras', { cookie })).status, 401);
});

test('admin is disabled without a password and read-only mode blocks all mutations', async (t) => {
  const disabled = await setup(t, { adminPassword: '' });
  assert.equal((await disabled.request('/admin')).status, 404);
  const { store, request, login } = await setup(t, { readOnly: true });
  const cookie = await login();
  for (const action of ['archive', 'restore', 'purge', 'delete', 'retention', 'speed', 'speed-backfill']) {
    assert.equal((await request(`/admin/api/cameras/CAM1/${action}`, {
      method: 'POST', cookie, body: { confirm: 'PURGE CAM1' },
    })).status, 403);
  }
  assert.equal(store.docs.paths.length, 2);
  assert.equal(store.docs.cameras[0].archivedAt, undefined);
});

test('confirmed deletion removes a device and its data; new messages can recreate it', async (t) => {
  const { store, request, login } = await setup(t);
  const cookie = await login();
  const act = (serial, body) => request(`/admin/api/cameras/${serial}/delete`, { method: 'POST', cookie, body });
  assert.equal((await act('CAM1', { confirm: 'wrong' })).status, 400);
  assert.equal(store.docs.cameras.length, 2);
  const deleted = await (await act('CAM1', { confirm: 'DELETE CAM1' })).json();
  assert.deepEqual(deleted.data, { paths: 1, snapshots: 1, occupancy: 1 });
  assert.deepEqual(store.docs.cameras.map((camera) => camera.serialNumber), ['CAM2']);
  assert.deepEqual(store.docs.paths, [{ serial: 'CAM2' }]);
  assert.deepEqual(store.docs.snapshots, [{ serial: 'CAM2' }]);
  assert.deepEqual(store.docs.occupancy, [{ serial: 'CAM2' }]);
  const config = { mqtt: { topicPrefix: 'dataq' }, snapshotHistory: true };
  assert.equal(await handleMessage(store, config, 'dataq/connect/CAM1', Buffer.from('{"connected":true}')), 'stored');
  assert.equal(store.docs.cameras.find((camera) => camera.serialNumber === 'CAM1').connected, true);
  assert.equal((await act('CAM2', { confirm: 'DELETE CAM2' })).status, 200);
  assert.equal((await act('MISSING', { confirm: 'DELETE MISSING' })).status, 404);
});

test('failed deletion reports an error and keeps the device record for retry', async (t) => {
  const { store, request, login } = await setup(t);
  const cookie = await login();
  store.snapshots.deleteMany = async () => { throw new Error('database unavailable'); };
  const response = await request('/admin/api/cameras/CAM1/delete', {
    method: 'POST', cookie, body: { confirm: 'DELETE CAM1' },
  });
  assert.equal(response.status, 500);
  assert.ok(store.docs.cameras.find((camera) => camera.serialNumber === 'CAM1'));
  assert.equal(store.docs.snapshots.length, 2);
});

test('delete waits for in-flight ingestion before removing its data', async (t) => {
  const { store, request, login } = await setup(t);
  const cookie = await login();
  let release;
  let started;
  const blocked = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { started = resolve; });
  store.paths.updateOne = async () => { started(); await blocked; return { upsertedCount: 1 }; };
  const config = { mqtt: { topicPrefix: 'dataq' }, snapshotHistory: true };
  const ingest = handleMessage(store, config, 'dataq/path/CAM1', Buffer.from('{"path":[],"timestamp":1,"class":"Car"}'));
  await entered;
  const deletion = request('/admin/api/cameras/CAM1/delete', {
    method: 'POST', cookie, body: { confirm: 'DELETE CAM1' },
  });
  release();
  assert.equal(await ingest, 'stored');
  assert.equal((await deletion).status, 200);
  assert.equal(store.docs.cameras.some((camera) => camera.serialNumber === 'CAM1'), false);
  assert.equal(store.docs.paths.some((path) => path.serial === 'CAM1'), false);
});

test('archive, restore and confirmed purge affect only the selected camera', async (t) => {
  const { store, request, login } = await setup(t);
  const cookie = await login();
  const act = (serial, action, body = {}) => request(`/admin/api/cameras/${serial}/${action}`, { method: 'POST', cookie, body });
  assert.equal((await act('CAM1', 'purge', { confirm: 'PURGE CAM1' })).status, 409);
  assert.equal((await act('CAM1', 'retention', { retentionDays: -1, snapshotRetentionDays: null })).status, 400);
  assert.equal((await act('CAM1', 'retention', { retentionDays: 0, snapshotRetentionDays: 60 })).status, 200);
  assert.equal(store.docs.cameras[0].retentionDays, 0);
  assert.equal(store.docs.cameras[0].snapshotRetentionDays, 60);
  assert.equal((await act('CAM1', 'retention', { retentionDays: null, snapshotRetentionDays: null })).status, 200);
  assert.equal(store.docs.cameras[0].retentionDays, undefined);
  assert.equal((await act('CAM1', 'archive')).status, 200);
  assert.ok(store.docs.cameras[0].archivedAt);
  assert.equal((await act('CAM1', 'purge', { confirm: 'wrong' })).status, 400);
  assert.equal(store.docs.paths.length, 2);
  const purged = await (await act('CAM1', 'purge', { confirm: 'PURGE CAM1' })).json();
  assert.deepEqual(purged.data, { paths: 1, snapshots: 1, occupancy: 1 });
  assert.deepEqual(store.docs.paths, [{ serial: 'CAM2' }]);
  assert.deepEqual(store.docs.snapshots, [{ serial: 'CAM2' }]);
  assert.deepEqual(store.docs.occupancy, [{ serial: 'CAM2' }]);
  assert.equal(store.docs.cameras[0].latestImage, undefined);
  assert.equal((await act('CAM1', 'restore')).status, 200);
  assert.equal(store.docs.cameras[0].archivedAt, undefined);
  assert.equal((await act('MISSING', 'archive')).status, 404);
});

test('ingestion ignores archived cameras including a path serial from its payload', async () => {
  const store = fakeStore();
  const config = { mqtt: { topicPrefix: 'dataq' }, snapshotHistory: true };
  for (const [kind, message] of [
    ['connect', { connected: true }],
    ['image', { image: 'aW1hZ2U=' }],
    ['path', { serial: 'CAM2', path: [] }],
  ]) {
    assert.equal(await handleMessage(store, config, `dataq/${kind}/${kind === 'path' ? 'CAM1' : 'CAM2'}`,
      Buffer.from(JSON.stringify(message))), 'skipped');
  }
  assert.equal(store.docs.paths.length, 2);
  assert.equal(store.docs.snapshots.length, 2);
});

test('archive waits for an in-flight ingestion and prevents later messages', async (t) => {
  const { store, request, login } = await setup(t);
  const cookie = await login();
  let release;
  let started;
  const blocked = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { started = resolve; });
  let writes = 0;
  store.paths.updateOne = async () => { writes++; started(); await blocked; return { upsertedCount: 1 }; };
  const config = { mqtt: { topicPrefix: 'dataq' }, snapshotHistory: true };
  const message = Buffer.from(JSON.stringify({ path: [], timestamp: 1, class: 'Car' }));
  const ingest = handleMessage(store, config, 'dataq/path/CAM1', message);
  await entered;
  const archive = request('/admin/api/cameras/CAM1/archive', { method: 'POST', cookie, body: {} });
  release();
  assert.equal(await ingest, 'stored');
  assert.equal((await archive).status, 200);
  assert.equal(await handleMessage(store, config, 'dataq/path/CAM1', message), 'skipped');
  assert.equal(writes, 1);
});
