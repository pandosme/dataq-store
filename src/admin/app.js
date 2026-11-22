const $ = (selector) => document.querySelector(selector);
const message = $('#message');
const login = $('#login');
const admin = $('#admin');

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

function ask(title, description, fields = []) {
  const dialog = $('#action-dialog');
  $('#dialog-title').textContent = title;
  $('#dialog-description').textContent = description;
  const container = $('#dialog-fields');
  container.replaceChildren();
  const inputs = fields.map(({ label, value }) => {
    const wrapper = document.createElement('label');
    wrapper.textContent = label;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = value || '';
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
  if (name === 'purge') {
    const values = await ask(`Purge ${serial}`, 'This permanently deletes paths and snapshots, including shared Analyzer data. Other applications may continue writing.', [
      { label: `Type PURGE ${serial} to confirm` },
    ]);
    if (!values) return;
    await request(`/cameras/${encodeURIComponent(serial)}/purge`, { confirm: values[0] });
  } else if (name === 'retention') {
    const days = (value) => value == null ? '' : String(value);
    const values = await ask(`Retention for ${serial}`, 'These proposals are not enforced. Existing TTL indexes remain active. Blank uses the global setting; 0 means keep forever.', [
      { label: 'Proposed path retention (days)', value: days(camera.retentionDays) },
      { label: 'Proposed snapshot retention (days)', value: days(camera.snapshotRetentionDays) },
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
  button.textContent = name[0].toUpperCase() + name.slice(1);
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
    ? 'Read-only mode: camera changes are disabled.'
    : 'Changes affect the connected database.';
  $('#defaults').textContent = `Configured global retention: paths ${status.retention.pathDays} days; snapshots ${status.retention.snapshotDays} days. 0 means no configured expiry.`;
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
  for (const camera of cameras) {
    const row = table.insertRow();
    textCell(row, camera.name || camera.serialNumber);
    textCell(row, camera.serialNumber);
    textCell(row, camera.archivedAt ? 'Archived' : 'Active');
    textCell(row, camera.retentionDays == null ? 'Global' : `${camera.retentionDays} days`);
    textCell(row, camera.snapshotRetentionDays == null ? 'Global' : `${camera.snapshotRetentionDays} days`);
    const actions = row.insertCell();
    actionButton(actions, camera, camera.archivedAt ? 'restore' : 'archive', status.readOnly);
    actionButton(actions, camera, 'retention', status.readOnly);
    if (camera.archivedAt) actionButton(actions, camera, 'purge', status.readOnly);
  }
}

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
