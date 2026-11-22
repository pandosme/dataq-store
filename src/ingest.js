import mqtt from 'mqtt';
import { Binary } from 'mongodb';
import { log } from './log.js';
import { pathUpsert } from './identity.js';
import { withCameraLock } from './camera-lock.js';

// Topic layout published by DataQ: <prefix>/<kind>/<SERIAL>
export function parseTopic(topic, prefix) {
  const parts = topic.split('/');
  const prefixParts = prefix.split('/');
  if (parts.length !== prefixParts.length + 2) return null;
  if (prefixParts.some((p, i) => parts[i] !== p)) return null;
  const kind = parts[prefixParts.length];
  const serial = parts[prefixParts.length + 1].toUpperCase();
  if (!serial) return null;
  return { kind, serial };
}

function toDate(value) {
  if (value === undefined || value === null || value === '') return new Date();
  const date = typeof value === 'number' ? new Date(value) : new Date(String(value));
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

// A DataQ path message: stored as-is (original field names), plus serial and createdAt.
export async function handlePath(store, serial, message) {
  if (!message || !Array.isArray(message.path)) {
    log.debug('Not a path message, skipped', { serial });
    return 'skipped';
  }
  const doc = { ...message, serial: String(message.serial || serial).toUpperCase(), createdAt: new Date() };
  delete doc._id;
  const { filter, update } = pathUpsert(doc);
  const result = await store.paths.updateOne(filter, update, { upsert: true });
  await touchCamera(store, doc.serial, { name: message.name, location: message.location });
  return result.upsertedCount ? 'stored' : 'duplicate';
}

// A DataQ snapshot: {image: base64 JPEG, timestamp, rotation, aspect, name, location}.
export async function handleImage(store, serial, message, { history }) {
  if (!message || typeof message.image !== 'string' || !message.image) {
    log.warn('Image message without image, skipped', { serial });
    return 'skipped';
  }
  const base64 = message.image.replace(/^data:image\/\w+;base64,/, '');
  const snapshot = {
    serial,
    timestamp: toDate(message.timestamp),
    image: new Binary(Buffer.from(base64, 'base64')),
    rotation: Number(message.rotation) || 0,
    aspectRatio: message.aspect || message.aspectRatio || '16:9',
  };
  if (history) await store.snapshots.insertOne(snapshot);
  // `latestImage`, not `latestSnapshot`: in a database shared with DataQ
  // Analyzer that field is Analyzer's base64 string and is left alone.
  await touchCamera(store, serial, { name: message.name, location: message.location }, {
    latestImage: { image: snapshot.image, timestamp: snapshot.timestamp,
      rotation: snapshot.rotation, aspectRatio: snapshot.aspectRatio },
  });
  return 'stored';
}

// A DataQ connect announcement (often retained): camera metadata and online state.
export async function handleConnect(store, serial, message) {
  const set = { connected: message.connected === true };
  for (const key of ['name', 'location', 'model', 'address', 'labels']) {
    if (message[key] !== undefined) set[key] = message[key];
  }
  await touchCamera(store, serial, {}, set);
  return 'stored';
}

async function touchCamera(store, serial, defaults, set = {}) {
  const insert = {};
  for (const [k, v] of Object.entries(defaults)) if (v !== undefined && set[k] === undefined) insert[k] = v;
  await store.cameras.updateOne(
    { serialNumber: serial },
    { $set: { ...set, lastSeen: new Date() }, $setOnInsert: { ...insert, firstSeen: new Date() } },
    { upsert: true },
  );
}

export async function handleMessage(store, config, topic, payload) {
  const parsed = parseTopic(topic, config.mqtt.topicPrefix);
  if (!parsed) return 'ignored';
  if (payload.length === 0) return 'ignored'; // cleared retained message
  let message;
  try {
    message = JSON.parse(payload.toString('utf8'));
  } catch {
    log.warn('Invalid JSON, skipped', { topic });
    return 'invalid';
  }
  if (!['path', 'image', 'connect'].includes(parsed.kind)) return 'ignored';
  const serial = parsed.kind === 'path' ? String(message?.serial || parsed.serial).toUpperCase() : parsed.serial;
  return withCameraLock(serial, async () => {
    const camera = await store.cameras.findOne({ serialNumber: serial }, { projection: { archivedAt: 1 } });
    if (camera?.archivedAt) return 'skipped';
    switch (parsed.kind) {
      case 'path': return handlePath(store, serial, message);
      case 'image': return handleImage(store, serial, message, { history: config.snapshotHistory });
      case 'connect': return handleConnect(store, serial, message);
    }
  });
}

export function startIngest(store, config, stats) {
  const { url, username, password, clientId, topicPrefix } = config.mqtt;
  const topics = ['path', 'image', 'connect'].map((k) => `${topicPrefix}/${k}/+`);
  const client = mqtt.connect(url, { username, password, clientId, clean: false, reconnectPeriod: 5000 });

  client.on('connect', () => {
    stats.mqttConnected = true;
    client.subscribe(topics, { qos: 1 }, (err) => {
      if (err) log.error('MQTT subscribe failed', { error: err.message });
      else log.info('MQTT subscribed', { url, topics });
    });
  });
  client.on('close', () => { stats.mqttConnected = false; });
  client.on('error', (err) => log.error('MQTT error', { error: err.message }));
  // Messages are stored one at a time, in arrival order. Concurrent upserts of the
  // same path could both insert when the unique identity index is missing.
  let queue = Promise.resolve();
  client.on('message', (topic, payload) => {
    queue = queue.then(async () => {
      try {
        const outcome = await handleMessage(store, config, topic, payload);
        stats.messages[outcome] = (stats.messages[outcome] || 0) + 1;
        if (outcome === 'stored') stats.lastStoredAt = new Date();
      } catch (err) {
        stats.messages.error = (stats.messages.error || 0) + 1;
        log.error('Failed to store message', { topic, error: err.message });
      }
    });
  });
  return client;
}
