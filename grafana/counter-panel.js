const field = (context.panel.data.series || []).flatMap((frame) => frame.fields).find((f) => f.name === 'scene');
const scene = JSON.parse(field?.values[0] || '{}');
const { areas = [], rows = [], totals = [], snapshot, timezone = 'UTC', version } = scene;
const chart = context.panel.chart;
const W = chart.getWidth(), H = chart.getHeight();
const format = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
});
const tooltipTime = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
});
const viewerZone = format.resolvedOptions().timeZone;
const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const total = totals.reduce((sum, row) => sum + row.count, 0);
const subtitle = `${total.toLocaleString()} recorded counts · Scene: ${timezone}${version ? ` · Rule v${version}` : ''}`;
const subtext = (text) => `${scene.state || text}${scene.notice ? `\n${scene.notice}` : ''}`;
const isPatterns = context.grafana.replaceVariables('$counterView') === 'patterns';
if (isPatterns) {
  const cells = new Map();
  for (const row of rows) {
    const key = `${row.hour}:${row.day}`;
    cells.set(key, (cells.get(key) || 0) + row.count);
  }
  const values = [...cells].map(([key, value]) => [...key.split(':').map(Number), value])
    .map(([hour, day, value]) => [hour, day - 1, value]);
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  return {
    useUTC: false,
    title: { text: 'Weekday × hour (scene time)', subtext: subtext(subtitle) },
    grid: { top: 85, bottom: 70, left: 55, right: 22 },
    tooltip: { formatter: ({ value: [hour, day, n] }) => `${days[day]} ${String(hour).padStart(2, '0')}:00 · ${n} counts` },
    xAxis: { type: 'category', data: Array.from({ length: 24 }, (_, hour) => `${hour}:00`) },
    yAxis: { type: 'category', data: days, inverse: true },
    visualMap: { min: 0, max: values.reduce((max, item) => Math.max(max, item[2]), 1),
      calculable: true, orient: 'horizontal', left: 'center', bottom: 4,
      inRange: { color: ['#243d63', '#38bdf8', '#facc15'] } },
    series: [{ type: 'heatmap', data: values }],
  };
}

const pairs = new Map(), series = new Map();
const title = (from, to) => `${areas.find((a) => a.id === from)?.name} → ${areas.find((a) => a.id === to)?.name}`;
for (const row of totals) {
  const key = `${row.from}:${row.to}`;
  if (!pairs.has(key)) pairs.set(key, { ...row, count: 0, labels: [] });
  const route = pairs.get(key);
  route.count += row.count;
  route.labels.push(`${row.label}: ${row.count.toLocaleString()}`);
}
for (const row of rows) {
  const route = pairs.get(`${row.from}:${row.to}`);
  const label = row.from === row.to ? `${route.transition} · ${row.label}`
    : `${route.transition} (${title(row.from, row.to)}) · ${row.label}`;
  if (!series.has(label)) series.set(label, []);
  series.get(label).push([row.time, row.count]);
}
const movements = [...pairs.values()].filter((route) => route.from !== route.to).sort((a, b) => b.count - a.count);
const routes = movements.slice(0, 12);
const stays = areas.map((area) => pairs.get(`${area.id}:${area.id}`) || {
  from: area.id, to: area.id, transition: `Stayed in ${area.name}`, count: 0, labels: [],
});
const headline = routes.length < movements.length ? `${subtitle} · showing 12 busiest arrows` : subtitle;
const routeColors = ['#facc15', '#38bdf8', '#fb7185', '#a3e635', '#c084fc', '#fb923c',
  '#2dd4bf', '#f472b6', '#e2e8f0', '#f97316', '#818cf8', '#4ade80'];
const colorsByRoute = new Map([...routes].sort((a, b) =>
  `${a.from}:${a.to}`.localeCompare(`${b.from}:${b.to}`))
  .map((route, i) => [`${route.from}:${route.to}`, routeColors[i]]));
const [aw, ah] = (snapshot?.aspectRatio || '16:9').split(':').map(Number);
const ar = aw > 0 && ah > 0 ? aw / ah : 16 / 9;
const limitH = Math.max(20, H * .57 - 65), width = Math.min(Math.max(10, W - 32), limitH * ar), height = width / ar;
const left = (W - width) / 2, top = 65;
const loc = (p) => [left + p.x * width / 1000, top + p.y * height / 1000];
const anchors = new Map();
const graphic = [{ type: 'rect', shape: { x: left, y: top, width, height }, style: { fill: '#182438' }, silent: true }];
if (snapshot?.image) graphic.push({ type: 'image', style: {
  image: `data:image/jpeg;base64,${snapshot.image}`, x: left, y: top, width, height,
}, silent: true });
const areaColors = ['#67e8f9', '#fb923c', '#c4b5fd', '#86efac', '#f9a8d4', '#60a5fa',
  '#fde047', '#2dd4bf', '#fca5a5', '#a3e635', '#e879f9', '#fcd7ae'];
const intersections = (points, y) => points.flatMap(([ax, ay], i) => {
  const [bx, by] = points[(i + 1) % points.length];
  return (ay > y) !== (by > y) ? [ax + (y - ay) * (bx - ax) / (by - ay)] : [];
}).sort((a, b) => a - b);
function areaCenter(points) {
  const edges = points.map((a, i) => [a, points[(i + 1) % points.length]]);
  let twiceArea = 0, sumX = 0, sumY = 0;
  for (const [[ax, ay], [bx, by]] of edges) {
    const cross = ax * by - bx * ay;
    twiceArea += cross;
    sumX += (ax + bx) * cross;
    sumY += (ay + by) * cross;
  }
  const x = sumX / (3 * twiceArea), y = sumY / (3 * twiceArea);
  if (intersections(points, y).filter((edgeX) => edgeX > x).length % 2) return [x, y];
  const heights = points.map((p) => p[1]);
  const midY = (Math.min(...heights) + Math.max(...heights)) / 2;
  const hits = intersections(points, midY);
  let widest = -1, center = points[0][0];
  for (let i = 0; i + 1 < hits.length; i += 2) {
    const span = hits[i + 1] - hits[i];
    if (span > widest) { widest = span; center = hits[i] + span / 2; }
  }
  return [center, midY];
}
for (const [i, area] of areas.entries()) {
  const points = area.points.map(loc);
  const [x, y] = areaCenter(points);
  const color = areaColors[i % areaColors.length];
  const rgb = color.slice(1).match(/../g).map((value) => parseInt(value, 16));
  anchors.set(area.id, [x, y]);
  graphic.push({ type: 'polygon', shape: { points }, style: { stroke: color, fill: `rgba(${rgb.join(',')},.27)`, lineWidth: 2 }, silent: true },
    { type: 'text', z: 9, style: { x, y: Math.max(top + 12, Math.min(top + height - 12, y)),
      text: area.name, align: 'center', verticalAlign: 'middle',
      fill: color, backgroundColor: '#111827', padding: [3, 5], fontWeight: 'bold' }, silent: true });
}
for (const route of routes) {
  const [x1, y1] = anchors.get(route.from), [x2, y2] = anchors.get(route.to);
  const dx = x2 - x1, dy = y2 - y1, distance = Math.hypot(dx, dy);
  if (distance < 1) continue;
  const nx = -dy / distance, ny = dx / distance;
  const bend = Math.min(70, distance * .35), cx = (x1 + x2) / 2 + nx * bend, cy = (y1 + y2) / 2 + ny * bend;
  const t = .7, u = 1 - t;
  const tipX = u * u * x1 + 2 * u * t * cx + t * t * x2;
  const tipY = u * u * y1 + 2 * u * t * cy + t * t * y2;
  const tangentX = u * (cx - x1) + t * (x2 - cx), tangentY = u * (cy - y1) + t * (y2 - cy);
  const length = Math.hypot(tangentX, tangentY);
  const tx = tangentX / length, ty = tangentY / length;
  const size = Math.min(21, Math.max(13, distance * .24));
  const baseX = tipX - tx * size, baseY = tipY - ty * size, halfWidth = size * .48;
  const color = colorsByRoute.get(`${route.from}:${route.to}`), text = `${route.transition} · ${route.count.toLocaleString()}`;
  const click = () => context.grafana.locationService.partial({
    'var-counterTransition': `${route.from}:${route.to}`,
  }, false);
  graphic.push({ type: 'bezierCurve', z: 5, shape: { x1, y1, x2, y2, cpx1: cx, cpy1: cy },
    style: { stroke: color, lineWidth: 2 + 7 * Math.sqrt(route.count / routes[0].count), shadowBlur: 4, shadowColor: '#000' },
    onclick: click, cursor: 'pointer' },
  { type: 'polygon', z: 8, shape: { points: [[tipX, tipY], [baseX - ty * halfWidth, baseY + tx * halfWidth],
    [baseX + ty * halfWidth, baseY - tx * halfWidth]] },
  style: { fill: color, stroke: '#111827', lineWidth: 2, lineJoin: 'round' }, onclick: click, cursor: 'pointer' },
  { type: 'text', z: 7, style: { x: (x1 + 2 * cx + x2) / 4 + nx * 15,
    y: Math.max(top + 10, Math.min(top + height - 10, (y1 + 2 * cy + y2) / 4 + ny * 15)),
    text, align: 'center', verticalAlign: 'middle', fill: '#fff', backgroundColor: '#182438', padding: [3, 5] },
  tooltip: { formatter: `${esc(title(route.from, route.to))}<br>${route.labels.map(esc).join('<br>')}` },
  onclick: click, cursor: 'pointer' });
}
const occupied = graphic.filter((item) => item.type === 'text').map(({ style }) => ({
  x: style.x - style.text.length * 6 - 5, y: style.y - 9,
  width: style.text.length * 12 + 10, height: 18,
}));
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width &&
  a.y < b.y + b.height && b.y < a.y + a.height;
for (const [i, stay] of stays.entries()) {
  const area = areas[i], points = area.points.map(loc);
  const [, centerY] = anchors.get(area.id);
  const text = `↻ ${stay.count.toLocaleString()}`, badgeWidth = text.length * 9 + 10;
  const ys = points.map((p) => p[1]), minY = Math.min(...ys), maxY = Math.max(...ys);
  let x = intersections(points, centerY)[0] + 6, y = centerY;
  const candidates = [0, 26, -26, 52, -52, 78, -78].map((offset) => centerY + offset);
  candidates.push(maxY - 2, minY + 2);
  for (const candidateY of candidates) {
    if (candidateY <= minY || candidateY >= maxY) continue;
    const hits = intersections(points, candidateY);
    if (hits.length < 2) continue;
    const box = { x: hits[0] + 1, y: candidateY - 9, width: badgeWidth, height: 18 };
    if (box.x + box.width > left + width || occupied.some((other) => overlaps(box, other))) continue;
    x = hits[0] + 6; y = candidateY; break;
  }
  occupied.push({ x: x - 5, y: y - 9, width: badgeWidth, height: 18 });
  const color = areaColors[i % areaColors.length];
  graphic.push({ type: 'text', z: 9, style: {
    x, y, text, fill: color, font: 'bold 14px monospace',
    align: 'left', verticalAlign: 'middle',
    backgroundColor: '#182438', padding: [2, 5], lineHeight: 14,
  }, tooltip: { formatter: `${esc(stay.transition)} (first and last points)<br>` +
    (stay.labels.length ? stay.labels.map(esc).join('<br>') : 'No matching recorded counts for the current filters.') },
  onclick: () => context.grafana.locationService.partial({ 'var-counterTransition': `${stay.from}:${stay.to}` }, false),
  cursor: 'pointer' });
}
return {
  title: { text: 'Scene flow', subtext: subtext(headline) },
  graphic,
  grid: { top: Math.max(top + height + 35, H * .62), bottom: 65, left: 60, right: 30 },
  legend: { type: 'scroll', bottom: 4, textStyle: { color: '#a8b3c7' } },
  tooltip: { trigger: 'item', formatter: (p) => p.value
    ? `${esc(p.seriesName)}<br>${esc(tooltipTime.format(p.value[0]))}: ${p.value[1]}` : '' },
  xAxis: { type: 'time', name: `Time (${viewerZone})`, nameLocation: 'middle', nameGap: 31,
    min: Math.min(rows[0]?.time ?? Infinity, Number(context.grafana.replaceVariables('${__from}'))),
    max: Number(context.grafana.replaceVariables('${__to}')), axisLabel: { formatter: (value) => format.format(value) } },
  yAxis: { type: 'value', min: 0, minInterval: 1 },
  series: [...series].map(([name, data]) => ({ name, type: 'bar', data })),
};
