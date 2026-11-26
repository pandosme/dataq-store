import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextRetentionRun, retentionDays } from '../src/retention.js';
import { loadConfig } from '../src/config.js';

test('daily cleanup is scheduled for the next 03:00 UTC', () => {
  assert.equal(nextRetentionRun(new Date('2026-01-01T02:59:59Z')).toISOString(), '2026-01-01T03:00:00.000Z');
  assert.equal(nextRetentionRun(new Date('2026-01-01T03:00:00Z')).toISOString(), '2026-01-02T03:00:00.000Z');
});

test('retention accepts zero and defaults, but rejects invalid device and environment values', () => {
  assert.equal(retentionDays(0, 30, 'camera'), 0);
  assert.equal(retentionDays(null, 30, 'camera'), 30);
  for (const value of [-1, 1.5, '30', NaN]) assert.throws(() => retentionDays(value, 30, 'camera'));
  const original = { ...process.env };
  try {
    process.env.API_TOKENS = 'test';
    for (const value of ['-1', '1.5', '12days']) {
      process.env.PATH_RETENTION_DAYS = value;
      assert.throws(() => loadConfig(), /PATH_RETENTION_DAYS/);
    }
  } finally {
    process.env = original;
  }
});
