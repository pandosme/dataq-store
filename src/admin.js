import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { withCameraLock } from './camera-lock.js';
import { log } from './log.js';
import { counterAdmin } from './counter-admin.js';
import { speedSettings } from './speed.js';

const SESSION_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 60 * 1000;
const MAX_FAILURES = 10;
const assets = new Map([
  ['/admin', ['admin/index.html', 'text/html; charset=utf-8']],
  ['/admin/', ['admin/index.html', 'text/html; charset=utf-8']],
  ['/admin/app.js', ['admin/app.js', 'text/javascript; charset=utf-8']],
  ['/admin/counters.js', ['admin/counters.js', 'text/javascript; charset=utf-8']],
  ['/admin/style.css', ['admin/style.css', 'text/css; charset=utf-8']],
]);

function hash(value) {
  return createHash('sha256').update(value).digest();
}

async function ttlIndexes(collection) {
  try {
    return (await collection.indexes()).filter((i) => i.expireAfterSeconds !== undefined)
      .map(({ name, key, expireAfterSeconds }) => ({ name, key, expireAfterSeconds }));
  } catch (err) {
    if (err.code === 26) return [];
    throw err;
  }
}

export function createAdmin(store, config, { HttpError, readJson, send, stats }) {
  const sessions = new Map();
  const expected = hash(config.adminPassword);
  let failures = 0;
  let windowStart = 0;

  function session(req) {
    const cookie = (req.headers.cookie || '').split(';').map((part) => part.trim())
      .find((part) => part.startsWith('dataq_admin='));
    const token = cookie?.slice('dataq_admin='.length);
    const expiry = sessions.get(token);
    if (!expiry || expiry <= Date.now()) {
      if (token) sessions.delete(token);
      throw new HttpError(401, 'Please sign in');
    }
    return token;
  }

  function cookie(token, maxAge) {
    return `dataq_admin=${token}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`
      + (config.adminCookieSecure ? '; Secure' : '');
  }

  return async function admin(req, res, path) {
    if (path !== '/admin' && !path.startsWith('/admin/')) return false;
    if (!config.adminPassword) throw new HttpError(404, 'Admin interface is disabled');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");

    if (req.method === 'GET' && assets.has(path)) {
      const [file, type] = assets.get(path);
      const data = await readFile(new URL(file, import.meta.url));
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length });
      res.end(data);
      return true;
    }

    if (req.method === 'POST' && req.headers['x-dataq-admin'] !== '1') {
      throw new HttpError(403, 'Missing admin request header');
    }

    if (req.method === 'POST' && path === '/admin/api/login') {
      const now = Date.now();
      if (now - windowStart >= LOGIN_WINDOW_MS) { failures = 0; windowStart = now; }
      if (failures >= MAX_FAILURES) throw new HttpError(429, 'Too many sign-in attempts; try again later');
      const body = await readJson(req);
      if (typeof body?.password !== 'string' || !timingSafeEqual(hash(body.password), expected)) {
        failures++;
        log.warn('Admin sign-in rejected', {});
        throw new HttpError(401, 'Invalid password');
      }
      failures = 0;
      for (const [token, expiry] of sessions) if (expiry <= now) sessions.delete(token);
      while (sessions.size >= 20) sessions.delete(sessions.keys().next().value);
      const token = randomBytes(32).toString('hex');
      sessions.set(token, now + SESSION_MS);
      res.setHeader('Set-Cookie', cookie(token, SESSION_MS / 1000));
      log.info('Admin signed in', {});
      send(res, 200, { success: true });
      return true;
    }

    const token = session(req);
    if (req.method === 'POST' && path === '/admin/api/logout') {
      sessions.delete(token);
      res.setHeader('Set-Cookie', cookie('', 0));
      send(res, 200, { success: true });
      return true;
    }
    if (req.method === 'GET' && path === '/admin/api/status') {
      const [paths, snapshots] = await Promise.all([ttlIndexes(store.paths), ttlIndexes(store.snapshots)]);
      send(res, 200, { success: true, data: {
        readOnly: config.readOnly,
        retention: config.retention,
        cleanup: stats.retention || null,
        ttlIndexes: { paths, snapshots },
      } });
      return true;
    }
    if (req.method === 'GET' && path === '/admin/api/cameras') {
      const cameras = await store.cameras.find({}, { projection: {
        _id: 0, serialNumber: 1, name: 1, archivedAt: 1, retentionDays: 1, snapshotRetentionDays: 1,
        speedSettings: 1, 'speedBackfill.status': 1, 'speedBackfill.scanned': 1,
      } }).sort({ name: 1, serialNumber: 1 }).toArray();
      send(res, 200, { success: true, data: cameras });
      return true;
    }
    if (path === '/admin/api/counters' || path.startsWith('/admin/api/counters/')) {
      return counterAdmin(store, config, { req, res, path, HttpError, readJson, send });
    }

    const match = /^\/admin\/api\/cameras\/([^/]+)\/(archive|restore|purge|delete|retention|speed|speed-backfill)$/.exec(path);
    if (req.method !== 'POST' || !match) throw new HttpError(404, 'Not found');
    if (config.readOnly) throw new HttpError(403, 'Admin changes are disabled in read-only mode');
    let serial;
    try { serial = decodeURIComponent(match[1]); }
    catch (err) {
      if (err instanceof URIError) throw new HttpError(400, 'Invalid camera serial');
      throw err;
    }
    if (!serial || serial.length > 128 || /[\x00-\x1f/]/.test(serial)) throw new HttpError(400, 'Invalid camera serial');
    const action = match[2];
    const body = await readJson(req);
    if (action === 'purge' && body?.confirm !== `PURGE ${serial}`) {
      throw new HttpError(400, 'Purge confirmation does not match');
    }
    if (action === 'delete' && body?.confirm !== `DELETE ${serial}`) {
      throw new HttpError(400, 'Delete confirmation does not match');
    }
    if (action === 'retention' && (!body || typeof body !== 'object' || Array.isArray(body) || ['retentionDays', 'snapshotRetentionDays'].some((key) =>
      !(key in body) || (body[key] !== null && (!Number.isSafeInteger(body[key]) || body[key] < 0))))) {
      throw new HttpError(400, 'Retention values must be non-negative integer days or null for global');
    }
    const result = await withCameraLock(serial, async () => {
      const camera = await store.cameras.findOne({ serialNumber: serial }, { projection: {
        archivedAt: 1, ...((action === 'speed' || action === 'speed-backfill') && { speedSettings: 1, speedBackfill: 1 }),
      } });
      if (!camera) throw new HttpError(404, 'Camera not found');
      if (action === 'archive') {
        if (!camera.archivedAt) await store.cameras.updateOne({ serialNumber: serial }, {
          $set: { archivedAt: new Date() }, $unset: { speedBackfill: '' },
        });
        return {};
      }
      if (action === 'restore') {
        await store.cameras.updateOne({ serialNumber: serial }, { $unset: { archivedAt: '' } });
        return {};
      }
      if (action === 'retention') {
        const set = {};
        const unset = {};
        for (const key of ['retentionDays', 'snapshotRetentionDays']) {
          if (body[key] === null) unset[key] = '';
          else set[key] = body[key];
        }
        await store.cameras.updateOne({ serialNumber: serial }, {
          ...(Object.keys(set).length ? { $set: set } : {}),
          ...(Object.keys(unset).length ? { $unset: unset } : {}),
        });
        return { retentionDays: body.retentionDays, snapshotRetentionDays: body.snapshotRetentionDays };
      }
      if (action === 'speed') {
        if (camera.archivedAt) throw new HttpError(409, 'Restore the device before monitoring speed');
        const settings = speedSettings(body);
        if (body?.limitKph !== null && !settings) {
          throw new HttpError(400, 'Set a positive speed limit in km/h, a source unit (km/h or m/s), and a valid IANA time zone');
        }
        await store.cameras.updateOne({ serialNumber: serial }, settings
          ? { $set: { speedSettings: settings } }
          : { $unset: { speedSettings: '', speedBackfill: '' } });
        return { speedSettings: settings };
      }
      if (action === 'speed-backfill') {
        if (camera.archivedAt || !speedSettings(camera.speedSettings)) {
          throw new HttpError(409, 'Add the device to speed monitoring before backfilling');
        }
        if (camera.speedBackfill?.status === 'running') throw new HttpError(409, 'Speed backfill is already running');
        const [last] = await store.paths.find({ serial }, { projection: { _id: 1 } }).sort({ _id: -1 }).limit(1).toArray();
        const job = last ? { status: 'running', scanned: 0, end: last._id } : { status: 'complete', scanned: 0 };
        await store.cameras.updateOne({ serialNumber: serial }, { $set: { speedBackfill: job } });
        return { status: job.status, scanned: job.scanned };
      }
      if (action === 'delete') {
        try {
          const paths = await store.paths.deleteMany({ serial });
          const snapshots = await store.snapshots.deleteMany({ serial });
          const occupancy = await store.occupancy.deleteMany({ serial });
          await store.counterEvents?.deleteMany({ serial });
          await store.counters?.deleteMany({ serial });
          await store.speedReadings?.deleteMany({ serial });
          const deleted = await store.cameras.deleteOne({ serialNumber: serial });
          if (deleted.deletedCount !== 1) throw new HttpError(409, 'Camera no longer exists; data may have been deleted');
          return { paths: paths.deletedCount, snapshots: snapshots.deletedCount, occupancy: occupancy.deletedCount };
        } catch (err) {
          log.error('Admin delete failed; deletion may be partial', { serial, error: err.message });
          throw err;
        }
      }
      if (!camera.archivedAt) throw new HttpError(409, 'Archive the camera before purging its data');
      try {
        const paths = await store.paths.deleteMany({ serial });
        const snapshots = await store.snapshots.deleteMany({ serial });
        const occupancy = await store.occupancy.deleteMany({ serial });
        await store.counterEvents?.deleteMany({ serial });
        await store.counters?.updateMany({ serial }, { $unset: { job: '' } });
        await store.speedReadings?.deleteMany({ serial });
        await store.cameras.updateOne({ serialNumber: serial }, { $unset: {
          latestImage: '', latestSnapshot: '', latestSnapshotTimestamp: '', speedBackfill: '',
        } });
        return { paths: paths.deletedCount, snapshots: snapshots.deletedCount, occupancy: occupancy.deletedCount };
      } catch (err) {
        log.error('Admin purge failed; deletion may be partial', { serial, error: err.message });
        throw err;
      }
    });
    log.warn('Admin camera action', { action, serial, ...result });
    send(res, 200, { success: true, data: result });
    return true;
  };
}
