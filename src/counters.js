import { createHash, randomUUID } from 'node:crypto';
import { pathIdentity } from './identity.js';
import { withCameraLock } from './camera-lock.js';
import { log } from './log.js';

const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
const on = (a, b, p) => cross(a, b, p) === 0 && p.x >= Math.min(a.x, b.x) &&
  p.x <= Math.max(a.x, b.x) && p.y >= Math.min(a.y, b.y) && p.y <= Math.max(a.y, b.y);
const edges = (p) => p.map((a, i) => [a, p[(i + 1) % p.length]]);
const intersects = ([a, b], [c, d]) => on(a, b, c) || on(a, b, d) || on(c, d, a) || on(c, d, b) ||
  (Math.sign(cross(a, b, c)) * Math.sign(cross(a, b, d)) === -1 &&
   Math.sign(cross(c, d, a)) * Math.sign(cross(c, d, b)) === -1);
const point = (p) => p && ['x', 'y'].every((k) => Number.isFinite(p[k]) && p[k] >= 0 && p[k] <= 1000);

export function contains(vertices, p) {
  let inside = false;
  for (const [a, b] of edges(vertices)) {
    if (on(a, b, p)) return true;
    if ((a.y > p.y) !== (b.y > p.y) && p.x < a.x + (b.x - a.x) * (p.y - a.y) / (b.y - a.y)) inside = !inside;
  }
  return inside;
}

export const pairKey = (a, b) => `${a}:${b}`;
export const transitionName = (rule, a, b) => (a === b ? `Stayed in ${rule.areas.find((area) => area.id === a).name}` : rule.names[pairKey(a, b)]) ||
  `${rule.areas.find((area) => area.id === a).name} → ${rule.areas.find((area) => area.id === b).name}`;

export function counterDefinition(body, fail) {
  const text = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 100;
  if (!text(body?.name) || !text(body.timezone) || !Array.isArray(body.labels) || !body.labels.length ||
      body.labels.length > 30 || !body.labels.every(text) || !Array.isArray(body.areas) ||
      body.areas.length < 2 || body.areas.length > 12) fail('Enter a name, time zone, labels and 2–12 areas');
  try { new Intl.DateTimeFormat('en', { timeZone: body.timezone }); }
  catch (err) { if (!(err instanceof RangeError)) throw err; fail('Enter an IANA time zone, such as Europe/Stockholm'); }
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(body.timezone)) fail('Enter an IANA time zone');
  const areas = body.areas.map((area) => {
    const { id, name, points } = area || {};
    if (typeof id !== 'string' || !/^[\w-]{1,40}$/.test(id) || !text(name) || !Array.isArray(points) ||
        points.length < 3 || points.length > 50 || !points.every((p) => point(p) && Number.isInteger(p.x) && Number.isInteger(p.y))) {
      fail('Each area needs a name and 3–50 valid vertices');
    }
    const lines = edges(points);
    if (new Set(points.map(({ x, y }) => `${x}:${y}`)).size !== points.length ||
        lines.reduce((sum, [a, b]) => sum + a.x * b.y - b.x * a.y, 0) === 0 ||
        lines.some((line, i) => lines.some((other, j) => j > i + 1 && !(i === 0 && j === lines.length - 1) && intersects(line, other))) ||
        points.some((p, i) => {
          const before = points[(i + points.length - 1) % points.length], after = points[(i + 1) % points.length];
          return on(before, p, after) || on(p, after, before);
        })) fail('Areas must be simple polygons with no duplicate or crossing edges');
    return { id, name: name.trim(), points: points.map(({ x, y }) => ({ x, y })) };
  });
  if (new Set(areas.map((a) => a.id)).size !== areas.length ||
      new Set(areas.map((a) => a.name.toLowerCase())).size !== areas.length) fail('Area names and IDs must be unique');
  if (areas.some((a, i) => areas.slice(i + 1).some((b) => contains(a.points, b.points[0]) ||
      contains(b.points, a.points[0]) || edges(a.points).some((line) => edges(b.points).some((other) => intersects(line, other)))))) {
    fail('Areas must not overlap or touch');
  }
  const names = {};
  for (const a of areas) for (const b of areas) if (a !== b) {
    const key = pairKey(a.id, b.id);
    const name = body.names?.[key];
    if (name != null && name !== '') {
      if (!text(name)) fail('Transition names must be 1–100 characters');
      names[key] = name.trim();
    }
  }
  return { name: body.name.trim(), timezone: body.timezone, labels: [...new Set(body.labels.map((v) => v.trim()))].sort(), areas, names };
}

export function classifyPath(rule, path) {
  if (!rule.labels.includes(path.class) || !Array.isArray(path.path) || path.path.length < 2) return null;
  const first = path.path[0], last = path.path.at(-1);
  if (!point(first) || !point(last)) return null;
  let exitMs;
  if (last.t != null) {
    if (!Number.isFinite(last.t) || last.t <= 0) return null;
    exitMs = last.t * 1000;
  } else {
    if (!Number.isFinite(path.timestamp) || path.timestamp <= 0 || !Number.isFinite(path.age) || path.age < 0) return null;
    exitMs = path.timestamp + path.age * 1000;
  }
  if (exitMs > 8640000000000000) return null;
  const from = rule.areas.find((area) => contains(area.points, first));
  const to = rule.areas.find((area) => contains(area.points, last));
  return from && to ? { from: from.id, to: to.id, label: path.class, time: new Date(exitMs) } : null;
}

const geometry = (rule) => JSON.stringify([rule.labels, rule.areas.map(({ id, points }) => [id, points]).sort()]);
export function revisedRules(versions, definition, now = new Date()) {
  const last = versions.at(-1);
  return geometry(last || { labels: [], areas: [] }) === geometry(definition)
    ? [...versions.slice(0, -1), { ...last, ...definition }]
    : [...versions, { ...definition, id: randomUUID(), since: now, version: versions.length + 1 }];
}

export async function recordTransition(store, counter, rule, path) {
  const event = classifyPath(rule, path);
  if (!event) return false;
  const identity = pathIdentity(path);
  const key = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  // Leave counts written before versioned keys intact, without counting them twice.
  const legacyId = key(counter._id, identity);
  if (await store.counterEvents.findOne({ _id: legacyId, version: rule.id }, { projection: { _id: 1 } })) return false;
  const _id = key(counter._id, identity, rule.id);
  const { upsertedCount } = await store.counterEvents.updateOne({ _id }, {
    $setOnInsert: { ...event, counter: counter._id, serial: counter.serial, version: rule.id },
  }, { upsert: true });
  return upsertedCount === 1;
}

export function startCounters(store) {
  let work = Promise.resolve(), stopped = false, timer;
  async function tick() {
    const pending = await store.paths.find({ counterPending: { $exists: true } }).limit(100).toArray();
    for (const { _id, serial } of pending) await withCameraLock(serial, async () => {
      const path = await store.paths.findOne({ _id, counterPending: { $exists: true } });
      if (!path) return;
      for (const [id, version] of path.counterPending) {
        const counter = await store.counters.findOne({ _id: id, serial });
        const rule = counter?.versions.find((item) => item.id === version);
        if (rule) await recordTransition(store, counter, rule, path);
      }
      await store.paths.updateOne({ _id }, { $unset: { counterPending: '' } });
    });
    const jobs = await store.counters.find({ 'job.status': 'running' }).project({ serial: 1 }).toArray();
    for (const header of jobs) await withCameraLock(header.serial, async () => {
      const counter = await store.counters.findOne({ _id: header._id, 'job.status': 'running' });
      if (!counter) return;
      const job = counter.job;
      try {
        const ruleId = job.version ?? counter.versions[job.versions - 1]?.id;
        const rule = counter.versions.find((item) => item.id === ruleId);
        if (!rule) throw new Error('Backfill rule version not found');
        const paths = await store.paths.find({ serial: counter.serial, _id: {
          $lte: job.end, ...(job.after && { $gt: job.after }),
        } }).sort({ _id: 1 }).limit(100).toArray();
        let matched = 0;
        for (const path of paths) {
          if (await recordTransition(store, counter, rule, path)) matched++;
        }
        await store.counters.updateOne({ _id: counter._id }, { $set: {
          'job.status': paths.length < 100 ? 'complete' : 'running',
          'job.after': paths.at(-1)?._id ?? job.after,
        }, $inc: { 'job.scanned': paths.length, 'job.matched': matched } });
      } catch (err) {
        log.error('Counter backfill failed', { counter: counter._id, error: err.message });
        await store.counters.updateOne({ _id: counter._id }, { $set: { 'job.status': 'failed' } });
      }
    });
  }
  function schedule(delay) {
    if (!stopped) timer = setTimeout(() => {
      work = tick().catch((err) => log.error('Counter worker failed', { error: err.message })).finally(() => schedule(1000));
    }, delay);
  }
  schedule(0);
  return async () => { stopped = true; clearTimeout(timer); await work; };
}
