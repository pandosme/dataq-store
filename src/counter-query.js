import { pairKey, transitionName } from './counters.js';

const idPattern = /^[a-f0-9-]{36}$/;
const windows = { morning: [6, 11], midday: [11, 15], evening: [15, 22], night: [22, 6] };
const steps = { '15m': ['minute', 15], hour: ['hour', 1], day: ['day', 1], week: ['week', 1], month: ['month', 1] };

export async function counterOptions(store, kind, params, maxResults) {
  const counter = async () => {
    const id = params.get('counter');
    return idPattern.test(id ?? '') ? store.counters.findOne({ _id: id }) : null;
  };
  let data = [];
  if (kind === 'devices') {
    const serials = await store.counters.distinct('serial');
    data = (await store.cameras.find({ serialNumber: { $in: serials } }).project({ serialNumber: 1, name: 1 })
      .sort({ name: 1 }).limit(maxResults).toArray()).map((camera) => ({
      value: camera.serialNumber, text: camera.name && camera.name !== camera.serialNumber
        ? `${camera.name} (${camera.serialNumber})` : camera.serialNumber,
    }));
  } else if (kind === 'counters') {
    const match = params.get('serial') ? { serial: params.get('serial') } : {};
    data = (await store.counters.find(match).project({ name: 1, serial: 1 }).sort({ name: 1 }).limit(maxResults).toArray())
      .map((item) => ({ value: item._id, text: item.name }));
  } else {
    const item = await counter();
    if (kind === 'versions' && item) {
      const latest = item.versions.at(-1);
      data = [{ value: 'latest', text: `Latest rules (v${latest.version}) · ${latest.labels.join(', ')}` },
        ...item.versions.toReversed().map((rule) => ({
          value: rule.id, text: `Version ${rule.version} (${rule.since.toISOString().slice(0, 10)}) · ${rule.labels.join(', ')}`,
        }))];
    } else if (item) {
      const rule = params.get('version') === 'latest' ? item.versions.at(-1)
        : item.versions.find((rule) => rule.id === params.get('version'));
      if (rule) data = kind === 'labels' ? rule.labels.map((label) => ({ value: label, text: label }))
        : rule.areas.flatMap((a) => rule.areas.map((b) => ({
          value: pairKey(a.id, b.id), text: transitionName(rule, a.id, b.id),
        })));
    }
  }
  return data.length || params.get('grafana') !== '1' ? data : [{ value: 'none', text: 'No options available' }];
}

export async function queryCounter(store, config, body, snapshotOf, fail) {
  const { counter, version, from, to, part, group, weekday, view, labels, transitions, tableOnly = false } = body || {};
  const filter = (values) => Array.isArray(values) && values.length <= 150 &&
    values.every((v) => typeof v === 'string' && v.length <= 100);
  if (!(idPattern.test(counter ?? '') || counter === 'none') || !(idPattern.test(version ?? '') || ['latest', 'none'].includes(version)) ||
      ![from, to].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 8640000000000000) || from >= to ||
      !['all', ...Object.keys(windows)].includes(part) || !['auto', ...Object.keys(steps)].includes(group) ||
      !['all', '1', '2', '3', '4', '5', '6', '7'].includes(weekday) || !['overview', 'patterns'].includes(view) ||
      !filter(labels) || !filter(transitions) || typeof tableOnly !== 'boolean') fail(400, 'Invalid counter query');

  const item = await store.counters.findOne({ _id: counter });
  const rule = version === 'latest' ? item?.versions.at(-1) : item?.versions.find((v) => v.id === version);
  if (!rule) return { state: 'Select a device and a configured counter.', rows: [], totals: [], tableOnly };
  const latest = item.versions.at(-1);
  const backfillVersion = item.job?.version ?? item.versions[item.job?.versions - 1]?.id;
  const notice = rule.id !== latest.id
    ? `Historical rules v${rule.version}. Select Latest rules for current areas and labels.`
    : backfillVersion !== rule.id || item.job?.status !== 'complete'
      ? 'Latest rules have not completed a backfill. Backfill retained paths in Admin for history.'
      : '';
  const timezone = rule.timezone;
  const span = (to - from) / 86400000;
  const [unit, binSize] = steps[group === 'auto'
    ? span <= 2 ? 'hour' : span <= 90 ? 'day' : span <= 365 ? 'week' : 'month' : group];
  const selected = rule.areas.flatMap((a) => rule.areas.filter((b) => transitions.includes(pairKey(a.id, b.id)))
    .map((b) => ({ from: a.id, to: b.id })));
  let rows = [];
  if (labels.length && selected.length) {
    const hour = { $hour: { date: '$time', timezone } };
    const localDay = part === 'night' ? { $cond: [
      { $lt: [hour, 6] }, { $dateSubtract: { startDate: '$time', unit: 'day', amount: 1, timezone } }, '$time',
    ] } : '$time';
    const day = { $isoDayOfWeek: { date: localDay, timezone } };
    const window = windows[part];
    const predicates = [];
    if (window) predicates.push({ [part === 'night' ? '$or' : '$and']: [
      { $gte: [hour, window[0]] }, { $lt: [hour, window[1]] },
    ] });
    if (weekday !== 'all') predicates.push({ $eq: [day, Number(weekday)] });
    const bucket = { $dateTrunc: { date: ['day', 'week', 'month'].includes(unit) ? localDay : '$time', unit, binSize, timezone, startOfWeek: 'monday' } };
    const pipeline = [
      { $match: { counter, version: rule.id, time: { $gte: new Date(from), $lt: new Date(to) }, label: { $in: labels }, $or: selected } },
      ...(predicates.length ? [{ $match: { $expr: { $and: predicates } } }] : []),
      { $group: { _id: { from: '$from', to: '$to', label: '$label',
        ...(!tableOnly && (view === 'patterns' ? { day, hour } : { time: bucket })) }, count: { $sum: 1 } } },
      { $sort: { '_id.time': 1, '_id.day': 1, '_id.hour': 1 } },
      { $limit: Math.min(config.api.maxResults, 10000) + 1 },
    ];
    rows = (await store.counterEvents.aggregate(pipeline, { maxTimeMS: config.api.maxTimeMs }).toArray())
      .map(({ _id, count }) => ({ ..._id, ...(view === 'overview' && !tableOnly && { time: _id.time.getTime() }), count }));
    if (rows.length > Math.min(config.api.maxResults, 10000)) fail(413, 'Too many counter results; narrow the filters or choose a larger time group');
  }
  const totals = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.from, row.to, row.label]);
    if (!totals.has(key)) totals.set(key, {
      from: row.from, to: row.to, label: row.label, count: 0, transition: transitionName(rule, row.from, row.to),
      pair: `${rule.areas.find((area) => area.id === row.from).name} → ${rule.areas.find((area) => area.id === row.to).name}`,
    });
    totals.get(key).count += row.count;
  }
  const camera = !tableOnly && view === 'overview' && await store.cameras.findOne({ serialNumber: item.serial }, { projection: {
    latestImage: 1, latestSnapshot: 1, aspectRatio: 1,
  } });
  return { rows, totals: [...totals.values()].sort((a, b) => b.count - a.count),
    areas: rule.areas, timezone, version: rule.version, notice, snapshot: camera && snapshotOf(camera), tableOnly,
    state: rows.length ? '' : 'No recorded transitions match. Empty periods may not be covered.' };
}
