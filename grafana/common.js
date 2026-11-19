// ---- Shared prelude for all DataQ panels (prepended by build-dashboard.py) ----
const series = context.panel.data.series || [];
const fieldOf = (f, name) => f && f.fields.find((x) => x.name === name);
// Find frames by content, not refId: panels fed by the "-- Dashboard --"
// datasource may not keep the source panel's refIds.
const frameWith = (name) => series.find((s) => fieldOf(s, name)) || null;
const col = (f, name) => { const fld = fieldOf(f, name); return fld ? Array.from(fld.values) : []; };
const asPath = (v) => {
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { return []; } }
  return Array.isArray(v) ? v : [];
};
const alpha = parseFloat(context.grafana.replaceVariables('$alpha')) || 0.7;

// Background snapshot + aspect ratio
const B = frameWith('image');
let img = col(B, 'image')[0] || '';
if (img && !img.startsWith('data:')) img = 'data:image/jpeg;base64,' + img;
const ar = String(col(B, 'aspectRatio')[0] || '16:9').split(':').map(Number);
const aspect = ar.length === 2 && ar[0] > 0 && ar[1] > 0 ? ar[0] / ar[1] : 16 / 9;

// Aspect-correct box inside the panel, below a legend strip
const W = context.panel.chart.getWidth();
const H = context.panel.chart.getHeight();
const legendH = 28;
let w = W, h = W / aspect;
if (h > H - legendH) { h = H - legendH; w = h * aspect; }
const left = (W - w) / 2, top = legendH + (H - legendH - h) / 2;

const A = frameWith('path');
const classes = col(A, 'class');
const paths = col(A, 'path').map(asPath);

const axis = { type: 'value', min: 0, max: 1000, show: false };
const background = img
  ? { type: 'image', left, top, z: -10, silent: true, style: { image: img, width: w, height: h } }
  : { type: 'text', left: 'center', top: 'middle', style: { text: 'No snapshot for this camera', fill: '#999', fontSize: 14 } };

// Birth / death areas: parsed back out of the hidden query-fragment variables.
// Fragment numbers are always x1, x2, y1, y2 (see areaFragment in flow-panel.js).
const parseArea = (v) => {
  const n = (String(v).match(/-?\d+(\.\d+)?/g) || []).map(Number);
  return n.length === 4 ? { x1: n[0], x2: n[1], y1: n[2], y2: n[3] } : null;
};
const areas = {
  birth: parseArea(context.grafana.replaceVariables('${birthArea:raw}')),
  death: parseArea(context.grafana.replaceVariables('${deathArea:raw}')),
};
const AREA_STYLE = { birth: { color: '#00ff00', label: 'Birth' }, death: { color: '#ff4040', label: 'Death' } };
const areaGraphics = Object.entries(areas).flatMap(([kind, a]) => {
  if (!a) return [];
  const st = AREA_STYLE[kind];
  const x = left + (a.x1 / 1000) * w, y = top + (a.y1 / 1000) * h;
  const rw = ((a.x2 - a.x1) / 1000) * w, rh = ((a.y2 - a.y1) / 1000) * h;
  return [
    { type: 'rect', z: 20, silent: true, shape: { x, y, width: rw, height: rh },
      style: { fill: 'rgba(0,0,0,0)', stroke: st.color, lineWidth: 2, lineDash: [6, 4] } },
    { type: 'text', z: 21, silent: true, x: x + 4, y: y + 4,
      style: { text: st.label, fill: st.color, fontSize: 12, fontWeight: 'bold', textShadowColor: '#000', textShadowBlur: 3 } },
  ];
});
// ---- end prelude ----
