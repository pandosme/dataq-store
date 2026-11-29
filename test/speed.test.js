import { test } from 'node:test';
import assert from 'node:assert/strict';
import { querySpeed } from '../src/speed.js';

function fakeReadings(result) {
  let pipeline;
  return {
    collection: {
      aggregate: (stages, options) => {
        pipeline = stages;
        assert.deepEqual(options, { maxTimeMS: 1000 });
        return { toArray: async () => result };
      },
    },
    pipeline: () => pipeline,
  };
}

const query = (collection, settings = { unit: 'km/h', limitKph: 50, timeZone: 'UTC' }) =>
  querySpeed(collection, {
    serial: 'RADAR1', from: 100, to: 200, settings, view: 'summary', maxTimeMS: 1000,
  });

test('speed summary counts all vehicles and calculates the strict-over-limit percentage', async () => {
  const readings = fakeReadings([{ _id: null, totalVehicles: 4, speedingVehicles: 1 }]);

  assert.deepEqual(await query(readings.collection), [{
    totalVehicles: 4, speedingVehicles: 1, speedingPercentage: 25,
  }]);
  assert.deepEqual(readings.pipeline()[0], {
    $match: { serial: 'RADAR1', timestamp: { $gte: 100, $lt: 200 } },
  });
  assert.equal(readings.pipeline()[2].$group.totalVehicles.$sum, 1);
  assert.deepEqual(readings.pipeline()[2].$group.speedingVehicles.$sum.$cond[0].$gt[0], '$kph');
});

test('speed summary returns zero metrics when the selected range has no vehicles', async () => {
  assert.deepEqual(await query(fakeReadings([]).collection), [{
    totalVehicles: 0, speedingVehicles: 0, speedingPercentage: 0,
  }]);
});
