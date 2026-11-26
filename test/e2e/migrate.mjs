// Seeds Analyzer- and store-shaped source databases, runs src/migrate.js, checks the target.
// Run through test/e2e/migrate.sh (needs the throwaway Mongo from docker-compose.yml).
import { MongoClient, Binary } from 'mongodb';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const URL = process.env.MIGRATION_TEST_MONGO_URL || 'mongodb://127.0.0.1:27117';
const DAY = 86400000;
const client = new MongoClient(URL);
await client.connect();
for (const db of ['m-analyzer', 'm-store-old', 'm-target']) await client.db(db).dropDatabase();

const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const now = Date.now();
const p = (id, serial, ageDays, extra = {}) => ({
  class: 'Car', id, serial, timestamp: now - ageDays * DAY, dx: 10, dy: -5, bx: 1, by: 2, age: 3, dwell: 1,
  path: [{ x: 1, y: 2, d: 0, t: 1 }], createdAt: new Date(now - ageDays * DAY), updatedAt: new Date(), __v: 0, ...extra });

const analyzer = client.db('m-analyzer');
await analyzer.collection('pathevents').insertMany([
  p('a1', 'CAM1', 1), p('a2', 'cam1', 2), p('a3', 'CAM2', 10),
  p('a1', 'CAM1', 1),                       // duplicate of a1 (same serial/id/timestamp)
  p('old', 'CAM1', 400),                    // older than 365-day retention
  p('old-event', 'CAM1', 400, { createdAt: new Date() }),
  { class: 'Car', id: 'nopath', serial: 'CAM1', timestamp: now },   // invalid: no path
]);
await analyzer.collection('cameras').insertMany([
  { serialNumber: 'CAM1', name: 'Front', location: 'Gate', model: 'P3827', ipAddress: '10.0.0.1',
    username: 'root', password: 'secret', latestSnapshot: jpeg.toString('base64'),
    latestSnapshotTimestamp: new Date(now - 3600000), rotation: 0, aspectRatio: '2:1', mqttTopic: 'dataq/path/CAM1' },
  { serialNumber: 'CAM9', name: 'Removed', archivedAt: new Date(), mqttTopic: 'x' },
]);

const storeOld = client.db('m-store-old');
await storeOld.collection('pathevents').insertMany([p('a3', 'CAM2', 10), p('s1', 'CAM2', 0)]); // a3 overlaps
await storeOld.collection('cameras').insertOne({ serialNumber: 'CAM2', name: 'Back', connected: true,
  latestSnapshot: { image: new Binary(jpeg), timestamp: new Date(now), rotation: 90, aspectRatio: '16:9' } });
await storeOld.collection('snapshots').insertMany([
  { serial: 'CAM2', timestamp: new Date(now), image: new Binary(jpeg), rotation: 90, aspectRatio: '16:9' },
  { serial: 'CAM2', timestamp: new Date(now - 200 * DAY), image: new Binary(jpeg), rotation: 0, aspectRatio: '16:9' },
]);

const env = { ...process.env, MONGO_URL: URL, MONGO_DB: 'm-target', PATH_RETENTION_DAYS: '365', SNAPSHOT_RETENTION_DAYS: '90', LOG_LEVEL: 'warn' };
const run = (...a) => execFileSync('node', ['src/migrate.js', '--from', URL, ...a], { env, cwd: new globalThis.URL('../..', import.meta.url).pathname, encoding: 'utf8' });

const target = client.db('m-target');

// Dry run writes nothing, not even indexes.
console.log(run('--from-db', 'm-analyzer', '--dry-run'));
assert.equal((await client.db('admin').admin().listDatabases()).databases.some((d) => d.name === 'm-target'), false, 'dry run created the target db');

console.log(run('--from-db', 'm-analyzer'));
console.log(run('--from-db', 'm-store-old', '--format', 'store'));
const again = run('--from-db', 'm-analyzer');           // re-run is a no-op
assert.match(again, /inserted: 0/);

const paths = await target.collection('pathevents').find({}, { sort: { id: 1 } }).toArray();
assert.deepEqual(paths.map((x) => x.id), ['a1', 'a2', 'a3', 's1']);
assert.ok(paths.every((x) => x.__v === undefined && x.updatedAt === undefined && x.createdAt instanceof Date));
assert.equal(paths.find((x) => x.id === 'a2').serial, 'CAM1', 'serial upper-cased');

const cams = await target.collection('cameras').find({}, { sort: { serialNumber: 1 } }).toArray();
assert.deepEqual(cams.map((c) => c.serialNumber), ['CAM1', 'CAM2'], 'archived camera skipped');
const cam1 = cams[0];
assert.equal(cam1.password, undefined, 'camera credentials must not be copied');
assert.equal(cam1.username, undefined);
assert.equal(cam1.address, '10.0.0.1');
assert.equal(cam1.mqttTopic, undefined);
assert.ok(Buffer.from(cam1.latestImage.image.buffer).equals(jpeg), 'base64 snapshot became binary');
assert.equal(cam1.latestImage.aspectRatio, '2:1');
assert.equal(cams[1].latestImage.rotation, 90);

const snaps = await target.collection('snapshots').find().toArray();
assert.equal(snaps.length, 1, 'only snapshots within retention');

const indexes = (await target.collection('pathevents').indexes()).map((i) => i.name);
assert.ok(indexes.includes('path_identity') && !indexes.includes('ttl_createdAt'));

await target.collection('cameras').updateOne({ serialNumber: 'CAM1' }, { $set: { retentionDays: 0 } });
await target.collection('cameras').updateOne({ serialNumber: 'CAM2' }, { $set: { snapshotRetentionDays: 0 } });
run('--from-db', 'm-analyzer');
run('--from-db', 'm-store-old', '--format', 'store');
assert.equal(await target.collection('pathevents').countDocuments({ id: { $in: ['old', 'old-event'] } }), 2,
  'per-camera keep-forever policy applies to migrated paths');
assert.equal(await target.collection('snapshots').countDocuments({ serial: 'CAM2' }), 2,
  'per-camera keep-forever policy applies to migrated snapshots');

for (const db of ['m-analyzer', 'm-store-old', 'm-target']) await client.db(db).dropDatabase();
await client.close();
console.log('migrate test passed');
