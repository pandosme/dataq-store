# TODO

## Remove devices and set retention per device

Proposed approach: store the settings on the camera document, change them with a CLI, and let an
hourly cleanup job in dataq-store do the deleting.

### Current situation (2026-11-20)
- Retention is one MongoDB TTL index per collection: `pathevents.createdAt` (`PATH_RETENTION_DAYS`,
  365) and `snapshots.timestamp` (`SNAPSHOT_RETENTION_DAYS`, 90). TTL can't vary per camera.
- `api.js` already hides cameras that have `archivedAt`, but nothing sets it, and ingest keeps storing
  their messages.
- A deleted camera comes back on its next `connect` message.
- dart's root disk is ~99% full, so retention matters there now.

### Tasks
- [ ] **Remove (archive):** `remove <serial>` sets `archivedAt`. The camera disappears from Grafana,
      and ingest ignores its `path`/`image`/`connect` messages from then on.
- [ ] **Purge:** `remove <serial> --purge` also deletes its paths and snapshots right away.
      This is irreversible, so ask for confirmation.
- [ ] **Restore:** `restore <serial>` clears `archivedAt`.
- [ ] **Per-camera retention fields:** `retentionDays` (paths) and `snapshotRetentionDays` on the
      camera document. When missing, the global env value applies. `0` keeps data forever.
- [ ] **Cleanup job (option A):** every hour, for each camera,
      `deleteMany({serial, timestamp < now - days})` on `pathevents` and `snapshots`, using the
      existing `{serial, timestamp}` index. It deletes by the path's own `timestamp`, which suits
      migrated history.
- [ ] **Drop the global TTL indexes** (`ttl_createdAt`, `ttl_timestamp`) once the job handles the
      default. Otherwise a shorter global TTL would override a longer per-camera value.
- [ ] **CLI** `src/admin.js`, run as `docker exec dataq-store node src/admin.js …`:
  - `list`: per camera, name, path count, oldest/newest data, size, retention and archived state
  - `remove <serial> [--purge]`, `restore <serial>`
  - `retention <serial> <days|default> [--snapshots <days|default>]`
- [ ] Tests (unit + e2e), plus docs in README (Configuration / new "Managing cameras" section).
- [ ] On dart, decide what to do with `B8A44F3024BB`, which has no paths or snapshot yet: keep it or
      remove it.

### Alternatives considered
- **`expireAt` per document + TTL index (option B):** pure MongoDB, but every retention change
  rewrites that camera's documents, existing paths need the field added once, and the index takes
  extra space.
- **Config/env** (`CAMERA_RETENTION=SERIAL:days,…`, `IGNORE_CAMERAS=…`): easy to keep in git, but
  every change needs a restart, and it can't purge data.
- **Admin API + web page** (separate `ADMIN_TOKENS`): most convenient, but the most work, and the API
  stops being read-only. Possible later, on top of the CLI's functions. Avoid writing from Grafana
  panels.
