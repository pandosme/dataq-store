# TODO

## Remove devices and set retention per device

Camera administration and per-camera retention are available through the password-protected web
interface. Review shared-database ownership, existing policies and backups before deploying cleanup.

### Current situation (2026-11-20)
- dart's root disk is ~99% full, so retention matters there now.

### Tasks
- [x] **Archive/restore:** the web interface sets or clears `archivedAt`; this instance skips
      messages from archived cameras.
- [x] **Purge:** the web interface deletes paths and snapshots after confirmation.
- [x] **Per-camera retention:** `retentionDays` and `snapshotRetentionDays` override the global
      defaults; `0` keeps data indefinitely.
- [x] **Cleanup job:** daily at 03:00 UTC, delete older paths and snapshots by their timestamps.
- [x] **Migrate global TTL indexes:** rebuild them without expiry during startup.
- [ ] Show path count, oldest/newest data and size per camera in the admin interface.
- [ ] On dart, decide what to do with `B8A44F3024BB`, which has no paths or snapshot yet: keep it or
      remove it.

### Alternatives considered
- **`expireAt` per document + TTL index (option B):** pure MongoDB, but every retention change
  rewrites that camera's documents, existing paths need the field added once, and the index takes
  extra space.
- **Config/env** (`CAMERA_RETENTION=SERIAL:days,…`, `IGNORE_CAMERAS=…`): easy to keep in git, but
  every change needs a restart, and it can't purge data.
