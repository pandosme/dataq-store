import { randomUUID } from 'node:crypto';
import { withCameraLock } from './camera-lock.js';
import { counterDefinition, revisedRules } from './counters.js';

export async function counterAdmin(store, config, { req, res, path, HttpError, readJson, send }) {
  const fail = (message, status = 400) => { throw new HttpError(status, message); };
  const reply = (data) => { send(res, 200, { success: true, data }); return true; };
  const params = new URL(req.url, 'http://localhost').searchParams;
  if (req.method === 'GET' && path === '/admin/api/counters') {
    return reply(await store.counters.find({}, { projection: { versions: { $slice: -1 } } }).sort({ serial: 1 }).toArray());
  }
  if (req.method === 'GET' && path === '/admin/api/counters/preview') {
    const serial = params.get('serial'), days = Number(params.get('days'));
    if (!serial || !Number.isInteger(days) || days < 1 || days > 5) fail('Select a device and 1–5 days');
    const camera = await store.cameras.findOne({ serialNumber: serial }, { projection: {
      latestImage: 1, latestSnapshot: 1, aspectRatio: 1,
    } });
    if (!camera) fail('Device not found', 404);
    const match = { serial, timestamp: { $gte: Date.now() - days * 86400000, $lte: Date.now() } };
    const labels = params.getAll('label');
    if (labels.length) match.class = { $in: labels };
    const rows = await store.paths.aggregate([
      { $match: match }, { $sort: { timestamp: -1 } }, { $limit: 2501 },
      { $project: { _id: 0, timestamp: 1, label: '$class', entry: { $arrayElemAt: ['$path', 0] },
        exit: { $arrayElemAt: ['$path', -1] } } },
    ], { maxTimeMS: config.api.maxTimeMs }).toArray();
    return reply({ hasImage: Boolean(camera.latestImage?.image || camera.latestSnapshot),
    aspect: camera.latestImage?.aspectRatio || camera.aspectRatio || '16:9',
    truncated: rows.length > 2500, rows: rows.slice(0, 2500) });
  }
  if (req.method === 'GET' && path === '/admin/api/counters/image') {
    const camera = await store.cameras.findOne({ serialNumber: params.get('serial') }, { projection: {
      latestImage: 1, latestSnapshot: 1,
    } });
    const image = camera?.latestImage?.image || camera?.latestSnapshot?.replace(/^data:image\/\w+;base64,/, '');
    if (!image) fail('No image for this device', 404);
    const bytes = Buffer.isBuffer(image) ? image : typeof image === 'string' ? Buffer.from(image, 'base64') : Buffer.from(image.buffer);
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': bytes.length });
    res.end(bytes);
    return true;
  }
  if (req.method !== 'POST') fail('Not found', 404);
  if (config.readOnly) fail('Admin changes are disabled in read-only mode', 403);
  const body = await readJson(req);
  const serial = body?.serial;
  if (typeof serial !== 'string' || !serial || serial.length > 128) fail('Select a device');
  const id = body.id;
  if (id != null && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))) fail('Invalid counter');
  return withCameraLock(serial, async () => {
    const camera = await store.cameras.findOne({ serialNumber: serial }, { projection: { archivedAt: 1 } });
    if (!camera) fail('Device not found', 404);
    const counter = id && await store.counters.findOne({ _id: id, serial });
    if (id && !counter) fail('Counter not found', 404);
    if (path === '/admin/api/counters/cancel' && counter) {
      await store.counters.updateOne({ _id: id, 'job.status': 'running' }, { $set: { 'job.status': 'cancelled' } });
      return reply({});
    }
    if (camera.archivedAt) fail('Restore the device before configuring or backfilling counters', 409);
    if (path === '/admin/api/counters/save') {
      const rule = counterDefinition(body, fail);
      const versions = revisedRules(counter?.versions || [], rule);
      if (versions.length > 100) fail('Counter has reached the 100-rule-version limit', 409);
      if (!counter && await store.counters.countDocuments({ serial }) >= 20) fail('Device has reached the 20-counter limit', 409);
      const key = id ?? randomUUID();
      await store.counters.updateOne({ _id: key }, { $set: { serial, name: rule.name, versions } }, { upsert: !id });
      return reply({ id: key });
    }
    if (path === '/admin/api/counters/backfill' && counter) {
      if (counter.job?.status === 'running') fail('Backfill already running', 409);
      const [end, total] = await Promise.all([
        store.paths.find({ serial }).project({ _id: 1 }).sort({ _id: -1 }).limit(1).next(),
        store.paths.countDocuments({ serial }, { maxTimeMS: config.api.maxTimeMs }),
      ]);
      await store.counters.updateOne({ _id: id }, { $set: { job: {
        status: end ? 'running' : 'complete', end: end?._id ?? null, after: null,
        version: counter.versions.at(-1).id, scanned: 0, total,
      } } });
      return reply({ total });
    }
    fail('Not found', 404);
  });
}
