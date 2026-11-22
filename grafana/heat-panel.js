// Heatmap (Dwell or Placement), drawn as a smoothed raster over the snapshot.
// MODE is injected by build-dashboard.py:
//   'dwell'     -> heat = sum of path[].d (seconds stayed at a sample before moving)
//   'placement' -> heat = distance travelled; each segment between samples is
//                  interpolated, since DataQ only samples every ~50 units of movement.
const N = 100;                       // grid cells per axis (10 units each)
const BLUR = MODE === 'dwell' ? 3 : 2; // box-blur radius in cells (3 passes ~ gaussian)
const grid = new Float32Array(N * N);
const cellOf = (v) => Math.min(N - 1, Math.max(0, Math.floor(v / (1000 / N))));
const add = (x, y, wgt) => { grid[cellOf(y) * N + cellOf(x)] += wgt; };

let total = 0, stops = 0;
paths.forEach((p) => {
  if (!p || p.length === 0) return;
  if (MODE === 'dwell') {
    p.forEach((pt) => { if (pt.d > 0) { add(pt.x, pt.y, pt.d); total += pt.d; stops++; } });
  } else {
    for (let i = 1; i < p.length; i++) {
      const a = p[i - 1], b = p[i];
      const dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len === 0) continue;
      const steps = Math.max(1, Math.ceil(len / (500 / N)));  // half-cell steps
      for (let s = 0; s < steps; s++) {
        const t = (s + 0.5) / steps;
        add(a.x + dx * t, a.y + dy * t, len / steps);
      }
      total += len;
    }
  }
});

// Separable box blur, 3 passes
const tmp = new Float32Array(N * N);
const blur1d = (src, dst, horizontal) => {
  for (let r = 0; r < N; r++) {
    let acc = 0;
    const at = (k) => (horizontal ? src[r * N + k] : src[k * N + r]);
    for (let k = -BLUR; k <= BLUR; k++) if (k >= 0 && k < N) acc += at(k);
    for (let c = 0; c < N; c++) {
      const idx = horizontal ? r * N + c : c * N + r;
      dst[idx] = acc / (2 * BLUR + 1);
      const out = c - BLUR, inn = c + BLUR + 1;
      if (out >= 0) acc -= at(out);
      if (inn < N) acc += at(inn);
    }
  }
};
for (let pass = 0; pass < 3; pass++) { blur1d(grid, tmp, true); blur1d(tmp, grid, false); }

// Scale to the 99th percentile of non-empty cells so one hotspot doesn't wash out the rest
const nz = Array.from(grid).filter((v) => v > 0).sort((a, b) => a - b);
const vmax = nz.length ? nz[Math.floor(0.99 * (nz.length - 1))] : 1;

// Colour ramp: transparent -> blue -> cyan -> green -> yellow -> red
const STOPS = [[0, 0, 0, 255], [0.25, 0, 255, 255], [0.5, 0, 255, 0], [0.75, 255, 255, 0], [1, 255, 0, 0]];
const ramp = (t) => {
  for (let i = 1; i < STOPS.length; i++) {
    if (t <= STOPS[i][0]) {
      const [t0, r0, g0, b0] = STOPS[i - 1], [t1, r1, g1, b1] = STOPS[i];
      const u = (t - t0) / (t1 - t0);
      return [r0 + (r1 - r0) * u, g0 + (g1 - g0) * u, b0 + (b1 - b0) * u];
    }
  }
  return STOPS[STOPS.length - 1].slice(1);
};

let heatImg = null;
if (nz.length) {
  const cv = document.createElement('canvas');
  cv.width = N; cv.height = N;
  const ctx = cv.getContext('2d');
  const im = ctx.createImageData(N, N);
  for (let i = 0; i < N * N; i++) {
    const t = Math.min(1, grid[i] / vmax);
    if (t < 0.02) continue;                        // leave empty areas clear
    const [r, g, b] = ramp(t);
    im.data[i * 4] = r; im.data[i * 4 + 1] = g; im.data[i * 4 + 2] = b;
    im.data[i * 4 + 3] = Math.round(255 * alpha * Math.min(1, 0.35 + t));
  }
  ctx.putImageData(im, 0, 0);
  heatImg = cv.toDataURL();
}

const fmtDur = (s) => (s >= 3600 ? (s / 3600).toFixed(1) + ' h' : s >= 60 ? (s / 60).toFixed(1) + ' min' : s.toFixed(0) + ' s');
const summary = MODE === 'dwell'
  ? `${paths.length} paths · ${stops} stops · ${fmtDur(total)} total dwell`
  : `${paths.length} paths · ${(total / 1000).toFixed(1)} view-widths travelled`;

const legendW = Math.min(160, w * 0.4);
return {
  backgroundColor: 'transparent',
  animation: false,
  grid: { left, top, width: w, height: h, containLabel: false },
  xAxis: axis,
  yAxis: { ...axis, inverse: true },
  series: [],
  graphic: [
    background,
    ...(heatImg ? [{ type: 'image', left, top, z: 1, silent: true, style: { image: heatImg, width: w, height: h } }] : []),
    ...areaGraphics,
    { type: 'text', left: 4, top: 6, silent: true, style: { text: summary, fill: '#ccc', fontSize: 12 } },
    { type: 'text', right: legendW + 46, top: 6, silent: true, style: { text: 'low', fill: '#ccc', fontSize: 11 } },
    { type: 'rect', right: 40, top: 8, silent: true, shape: { width: legendW, height: 10 },
      style: { fill: { type: 'linear', x: 0, y: 0, x2: 1, y2: 0, colorStops: STOPS.map(([o, r, g, b]) => ({ offset: o, color: `rgb(${r},${g},${b})` })) } } },
    { type: 'text', right: 8, top: 6, silent: true, style: { text: 'high', fill: '#ccc', fontSize: 11 } },
    ...(nz.length ? [] : [{ type: 'text', left: 'center', top: (img ? 0 : 24) + top + h / 2, silent: true, style: { text: 'No data for these filters', fill: '#999', fontSize: 14 } }]),
  ],
};
