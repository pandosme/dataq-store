import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSafe, assertPipeline, GuardError } from '../src/guard.js';
import { handleImage, parseTopic } from '../src/ingest.js';
import { loadConfig } from '../src/config.js';

test('parseTopic handles the DataQ topic layout', () => {
  assert.deepEqual(parseTopic('dataq/path/b8a44ff48f8f', 'dataq'), { kind: 'path', serial: 'B8A44FF48F8F' });
  assert.deepEqual(parseTopic('site/a/dataq/image/ABC', 'site/a/dataq'), { kind: 'image', serial: 'ABC' });
  assert.deepEqual(parseTopic('dataq/occupancy/abc/Driveway', 'dataq'),
    { kind: 'occupancy', serial: 'ABC', area: 'Driveway' });
  assert.equal(parseTopic('dataq/occupancy/ABC', 'dataq'), null);
  assert.equal(parseTopic('dataq/occupancy/ABC/', 'dataq'), null);
  assert.equal(parseTopic('dataq/path', 'dataq'), null);
  assert.equal(parseTopic('other/path/ABC', 'dataq'), null);
  assert.equal(parseTopic('dataq/path/ABC/extra', 'dataq'), null);
});

test('image metadata is retained in history and the latest image', async () => {
  const snapshots = [];
  const updates = [];
  const store = {
    snapshots: { insertOne: async (doc) => snapshots.push(doc) },
    cameras: { updateOne: async (...args) => updates.push(args) },
  };
  const message = {
    image: Buffer.from('jpeg').toString('base64'), timestamp: 1795518000857,
    rotation: 90, aspect: '4:3', name: 'Entrance', location: 'North',
  };
  await handleImage(store, 'CAM1', message, { history: true });
  assert.equal(snapshots[0].serial, 'CAM1');
  assert.equal(snapshots[0].timestamp.getTime(), message.timestamp);
  assert.equal(snapshots[0].image.buffer.toString(), 'jpeg');
  assert.equal(snapshots[0].rotation, 90);
  assert.equal(snapshots[0].aspectRatio, '4:3');
  assert.equal(snapshots[0].name, 'Entrance');
  assert.equal(snapshots[0].location, 'North');
  assert.equal(updates[0][1].$set.latestImage.name, 'Entrance');
  assert.equal(updates[0][1].$set.latestImage.location, 'North');

  await handleImage(store, 'CAM1', message, { history: false });
  assert.equal(snapshots.length, 1);
  assert.equal(updates[1][1].$set.latestImage.name, 'Entrance');
  assert.equal(updates[1][1].$set.latestImage.location, 'North');
});

test('guard accepts the dashboard queries', () => {
  assertSafe({ serial: 'X', class: { $in: ['Car'] }, timestamp: { $gte: 1, $lte: 2 },
    $expr: { $literal: true }, dx: { $gt: 0 } });
  assertPipeline([
    { $match: { serial: 'X' } },
    { $group: { _id: { $getField: 'class' }, total: { $sum: 1 },
      left: { $sum: { $cond: [{ $lt: ['$dx', 0] }, 1, 0] } } } },
    { $sort: { total: -1 } },
  ]);
});

test('guard rejects writes, server-side JS and other collections anywhere', () => {
  for (const bad of [
    [{ $out: 'x' }],
    [{ $match: {} }, { $merge: { into: 'x' } }],
    [{ $lookup: { from: 'cameras', as: 'c', pipeline: [] } }],
    [{ $unionWith: 'snapshots' }],
    [{ $match: { $where: 'true' } }],
    [{ $project: { x: { $function: { body: '', args: [], lang: 'js' } } } }],
    [{ $facet: { a: [{ $lookup: { from: 'cameras', as: 'c' } }] } }],
  ]) {
    assert.throws(() => assertPipeline(bad), GuardError, JSON.stringify(bad));
  }
  assert.throws(() => assertSafe({ $where: 'sleep(1000)' }), GuardError);
  assert.throws(() => assertPipeline({ $match: {} }), GuardError);
  assert.throws(() => assertPipeline([{ $match: {}, $limit: 1 }]), GuardError);
});

test('READ_ONLY is off unless set to true', () => {
  const saved = { ...process.env };
  try {
    process.env.API_TOKENS = 't';
    delete process.env.READ_ONLY;
    assert.equal(loadConfig().readOnly, false);
    process.env.READ_ONLY = 'true';
    assert.equal(loadConfig().readOnly, true);
    process.env.READ_ONLY = '1';
    assert.equal(loadConfig().readOnly, false);
  } finally {
    process.env = saved;
  }
});

test('RETENTION_ENABLED is on unless set to false', () => {
  const saved = { ...process.env };
  try {
    process.env.API_TOKENS = 't';
    delete process.env.RETENTION_ENABLED;
    assert.equal(loadConfig().retention.enabled, true);
    process.env.RETENTION_ENABLED = 'false';
    assert.equal(loadConfig().retention.enabled, false);
    process.env.RETENTION_ENABLED = 'true';
    assert.equal(loadConfig().retention.enabled, true);
  } finally {
    process.env = saved;
  }
});

test('admin password uses DATAQ_ADMIN_PASSWORD', () => {
  const saved = { ...process.env };
  try {
    process.env.API_TOKENS = 't';
    process.env.ADMIN_PASSWORD = 'old';
    delete process.env.DATAQ_ADMIN_PASSWORD;
    assert.equal(loadConfig().adminPassword, '');
    process.env.DATAQ_ADMIN_PASSWORD = 'new';
    assert.equal(loadConfig().adminPassword, 'new');
  } finally {
    process.env = saved;
  }
});
