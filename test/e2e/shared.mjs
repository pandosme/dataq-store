// dataq-store running directly on a DataQ Analyzer database (shared MongoDB).
// Run through test/e2e/shared.sh (needs Mongo + Mosquitto from docker-compose.yml).
import { MongoClient } from 'mongodb';
import { spawn, execFileSync } from 'node:child_process';
import mqtt from 'mqtt';
import assert from 'node:assert/strict';

const MONGO = process.env.E2E_MONGO_URL || 'mongodb://127.0.0.1:27117';
const DB = 'dataq-analyzer';
const API = 'http://127.0.0.1:3313';
const TOKEN = 'shared-test-token';
const root = new URL('../..', import.meta.url).pathname;
const env = { ...process.env, MONGO_URL: MONGO, MONGO_DB: DB, MQTT_URL: 'mqtt://127.0.0.1:18830',
  MQTT_CLIENT_ID: 'dataq-store-shared-test', PORT: '3313', API_TOKENS: TOKEN, LOG_LEVEL: 'warn' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (path) => (await fetch(API + path, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
const post = async (path, body) => (await fetch(API + path, { method: 'POST',
  headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();

let service;
let stderr = '';
async function startService() {
  stderr = '';
  service = spawn('node', ['src/index.js'], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  service.stderr.on('data', (d) => { stderr += d; });
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(API + '/api/health')).ok) return; } catch {}
    await sleep(250);
  }
  throw new Error('service did not start: ' + stderr);
}
async function stopService() {
  service.kill('SIGTERM');
  await new Promise((r) => service.on('exit', r));
}

// --- Seed an Analyzer-shaped database -----------------------------------------
const client = new MongoClient(MONGO);
await client.connect();
const db = client.db(DB);
await db.dropDatabase();
const now = Date.now();
const jpegOld = Buffer.from('ffd8ffe0001000000000ffd9', 'hex');
const jpegNew = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
// Analyzer stores paths without DataQ's `id`, and DataQ can give different
// objects the same timestamp.
const path = (ts, extra = {}) => ({ class: 'Car', serial: 'CAM1', timestamp: ts, dx: 5, dy: 5, bx: 1, by: 1,
  age: 1, dwell: 1, path: [{ x: 1, y: 1, d: 0, t: 1 }], createdAt: new Date(ts), updatedAt: new Date(ts), __v: 0, ...extra });
const shared = now - 5000;
await db.collection('pathevents').insertMany([
  path(shared, { class: 'Car', bx: 10 }), path(shared, { class: 'Human', bx: 20 }), path(shared, { class: 'Car', bx: 30 }), // 3 different paths
  path(now - 3000, { bx: 40 }), path(now - 3000, { bx: 40 }),                       // a real duplicate
  path(now - 2000, { bx: 50, age: 7 }),                                             // twin without id ...
  { ...path(now - 2000, { bx: 50, age: 7 }), id: 'tw', createdAt: new Date(), updatedAt: undefined, __v: undefined }, // ... and with id
  path(now - 1000, { bx: 60, age: 1 }), path(now - 1000, { bx: 60, age: 2 }),        // same key, different content
]);
await db.collection('pathevents').createIndex({ serial: 1, timestamp: -1 });  // Analyzer's own indexes
await db.collection('pathevents').createIndex({ createdAt: 1 });               // plain index on the TTL key
await db.collection('cameras').createIndex({ serialNumber: 1 }, { unique: true });
await db.collection('cameras').insertMany([
  { serialNumber: 'CAM1', name: 'Front', location: 'Gate', model: 'P3827', ipAddress: '10.0.0.1',
    username: 'root', password: 'camera-secret', mqttTopic: 'dataq/path/CAM1', cameraType: 'remote',
    latestSnapshot: jpegOld.toString('base64'), latestSnapshotTimestamp: new Date(now - 3600000), aspectRatio: '2:1',
    deviceStatus: { connected: true, address: '10.0.0.1', lastSeen: new Date(now - 60000) }, archivedAt: null },
  { serialNumber: 'CAM9', name: 'Removed', password: 'x', archivedAt: new Date(now - 86400000) },
]);

// --- 1. Starts on Analyzer's data; the unique index only covers paths with an id
await startService();
assert.doesNotMatch(stderr, /duplicate paths/);
let idx = await db.collection('pathevents').indexes();
assert.deepEqual(idx.find((i) => i.name === 'path_identity').partialFilterExpression, { id: { $exists: true } });
const createdAtIndex = idx.find((i) => JSON.stringify(i.key) === '{"createdAt":1}');
assert.equal(createdAtIndex.expireAfterSeconds, undefined, 'existing index remains non-TTL');

// --- 2. Cameras: no credentials, archived hidden, Analyzer fields mapped ------
const cams = (await get('/api/cameras')).data;
assert.deepEqual(cams.map((c) => c.serialNumber), ['CAM1']);
assert.equal(JSON.stringify(cams).includes('camera-secret'), false, 'camera password leaked');
assert.deepEqual(Object.keys(cams[0]).sort(),
  ['address', 'connected', 'firstSeen', 'labels', 'lastSeen', 'location', 'model', 'name', 'serialNumber']);
assert.equal(cams[0].connected, true);
assert.equal(cams[0].address, '10.0.0.1');
const one = (await get('/api/cameras/CAM1')).data;
assert.equal(one.password, undefined);
assert.equal((await fetch(API + '/api/cameras/CAM9', { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 404);

// --- 3. Analyzer's base64 snapshot is served until a new one arrives ----------
let snap = (await get('/api/cameras/CAM1/snapshot')).data;
assert.equal(snap.image, jpegOld.toString('base64'));
assert.equal(snap.aspectRatio, '2:1');

// --- 4. New MQTT data, without touching Analyzer's own fields -----------------
const m = mqtt.connect('mqtt://127.0.0.1:18830');
await new Promise((r) => m.on('connect', r));
const pub = (t, msg) => new Promise((r) => m.publish(t, JSON.stringify(msg), { qos: 1 }, r));
await pub('dataq/image/CAM1', { image: jpegNew.toString('base64'), timestamp: now, aspect: '16:9' });
const samples = [{ x: 1, y: 1, d: 0, t: 1, lat: 55.6, lon: 13.1 }, { x: 2, y: 2, d: 0, t: 2 }];
const fresh = { ...path(now, { bx: 70, path: samples }), id: 'c', createdAt: undefined, updatedAt: undefined, __v: undefined };
await pub('dataq/path/CAM1', fresh);
await pub('dataq/path/CAM1', fresh);
await sleep(1000);
snap = (await get('/api/cameras/CAM1/snapshot')).data;
assert.equal(snap.image, jpegNew.toString('base64'), 'new snapshot served');
const raw = await db.collection('cameras').findOne({ serialNumber: 'CAM1' });
assert.equal(raw.latestSnapshot, jpegOld.toString('base64'), "Analyzer's latestSnapshot left untouched");
assert.equal(raw.password, 'camera-secret', "Analyzer's camera document otherwise intact");
assert.equal(await db.collection('pathevents').countDocuments({ id: 'c' }), 1, 'redelivered path stored once');
assert.deepEqual((await db.collection('pathevents').findOne({ id: 'c' })).path, samples);
assert.deepEqual((await post('/api/paths/query', { query: { serial: 'CAM1', id: 'c' } })).data[0].path, samples);
// A path without id (old DataQ) is recognised by serial/timestamp/class/birth point.
const noId = { ...path(now - 100, { bx: 80 }), createdAt: undefined, updatedAt: undefined, __v: undefined };
await pub('dataq/path/CAM1', noId);
await pub('dataq/path/CAM1', noId);
await sleep(800);
assert.equal(await db.collection('pathevents').countDocuments({ bx: 80 }), 1, 'id-less redelivery stored once');

// --- 5. Paths come back without Analyzer internals ----------------------------
const q = (await post('/api/paths/query', { query: { bx: 40 } })).data[0];
assert.equal(q.__v, undefined);
assert.equal(q.updatedAt, undefined);

// --- 6. dedupe removes only identical copies ------------------------------------
await stopService();
const count = () => db.collection('pathevents').countDocuments();
const before = await count();
const dry = execFileSync('node', ['src/dedupe.js', '--dry-run'], { cwd: root, env, encoding: 'utf8' });
assert.match(dry, /2 identical copies would be removed; 1 different paths kept/, dry);
assert.equal(await count(), before, 'dry run deletes nothing');
const bk = '/tmp/dataq-store-dedupe-test-' + process.pid + '.jsonl';
execFileSync('node', ['src/dedupe.js', '--backup', bk], { cwd: root, env, encoding: 'utf8' });
const { readFileSync, rmSync } = await import('node:fs');
assert.equal(readFileSync(bk, 'utf8').trim().split('\n').length, 2, 'removed copies backed up');
rmSync(bk);
assert.equal(await count(), before - 2);
assert.equal(await db.collection('pathevents').countDocuments({ timestamp: shared }), 3, 'paths sharing a timestamp kept');
assert.equal(await db.collection('pathevents').countDocuments({ bx: 40 }), 1, 'real duplicate removed');
const twins = await db.collection('pathevents').find({ bx: 50 }).toArray();
assert.deepEqual(twins.map((t) => t.id), ['tw'], 'twin without id removed, copy with id kept');
assert.equal(await db.collection('pathevents').countDocuments({ bx: 60 }), 2, 'same key, different content kept');

// A 0.1.0-style index without the partial filter is replaced at startup.
await db.collection('pathevents').dropIndex('path_identity');
await db.collection('pathevents').createIndex({ serial: 1, id: 1, timestamp: 1 }, { name: 'path_identity_nonunique' });
await startService();
idx = await db.collection('pathevents').indexes();
assert.ok(idx.some((i) => i.name === 'path_identity' && i.unique && i.partialFilterExpression));
assert.ok(!idx.some((i) => i.name === 'path_identity_nonunique'));
await stopService();

m.end();
await db.dropDatabase();
await client.close();
console.log('shared-database test passed');
