import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { assertSafe, assertPipeline, GuardError } from './guard.js';
import { log } from './log.js';
import { createAdmin } from './admin.js';
import { counterOptions, queryCounter } from './counter-query.js';
import { querySpeed, speedSettings } from './speed.js';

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
  const { counterPending: _counterPending, speedPending: _speedPending, ...fields } = requested;
  const inclusive = Object.entries(fields).some(([k, v]) => k !== '_id' && (v === 1 || v === true));
  return inclusive ? { ...fields, _id: 0 } : { _id: 0, createdAt: 0, updatedAt: 0, __v: 0, ...fields, counterPending: 0, speedPending: 0 };
}

function epochMs(value, name) {
  if (value === undefined) return undefined;
  const n = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (Number.isNaN(n)) throw new HttpError(400, `${name} must be epoch ms or an ISO date`);
  return new Date(n);
}

export function createApi(store, config, stats) {
  const { tokens, maxResults, maxTimeMs } = config.api;
  const admin = createAdmin(store, config, { HttpError, readJson, send, stats });

  async function occupancyCameras() {
    return store.cameras.find(ACTIVE, { projection: { _id: 0, serialNumber: 1, name: 1 }, maxTimeMS: maxTimeMs })
      .sort({ name: 1, serialNumber: 1 }).toArray();
  }

  function occupancySelection(value, name) {
    if (!Array.isArray(value) || value.length > maxResults
        || value.some((item) => typeof item !== 'string' || !item || item.length > 1024)) {
      throw new HttpError(400, `${name} must be an array of non-empty strings`);
    }
    return value;
  }

  const routes = [
    ['GET', /^\/api\/health$/, false, async () => ({
      success: true, ...(stats.readOnly ? { readOnly: true } : {}), mqttConnected: stats.mqttConnected, messages: stats.messages,
      lastStoredAt: stats.lastStoredAt, startedAt: stats.startedAt,
    })],
    ['GET', /^\/api\/speed\/devices$/, true, async () => {
      const devices = await store.cameras.find({ ...ACTIVE, speedSettings: { $exists: true } }, {
        projection: { _id: 0, serialNumber: 1, name: 1, speedSettings: 1 }, maxTimeMS: maxTimeMs,
      }).sort({ name: 1, serialNumber: 1 }).toArray();
      const data = devices.filter((c) => speedSettings(c.speedSettings)).map((c) => ({
        text: `${c.name || c.serialNumber} (${c.speedSettings.limitKph} km/h, ${c.speedSettings.timeZone})`,
        value: c.serialNumber,
      }));
      return { success: true, data };
    }],
    ['GET', /^\/api\/speed\/(summary|distribution|hours|weekdays)$/, true, async (req, [view]) => {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const serial = params.get('serial');
      const epoch = (value) => /^\d+$/.test(value ?? '') ? Number(value) : NaN;
      const from = epoch(params.get('from'));
      const to = epoch(params.get('to'));
      if (!(from < to && to <= 8640000000000000)) {
        throw new HttpError(400, 'from and to must be a valid increasing epoch-millisecond range');
      }
      if (!serial || serial.length > 128 || /[\x00-\x1f/]/.test(serial)) {
        throw new HttpError(400, 'Select a configured radar in /admin → Max Speed');
      }
      const camera = await store.cameras.findOne({ serialNumber: serial, ...ACTIVE }, {
        projection: { speedSettings: 1 }, maxTimeMS: maxTimeMs,
      });
      const settings = speedSettings(camera?.speedSettings);
      if (!settings) throw new HttpError(404, 'Active radar with Max Speed settings not found');
      return { success: true, data: await querySpeed(store.speedReadings, { serial, from, to, settings, view, maxTimeMS: maxTimeMs }) };
    }],
    ['GET', /^\/api\/counters\/options\/(devices|counters|versions|labels|transitions)$/, true, async (req, [kind]) => ({
      success: true, data: await counterOptions(store, kind, new URL(req.url, 'http://localhost').searchParams, maxResults),
    })],
    ['POST', /^\/api\/counters\/query$/, true, async (req) => {
      const payload = await queryCounter(store, config, await readJson(req), (camera) => {
        const snapshot = latestSnapshotOf(camera);
        return snapshot && snapshotJson(snapshot);
      }, (status, message) => { throw new HttpError(status, message); });
      if (payload.tableOnly) return { success: true, totals: payload.totals.length ? payload.totals
        : [{ transition: payload.state, label: '', count: null }] };
      return { success: true, data: [{ scene: JSON.stringify(payload) }] };
    }],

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

    ['GET', /^\/api\/occupancy\/options\/(devices|areas|labels|counts)$/, true, async (req, [kind]) => {
      const grafana = new URL(req.url, 'http://x').searchParams.get('grafana') === '1';
      const empty = () => ({ success: true, data: grafana
        ? [{ text: 'No periodic occupancy data yet', value: '\u0000' }] : [] });
      const cameras = await occupancyCameras();
      const serials = cameras.map((camera) => camera.serialNumber);
      if (!serials.length) return empty();
      const pipeline = [{ $match: { serial: { $in: serials } } }];
      if (kind === 'labels') pipeline.push({ $unwind: '$values' });
      const field = kind === 'devices' ? '$serial' : kind === 'areas' ? '$area'
        : kind === 'counts' ? { $ifNull: ['$count', 'Unspecified'] } : '$values.label';
      if (kind === 'devices') pipeline.push({ $sort: { timestamp: -1, _id: 1 } });
      pipeline.push({ $group: { _id: field, ...(kind === 'devices' && { name: { $first: '$name' } }) } },
        { $sort: { _id: 1 } }, { $limit: maxResults + 1 });
      const rows = await store.occupancy.aggregate(pipeline, { maxTimeMS: maxTimeMs }).toArray();
      if (rows.length > maxResults) throw new HttpError(413, 'Too many occupancy options; increase API_MAX_RESULTS');
      if (!rows.length) return empty();
      return { success: true, data: rows.map(({ _id, name }) => ({
        text: kind === 'devices' ? name && name !== _id ? `${name} (${_id})` : _id
          : kind === 'counts' && _id === 'All' ? 'All objects' : _id, value: _id,
      })) };
    }],

    ['POST', /^\/api\/occupancy\/query$/, true, async (req) => {
      const body = await readJson(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Invalid occupancy query');
      const serials = occupancySelection(body.serials, 'serials');
      const areas = occupancySelection(body.areas, 'areas');
      const labels = occupancySelection(body.labels, 'labels');
      const counts = occupancySelection(body.counts, 'counts');
      const { from, to, groupMinutes } = body;
      if (typeof from !== 'number' || typeof to !== 'number' || !Number.isFinite(from) || !Number.isFinite(to)
          || from < 0 || to > 8640000000000000 || from >= to) {
        throw new HttpError(400, 'from and to must be a valid increasing epoch-millisecond range');
      }
      if (!Number.isSafeInteger(groupMinutes) || groupMinutes < 1 || groupMinutes > 1440) {
        throw new HttpError(400, 'groupMinutes must be a whole number between 1 and 1440');
      }
      const cameras = await occupancyCameras();
      const active = new Set(cameras.map((camera) => camera.serialNumber));
      const selected = serials.filter((serial) => active.has(serial));
      if (!selected.length || !areas.length || !labels.length || !counts.length) return { success: true, data: [] };
      const interval = groupMinutes * 60000;
      const pipeline = [
        { $match: { serial: { $in: selected }, area: { $in: areas }, timestamp: { $gte: from, $lt: to } } },
        { $set: { count: { $ifNull: ['$count', 'Unspecified'] } } },
        { $match: { count: { $in: counts } } },
        { $sort: { timestamp: 1, _id: 1 } },
        { $unwind: '$values' },
        { $match: { 'values.label': { $in: labels } } },
        { $group: {
          _id: { serial: '$serial', area: '$area', label: '$values.label', count: '$count',
            time: { $multiply: [{ $floor: { $divide: ['$timestamp', interval] } }, interval] } },
          average: { $avg: '$values.value' }, samples: { $sum: 1 }, name: { $last: '$name' },
        } },
        { $sort: { '_id.serial': 1, '_id.area': 1, '_id.label': 1, '_id.count': 1, '_id.time': 1 } },
        { $limit: maxResults + 1 },
      ];
      const rows = await store.occupancy.aggregate(pipeline, { maxTimeMS: maxTimeMs }).toArray();
      if (rows.length > maxResults) {
        throw new HttpError(413, 'Too many occupancy groups; narrow the filters or time range, or select a larger time group');
      }
      return { success: true, data: rows.map(({ _id, name, average, samples }) => ({
        ..._id, name: name || _id.serial, average, value: Math.round(average), samples,
      })) };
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
