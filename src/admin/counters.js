const el = (id) => document.getElementById(`counter-${id}`);
const canvas = el('scene'), ctx = canvas.getContext('2d');
const colors = ['#67e8f9', '#facc15', '#f9a8d4', '#c4b5fd', '#86efac', '#fdba74'];
const objectLabels = ['Human', 'Vehicle', 'Car', 'Bus', 'Truck', 'Bike'];
let counters = [], cameras = [], selected, areas = [], names = {}, preview = [], picture, readOnly = false;
let previewId = 0, dragging, poll;

async function request(path, data) {
  const res = await fetch(`/admin/api/${path}`, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DataQ-Admin': '1' },
    body: JSON.stringify(data),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error);
  return body.data;
}
const run = (work) => async (event) => {
  event?.preventDefault();
  el('message').textContent = '';
  try { await work(); }
  catch (err) { el('message').textContent = err.message; }
};
const current = () => areas.find((area) => area.id === el('area').value);
const labels = () => [...el('labels').querySelectorAll('input:checked')].map((input) => input.value);
const option = (text, value) => new Option(text, value);
const pix = (p) => [p.x * canvas.width / 1000, p.y * canvas.height / 1000];

function renderLabels(selectedLabels) {
  const options = [...new Set([...objectLabels, ...selectedLabels])];
  el('labels').replaceChildren(...options.map((text) => {
    const label = document.createElement('label'), input = document.createElement('input');
    input.type = 'checkbox'; input.value = text; input.checked = selectedLabels.includes(text);
    label.append(input, text);
    return label;
  }));
  labelSummary();
}

function labelSummary() {
  el('label-summary').textContent = labels().join(', ') || 'Select labels';
}

function draw() {
  ctx.fillStyle = '#152033';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (picture) ctx.drawImage(picture, 0, 0, canvas.width, canvas.height);
  for (const [key, color] of [['entry', '#6eff7d'], ['exit', '#ff6666']]) if (el(key).checked) {
    ctx.fillStyle = color;
    ctx.globalAlpha = .65;
    for (const row of preview) if (row[key] && Number.isFinite(row[key].x) && Number.isFinite(row[key].y)) {
      ctx.beginPath(); ctx.arc(...pix(row[key]), 3, 0, Math.PI * 2); ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  for (const [i, area] of areas.entries()) {
    if (!area.points.length) continue;
    const color = colors[i % colors.length];
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineWidth = area === current() ? 3 : 1.5;
    ctx.beginPath(); ctx.moveTo(...pix(area.points[0]));
    area.points.slice(1).forEach((p) => ctx.lineTo(...pix(p)));
    if (area.points.length > 2) {
      ctx.closePath(); ctx.globalAlpha = .22; ctx.fill(); ctx.globalAlpha = 1;
    }
    ctx.stroke();
    if (area === current()) for (const p of area.points) {
      ctx.beginPath(); ctx.arc(...pix(p), 5, 0, Math.PI * 2); ctx.fill();
    }
    ctx.font = 'bold 15px sans-serif';
    const [x, y] = pix(area.points[0]);
    ctx.fillText(area.name, x + 8, Math.max(16, y - 8));
  }
}

function vertexControls() {
  const area = current();
  el('vertices').replaceChildren(...(area?.points || []).map((p, i) => {
    const row = document.createElement('div');
    for (const axis of ['x', 'y']) {
      const label = document.createElement('label'), input = document.createElement('input');
      label.textContent = `${i + 1} ${axis.toUpperCase()} `;
      input.type = 'number'; input.min = 0; input.max = 1000; input.value = p[axis];
      input.onchange = () => { p[axis] = Math.max(0, Math.min(1000, Math.round(Number(input.value)))); draw(); };
      label.append(input); row.append(label);
    }
    for (const input of row.querySelectorAll('input')) input.disabled = readOnly;
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = 'Remove'; button.disabled = readOnly || area.points.length <= 3;
    button.onclick = () => { area.points.splice(i, 1); vertexControls(); draw(); };
    row.append(button);
    return row;
  }));
}

function renderRules(id) {
  el('area').replaceChildren(option('Select an area', ''), ...areas.map((area) => option(area.name, area.id)));
  if (areas.some((area) => area.id === id)) el('area').value = id;
  el('area-name').value = current()?.name || '';
  el('area-add').disabled = readOnly || areas.length >= 12;
  el('area-name').disabled = el('area-remove').disabled = el('vertex-add').disabled = readOnly || !current();
  updateAreaHint();
  el('transitions').replaceChildren(...areas.flatMap((a) => areas.filter((b) => b !== a).map((b) => {
    const label = document.createElement('label'), input = document.createElement('input'), key = `${a.id}:${b.id}`;
    label.textContent = `${a.name} → ${b.name} `;
    input.maxLength = 100; input.value = names[key] || ''; input.disabled = readOnly;
    input.oninput = () => { names[key] = input.value; };
    label.append(input);
    return label;
  })));
  vertexControls(); draw();
}

function updateAreaHint() {
  const area = current();
  el('area-hint').textContent = area && area.points.length < 3
    ? `${area.name}: click to place vertex ${area.points.length + 1} of 3.`
    : area && !readOnly ? `${area.name}: drag a vertex, click an edge to add one, or right-click a vertex to remove it.`
      : 'Click a polygon to select it.';
}

async function refreshPreview() {
  const id = ++previewId, serial = el('device').value;
  preview = []; picture = null; draw();
  if (!serial) return;
  el('preview-status').textContent = 'Loading scene…';
  const params = new URLSearchParams({ serial, days: el('days').value });
  for (const label of labels()) params.append('label', label);
  const result = await request(`counters/preview?${params}`);
  if (id !== previewId) return;
  const [w, h] = String(result.aspect).split(':').map(Number);
  canvas.width = 800;
  canvas.height = Math.max(200, Math.min(1200, Math.round(canvas.width * (w > 0 && h > 0 ? h / w : 9 / 16))));
  preview = result.rows;
  if (result.hasImage) {
    const image = new Image();
    image.onload = () => {
      if (id !== previewId) return;
      const scale = Math.min(800 / image.naturalWidth, 1200 / image.naturalHeight);
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      picture = image;
      draw();
    };
    image.onerror = () => { if (id === previewId) el('preview-status').textContent += ' Image could not be loaded.'; };
    image.src = `/admin/api/counters/image?${new URLSearchParams({ serial })}`;
  }
  const oldest = preview.at(-1)?.timestamp, newest = preview[0]?.timestamp;
  el('preview-status').textContent = `${result.truncated ? 'Showing newest ' : ''}${preview.length} paths` +
    (Number.isFinite(oldest) && Number.isFinite(newest) ? ` · ${new Date(oldest).toLocaleString()} – ${new Date(newest).toLocaleString()}` : '') +
    (result.hasImage ? '' : ' · No camera image available');
  draw();
}

function showJob(job) {
  el('backfill').disabled = !selected || readOnly || job?.status === 'running';
  el('cancel').disabled = readOnly || job?.status !== 'running';
  el('cancel').hidden = job?.status !== 'running';
  el('progress').hidden = !job;
  el('progress').max = Math.max(1, job?.total || 0);
  el('progress').value = job?.status === 'complete' ? el('progress').max : job?.scanned || 0;
  el('job').textContent = job ? `${job.status} · ${job.scanned} paths scanned · ${job.matched || 0} new counts` : '';
  clearTimeout(poll);
  if (job?.status === 'running') poll = setTimeout(run(updateJob), 1500);
}
async function updateJob() {
  const id = selected?._id;
  counters = await request('counters');
  if (id !== selected?._id) return;
  selected = counters.find((counter) => counter._id === id);
  showJob(selected?.job);
}

async function choose() {
  selected = counters.find((counter) => counter._id === el('select').value);
  const rule = selected?.versions[0];
  el('device').disabled = Boolean(selected) || readOnly;
  if (selected) el('device').value = selected.serial;
  el('name').value = rule?.name || '';
  el('label-menu').open = false;
  renderLabels(rule?.labels || []);
  el('zone').value = rule?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  areas = structuredClone(rule?.areas || []);
  names = { ...rule?.names };
  renderRules();
  showJob(selected?.job);
  await refreshPreview();
}

async function load(id = '') {
  const [list, devices, status] = await Promise.all([request('counters'), request('cameras'), request('status')]);
  counters = list; cameras = devices; readOnly = status.readOnly;
  el('select').replaceChildren(option('New counter', ''), ...counters.map((c) => option(`${c.name} (${c.serial})`, c._id)));
  el('device').replaceChildren(...cameras.map((c) => option(`${c.name || c.serialNumber} (${c.serialNumber})`, c.serialNumber)));
  el('select').value = id;
  el('fields').disabled = el('save').disabled = readOnly;
  el('form').hidden = false;
  await choose();
}

el('load').onclick = run(() => load());
document.getElementById('counters-tab').addEventListener('click', () => { if (el('form').hidden) el('load').click(); });
el('select').onchange = run(choose);
for (const id of ['device', 'days']) el(id).onchange = run(refreshPreview);
el('labels').onchange = run(async () => { labelSummary(); await refreshPreview(); });
document.addEventListener('click', (event) => {
  if (!el('label-menu').contains(event.target)) el('label-menu').open = false;
});
el('label-menu').addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && el('label-menu').open) {
    el('label-menu').open = false;
    el('label-menu').querySelector('summary').focus();
  }
});
el('preview').onclick = run(refreshPreview);
el('entry').onchange = el('exit').onchange = draw;
el('area').onchange = () => renderRules(el('area').value);
el('area-name').onchange = () => { if (current()) { current().name = el('area-name').value; renderRules(current().id); } };
const areaDialog = el('area-dialog'), newAreaName = el('new-area-name');
el('area-add').onclick = () => {
  newAreaName.value = '';
  newAreaName.setCustomValidity('');
  areaDialog.returnValue = '';
  areaDialog.showModal();
};
newAreaName.oninput = () => newAreaName.setCustomValidity('');
areaDialog.querySelector('form').onsubmit = (event) => {
  if (event.submitter?.value === 'cancel') return;
  const name = newAreaName.value.trim();
  if (!name || areas.some((area) => area.name.toLowerCase() === name.toLowerCase())) {
    event.preventDefault();
    newAreaName.setCustomValidity(name ? 'An area already uses this name.' : 'Enter an area name.');
    newAreaName.reportValidity();
  }
};
areaDialog.onclose = () => {
  if (areaDialog.returnValue !== 'add') return;
  const id = [...crypto.getRandomValues(new Uint8Array(16))].map((n) => n.toString(16).padStart(2, '0')).join('');
  areas.push({ id, name: newAreaName.value.trim(), points: [] });
  renderRules(id);
};
el('area-remove').onclick = () => { areas = areas.filter((area) => area !== current()); renderRules(); };
el('vertex-add').onclick = () => { if (current()?.points.length < 50) { current().points.push({ x: 500, y: 500 }); vertexControls(); updateAreaHint(); draw(); } };
el('form').onsubmit = run(async () => {
  if (!labels().length) {
    el('label-menu').open = true;
    el('labels').querySelector('input')?.focus();
    throw new Error('Select at least one object label.');
  }
  const { id } = await request('counters/save', { id: selected?._id, serial: el('device').value, name: el('name').value,
    labels: labels(), timezone: el('zone').value, areas, names });
  await load(id);
  el('message').textContent = 'Counter saved. New paths will be counted automatically.';
});
for (const action of ['backfill', 'cancel']) el(action).onclick = run(async () => {
  if (!selected) return;
  await request(`counters/${action}`, { id: selected._id, serial: selected.serial });
  await updateJob();
});

function hit(event, area = current()) {
  const bounds = canvas.getBoundingClientRect();
  const x = (event.clientX - bounds.left) / bounds.width, y = (event.clientY - bounds.top) / bounds.height;
  const p = { x: Math.round(Math.max(0, Math.min(1, x)) * 1000), y: Math.round(Math.max(0, Math.min(1, y)) * 1000) };
  const at = [x * bounds.width, y * bounds.height];
  const xy = (v) => [v.x * bounds.width / 1000, v.y * bounds.height / 1000];
  const points = area?.points || [];
  const vertex = points.findIndex((v) => Math.hypot(xy(v)[0] - at[0], xy(v)[1] - at[1]) <= 9);
  const edge = points.length >= 3 ? points.findIndex((v, i) => {
    const [a, b] = xy(v), [c, d] = xy(points[(i + 1) % points.length]);
    const t = Math.max(0, Math.min(1, ((at[0] - a) * (c - a) + (at[1] - b) * (d - b)) / ((c - a) ** 2 + (d - b) ** 2)));
    return Math.hypot(at[0] - a - t * (c - a), at[1] - b - t * (d - b)) < 8;
  }) : -1;
  let inside = false;
  for (let i = 0, j = points.length - 1; points.length >= 3 && i < points.length; j = i++) {
    const a = points[i], b = points[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < a.x + (b.x - a.x) * (p.y - a.y) / (b.y - a.y)) inside = !inside;
  }
  return { area, p, vertex, edge, inside };
}
function areaAt(event) {
  return areas.findLast((area) => {
    if (area.points.length < 3) return false;
    const { vertex, edge, inside } = hit(event, area);
    return inside || edge >= 0 || vertex >= 0;
  });
}
canvas.onpointermove = (event) => {
  const { area, p, vertex, edge } = hit(event);
  if (dragging) { dragging.area.points[dragging.vertex] = p; draw(); }
  const target = areaAt(event);
  canvas.style.cursor = dragging ? 'grabbing' : !readOnly && vertex >= 0 ? 'grab'
    : target && target !== area ? 'pointer'
      : !readOnly && area && (edge >= 0 || area.points.length < 3) && area.points.length < 50 ? 'crosshair' : 'default';
};
canvas.onpointerdown = (event) => {
  if (event.button !== 0) return;
  const { area, p, vertex, edge } = hit(event);
  const target = areaAt(event);
  if (target && target !== area && (readOnly || vertex < 0)) { renderRules(target.id); return; }
  if (readOnly || !area) return;
  if (vertex >= 0) { dragging = { area, vertex }; canvas.setPointerCapture(event.pointerId); }
  else if (area.points.length < 50 && (edge >= 0 || area.points.length < 3)) {
    area.points.splice(edge >= 0 ? edge + 1 : area.points.length, 0, p);
    vertexControls(); updateAreaHint(); draw();
  }
};
canvas.onpointerup = canvas.onpointercancel = () => { dragging = null; vertexControls(); };
canvas.oncontextmenu = (event) => {
  if (readOnly) return;
  const { area, vertex } = hit(event);
  if (!area || vertex < 0) return;
  event.preventDefault();
  if (area.points.length > 3) { area.points.splice(vertex, 1); vertexControls(); draw(); }
};
