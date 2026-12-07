import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { connectDb } from '../../src/db.js';
import { createApi } from '../../src/api.js';
import { startCounters } from '../../src/counters.js';
import { handleMessage } from '../../src/ingest.js';
import { runRetention } from '../../src/retention.js';

const config = {
  mongo: { url: process.env.E2E_MONGO_URL || 'mongodb://127.0.0.1:27117', db: `counter-test-${process.pid}` },
  api: { tokens: ['test'], maxResults: 5000, maxTimeMs: 5000 }, adminPassword: 'test', mqtt: { topicPrefix: 'dataq' },
};
const store = await connectDb(config);
const stop = startCounters(store);
const server = createApi(store, config, {}).listen(0, '127.0.0.1');
await once(server, 'listening');
const url = `http://127.0.0.1:${server.address().port}`;
const login = await fetch(`${url}/admin/api/login`, { method: 'POST', headers: { 'X-DataQ-Admin': '1' },
  body: JSON.stringify({ password: 'test' }) });
assert.equal(login.status, 200);
const cookie = login.headers.get('set-cookie').split(';')[0];
const api = async (path, body) => {
  const res = await fetch(`${url}${path}`, { method: body ? 'POST' : 'GET',
    headers: { Cookie: cookie, 'X-DataQ-Admin': '1', Authorization: 'Bearer test' },
    ...(body && { body: JSON.stringify(body) }) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  return json;
};
const send = (id, label) => handleMessage(store, config, 'dataq/path/CAM1',
  Buffer.from(JSON.stringify({ id, class: label, timestamp: Date.UTC(2025, 0, 7, 0, 59, 59), age: 1,
    path: [{ x: 50, y: 50, d: 0 }, { x: 810, y: 50, d: 0 }] })));
const waitFor = async (predicate) => {
  for (let i = 0; i < 80; i++) {
    if (await predicate()) return;
    await sleep(100);
  }
  assert.fail('Counter worker did not reach expected state');
};
const area = (id, x) => ({ id, name: id, points: [{ x, y: 0 }, { x: x + 100, y: 0 }, { x, y: 120 }] });
try {
  assert.equal(await send('historical', 'Bike'), 'stored');
  const rule = { serial: 'CAM1', name: 'Driveway', timezone: 'Europe/Stockholm', labels: ['Bike', 'Car'],
    areas: [area('A', 0), area('B', 800)], names: { 'A:B': 'Straight' } };
  const { data: { id } } = await api('/admin/api/counters/save', rule);
  assert.equal(await send('live', 'Car'), 'stored');
  assert.equal(await send('live', 'Car'), 'duplicate');
  await api('/admin/api/counters/backfill', { id, serial: 'CAM1' });
  await waitFor(async () => (await store.counters.findOne({ _id: id })).job.status === 'complete');
  const counts = { counter: id, version: 'latest', from: Date.UTC(2025, 0, 6), to: Date.UTC(2025, 0, 8),
    group: 'day', part: 'night', weekday: '1', view: 'overview', labels: rule.labels, transitions: ['A:B'] };
  const overview = JSON.parse((await api('/api/counters/query', counts)).data[0].scene);
  assert.deepEqual(overview.totals.map(({ label, count }) => [label, count]).sort(), [['Bike', 1], ['Car', 1]]);
  assert.equal(await store.counterEvents.countDocuments({ counter: id, time: new Date(Date.UTC(2025, 0, 7, 1)) }), 2);
  assert.equal(overview.rows[0].time, Date.UTC(2025, 0, 5, 23), 'Tuesday 02:00 local belongs to Monday night');
  const pattern = JSON.parse((await api('/api/counters/query', { ...counts, view: 'patterns' })).data[0].scene);
  assert.deepEqual(pattern.rows.map(({ day, hour }) => [day, hour]), [[1, 2], [1, 2]]);
  const table = await api('/api/counters/query', { ...counts, tableOnly: true });
  assert.equal(table.totals.length, 2);
  assert.equal(table.totals[0].pair, 'A → B');
  const old = (await store.counters.findOne({ _id: id })).versions[0].id;
  await api('/admin/api/counters/save', { ...rule, id, labels: ['Car'] });
  await send('new-version', 'Car');
  await waitFor(async () => await store.counterEvents.countDocuments({ counter: id }) === 3);
  await api('/admin/api/counters/backfill', { id, serial: 'CAM1' });
  await waitFor(async () => (await store.counters.findOne({ _id: id })).job.status === 'complete');
  const latest = JSON.parse((await api('/api/counters/query', counts)).data[0].scene);
  assert.deepEqual(latest.totals.map(({ label, count }) => [label, count]), [['Car', 2]]);
  await api('/admin/api/counters/backfill', { id, serial: 'CAM1' });
  await waitFor(async () => (await store.counters.findOne({ _id: id })).job.status === 'complete');
  assert.equal(await store.counterEvents.countDocuments({ counter: id, version: old }), 2);
  await runRetention(store, { pathDays: 1, snapshotDays: 1 });
  assert.equal(await store.paths.countDocuments(), 0);
  assert.equal(await store.counterEvents.countDocuments({ counter: id }), 4);
  await api('/admin/api/cameras/CAM1/archive', {});
  await api('/admin/api/cameras/CAM1/purge', { confirm: 'PURGE CAM1' });
  assert.equal(await store.counterEvents.countDocuments(), 0);
  assert.equal(await store.counters.countDocuments(), 1);
  await api('/admin/api/cameras/CAM1/delete', { confirm: 'DELETE CAM1' });
  assert.equal(await store.counters.countDocuments(), 0);
  assert.equal(await handleMessage(store, config, 'dataq/connect/CAM1', Buffer.from('{"connected":true}')), 'stored');
  const stay = (id) => handleMessage(store, config, 'dataq/path/CAM1',
    Buffer.from(JSON.stringify({ id, class: 'Car', timestamp: Date.UTC(2025, 0, 7, 0, 59, 59), age: 1,
      path: [{ x: 50, y: 50, d: 0 }, { x: 500, y: 50, d: 0 }, { x: 55, y: 40, d: 0 }] })));
  assert.equal(await stay('stay-historical'), 'stored');
  const { data: { id: stayCounter } } = await api('/admin/api/counters/save', { ...rule, labels: ['Car'] });
  assert.equal(await stay('stay-live'), 'stored');
  await waitFor(async () => await store.counterEvents.countDocuments({ counter: stayCounter, from: 'A', to: 'A' }) === 1);
  await api('/admin/api/counters/backfill', { id: stayCounter, serial: 'CAM1' });
  await waitFor(async () => (await store.counters.findOne({ _id: stayCounter })).job.status === 'complete');
  await api('/admin/api/counters/backfill', { id: stayCounter, serial: 'CAM1' });
  await waitFor(async () => (await store.counters.findOne({ _id: stayCounter })).job.status === 'complete');
  const stayCounts = { ...counts, counter: stayCounter, labels: ['Car'], transitions: ['A:A'] };
  const stays = JSON.parse((await api('/api/counters/query', stayCounts)).data[0].scene);
  assert.deepEqual(stays.totals.map(({ transition, label, count }) => [transition, label, count]),
    [['Stayed in A', 'Car', 2]]);
  console.log('Counter admin, live counting, backfill, calendar queries and retention passed');
} finally {
  await stop();
  server.close();
  await store.db.dropDatabase();
  await store.client.close();
}
