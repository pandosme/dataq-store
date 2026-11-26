// Runs against a disposable MongoDB, without loading the image fixtures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import mqtt from 'mqtt';
import { connectDb } from '../../src/db.js';
import { createApi } from '../../src/api.js';
import { handleMessage, startIngest } from '../../src/ingest.js';

const config = {
  mongo: { url: process.env.OCCUPANCY_TEST_MONGO_URL || 'mongodb://127.0.0.1:27117',
    db: `dataq_occupancy_test_${randomUUID().replaceAll('-', '')}` },
  api: { tokens: ['reader'], maxResults: 100, maxTimeMs: 10000 },
  mqtt: { topicPrefix: 'dataq' }, adminPassword: '', readOnly: false,
};
const store = await connectDb(config);
const servers = [];
try {
  async function serve(apiConfig = config) {
    const server = createApi(store, apiConfig, {});
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}`;
  }
  const base = await serve();
  const emptyHeaders = { Authorization: 'Bearer reader' };
  assert.deepEqual((await (await fetch(`${base}/api/occupancy/options/devices`, { headers: emptyHeaders })).json()).data, []);
  assert.deepEqual((await (await fetch(`${base}/api/occupancy/options/devices?grafana=1`, { headers: emptyHeaders })).json()).data,
    [{ text: 'No periodic occupancy data yet', value: '\u0000' }]);
  const groupMs = 5 * 60000;
  const start = Math.floor(Date.now() / groupMs) * groupMs - groupMs * 3;
  const payload = (serial, area, timestamp, occupancy, periodic = 5) =>
    Buffer.from(JSON.stringify({ serial, area, timestamp, occupancy, periodic, name: `Device ${serial}` }));
  const send = (serial, area, value) =>
    handleMessage(store, config, `dataq/occupancy/${serial}/${area}`, value);
  const first = payload('CAM1', 'Parking', start + 1000.189, { Car: 0.2, Human: 0 });
  assert.equal(await send('CAM1', 'Parking', first), 'stored');
  assert.equal(await send('CAM1', 'Parking', first), 'duplicate');
  assert.equal(await send('CAM1', 'Parking', payload('CAM1', 'Parking', start + 2000, { Car: 0.8, Human: 1 })), 'stored');
  assert.equal(await send('CAM1', 'Parking', payload('CAM1', 'Parking', start + groupMs * 2, { Car: 0 })), 'stored');
  assert.equal(await send('CAM2', 'Parking', payload('CAM2', 'Parking', start + 3000, { Car: 3 })), 'stored');
  assert.equal(await send('CAM1', 'Other', payload('CAM1', 'Other', start + 4000, { 'Person.Child': 2 })), 'stored');
  for (const [count, value] of [['All', 5], ['Stationary', 6], ['Moving', 7]]) {
    const message = { serial: 'CAM1', area: 'Parking', timestamp: start + 6000, periodic: 5,
      occupancy: { Car: value }, count, name: 'Device CAM1' };
    assert.equal(await send('CAM1', 'Parking', Buffer.from(JSON.stringify(message))), 'stored');
  }
  const example = { serial: 'B8A44FF11A35', area: 'Area 1', timestamp: start + 7000,
    periodic: 5, occupancy: { Bike: 1 }, count: 'Stationary', name: 'Back', location: 'Genarp' };
  assert.equal(await send(example.serial, example.area, Buffer.from(JSON.stringify(example))), 'stored');
  const unnamed = { ...example, timestamp: start + groupMs + 7000 };
  delete unnamed.name;
  assert.equal(await send(unnamed.serial, unnamed.area, Buffer.from(JSON.stringify(unnamed))), 'stored');
  assert.equal(await send('CAM1', 'Parking', payload('CAM1', 'Parking', start, { Car: 10 }, null)), 'ignored');
  assert.equal(await send('CAM1', 'Parking', Buffer.from(JSON.stringify({ area: 'Parking', occupancy: { Car: 10 } }))), 'ignored');
  assert.equal(await send('CAM1', 'Parking', payload('CAM1', 'Other', start, { Car: 1 })), 'invalid');
  assert.equal(await send('CAM1', 'Parking', payload('CAM1', 'Parking', start, { Car: -1 })), 'invalid');
  assert.equal(await send('CAM1', 'Parking', payload('CAM1', 'Parking', start, { Car: 1 }, 0)), 'invalid');
  assert.equal(await send('CAM1', 'Parking', Buffer.from(JSON.stringify({ ...example, serial: 'CAM1',
    area: 'Parking', count: 'Invalid' }))), 'invalid');
  assert.equal(await store.occupancy.countDocuments(), 10);
  const stored = await store.occupancy.findOne({ serial: 'CAM1', timestamp: start + 1000.189 });
  assert.equal(stored.timestamp, start + 1000.189);
  assert.equal(stored.occupancy.Car, 0.2);
  assert.equal(stored.periodic, 5);
  const exampleStored = await store.occupancy.findOne({ serial: example.serial, timestamp: example.timestamp });
  assert.equal(exampleStored.count, 'Stationary');
  assert.equal(exampleStored.location, 'Genarp');
  assert.equal((await store.occupancy.findOne({ serial: unnamed.serial, timestamp: unnamed.timestamp })).name, unnamed.serial);

  const headers = { Authorization: 'Bearer reader', 'Content-Type': 'application/json' };
  const query = { serials: ['CAM1', 'CAM2'], areas: ['Parking'], labels: ['Car', 'Human'],
    counts: ['Unspecified', 'All', 'Stationary', 'Moving'], from: start, to: start + groupMs * 3, groupMinutes: 5 };
  const request = (url, body = query) => fetch(`${url}/api/occupancy/query`,
    { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await fetch(`${base}/api/occupancy/options/devices`)).status, 401);
  const options = async (kind) => (await (await fetch(`${base}/api/occupancy/options/${kind}`, { headers })).json()).data;
  const devices = await options('devices');
  assert.deepEqual(devices.map((item) => item.value), ['B8A44FF11A35', 'CAM1', 'CAM2']);
  assert.equal(devices[0].text, 'B8A44FF11A35');
  assert.deepEqual((await options('areas')).map((item) => item.value), ['Area 1', 'Other', 'Parking']);
  assert.deepEqual((await options('labels')).map((item) => item.value), ['Bike', 'Car', 'Human', 'Person.Child']);
  assert.deepEqual((await options('counts')).map((item) => item.value), ['All', 'Moving', 'Stationary', 'Unspecified']);
  const response = await request(base);
  assert.equal(response.status, 200);
  const rows = (await response.json()).data;
  const row = (serial, label, time) => rows.find((item) => item.serial === serial && item.label === label && item.time === time
    && item.count === 'Unspecified');
  assert.equal(rows.length, 7);
  assert.equal(row('CAM1', 'Car', start).average, 0.5);
  assert.equal(row('CAM1', 'Car', start).value, 1);
  assert.equal(row('CAM1', 'Car', start).samples, 2);
  assert.equal(row('CAM1', 'Car', start + groupMs * 2).value, 0);
  assert.equal(row('CAM2', 'Car', start).value, 3);
  assert.equal(row('CAM1', 'Human', start).value, 1);
  assert.deepEqual(rows.filter((item) => item.serial === 'CAM1' && item.label === 'Car' && item.time === start)
    .map((item) => [item.count, item.value]), [['All', 5], ['Moving', 7], ['Stationary', 6], ['Unspecified', 1]]);
  const unnamedQuery = { ...query, serials: [unnamed.serial], areas: [unnamed.area], labels: ['Bike'], counts: ['Stationary'] };
  const unnamedRows = (await (await request(base, unnamedQuery)).json()).data;
  assert.equal(unnamedRows[0].name, 'Back');
  assert.equal(unnamedRows[1].name, unnamed.serial);
  assert.equal((await request(base, { ...query, serials: [{ $ne: null }] })).status, 400);
  assert.equal((await request(base, { ...query, groupMinutes: 0 })).status, 400);
  assert.equal((await request(base, { ...query, to: start })).status, 400);
  const limited = await serve({ ...config, api: { ...config.api, maxResults: 2 } });
  assert.equal((await request(limited, { ...query, counts: ['Unspecified'] })).status, 413);
  await store.cameras.updateOne({ serialNumber: 'CAM2' }, { $set: { archivedAt: new Date() } });
  assert.deepEqual((await options('devices')).map((item) => item.value), ['B8A44FF11A35', 'CAM1']);
  assert.equal((await (await request(base)).json()).data.some((item) => item.serial === 'CAM2'), false);
  assert.equal(await send('CAM2', 'Parking', payload('CAM2', 'Parking', start + 5000, { Car: 4 })), 'skipped');
  if (process.env.OCCUPANCY_TEST_MQTT_URL) {
    const url = process.env.OCCUPANCY_TEST_MQTT_URL;
    const subscriber = startIngest(store, { ...config,
      mqtt: { ...config.mqtt, url, clientId: `occupancy-test-${randomUUID()}` } },
    { messages: {} });
    const subscribed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('MQTT subscribe timed out')), 10000);
      subscriber.on('packetreceive', (packet) => {
        if (packet.cmd !== 'suback') return;
        clearTimeout(timer);
        if (packet.granted.some((code) => code >= 128)) reject(new Error('MQTT subscription rejected'));
        else resolve();
      });
    });
    const publisher = mqtt.connect(url);
    try {
      await Promise.all([subscribed, once(publisher, 'connect')]);
      const topic = 'dataq/occupancy/CAM3/Area 1';
      await publisher.publishAsync(topic, payload('CAM3', 'Area 1', start, { Car: 9 }, null), { qos: 1 });
      await publisher.publishAsync(topic, Buffer.from(JSON.stringify({ area: 'Area 1' })), { qos: 1 });
      const periodic = { serial: 'CAM3', area: 'Area 1', timestamp: start + 100,
        periodic: 5, count: 'Stationary', occupancy: { Car: 1.5 }, location: 'Genarp' };
      await publisher.publishAsync(topic, Buffer.from(JSON.stringify(periodic)), { qos: 1 });
      const deadline = Date.now() + 10000;
      while (await store.occupancy.countDocuments({ serial: 'CAM3' }) !== 1) {
        if (Date.now() >= deadline) throw new Error('MQTT occupancy message was not stored');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const received = await store.occupancy.findOne({ serial: 'CAM3' });
      assert.equal(received.occupancy.Car, 1.5);
      assert.equal(received.count, 'Stationary');
      assert.equal(received.location, 'Genarp');
      assert.equal(received.name, 'CAM3');
    } finally {
      await Promise.all([subscriber, publisher].map((client) =>
        new Promise((resolve) => client.end(false, {}, resolve))));
    }
  }
  console.log('occupancy MongoDB integration test passed');
} finally {
  for (const server of servers) await new Promise((resolve) => server.close(resolve));
  await store.db.dropDatabase();
  await store.client.close();
}
