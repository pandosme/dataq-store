// Flow: one polyline per path, coloured by class, green entry / red exit dots.
// Mirrors web/src/components/FlowHeatmap.jsx.
const COLORS = {
  Car: '#FFFF00', Human: '#00FF00', Truck: '#0000FF', Bus: '#FFA500',
  Bike: '#FF1493', LicensePlate: '#00BFFF', Bag: '#800080', Head: '#FFD700',
  Animal: '#7FFF00', Vehicle: '#00FFFF', Undefined: '#A0A0A0', Other: '#FF0000',
};
const byClass = {};
const entries = [], exits = [];
classes.forEach((cls, i) => {
  const p = paths[i];
  if (!p || p.length === 0) return;
  const coords = p.map((pt) => [pt.x, pt.y]);
  (byClass[cls] = byClass[cls] || []).push({ coords });
  entries.push(coords[0]);
  exits.push(coords[coords.length - 1]);
});
const lineSeries = Object.keys(byClass).sort().map((cls) => ({
  name: `${cls} (${byClass[cls].length})`,
  type: 'lines', coordinateSystem: 'cartesian2d', polyline: true, silent: true,
  lineStyle: { color: COLORS[cls] || '#FF0000', width: 2, opacity: alpha },
  data: byClass[cls], z: 2,
}));

// ---- Draw birth / death area tools ----
// Toolbox buttons arm ECharts' rectangle brush. On release the rectangle (in
// 0-1000 scene coordinates) is written to the hidden $birthArea / $deathArea
// variable as a Mongo query fragment, so DataQ filters before Max paths applies.
const chart = context.panel.chart;
const loc = context.grafana.locationService;
const areaFragment = (kind, a) => kind === 'birth'
  ? `"bx":{"$gte":${a.x1},"$lte":${a.x2}},"by":{"$gte":${a.y1},"$lte":${a.y2}}`
  : `"$expr":{"$and":[{"$gte":[{"$add":["$bx","$dx"]},${a.x1}]},{"$lte":[{"$add":["$bx","$dx"]},${a.x2}]},`
    + `{"$gte":[{"$add":["$by","$dy"]},${a.y1}]},{"$lte":[{"$add":["$by","$dy"]},${a.y2}]}]}`;
const startDraw = (kind) => {
  chart.__dataqDraw = kind;
  chart.dispatchAction({ type: 'takeGlobalCursor', key: 'brush', brushOption: { brushType: 'rect', brushMode: 'single' } });
};
chart.off('brushEnd');
chart.on('brushEnd', (e) => {
  const kind = chart.__dataqDraw;
  const r = e.areas && e.areas[0] && e.areas[0].coordRange;
  if (!kind || !r) return;
  const cl = (v) => Math.round(Math.min(1000, Math.max(0, v)));
  const a = {
    x1: cl(Math.min(r[0][0], r[0][1])), x2: cl(Math.max(r[0][0], r[0][1])),
    y1: cl(Math.min(r[1][0], r[1][1])), y2: cl(Math.max(r[1][0], r[1][1])),
  };
  chart.__dataqDraw = null;
  chart.dispatchAction({ type: 'brush', areas: [] });
  chart.dispatchAction({ type: 'takeGlobalCursor', key: 'brush', brushOption: { brushType: false } });
  if (a.x2 - a.x1 < 5 || a.y2 - a.y1 < 5) return; // ignore accidental clicks
  loc.partial({ [`var-${kind}Area`]: areaFragment(kind, a) }, true);
});
const box = 'path://M2,2L30,2L30,30L2,30Z';

return {
  backgroundColor: 'transparent',
  animation: false,
  legend: { top: 0, left: 8, right: 110, textStyle: { color: '#ccc' } },
  brush: { xAxisIndex: 0, yAxisIndex: 0, toolbox: [], throttleType: 'debounce',
    brushStyle: { borderWidth: 2, color: 'rgba(255,255,255,0.15)', borderColor: '#fff' } },
  toolbox: {
    right: 8, top: 2, itemSize: 16, itemGap: 10,
    feature: {
      myBirth: { show: true, title: 'Draw birth area', icon: box,
        iconStyle: { borderColor: AREA_STYLE.birth.color, borderWidth: 2 }, onclick: () => startDraw('birth') },
      myDeath: { show: true, title: 'Draw death area', icon: box,
        iconStyle: { borderColor: AREA_STYLE.death.color, borderWidth: 2 }, onclick: () => startDraw('death') },
      myClear: { show: true, title: 'Clear areas', icon: 'path://M4,4L28,28M28,4L4,28',
        iconStyle: { borderColor: '#ccc', borderWidth: 2 },
        onclick: () => loc.partial({ 'var-birthArea': BIRTH_ANY, 'var-deathArea': DEATH_ANY }, true) },
    },
  },
  grid: { left, top, width: w, height: h, containLabel: false },
  xAxis: axis,
  yAxis: { ...axis, inverse: true },
  graphic: [background, ...areaGraphics],
  series: [
    ...lineSeries,
    { name: 'Entry', type: 'scatter', symbolSize: 8, itemStyle: { color: '#00ff00' }, data: entries, z: 3, silent: true },
    { name: 'Exit', type: 'scatter', symbolSize: 8, itemStyle: { color: '#ff0000' }, data: exits, z: 3, silent: true },
  ],
};
