const frame = (context.panel.data.series || []).find((item) => item.fields.some((field) => field.name === 'average'));
const field = (name) => {
  const found = frame?.fields.find((item) => item.name === name);
  return found ? Array.from(found.values) : [];
};
const serials = field('serial');
const names = field('name');
const areas = field('area');
const labels = field('label');
const counts = field('count');
const times = field('time');
const values = field('value');
const averages = field('average');
const samples = field('samples');
const interval = Number(context.grafana.replaceVariables('${groupMinutes:raw}')) * 60000;
const view = context.grafana.replaceVariables('${occupancyView:raw}');
const from = Number(context.grafana.replaceVariables('${__from}'));
const to = Number(context.grafana.replaceVariables('${__to}'));
const grouped = new Map();
for (let i = 0; i < times.length; i++) {
  const key = JSON.stringify([serials[i], areas[i], labels[i], counts[i]]);
  if (!grouped.has(key)) grouped.set(key, {
    serial: serials[i], area: areas[i], label: labels[i], count: counts[i], deviceName: names[i], latest: -Infinity, data: [],
  });
  const group = grouped.get(key);
  if (Number(times[i]) > group.latest) {
    group.deviceName = names[i];
    group.latest = Number(times[i]);
  }
  group.data.push({ value: [Number(times[i]), Number(values[i])],
    average: Number(averages[i]), samples: Number(samples[i]) });
}
const groups = [...grouped.values()];
const deviceText = (name, serial) => name && name !== serial ? `${name} (${serial})` : serial;
for (const group of groups) {
  group.name = `${deviceText(group.deviceName, group.serial)} – ${group.area} – ${group.label} – ${group.count === 'All' ? 'All objects' : group.count}`;
  group.data.sort((a, b) => a.value[0] - b.value[0]);
  const points = [];
  for (const point of group.data) {
    const previous = points[points.length - 1];
    if (previous && point.value[0] - previous.value[0] > interval) {
      points.push({ value: [previous.value[0] + interval, null] });
    }
    points.push(point);
  }
  group.data = points;
}
const panelKey = (group) => view === 'device' ? JSON.stringify([group.serial])
  : view === 'area' ? JSON.stringify([group.serial, group.area]) : 'combined';
const panels = new Map();
for (const group of groups) {
  const key = panelKey(group);
  if (!panels.has(key)) panels.set(key, {
    index: panels.size,
    title: view === 'device' ? deviceText(group.deviceName, group.serial)
      : view === 'area' ? `${deviceText(group.deviceName, group.serial)} – ${group.area}` : '',
  });
}
if (panels.size > 6) {
  return { graphic: { type: 'text', left: 'center', top: 60,
    style: { text: 'Select fewer devices or areas for split view (maximum 6), or use Combined.',
      fill: '#e6a23c', fontSize: 14 } } };
}
if (!groups.length) {
  return { graphic: { type: 'text', left: 'center', top: 60,
    style: { text: 'No periodic occupancy samples match the filters and time range.',
      fill: '#999', fontSize: 14 } } };
}
const count = Math.max(panels.size, 1);
const top = 8;
const available = 75;
const gap = count === 1 ? 0 : 4;
const height = (available - gap * (count - 1)) / count;
const grid = Array.from({ length: count }, (_, i) => ({
  left: 60, right: 25, top: `${top + i * (height + gap)}%`, height: `${height}%`,
}));
const escape = (value) => String(value).replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const localTime = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
});
return {
  useUTC: false,
  animation: false,
  legend: { type: 'scroll', bottom: 0 },
  graphic: view === 'combined' ? [] : [...panels.values()].map(({ index, title }) => ({
    type: 'text', left: 60, top: `${top + index * (height + gap) - 2}%`,
    style: { text: title, fill: '#999', fontSize: 12 },
  })),
  grid,
  xAxis: grid.map((_, i) => ({ type: 'time', gridIndex: i,
    min: Math.floor(from / interval) * interval, max: to, axisLabel: { hideOverlap: true } })),
  yAxis: grid.map((_, i) => ({ type: 'value', gridIndex: i, min: 0, minInterval: 1, name: i === 0 ? 'Objects' : '' })),
  tooltip: {
    trigger: 'item',
    formatter: (point) => point.data?.average == null ? '' :
      `${escape(point.seriesName)}<br>${escape(localTime.format(point.value[0]))}`
      + `<br>Rounded: ${point.value[1]}<br>Sample average: ${point.data.average}`
      + `<br>Samples: ${point.data.samples}`,
  },
  series: groups.map((group) => ({
    name: group.name, type: 'line', xAxisIndex: panels.get(panelKey(group)).index,
    yAxisIndex: panels.get(panelKey(group)).index, data: group.data, showSymbol: true, symbolSize: 6,
    connectNulls: false, lineStyle: { width: 1.5 }, areaStyle: { opacity: 0.1 },
  })),
};
