import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { assertSafe, assertPipeline, GuardError } from './guard.js';
import { log } from './log.js';
import { createAdmin } from './admin.js';

// Read-only REST API. Endpoints and response shapes match the DataQ Analyzer
// API that the Grafana dashboard uses, so the same dashboard works against both.

const MAX_BODY = 1024 * 1024;
// Cameras may live in a database shared with DataQ Analyzer, whose camera
// documents also hold device credentials and app settings. Only these fields
// ever leave the API (whitelist, never a blacklist).
const CAMERA_FIELDS = {
  _id: 0, serialNumber: 1, name: 1, location: 1, model: 1, labels: 1, address: 1, ipAddress: 1,
  connected: 1, firstSeen: 1, lastSeen: 1, 'deviceStatus.connected': 1, 'deviceStatus.address': 1,
  'deviceStatus.lastSeen': 1,
};
// Archived (removed) cameras in Analyzer's data are not listed.
const ACTIVE = { $or: [{ archivedAt: { $exists: false } }, { archivedAt: null }] };

// One camera shape for both dataq-store and Analyzer documents.
function cameraJson(c) {
  return {
    serialNumber: c.serialNumber,
    name: c.name || c.serialNumber,
    location: c.location ?? '',
    model: c.model ?? '',
    labels: c.labels ?? [],
    address: c.address || c.deviceStatus?.address || c.ipAddress || '',
    connected: c.connected ?? c.deviceStatus?.connected ?? false,
    firstSeen: c.firstSeen ?? null,
    lastSeen: c.lastSeen ?? c.deviceStatus?.lastSeen ?? null,
  };
}

// Latest snapshot: dataq-store keeps it in `latestImage`; an Analyzer camera
// document has a base64 string in `latestSnapshot` (left untouched).
function latestSnapshotOf(c) {
  if (c?.latestImage?.image) return c.latestImage;
  if (typeof c?.latestSnapshot === 'string' && c.latestSnapshot) {
    return { image: c.latestSnapshot.replace(/^data:image\/\w+;base64,/, ''), timestamp: c.latestSnapshotTimestamp ?? null,
      rotation: c.rotation ?? 0, aspectRatio: c.aspectRatio ?? '16:9' };
  }
  return null;
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

function sendJpeg(res, buffer) {
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buffer.length, 'Cache-Control': 'no-cache' });
  res.end(buffer);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'Request body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'Body is not valid JSON')); }
    });
    req.on('error', reject);
  });
}

function authorized(req, tokens) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return false;
  const given = Buffer.from(match[1].trim());
  return tokens.some((t) => {
    const expected = Buffer.from(t);
    return expected.length === given.length && timingSafeEqual(expected, given);
  });
}

function bufferOf(image) {
  if (typeof image === 'string') return Buffer.from(image, 'base64');
  return Buffer.isBuffer(image) ? image : Buffer.from(image.buffer);
}

function snapshotJson(s) {
  return {
    image: bufferOf(s.image).toString('base64'),
    timestamp: s.timestamp,
    rotation: s.rotation ?? 0,
    aspectRatio: s.aspectRatio ?? '16:9',
  };
}

// Hide internal fields. Mongo can't mix inclusion and exclusion (except _id),
// so with an inclusion projection only _id is excluded. updatedAt/__v come from Analyzer.
function projectionOf(requested = {}) {
  const inclusive = Object.entries(requested).some(([k, v]) => k !== '_id' && (v === 1 || v === true));
  return inclusive ? { ...requested, _id: 0 } : { _id: 0, createdAt: 0, updatedAt: 0, __v: 0, ...requested };
}

function epochMs(value, name) {
  if (value === undefined) return undefined;
  const n = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (Number.isNaN(n)) throw new HttpError(400, `${name} must be epoch ms or an ISO date`);
  return new Date(n);
}

export function createApi(store, config, stats) {
  const { tokens, maxResults, maxTimeMs } = config.api;
  const admin = createAdmin(store, config, { HttpError, readJson, send });

  const routes = [
    ['GET', /^\/api\/health$/, false, async () => ({
      success: true, ...(stats.readOnly ? { readOnly: true } : {}), mqttConnected: stats.mqttConnected, messages: stats.messages,
      lastStoredAt: stats.lastStoredAt, startedAt: stats.startedAt,
    })],

    ['GET', /^\/api\/cameras$/, true, async () => {
      const cameras = await store.cameras.find(ACTIVE, { projection: CAMERA_FIELDS }).sort({ name: 1, serialNumber: 1 }).toArray();
      return { success: true, data: cameras.map(cameraJson) };
    }],

    ['GET', /^\/api\/cameras\/([^/]+)$/, true, async (_req, [serial]) => {
      const camera = await store.cameras.findOne({ serialNumber: serial.toUpperCase(), ...ACTIVE }, { projection: CAMERA_FIELDS });
      if (!camera) throw new HttpError(404, 'Camera not found');
      return { success: true, data: cameraJson(camera) };
    }],

    ['GET', /^\/api\/cameras\/([^/]+)\/snapshot(\.jpg)?$/, true, async (_req, [serial, jpg], res) => {
      const camera = await store.cameras.findOne({ serialNumber: serial.toUpperCase() }, { projection: {
        latestImage: 1, latestSnapshot: 1, latestSnapshotTimestamp: 1, rotation: 1, aspectRatio: 1 } });
      const snapshot = latestSnapshotOf(camera);
      if (!snapshot) throw new HttpError(404, 'No snapshot available');
      if (jpg) return sendJpeg(res, bufferOf(snapshot.image));
      return { success: true, data: snapshotJson(snapshot) };
    }],

    // Snapshot history (metadata only); fetch an image with /api/snapshots/<id>.jpg
    ['GET', /^\/api\/cameras\/([^/]+)\/snapshots$/, true, async (req, [serial]) => {
      const q = new URL(req.url, 'http://x').searchParams;
      const filter = { serial: serial.toUpperCase() };
      const from = epochMs(q.get('from') ?? undefined, 'from');
      const to = epochMs(q.get('to') ?? undefined, 'to');
      if (from || to) filter.timestamp = { ...(from && { $gte: from }), ...(to && { $lte: to }) };
      const limit = Math.min(Number(q.get('limit')) || 100, 1000);
      const rows = await store.snapshots.find(filter, { projection: { image: 0 } }).sort({ timestamp: -1 }).limit(limit).toArray();
      return { success: true, data: rows.map(({ _id, ...r }) => ({ id: _id.toString(), ...r })) };
    }],

    ['GET', /^\/api\/snapshots\/([0-9a-f]{24})(\.jpg)?$/, true, async (_req, [id, jpg], res) => {
      const s = await store.snapshots.findOne({ _id: new ObjectId(id) });
      if (!s) throw new HttpError(404, 'Snapshot not found');
      if (jpg) return sendJpeg(res, bufferOf(s.image));
      return { success: true, data: { serial: s.serial, ...snapshotJson(s) } };
    }],

    ['POST', /^\/api\/paths\/query$/, true, async (req) => {
      const { query = {}, options = {} } = await readJson(req);
      assertSafe(query, 'query');
      assertSafe(options, 'options');
      const cursor = store.paths.find(query, { maxTimeMS: maxTimeMs })
        .project(projectionOf(options.projection))
        .sort(options.sort || { timestamp: -1 })
        .skip(Math.max(Number(options.skip) || 0, 0))
        .limit(Math.min(Math.max(Number(options.limit) || 100, 1), maxResults));
      return { success: true, data: await cursor.toArray() };
    }],

    ['POST', /^\/api\/paths\/count$/, true, async (req) => {
      const { query = {} } = await readJson(req);
      assertSafe(query, 'query');
      return { success: true, data: { count: await store.paths.countDocuments(query, { maxTimeMS: maxTimeMs }) } };
    }],

    ['POST', /^\/api\/paths\/aggregate$/, true, async (req) => {
      const { pipeline = [] } = await readJson(req);
      assertPipeline(pipeline);
      const capped = [...pipeline, { $limit: maxResults }];
      return { success: true, data: await store.paths.aggregate(capped, { maxTimeMS: maxTimeMs }).toArray() };
    }],
  ];

  return http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const route = routes.find(([method, re]) => method === req.method && re.test(path));
    try {
      if (await admin(req, res, path)) return;
      if (!route) throw new HttpError(404, 'Not found');
      const [, re, needsAuth, handler] = route;
      if (needsAuth && !authorized(req, tokens)) throw new HttpError(401, 'Missing or invalid bearer token');
      const params = re.exec(path).slice(1).map((p) => (p === undefined ? p : decodeURIComponent(p)));
      const body = await handler(req, params, res);
      if (body !== undefined && !res.headersSent) send(res, 200, body);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : err instanceof GuardError ? 400 : 500;
      if (status === 500) log.error('API error', { path, error: err.message });
      else log.debug('API rejected request', { path, status, error: err.message });
      if (!res.headersSent) send(res, status, { success: false, error: status === 500 ? 'Internal error' : err.message });
    }
  });
}
