import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const render = new Function('context', readFileSync(new URL('../grafana/occupancy-panel.js', import.meta.url), 'utf8'));

function panel(rows, view = 'combined') {
  const fields = ['serial', 'name', 'area', 'label', 'count', 'time', 'value', 'average', 'samples']
    .map((name) => ({ name, values: rows.map((row) => row[name]) }));
  return render({ panel: { data: { series: [{ fields }] } },
    grafana: { replaceVariables: (variable) => variable.includes('groupMinutes') ? '5'
      : variable.includes('__from') ? '1000' : variable.includes('__to') ? '900000' : view } });
}

test('occupancy series remain separate and missing groups break the graph', () => {
  const row = { serial: 'A', name: 'Device', area: 'Parking', label: 'Car', count: 'All',
    time: 0, value: 1, average: 0.5, samples: 2 };
  const result = panel([row, { ...row, time: 600000, value: 2, average: 2 },
    { ...row, serial: 'B', value: 3, average: 3 }]);
  assert.equal(result.series.length, 2);
  assert.equal(result.xAxis[0].min, 0);
  assert.equal(result.xAxis[0].max, 900000);
  assert.match(result.series[0].name, /A.*Parking.*Car/);
  assert.deepEqual(result.series[0].data.map((point) => point.value), [[0, 1], [300000, null], [600000, 2]]);
  assert.match(result.tooltip.formatter({ seriesName: '<device>', value: [0, 1], data: result.series[0].data[0] }),
    /&lt;device&gt;.*Sample average: 0\.5/);
  const modes = panel([row, { ...row, count: 'Stationary' }, { ...row, count: 'Moving' }]);
  assert.equal(modes.series.length, 3);
  assert.match(modes.series[0].name, /All objects/);
  assert.match(modes.series[1].name, /Stationary/);
  assert.match(panel([{ ...row, name: 'A' }]).series[0].name, /^A –/);
});

test('split views separate devices and areas without silently dropping series', () => {
  const base = { name: 'Device', label: 'Car', count: 'All', time: 0, value: 1, average: 1, samples: 1 };
  const rows = [{ ...base, serial: 'A', area: 'One' }, { ...base, serial: 'A', area: 'Two' },
    { ...base, serial: 'B', area: 'One' }];
  assert.equal(panel(rows, 'device').grid.length, 2);
  assert.equal(panel(rows, 'area').grid.length, 3);
  const tooMany = Array.from({ length: 7 }, (_, i) => ({ ...base, serial: String(i), area: 'One' }));
  assert.match(panel(tooMany, 'device').graphic.style.text, /maximum 6/);
  assert.match(panel([]).graphic.style.text, /No periodic occupancy/);
});

test('occupancy tooltips distinguish repeated local hours without shifting UTC samples', () => {
  const previous = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const first = Date.UTC(2025, 10, 2, 5, 30), second = first + 3600000;
    const sample = { serial: 'A', area: 'Parking', label: 'Car', count: 'All', value: 1, average: 1, samples: 1 };
    const chart = panel([{ ...sample, time: first }, { ...sample, time: second }]);
    const points = chart.series[0].data.filter((point) => point.average != null);
    assert.deepEqual(points.map(({ value }) => value[0]), [first, second]);
    const tooltip = (data) => chart.tooltip.formatter({ seriesName: 'Car', value: data.value, data });
    const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' });
    const zoneAt = (time) => zone.formatToParts(time).find((part) => part.type === 'timeZoneName').value;
    assert.notEqual(zoneAt(first), zoneAt(second));
    assert.ok(tooltip(points[0]).includes(zoneAt(first)));
    assert.ok(tooltip(points[1]).includes(zoneAt(second)));
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});
