import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { classifyPath, counterDefinition, revisedRules, recordTransition } from '../src/counters.js';
import { counterOptions, queryCounter } from '../src/counter-query.js';
import { pathIdentity } from '../src/identity.js';

const area = (id, x) => ({ id, name: id.toUpperCase(), points: [
  { x, y: 0 }, { x: x + 100, y: 0 }, { x: x + 100, y: 200 }, { x, y: 200 },
] });
const body = { name: 'Road', timezone: 'Europe/Stockholm', labels: ['Car', 'Bike'],
  areas: [area('a', 0), area('b', 300), area('c', 600)], names: { 'a:c': 'Straight' } };
const fail = (message) => { throw new Error(message); };
const path = { serial: 'CAM1', id: 'track', timestamp: 1000, class: 'Car',
  path: [{ x: 10, y: 10, t: 1 }, { x: 320, y: 10, t: 2 }, { x: 620, y: 10, t: 3 }] };

test('counts one first-to-last transition at the exit time, separately by label', () => {
  const rule = counterDefinition(body, fail);
  assert.deepEqual(classifyPath(rule, path), { from: 'a', to: 'c', label: 'Car', time: new Date(3000) });
  assert.equal(classifyPath(rule, { ...path, class: 'Bike' }).label, 'Bike');
  assert.equal(classifyPath(rule, { ...path, class: 'Human' }), null);
  assert.deepEqual(classifyPath(rule, { ...path, path: [path.path[0], path.path[1], { x: 50, y: 10, t: 3 }] }),
    { from: 'a', to: 'a', label: 'Car', time: new Date(3000) });
  assert.equal(classifyPath(rule, { ...path, path: [path.path[0], { x: 650, y: 10 }] }), null);
  assert.equal(classifyPath(rule, { ...path, path: [path.path[0], { x: 800, y: 10, t: 3 }] }), null);
});

test('same-area counts are selectable and included in dashboard queries', async () => {
  const rule = { ...counterDefinition(body, fail), id: 'v1', version: 1 };
  let pipeline;
  const store = {
    counters: { findOne: async () => ({ versions: [rule] }) },
    counterEvents: { aggregate(query) {
      pipeline = query;
      return { toArray: async () => [{ _id: { from: 'a', to: 'a', label: 'Car', time: new Date(1000) }, count: 2 }] };
    } },
    cameras: { findOne: async () => null },
  };
  const counter = '12345678-1234-1234-1234-123456789012';
  const params = new URLSearchParams({ counter, version: 'latest' });
  const options = await counterOptions(store, 'transitions', params, 100);
  assert.deepEqual(options.find((item) => item.value === 'a:a'), { value: 'a:a', text: 'Stayed in A' });
  const result = await queryCounter(store, { api: { maxResults: 100, maxTimeMs: 1000 } }, {
    counter, version: 'latest', from: 0, to: 2000, group: 'hour', part: 'all', weekday: 'all',
    view: 'overview', labels: ['Car'], transitions: ['a:a'],
  }, () => null, fail);
  assert.deepEqual(pipeline[0].$match.$or, [{ from: 'a', to: 'a' }]);
  assert.deepEqual(result.totals.map(({ transition, label, count }) => ({ transition, label, count })),
    [{ transition: 'Stayed in A', label: 'Car', count: 2 }]);
});

test('rule selection identifies labels and warns about old rules or a missing latest backfill', async () => {
  const first = { ...counterDefinition(body, fail), id: '11111111-1111-1111-1111-111111111111',
    version: 1, since: new Date('2026-12-01') };
  const latest = { ...first, id: '22222222-2222-2222-2222-222222222222',
    version: 2, labels: ['Human', 'Vehicle'], since: new Date('2026-12-07') };
  const item = { versions: [first, latest], job: { version: first.id, status: 'complete' } };
  const store = { counters: { findOne: async () => item },
    counterEvents: { aggregate: () => ({ toArray: async () => [] }) },
    cameras: { findOne: async () => null } };
  const counter = '12345678-1234-1234-1234-123456789012';
  const options = await counterOptions(store, 'versions', new URLSearchParams({ counter }), 100);
  assert.deepEqual(options.map(({ value }) => value), ['latest', latest.id, first.id]);
  assert.match(options[0].text, /Latest rules \(v2\).*Human, Vehicle/);
  assert.match(options[2].text, /Version 1.*Bike, Car/);
  const query = { counter, version: 'latest', from: 0, to: 2000, group: 'hour', part: 'all',
    weekday: 'all', view: 'overview', labels: ['Human', 'Vehicle'], transitions: ['a:a'] };
  const read = (version) => queryCounter(store, { api: { maxResults: 100, maxTimeMs: 1000 } },
    { ...query, version }, () => null, fail);
  assert.match((await read(first.id)).notice, /Historical rules v1.*Latest rules/);
  assert.match((await read('latest')).notice, /not completed a backfill/);
  item.job = { version: latest.id, status: 'running' };
  assert.match((await read('latest')).notice, /not completed a backfill/);
  item.job.status = 'complete';
  assert.equal((await read('latest')).notice, '');
  assert.deepEqual(first.labels, ['Bike', 'Car']);
});

test('counter editor and dashboard support radar Vehicle without changing Car', async () => {
  const elements = new Map();
  const element = () => ({
    children: [], append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    querySelectorAll() { return this.children.flatMap((label) => label.children.filter((input) => input.checked)); },
    querySelector() { return element(); }, addEventListener() {}, getContext() { return {}; },
  });
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); },
    createElement: element,
    addEventListener() {},
  };
  const script = readFileSync(new URL('../src/admin/counters.js', import.meta.url), 'utf8');
  runInNewContext(`${script}\nrenderLabels([]);`, { document });
  for (const label of elements.get('counter-labels').children) {
    const input = label.children[0];
    if (['Vehicle', 'Car'].includes(input.value)) input.checked = true;
  }
  const inputs = elements.get('counter-labels').querySelectorAll('input:checked');
  assert.deepEqual(inputs.map((input) => input.value), ['Vehicle', 'Car']);
  const rule = counterDefinition({ ...body, labels: inputs.map((input) => input.value) }, fail);
  assert.equal(classifyPath(rule, { ...path, class: 'Vehicle' }).label, 'Vehicle');
  assert.equal(classifyPath(rule, path).label, 'Car');
  const store = { counters: { findOne: async () => ({ versions: [{ ...rule, id: 'v1' }] }) } };
  const params = new URLSearchParams({ counter: '12345678-1234-1234-1234-123456789012', version: 'latest' });
  assert.deepEqual(await counterOptions(store, 'labels', params, 100),
    [{ value: 'Car', text: 'Car' }, { value: 'Vehicle', text: 'Vehicle' }]);
});

test('uses recorded birth time plus duration when the exit sample has no timestamp', () => {
  const rule = counterDefinition(body, fail);
  const untimed = { ...path, age: 2.5, path: [{ x: 10, y: 10, d: 0 }, { x: 620, y: 10, d: 0 }] };
  assert.equal(classifyPath(rule, untimed).time.getTime(), 3500);
  assert.equal(classifyPath(rule, { ...path, age: 2.5 }).time.getTime(), 3000);
  assert.equal(classifyPath(rule, { ...untimed, age: -1 }), null);
  assert.equal(classifyPath(rule, { ...untimed, timestamp: undefined }), null);
});

test('rejects ambiguous geometry and preserves historical rule geometry', () => {
  assert.throws(() => counterDefinition({ ...body, areas: [area('a', 0), area('b', 100)] }, fail), /overlap or touch/);
  const crossed = area('b', 300);
  [crossed.points[1], crossed.points[2]] = [crossed.points[2], crossed.points[1]];
  assert.throws(() => counterDefinition({ ...body, areas: [area('a', 0), crossed] }, fail), /simple polygons/);
  const first = revisedRules([], counterDefinition(body, fail));
  const named = revisedRules(first, counterDefinition({ ...body, names: { 'a:c': 'Northbound' } }, fail));
  assert.equal(named[0].id, first[0].id);
  const changed = revisedRules(named, counterDefinition({ ...body, labels: ['Bike'] }, fail));
  assert.equal(changed.length, 2);
  assert.notEqual(changed[0].id, changed[1].id);
  assert.equal(classifyPath(changed[1], path), null);
  assert.equal(classifyPath(changed[0], path).to, 'c');
});

test('deduplicates retries and legacy counts within each rule version', async () => {
  const documents = new Map();
  const store = { counterEvents: { async findOne({ _id, version }) {
    const event = documents.get(_id);
    return event?.version === version ? event : null;
  }, async updateOne({ _id }, update) {
    if (documents.has(_id)) return { upsertedCount: 0 };
    documents.set(_id, update.$setOnInsert);
    return { upsertedCount: 1 };
  } } };
  const counter = { _id: 'one', serial: 'CAM1' };
  const rule = revisedRules([], counterDefinition(body, fail))[0];
  const legacyId = createHash('sha256').update(JSON.stringify([counter._id, pathIdentity(path)])).digest('hex');
  documents.set(legacyId, { version: rule.id });
  assert.equal(await recordTransition(store, counter, rule, path), false);
  assert.equal(await recordTransition(store, counter, { ...rule, id: 'new' }, path), true);
  assert.equal(await recordTransition(store, counter, { ...rule, id: 'new' }, path), false);
  assert.equal(await recordTransition(store, { ...counter, _id: 'two' }, rule, path), true);
});

test('Counter panel draws both directions, sums labels on arrows and filters on click', () => {
  const render = new Function('context', readFileSync(new URL('../grafana/counter-panel.js', import.meta.url), 'utf8'));
  const totals = [
    { from: 'a', to: 'c', transition: 'Straight', label: 'Car', count: 8 },
    { from: 'a', to: 'c', transition: 'Straight', label: 'Bike', count: 2 },
    { from: 'c', to: 'a', transition: 'Return', label: 'Car', count: 5 },
  ];
  const rows = totals.map((row) => ({ ...row, time: 1000, day: 1, hour: 7 }));
  rows.push({ ...totals[0], count: 4, time: 1500, day: 1, hour: 8 });
  totals[0].count += 4;
  const updates = [];
  const context = { panel: { chart: { getWidth: () => 800, getHeight: () => 700 },
    data: { series: [{ fields: [{ name: 'scene', values: [JSON.stringify({ areas: body.areas, rows, totals,
      notice: 'Historical rules v1. Select Latest rules for current areas and labels.',
      timezone: 'Pacific/Auckland' })] }] }] } },
  grafana: { replaceVariables: (key) => key === '$counterView' ? 'overview' : key === '${__from}' ? '0' : '2000',
    locationService: { partial: (values) => updates.push(values) } } };
  const overview = render(context);
  const [straight, , reverse] = overview.series;
  assert.ok(overview.series.every((item) => item.type === 'bar' && !item.stack));
  assert.deepEqual(straight.data, [[1000, 8], [1500, 4]]);
  assert.deepEqual(reverse.data, [[1000, 5]]);
  const viewerTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  assert.equal(overview.xAxis.axisLabel.formatter(rows[0].time), viewerTime.format(rows[0].time));
  assert.match(overview.title.subtext, /Scene: Pacific\/Auckland/);
  assert.match(overview.title.subtext, /Historical rules v1/);
  const polygons = overview.graphic.filter((item) => item.type === 'polygon' && item.silent);
  assert.equal(new Set(polygons.map((item) => item.style.fill)).size, body.areas.length);
  const areaLabel = overview.graphic.find((item) => item.style?.text === 'A');
  const [[left, top], , [right, bottom]] = polygons[0].shape.points;
  assert.ok(Math.abs(areaLabel.style.x - (left + right) / 2) < 1e-8);
  assert.ok(Math.abs(areaLabel.style.y - (top + bottom) / 2) < 1e-8);
  const routes = overview.graphic.filter((item) => item.type === 'bezierCurve');
  assert.equal(routes.length, 2);
  assert.notEqual(routes[0].style.stroke, routes[1].style.stroke);
  assert.notEqual(routes[0].shape.cpy1, routes[1].shape.cpy1);
  const heads = overview.graphic.filter((item) => item.type === 'polygon' && item.onclick);
  assert.equal(heads.length, 2);
  for (const [i, head] of heads.entries()) {
    const { x1, y1, x2, y2 } = routes[i].shape;
    const [[tipX, tipY], [ax, ay], [bx, by]] = head.shape.points;
    const baseToTip = [tipX - (ax + bx) / 2, tipY - (ay + by) / 2];
    assert.ok(baseToTip[0] * (x2 - x1) + baseToTip[1] * (y2 - y1) > 0);
    assert.ok(Math.hypot(...baseToTip) >= 13 - 1e-9);
    assert.ok(Math.hypot(tipX - x2, tipY - y2) > 20);
  }
  const label = overview.graphic.find((item) => item.style?.text === 'Straight · 14');
  assert.match(label.tooltip.formatter, /Car: 12.*Bike: 2/);
  label.onclick();
  assert.deepEqual(updates, [{ 'var-counterTransition': 'a:c' }]);
  context.grafana.replaceVariables = () => 'patterns';
  const patterns = render(context);
  assert.match(patterns.title.text, /scene time/);
  assert.match(patterns.title.subtext, /Historical rules v1/);
  assert.deepEqual(patterns.series[0].data, [[7, 0, 15], [8, 0, 4]]);
});

test('same-area badges sit along their area left edges and filter their count', () => {
  const render = new Function('context', readFileSync(new URL('../grafana/counter-panel.js', import.meta.url), 'utf8'));
  const totals = body.areas.map(({ id }) => ({ from: id, to: id, transition: `Stayed in ${id.toUpperCase()}`,
    label: 'Car', count: 2 }));
  const updates = [];
  const context = { panel: { chart: { getWidth: () => 400, getHeight: () => 700 },
    data: { series: [{ fields: [{ name: 'scene', values: [JSON.stringify({ areas: body.areas, totals, rows: [] })] }] }] } },
  grafana: { replaceVariables: (key) => key === '${__to}' ? '2000' : '0',
    locationService: { partial: (values) => updates.push(values) } } };
  const chart = render(context);
  const badges = chart.graphic.filter((item) => item.style?.text?.startsWith('↻ '));
  assert.equal(badges.length, 3);
  for (const [i, badge] of badges.entries()) for (const other of badges.slice(i + 1)) {
    const a = badge.style, b = other.style;
    assert.ok(a.x + a.text.length * 9 + 10 <= b.x || b.x + b.text.length * 9 + 10 <= a.x ||
      a.y + 24 <= b.y || b.y + 24 <= a.y);
  }
  const polygons = chart.graphic.filter((item) => item.type === 'polygon' && item.silent);
  for (const [i, badge] of badges.entries()) {
    const xs = polygons[i].shape.points.map((p) => p[0]), ys = polygons[i].shape.points.map((p) => p[1]);
    assert.equal(badge.style.x, Math.min(...xs) + 6);
    assert.ok(badge.style.y >= Math.min(...ys) && badge.style.y <= Math.max(...ys));
    assert.equal(badge.style.fill, polygons[i].style.stroke);
    const name = chart.graphic.find((item) => item.style?.text === body.areas[i].name);
    assert.ok(Math.abs(badge.style.y - name.style.y) >= 18);
  }
  assert.match(badges[0].tooltip.formatter, /first and last points.*Car: 2/);
  badges[0].onclick();
  assert.deepEqual(updates, [{ 'var-counterTransition': 'a:a' }]);
});

test('each area has a zero badge when its same-area counts are missing', () => {
  const render = new Function('context', readFileSync(new URL('../grafana/counter-panel.js', import.meta.url), 'utf8'));
  for (const totals of [[], [
    { from: 'a', to: 'a', transition: 'Stayed in A', label: 'Human', count: 3 },
    { from: 'a', to: 'a', transition: 'Stayed in A', label: 'Vehicle', count: 5 },
    { from: 'a', to: 'c', transition: 'Straight', label: 'Vehicle', count: 9 },
  ]]) {
    const updates = [];
    const chart = render({ panel: { chart: { getWidth: () => 800, getHeight: () => 700 },
      data: { series: [{ fields: [{ name: 'scene', values: [JSON.stringify({ areas: body.areas, totals, rows: [] })] }] }] } },
    grafana: { replaceVariables: (key) => key === '${__to}' ? '2000' : '0',
      locationService: { partial: (values) => updates.push(values) } } });
    const badges = chart.graphic.filter((item) => item.style?.text?.startsWith('↻ '));
    assert.deepEqual(badges.map((item) => item.style.text),
      [`↻ ${totals.length ? 8 : 0}`, '↻ 0', '↻ 0']);
    assert.match(badges[1].tooltip.formatter, /No matching recorded counts for the current filters/);
    badges[1].onclick();
    assert.deepEqual(updates, [{ 'var-counterTransition': 'b:b' }]);
  }
});

test('same-area badge follows a sloping left edge instead of the image edge', () => {
  const render = new Function('context', readFileSync(new URL('../grafana/counter-panel.js', import.meta.url), 'utf8'));
  const areas = [{ id: 'slope', name: 'Sloping area', points: [
    { x: 100, y: 100 }, { x: 500, y: 100 }, { x: 500, y: 800 }, { x: 300, y: 800 },
  ] }];
  for (const width of [400, 800]) {
    const chart = render({ panel: { chart: { getWidth: () => width, getHeight: () => 700 },
      data: { series: [{ fields: [{ name: 'scene', values: [JSON.stringify({ areas, totals: [], rows: [] })] }] }] } },
    grafana: { replaceVariables: () => '0', locationService: {} } });
    const badge = chart.graphic.find((item) => item.style?.text === '↻ 0');
    const polygon = chart.graphic.find((item) => item.type === 'polygon');
    const [a, , , b] = polygon.shape.points;
    const edgeX = a[0] + (badge.style.y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
    assert.ok(Math.abs(badge.style.x - edgeX - 6) < 1e-8);
    assert.match(badge.tooltip.formatter, /Stayed in Sloping area/);
  }
});
