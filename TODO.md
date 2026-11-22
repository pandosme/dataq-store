# TODO

## Remove devices and set retention per device

Camera administration is available through the password-protected web interface. Per-camera
retention values are stored as proposals only; the existing TTL indexes remain active. Review
shared-database ownership and the migration before enabling automatic per-camera cleanup.

### Current situation (2026-11-20)
- Retention is one MongoDB TTL index per collection: `pathevents.createdAt` (`PATH_RETENTION_DAYS`,
  365) and `snapshots.timestamp` (`SNAPSHOT_RETENTION_DAYS`, 90). TTL can't vary per camera.
- dart's root disk is ~99% full, so retention matters there now.

### Tasks
- [x] **Archive/restore:** the web interface sets or clears `archivedAt`; this instance skips
      messages from archived cameras.
- [x] **Purge:** the web interface deletes paths and snapshots after confirmation.
- [x] **Per-camera retention proposals:** `retentionDays` and `snapshotRetentionDays` are saved
      on the camera document, but are not yet enforced.
- [ ] **Cleanup job (option A):** every hour, for each camera,
      `deleteMany({serial, timestamp < now - days})` on `pathevents` and `snapshots`, using the
      existing `{serial, timestamp}` index. It deletes by the path's own `timestamp`, which suits
      migrated history.
- [ ] **Drop the global TTL indexes** (`ttl_createdAt`, `ttl_timestamp`) once the job handles the
      default. Otherwise a shorter global TTL would override a longer per-camera value.
- [ ] Show path count, oldest/newest data and size per camera in the admin interface.
- [ ] On dart, decide what to do with `B8A44F3024BB`, which has no paths or snapshot yet: keep it or
      remove it.

### Alternatives considered
- **`expireAt` per document + TTL index (option B):** pure MongoDB, but every retention change
  rewrites that camera's documents, existing paths need the field added once, and the index takes
  extra space.
- **Config/env** (`CAMERA_RETENTION=SERIAL:days,…`, `IGNORE_CAMERAS=…`): easy to keep in git, but
  every change needs a restart, and it can't purge data.
