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
const updateAreas = (values) => loc.partial(values, true);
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
  updateAreas({ [`var-${kind}Area`]: areaFragment(kind, a) });
});
const box = 'path://M2,2L30,2L30,30L2,30Z';

// ---- Editable areas: drag the box to move it, drag a corner handle to resize ----
// Each area is a draggable group (rect + label + 4 corner handles). Drag events
// from handles bubble up to the group, so one pair of handlers covers both.
// While dragging, shapes are updated directly on the zrender elements; on
// release the new rectangle is written to the area variable (same as drawing).
const toScene = (px, py) => ({
  x: Math.round(Math.min(1000, Math.max(0, ((px - left) / w) * 1000))),
  y: Math.round(Math.min(1000, Math.max(0, ((py - top) / h) * 1000))),
});
const HANDLE = 6; // handle radius, px
const CORNERS = ['tl', 'tr', 'br', 'bl'];
const cornerPos = (r) => ({ tl: [r.x, r.y], tr: [r.x + r.width, r.y], br: [r.x + r.width, r.y + r.height], bl: [r.x, r.y + r.height] });
const OPPOSITE = { tl: 'br', tr: 'bl', br: 'tl', bl: 'tr' };
const layoutArea = (g, r) => {
  g.childOfName('rect').setShape(r);
  const lab = g.childOfName('label');
  lab.x = r.x + 4; lab.y = r.y + 4; lab.markRedraw();
  const pos = cornerPos(r);
  CORNERS.forEach((c) => { const hd = g.childOfName(c); hd.x = pos[c][0]; hd.y = pos[c][1]; hd.markRedraw(); });
};
const commitArea = (kind, g, moved) => {
  const r = g.childOfName('rect').shape;
  if (moved) {
    // A moved box keeps its size: slide it back inside the image if needed.
    g.x = Math.min(Math.max(g.x, left - r.x), left + w - r.x - r.width);
    g.y = Math.min(Math.max(g.y, top - r.y), top + h - r.y - r.height);
    g.markRedraw();
  }
  const p1 = toScene(g.x + r.x, g.y + r.y), p2 = toScene(g.x + r.x + r.width, g.y + r.y + r.height);
  const a = { x1: Math.min(p1.x, p2.x), x2: Math.max(p1.x, p2.x), y1: Math.min(p1.y, p2.y), y2: Math.max(p1.y, p2.y) };
  const old = areas[kind];
  if (a.x2 - a.x1 < 5 || a.y2 - a.y1 < 5) { layoutArea(g, { ...r }); return; }
  if (old && old.x1 === a.x1 && old.x2 === a.x2 && old.y1 === a.y1 && old.y2 === a.y2) return;
  updateAreas({ [`var-${kind}Area`]: areaFragment(kind, a) });
};
const editableAreas = Object.entries(areas).flatMap(([kind, a]) => {
  if (!a) return [];
  const st = AREA_STYLE[kind];
  const rw = ((a.x2 - a.x1) / 1000) * w, rh = ((a.y2 - a.y1) / 1000) * h;
  const r0 = { x: 0, y: 0, width: rw, height: rh };
  const pos = cornerPos(r0);
  return [{
    type: 'group', id: `area-${kind}`, x: left + (a.x1 / 1000) * w, y: top + (a.y1 / 1000) * h,
    z: 20, draggable: true,
    children: [
      { type: 'rect', name: 'rect', shape: r0, cursor: 'move',
        style: { fill: 'rgba(255,255,255,0.04)', stroke: st.color, lineWidth: 2, lineDash: [6, 4] } },
      { type: 'text', name: 'label', x: 4, y: 4, silent: true,
        style: { text: st.label + '  (drag to move, corners to resize)', fill: st.color, fontSize: 12,
          fontWeight: 'bold', textShadowColor: '#000', textShadowBlur: 3 } },
      ...CORNERS.map((c) => ({
        type: 'circle', name: c, x: pos[c][0], y: pos[c][1], draggable: true,
        cursor: c === 'tl' || c === 'br' ? 'nwse-resize' : 'nesw-resize',
        shape: { cx: 0, cy: 0, r: HANDLE },
        style: { fill: st.color, stroke: '#000', lineWidth: 1 },
      })),
    ],
    ondrag: function (e) {
      const el = (e && e.target) || this;
      if (!CORNERS.includes(el.name)) return;           // moving the whole group: zrender does it
      const g = el.parent;
      const r = g.childOfName('rect').shape;
      const fixed = cornerPos(r)[OPPOSITE[el.name]];
      // Keep the dragged corner on its own side of the fixed one (min 10 px),
      // so handles never swap places mid-drag.
      const isLeft = el.name[1] === 'l', isTop = el.name[0] === 't';
      const cx = isLeft ? Math.min(el.x, fixed[0] - 10) : Math.max(el.x, fixed[0] + 10);
      const cy = isTop ? Math.min(el.y, fixed[1] - 10) : Math.max(el.y, fixed[1] + 10);
      layoutArea(g, {
        x: Math.min(fixed[0], cx), y: Math.min(fixed[1], cy),
        width: Math.abs(cx - fixed[0]), height: Math.abs(cy - fixed[1]),
      });
    },
    ondragend: function (e) {
      const el = (e && e.target) || this;
      const isHandle = CORNERS.includes(el.name);
      commitArea(kind, isHandle ? el.parent : el, !isHandle);
    },
  }];
});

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
        onclick: () => updateAreas({ 'var-birthArea': BIRTH_ANY, 'var-deathArea': DEATH_ANY }) },
    },
  },
  grid: { left, top, width: w, height: h, containLabel: false },
  xAxis: axis,
  yAxis: { ...axis, inverse: true },
  graphic: [
    background,
    ...editableAreas,
    ...(paths.length ? [] : [{ type: 'text', left: 'center', top: (img ? 0 : 24) + top + h / 2, silent: true,
      style: { text: 'No paths for this camera, filters and time range', fill: '#ccc', fontSize: 14,
               textShadowColor: '#000', textShadowBlur: 4 } }]),
  ],
  series: [
    ...lineSeries,
    { name: 'Entry', type: 'scatter', symbolSize: 8, itemStyle: { color: '#00ff00' }, data: entries, z: 3, silent: true },
    { name: 'Exit', type: 'scatter', symbolSize: 8, itemStyle: { color: '#ff0000' }, data: exits, z: 3, silent: true },
  ],
};
