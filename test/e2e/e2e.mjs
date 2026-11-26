// End-to-end: publish DataQ-shaped MQTT messages, then read them back through
// the API with the exact requests the Grafana dashboard sends.
import mqtt from 'mqtt';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const API = process.env.API || 'http://127.0.0.1:3311';
const TOKEN = process.env.TOKEN;
const SERIAL = 'TESTCAM00001';
const auth = { Authorization: `Bearer ${TOKEN}` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, body, headers = auth) {
  const res = await fetch(API + path, body === undefined ? { headers } : {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, type: res.headers.get('content-type'), body: res.headers.get('content-type')?.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

function path(i, cls, dx, dy) {
  const t = Date.now() - i * 60000;
  return { class: cls, confidence: 80, age: 5.2, distance: 40, directions: 1, dx, dy, bx: 100 + i, by: 500,
    timestamp: t, dwell: 1.5, maxSpeed: 2, maxIdle: 0, id: `track-${i}`, name: 'Test camera', location: 'Lab',
    serial: SERIAL, path: [{ x: 100, y: 500, d: 0.5, t: t / 1000 }, { x: 150, y: 520, d: 1, t: t / 1000 + 1 }, { x: 200, y: 540, d: 0, t: t / 1000 + 2 }] };
}

const client = mqtt.connect('mqtt://127.0.0.1:18830');
await new Promise((r) => client.on('connect', r));
const pub = (topic, msg, retain = false) => new Promise((r) => client.publish(topic, JSON.stringify(msg), { qos: 1, retain }, r));

await pub(`dataq/connect/${SERIAL.toLowerCase()}`, { connected: true, name: 'Test camera', location: 'Lab', model: 'P1465', address: '10.0.0.5' }, true);
const jpeg = readFileSync(new URL('./tiny.jpg', import.meta.url));
await pub(`dataq/image/${SERIAL}`, { image: jpeg.toString('base64'), timestamp: Date.now(), rotation: 0,
  aspect: '16:9', name: 'Image camera name', location: 'Image location', serial: SERIAL });
const paths = [path(0, 'Car', 50, 10), path(1, 'Car', -40, -5), path(2, 'Human', 30, 20), path(3, 'Truck', 10, -10)];
for (const p of paths) await pub(`dataq/path/${SERIAL}`, p);
await pub(`dataq/path/${SERIAL}`, paths[0]); // duplicate (QoS 1 redelivery)
await pub(`dataq/path/${SERIAL}`, { not: 'a path' });
await pub('dataq/status/TESTCAM00001', { ok: true }); // other kinds are ignored
await sleep(1500);
client.end();

// Auth
assert.equal((await api('/api/cameras', undefined, {})).status, 401);
assert.equal((await api('/api/cameras', undefined, { Authorization: 'Bearer wrong' })).status, 401);
assert.equal((await api('/api/health', undefined, {})).status, 200);

// Camera variable query
const cams = await api('/api/cameras');
assert.equal(cams.status, 200);
const cam = cams.body.data.find((c) => c.serialNumber === SERIAL);
assert.ok(cam, 'camera listed');
assert.equal(cam.name, 'Test camera');
assert.equal(cam.connected, true);
assert.equal(cam.latestSnapshot, undefined, 'snapshot not in camera list');

// Snapshot (base64 for Grafana, raw JPEG, history)
const snap = await api(`/api/cameras/${SERIAL}/snapshot`);
assert.equal(snap.body.data.image, jpeg.toString('base64'));
assert.equal(snap.body.data.aspectRatio, '16:9');
const raw = await api(`/api/cameras/${SERIAL}/snapshot.jpg`);
assert.equal(raw.type, 'image/jpeg');
assert.ok(raw.body.equals(jpeg));
const hist = await api(`/api/cameras/${SERIAL}/snapshots`);
assert.equal(hist.body.data.length, 1);
assert.equal(hist.body.data[0].name, 'Image camera name');
assert.equal(hist.body.data[0].location, 'Image location');
assert.ok((await api(`/api/snapshots/${hist.body.data[0].id}.jpg`)).body.equals(jpeg));

// Dashboard query A (paths), with the inclusion projection the dashboard uses
const now = Date.now();
const match = { serial: SERIAL, class: { $in: ['Car', 'Human', 'Truck'] }, timestamp: { $gte: now - 86400000, $lte: now },
  age: { $gte: 0 }, dwell: { $gte: 0 }, bx: { $exists: true }, $expr: { $literal: true } };
const q = await api('/api/paths/query', { query: { ...match, dx: { $exists: true } },
  options: { sort: { timestamp: -1 }, limit: 2000, projection: { _id: 0, class: 1, path: 1 } } });
assert.equal(q.status, 200, JSON.stringify(q.body));
assert.equal(q.body.data.length, 4, 'duplicate and non-path not stored');
assert.deepEqual(Object.keys(q.body.data[0]).sort(), ['class', 'path']);

// Full documents keep DataQ field names and hide internals
const full = await api('/api/paths/query', { query: { serial: SERIAL, id: 'track-2' } });
assert.equal(full.body.data[0].class, 'Human');
assert.equal(full.body.data[0].createdAt, undefined);
assert.equal(full.body.data[0]._id, undefined);

// Objects-per-label table (the aggregate the dashboard sends)
const cnt = (c) => ({ $sum: { $cond: [c, 1, 0] } });
const agg = await api('/api/paths/aggregate', { pipeline: [{ $match: match },
  { $group: { _id: { $getField: 'class' }, total: { $sum: 1 }, left: cnt({ $lt: ['$dx', 0] }), right: cnt({ $gt: ['$dx', 0] }),
    up: cnt({ $lt: ['$dy', 0] }), down: cnt({ $gt: ['$dy', 0] }) } }, { $sort: { total: -1, _id: 1 } }] });
assert.deepEqual(agg.body.data, [
  { _id: 'Car', total: 2, left: 1, right: 1, up: 1, down: 1 },
  { _id: 'Human', total: 1, left: 0, right: 1, up: 0, down: 1 },
  { _id: 'Truck', total: 1, left: 0, right: 1, up: 1, down: 0 },
]);

// Count and guard
assert.equal((await api('/api/paths/count', { query: { serial: SERIAL } })).body.data.count, 4);
assert.equal((await api('/api/paths/aggregate', { pipeline: [{ $lookup: { from: 'cameras', as: 'x', pipeline: [] } }] })).status, 400);
assert.equal((await api('/api/paths/query', { query: { $where: 'true' } })).status, 400);

const health = (await api('/api/health', undefined, {})).body;
assert.equal(health.mqttConnected, true);
console.log('e2e passed', JSON.stringify(health.messages));
