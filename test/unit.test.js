import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSafe, assertPipeline, GuardError } from '../src/guard.js';
import { parseTopic } from '../src/ingest.js';
import { loadConfig } from '../src/config.js';

test('parseTopic handles the DataQ topic layout', () => {
  assert.deepEqual(parseTopic('dataq/path/b8a44ff48f8f', 'dataq'), { kind: 'path', serial: 'B8A44FF48F8F' });
  assert.deepEqual(parseTopic('site/a/dataq/image/ABC', 'site/a/dataq'), { kind: 'image', serial: 'ABC' });
  assert.equal(parseTopic('dataq/path', 'dataq'), null);
  assert.equal(parseTopic('other/path/ABC', 'dataq'), null);
  assert.equal(parseTopic('dataq/path/ABC/extra', 'dataq'), null);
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
