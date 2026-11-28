const $ = (selector) => document.querySelector(selector);
const message = $('#message');
const login = $('#login');
const admin = $('#admin');
const tabs = [...document.querySelectorAll('[role="tab"]')];

function selectTab(selected) {
  for (const tab of tabs) {
    const active = tab === selected;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !active;
  }
}

for (const tab of tabs) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (event) => {
    let index = tabs.indexOf(tab);
    if (event.key === 'ArrowRight') index = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') index = (index + tabs.length - 1) % tabs.length;
    else if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = tabs.length - 1;
    else return;
    event.preventDefault();
    selectTab(tabs[index]);
    tabs[index].focus();
  });
}

async function request(path, body) {
  const response = await fetch(`/admin/api${path}`, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-DataQ-Admin': '1' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status})`);
  return result.data;
}

function showLogin() {
  login.hidden = false;
  admin.hidden = true;
}

function textCell(row, value) {
  const cell = row.insertCell();
  cell.textContent = value;
  return cell;
}

function retentionText(value) {
  return value == null ? 'Global' : value === 0 ? 'Keep forever' : `${value} days`;
}

function ask(title, description, fields = []) {
  const dialog = $('#action-dialog');
  $('#dialog-title').textContent = title;
  $('#dialog-description').textContent = description;
  const container = $('#dialog-fields');
  container.replaceChildren();
  const inputs = fields.map(({ label, value, options }) => {
    const wrapper = document.createElement('label');
    wrapper.textContent = label;
    const input = document.createElement(options ? 'select' : 'input');
    if (options) for (const [key, text] of options) input.add(new Option(text, key));
    input.value = value ?? '';
    wrapper.append(input);
    container.append(wrapper);
    return input;
  });
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener('close', () => {
    resolve(dialog.returnValue === 'confirm' ? inputs.map((input) => input.value) : null);
  }, { once: true }));
}

async function action(camera, name) {
  const serial = camera.serialNumber;
  if (name === 'speed') {
    const settings = camera.speedSettings;
    const values = await ask(`Max Speed for ${serial}`, 'Confirm the raw maxSpeed unit from this radar.', [
      { label: 'Posted limit (km/h)', value: settings?.limitKph },
      { label: 'Source speed unit', value: settings?.unit, options: [['', 'Select unit'], ['m/s', 'Meters per second (m/s)'], ['km/h', 'Kilometers per hour (km/h)']] },
      { label: 'Local IANA time zone (e.g. Europe/Stockholm)', value: settings?.timeZone ?? 'UTC' },
    ]);
    if (!values) return;
    const [limit, unit, timeZone] = values;
    const limitKph = Number(limit);
    if (!Number.isFinite(limitKph) || limitKph <= 0) throw new Error('Enter a positive speed limit in km/h.');
    await request(`/cameras/${encodeURIComponent(serial)}/speed`, { limitKph, unit, timeZone: timeZone.trim() });
  } else if (name === 'speed-backfill') {
    if (!await ask(`Backfill ${serial}`, 'Collect speed readings from paths still in storage. Readings already collected will not be counted again.')) return;
    await request(`/cameras/${encodeURIComponent(serial)}/speed-backfill`, {});
  } else if (name === 'speed-remove') {
    if (!await ask(`Stop monitoring ${serial}`, 'New paths will not contribute to speed statistics. Existing readings are kept and will be shown if you add this device again.')) return;
    await request(`/cameras/${encodeURIComponent(serial)}/speed`, { limitKph: null });
  } else if (name === 'delete') {
    const values = await ask(`Delete ${serial}`, 'This permanently deletes the device, its paths, snapshots, occupancy data, counters and speed readings, including shared Analyzer data. New MQTT messages can add the device again. Other applications may continue writing.', [
      { label: `Type DELETE ${serial} to confirm` },
    ]);
    if (!values) return;
    await request(`/cameras/${encodeURIComponent(serial)}/delete`, { confirm: values[0] });
  } else if (name === 'purge') {
    const values = await ask(`Purge ${serial}`, 'This permanently deletes paths, snapshots, occupancy data, counter results and speed readings, including shared Analyzer data. Counter rules are kept. Other applications may continue writing.', [
      { label: `Type PURGE ${serial} to confirm` },
    ]);
    if (!values) return;
    await request(`/cameras/${encodeURIComponent(serial)}/purge`, { confirm: values[0] });
  } else if (name === 'retention') {
    const days = (value) => value == null ? '' : String(value);
    const values = await ask(`Retention for ${serial}`, 'Changes apply at the next daily cleanup and can permanently delete older data. Blank uses the global setting; 0 means keep forever.', [
      { label: 'Path retention (days)', value: days(camera.retentionDays) },
      { label: 'Snapshot retention (days)', value: days(camera.snapshotRetentionDays) },
    ]);
    if (!values) return;
    const parse = (value) => {
      if (!value.trim()) return null;
      if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(Number(value))) throw new Error('Retention must be non-negative whole days or blank.');
      return Number(value);
    };
    await request(`/cameras/${encodeURIComponent(serial)}/retention`, {
      retentionDays: parse(values[0]), snapshotRetentionDays: parse(values[1]),
    });
  } else {
    if (!await ask(`${name === 'archive' ? 'Archive' : 'Restore'} ${serial}`, 'This changes its shared camera record.')) return;
    await request(`/cameras/${encodeURIComponent(serial)}/${name}`, {});
  }
  await refresh();
}

function actionButton(cell, camera, name, disabled) {
  const button = document.createElement('button');
  button.type = 'button';
  const speedLabels = { speed: 'Edit max speed', 'speed-backfill': 'Backfill', 'speed-remove': 'Remove' };
  button.textContent = speedLabels[name] ?? name[0].toUpperCase() + name.slice(1);
  button.className = `action-button${name === 'delete' || name === 'purge' ? ' danger' : ''}`;
  button.setAttribute('aria-label', `${button.textContent} ${camera.serialNumber}`);
  button.disabled = disabled;
  button.addEventListener('click', async () => {
    message.textContent = '';
    try { await action(camera, name); } catch (err) { message.textContent = err.message; }
  });
  cell.append(button);
}

async function refresh() {
  const [status, cameras] = await Promise.all([request('/status'), request('/cameras')]);
  login.hidden = true;
  admin.hidden = false;
  $('#mode').textContent = status.readOnly
    ? 'Read-only mode'
    : 'Connected database';
  $('#mode').classList.toggle('read-only', status.readOnly);
  $('#cleanup').textContent = status.readOnly
    ? 'This read-only instance does not run cleanup; the production instance may do so.'
    : status.retention.enabled === false
    ? 'Cleanup is off on this instance (RETENTION_ENABLED=false). Retention settings are stored but not applied; existing TTL indexes are left as they are.'
    : `Next cleanup: ${status.cleanup?.nextRunAt || 'not scheduled'}. Last successful cleanup: ${status.cleanup?.lastSuccessAt || 'none'}${status.cleanup?.lastError ? `. Last error: ${status.cleanup.lastError}` : ''}.`;
  $('#defaults').textContent = `This instance's global defaults: paths ${status.retention.pathDays} days; snapshots ${status.retention.snapshotDays} days. 0 means keep forever.${status.readOnly ? ' Production defaults may differ.' : ''}`;
  const indexes = $('#indexes');
  indexes.replaceChildren();
  for (const [collection, entries] of Object.entries(status.ttlIndexes)) {
    if (!entries.length) {
      const item = document.createElement('li');
      item.textContent = `${collection}: no TTL index`;
      indexes.append(item);
    }
    for (const index of entries) {
      const item = document.createElement('li');
      item.textContent = `${collection}: ${index.name} (${JSON.stringify(index.key)}), expires after ${index.expireAfterSeconds} seconds`;
      indexes.append(item);
    }
  }
  const table = $('#cameras');
  table.replaceChildren();
  const speedTable = $('#speed-cameras');
  speedTable.replaceChildren();
  const available = cameras.filter((camera) => !camera.archivedAt && !camera.speedSettings);
  const monitored = cameras.filter((camera) => !camera.archivedAt && camera.speedSettings);
  $('#speed-device').replaceChildren(new Option(available.length ? 'Select device' : 'No devices available', ''),
    ...available.map((camera) => new Option(`${camera.name || camera.serialNumber} (${camera.serialNumber})`, camera.serialNumber)));
  $('#speed-device').disabled = $('#speed-add').disabled = status.readOnly || !available.length;
  const archived = cameras.filter((camera) => camera.archivedAt).length;
  $('#total-count').textContent = String(cameras.length);
  $('#active-count').textContent = String(cameras.length - archived);
  $('#archived-count').textContent = String(archived);
  if (!cameras.length) {
    const cell = textCell(table.insertRow(), 'No devices found.');
    cell.colSpan = 6;
    cell.className = 'table-empty';
  }
  if (!monitored.length) {
    const cell = textCell(speedTable.insertRow(), 'No devices are monitored for speed.');
    cell.colSpan = 7;
    cell.className = 'table-empty';
  }
  for (const camera of cameras) {
    const row = table.insertRow();
    textCell(row, camera.name || camera.serialNumber);
    textCell(row, camera.serialNumber).className = 'serial';
    const state = document.createElement('span');
    state.className = `state-badge${camera.archivedAt ? ' archived' : ''}`;
    state.textContent = camera.archivedAt ? 'Archived' : 'Active';
    row.insertCell().append(state);
    textCell(row, retentionText(camera.retentionDays));
    textCell(row, retentionText(camera.snapshotRetentionDays));
    const actions = row.insertCell();
    actions.className = 'actions';
    actionButton(actions, camera, camera.archivedAt ? 'restore' : 'archive', status.readOnly);
    actionButton(actions, camera, 'retention', status.readOnly);
    if (camera.archivedAt) actionButton(actions, camera, 'purge', status.readOnly);
    actionButton(actions, camera, 'delete', status.readOnly);
  }
  for (const camera of monitored) {
    const row = speedTable.insertRow();
    const { speedSettings: settings, speedBackfill: job } = camera;
    textCell(row, camera.name || camera.serialNumber);
    textCell(row, camera.serialNumber).className = 'serial';
    textCell(row, `${settings.limitKph} km/h`);
    textCell(row, settings.unit);
    textCell(row, settings.timeZone);
    textCell(row, job ? `${job.status}: ${job.scanned} paths checked` : 'Not started');
    const actions = row.insertCell();
    actions.className = 'actions';
    actionButton(actions, camera, 'speed', status.readOnly);
    actionButton(actions, camera, 'speed-backfill', status.readOnly || job?.status === 'running');
    actionButton(actions, camera, 'speed-remove', status.readOnly);
  }
}

$('#speed-add-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  message.textContent = '';
  try { await action({ serialNumber: $('#speed-device').value }, 'speed'); } catch (err) { message.textContent = err.message; }
});

$('#speed-refresh').addEventListener('click', async () => {
  message.textContent = '';
  try { await refresh(); } catch (err) { message.textContent = err.message; }
});

$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  message.textContent = '';
  try {
    await request('/login', { password: $('#password').value });
    $('#password').value = '';
    await refresh();
  } catch (err) {
    message.textContent = err.message;
  }
});

$('#logout').addEventListener('click', async () => {
  message.textContent = '';
  try { await request('/logout', {}); showLogin(); } catch (err) { message.textContent = err.message; }
});

refresh().catch((err) => {
  showLogin();
  if (err.message !== 'Please sign in') message.textContent = err.message;
});
