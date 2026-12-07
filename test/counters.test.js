import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { classifyPath, counterDefinition, revisedRules, recordTransition } from '../src/counters.js';
import { counterOptions } from '../src/counter-query.js';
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
  assert.equal(classifyPath(rule, { ...path, path: [path.path[0], { x: 50, y: 10, t: 3 }] }), null);
  assert.equal(classifyPath(rule, { ...path, path: [path.path[0], { x: 650, y: 10 }] }), null);
  assert.equal(classifyPath(rule, { ...path, path: [path.path[0], { x: 800, y: 10, t: 3 }] }), null);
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
  const polygons = overview.graphic.filter((item) => item.type === 'polygon' && item.silent);
  assert.equal(new Set(polygons.map((item) => item.style.fill)).size, body.areas.length);
  const areaLabel = overview.graphic.find((item) => item.style?.text === 'A');
  const [[left, top], , [right, bottom]] = polygons[0].shape.points;
  assert.ok(Math.abs(areaLabel.style.x - (left + right) / 2) < 1e-8);
  assert.ok(Math.abs(areaLabel.style.y - (top + bottom) / 2) < 1e-8);
  const routes = overview.graphic.filter((item) => item.type === 'bezierCurve');
  assert.equal(routes.length, 2);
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
  assert.deepEqual(patterns.series[0].data, [[7, 0, 15], [8, 0, 4]]);
});
