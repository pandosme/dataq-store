# dataq-store

dataq-store saves what DataQ cameras publish over MQTT
(object paths, scene snapshots and periodic occupancy samples) in MongoDB, and serves it read-only to Grafana. It ships with a
ready-made Grafana dashboard, **DataQ Flow**, with these panels:

- **Flow:** paths drawn over the camera view.
- **Dwell:** a heatmap of where objects spend time.
- **Placement:** a heatmap of where objects move.
- **Objects per label:** counts per label and direction.

The **Occupancy** dashboard graphs periodic occupancy averages by device, area, label and count mode.
The **Counter** dashboard shows directional counts between named areas in a camera scene.

It is a lightweight alternative to DataQ Analyzer when Grafana is your front end. DataQ Flow uses
API endpoints shared with DataQ Analyzer (see [API.md](API.md)). Occupancy uses dataq-store's
occupancy API.

```
Cameras (DataQ) ──MQTT──▶ broker ──▶ dataq-store ──▶ MongoDB
                                         │
                       Grafana ◀──REST───┘  (Infinity datasource, bearer token)
```

## What you need

- **Required:** Axis cameras with DataQ, publishing to an MQTT broker you can reach.
- **Required:** Docker with Compose.
- An MQTT broker reachable by the Docker host. The Compose stack includes MongoDB and Grafana,
  but not an MQTT broker.

Grafana can't read MongoDB directly (the MongoDB datasource is Enterprise-only), which is why
dataq-store has an API.

## How the data is stored

| Collection | Content | Retention |
|---|---|---|
| `pathevents` | One document per DataQ path, stored exactly as published, plus `serial` and `createdAt` | Daily cleanup by path `timestamp`; per-camera or `PATH_RETENTION_DAYS` (default 365) |
| `snapshots` | Snapshot history: `{serial, timestamp, image: <binary JPEG>, rotation, aspectRatio, name, location}`; name and location are included when supplied | Daily cleanup by `timestamp`; per-camera or `SNAPSHOT_RETENTION_DAYS` (default 90) |
| `occupancy` | Periodic samples, including original numeric `timestamp`, `periodic`, area, count mode, location and label values | Kept until the device is purged or deleted; no automatic occupancy retention |
| `cameras` | One document per camera: metadata from `connect`, `lastSeen`, `latestImage` | kept |

Design choices:

- **DataQ field names are kept unchanged.** Dashboards and queries written for DataQ work as they are.
- Optional `path[].lat` and `path[].lon` coordinates are retained and available through the path API
  for clients that need geographic data.
- **`timestamp` stays in epoch ms.** Grafana's `${__from}`/`${__to}` are epoch ms too.
- **JPEGs are stored as binary**, which is 25% smaller than base64. The API converts back to base64
  for Grafana. No GridFS: snapshots are about 50 kB.
- **Ingest is idempotent.** A path with DataQ's tracking `id` is unique on `(serial, id, timestamp)`,
  using a partial unique index. A path without an `id`, as in DataQ Analyzer's history, is recognised on
  `(serial, timestamp, class, bx, by)`, because DataQ can give different objects the same timestamp.
  An MQTT QoS 1 redelivery is therefore not stored twice. Messages are stored one at a time, in order.

**Expected size:** a busy camera produces about 1,700 paths per day at about 1.2 kB each, roughly
2 MB per camera per day before MongoDB's compression. Snapshots add about 50 kB each.

## MQTT topics

dataq-store subscribes, with QoS 1, to `<prefix>/path/+`, `<prefix>/image/+`, `<prefix>/connect/+`
and `<prefix>/occupancy/+/+`. The last topic segment is the area name and must not contain `/`.
Only occupancy messages with a positive numeric `periodic` interval in minutes are stored;
missing or null `periodic` means on-change and is ignored. The payload area and serial must match
the topic, and timestamp and non-negative label values must be numeric. The `count` mode can be
`All`, `Stationary` or `Moving`; if absent or null it is recorded as `Unspecified`. A missing or
empty name falls back to the serial. Invalid periodic messages are logged and skipped. Exact MQTT
redeliveries are deduplicated.
The default prefix is `dataq`, which is DataQ's own default. All other topics are ignored.

The broker user only needs read access to `dataq/#`.

## Standalone installation

The Compose stack runs separate dataq-store, MongoDB and Grafana containers.
The dataq-store and Grafana images are built locally; the Grafana image includes the dashboards,
their datasource provisioning and the required plugins. MongoDB and Grafana data persist in named
Docker volumes. MongoDB is not exposed on a host port.

**Existing installations:** this stack starts with an **empty local database**; it does not
migrate data. To keep using an existing MongoDB and Grafana, follow
[Deploying next to an existing MongoDB and Grafana](#deploying-next-to-an-existing-mongodb-and-grafana)
instead. Do not point two writable instances at the same database.

```bash
git clone <this repo> dataq-store && cd dataq-store
cp .env.example .env
openssl rand -hex 32   # use a new value for DATAQ_STORE_TOKEN
$EDITOR .env           # set STACK_MQTT_URL, unique MQTT_CLIENT_ID, token and passwords
```

Choose a unique `MQTT_CLIENT_ID` for each active instance, including dart. Otherwise the broker
will disconnect the other client. Set `DATAQ_ADMIN_PASSWORD` and `GRAFANA_ADMIN_PASSWORD` to different
strong passwords. If `API_TOKENS` is set, it must include `DATAQ_STORE_TOKEN`.

```bash
docker compose up -d --build --wait
```

Open Grafana at `http://localhost:3300` (user `admin`, password from `.env`); open the separate
camera administration at `http://localhost:3310/admin`. Both ports bind to localhost by default.
Grafana applies the initial admin password when its data volume is created; changing it in `.env`
later does not reset an existing Grafana password.
`BIND_ADDRESS`, `DATAQ_API_PORT` and `GRAFANA_PORT` can be changed in `.env`. Use a protected HTTPS
reverse proxy for remote access and set `ADMIN_COOKIE_SECURE=true` when serving the admin over HTTPS.
Keep `COMPOSE_PROJECT_NAME` unchanged when upgrading: changing it creates separate Docker volumes.
When upgrading from a version with the GeoLocation dashboard, `docker compose up -d --build --wait
--remove-orphans` also removes the old map service container. The old map archive in `map-data/`
is not removed automatically.

`docker compose down` stops the stack without deleting the data volumes. Back up MongoDB and
Grafana before upgrades; `docker compose down -v` **deletes** both volumes. MongoDB has no
authentication in this bundled configuration: it is isolated on a private Docker network, not
published to the host, and must not be exposed or connected to untrusted containers. Docker-host
administrators can still access it.

Check that data is coming in:

```bash
curl -s http://localhost:3310/api/health
```

`mqttConnected` should be `true`, and `messages.stored` should grow as cameras publish.
Snapshots arrive at the interval set in DataQ, typically hourly.

### Publishing images

The stack uses two custom images because the API and Grafana run as separate containers.
`deploy/publish.sh` (dev PC, after `docker login`) builds both from a pushed commit and pushes
`pandosme/dataq-store:<commit>` and `pandosme/dataq-store-grafana:<commit>`, plus `:latest`
(`--no-latest` skips that; `DATAQ_IMAGE_NAMESPACE` changes the account). The commit tag is the
7-character short hash. On a host without a checkout, point `docker-compose.yml` at those images,
set the tag in `.env`, and update with `docker compose pull && docker compose up -d`. MongoDB and
TileServer use their upstream images. The map archive is not included in either custom image.

### Grafana you already run

Grafana never talks to MongoDB. The dashboard reads everything from dataq-store's REST API
through the Infinity datasource, using a bearer token:

```text
dataq-store (REST) ◀── Infinity datasource "dataq-store" ◀── DataQ Flow dashboard
                          (bearer token)                      (Business Charts + Business Text)
```

Deploying takes three steps: install the plugins, add the datasource, then load the dashboard.

#### 1. Install the plugins

All three are signed and in Grafana's plugin catalog, so no unsigned-plugin setting is needed.

| Plugin | Used for |
|---|---|
| Infinity (`yesoreyeram-infinity-datasource`) | The datasource that calls the dataq-store API |
| Business Charts (`volkovlabs-echarts-panel`) | Flow, Dwell and Placement panels |
| Business Text (`marcusolsson-dynamictext-panel`) | Objects per label table |

With Docker, list them in the Grafana container's environment and recreate the container:

```yaml
GF_PLUGINS_PREINSTALL: volkovlabs-echarts-panel,yesoreyeram-infinity-datasource,marcusolsson-dynamictext-panel
```

Otherwise run `grafana cli plugins install <id>` for each one, then restart Grafana.

#### 2. Add the datasource

The dashboard expects an Infinity datasource with **uid `dataq-store`**. Add it in one of two ways:

- **Provisioning:**
  1. Copy [`grafana/provisioning/datasources/dataq-store.yaml`](grafana/provisioning/datasources/dataq-store.yaml)
     into Grafana's `provisioning/datasources/` folder.
  2. Set two variables in Grafana's environment:
     - `DATAQ_STORE_URL`: the dataq-store base URL, for example `http://dataq-store.example:3310`.
       The Grafana *server* must be able to reach it, because Infinity calls it server-side.
     - `DATAQ_STORE_TOKEN`: one of the tokens in dataq-store's `API_TOKENS`.
- **UI:** Connections → Add new connection → Infinity, with these settings:
  - uid: `dataq-store`
  - authentication: **Bearer token**, set to one of the `API_TOKENS`
  - allowed hosts: your dataq-store URL. Infinity won't send the token to any other host.

#### 3. Load the dashboard

The dashboard is [`grafana/provisioning/dashboards/dataq-scene.json`](grafana/provisioning/dashboards/dataq-scene.json)
(uid `dataq-scene`). Load it in one of two ways:

- **Import:** Dashboards → New → Import, then upload the file. This is simplest for a one-off.
- **Provision:** copy the JSON file and its provider
  [`grafana/provisioning/dashboards/dataq-store.yaml`](grafana/provisioning/dashboards/dataq-store.yaml)
  into Grafana's `provisioning/dashboards/` folder. The provider puts the dashboard in folder **DataQ**
  and allows UI edits. Grafana re-reads the folder about every 10 seconds, so updating later is just copying a new JSON.

If your datasource has a different uid, or you need a different dashboard uid (for example to keep
existing links working), rebuild the JSON rather than editing it by hand:

```bash
python3 grafana/build-dashboard.py --ds-uid <datasource-uid> --uid <dashboard-uid> --out /tmp/dataq-scene.json
```

The generator embeds `common.js`, `flow-panel.js`, `heat-panel.js` and the `label-table.*` files, so
make changes there and rebuild; see [grafana/README.md](grafana/README.md).

Only plugin or environment changes need a Grafana restart. A provisioned dashboard updates on its own.

> **Provisioned dashboards allow UI edits, but a file copy overwrites them.** If someone saves changes
> in Grafana, the next deploy of the JSON replaces those changes. Make lasting changes in the source files.

### Deploying next to an existing MongoDB and Grafana

`deploy/compose.external.yml` runs dataq-store on its own. Its `.env` in the checkout root sets
`MONGO_URL`, `MONGO_DB`, `MQTT_URL` and the other settings in the table below; Grafana is the one
you already run, set up as in [Grafana you already run](#grafana-you-already-run).

The production host keeps a git checkout and pulls from GitHub. One-time setup there:

```bash
git clone <this repo> dataq-store && cd dataq-store
$EDITOR .env                                  # MONGO_URL, MONGO_DB, MQTT_URL, API_TOKENS, ...
cp deploy/deploy.env.example deploy.env       # Grafana dashboard folder and uids
$EDITOR deploy.env
```

On the dev PC, create `remote.env` (git-ignored) with `DEPLOY_HOST=<ssh host>` and
`DEPLOY_DIR=<checkout path on that host>`. Then, after committing and pushing:

```bash
deploy/remote.sh --check   # what would change
deploy/remote.sh           # npm test, then deploy HEAD
deploy/remote.sh <commit>  # roll back to an earlier commit
```

On the host, `deploy/update.sh` checks out the commit, rebuilds the container only when the
backend changed (or, with `DATAQ_STORE_IMAGE` in `deploy.env`, pulls `<image>:<commit>`, so run
`deploy/publish.sh` first), waits for `/api/health`, writes the Flow, Occupancy and Counter dashboards into
`DASH_DIR` (keeping a `.bak-<stamp>` of each changed file) and appends a line to `DEPLOYED`.

`RETENTION_ENABLED=false` in `.env` leaves an existing database exactly as it is: no daily cleanup
and no TTL index changes. Retention values set in the admin are stored but not applied. Turn it on
only after reviewing the per-camera values, because the first cleanup can delete a lot of history.

## Configuration

All application settings are environment variables; see [.env.example](.env.example). Compose maps
`STACK_MQTT_URL` to the application's `MQTT_URL` and sets `MONGO_URL` to the bundled MongoDB.

| Variable | Default | Purpose |
|---|---|---|
| `MQTT_URL` | `mqtt://localhost:1883` | Broker. Use `mqtts://` for TLS |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | – | Broker credentials |
| `MQTT_TOPIC_PREFIX` | `dataq` | DataQ topic prefix |
| `MQTT_CLIENT_ID` | random | Set a fixed id so the broker keeps the QoS 1 session across restarts |
| `MONGO_URL`, `MONGO_DB` | `mongodb://localhost:27017`, `dataq-store` | MongoDB |
| `API_TOKENS` | (required) | Comma-separated bearer tokens for the API |
| `DATAQ_ADMIN_PASSWORD` | (empty, disabled) | Password for the separate admin interface |
| `ADMIN_COOKIE_SECURE` | `false` | Set to `true` when the admin interface is served over HTTPS |
| `PORT` | `3310` | API port |
| `API_MAX_RESULTS`, `API_MAX_TIME_MS` | `50000`, `30000` | Caps per request |
| `PATH_RETENTION_DAYS`, `SNAPSHOT_RETENTION_DAYS` | `365`, `90` | Global default retention in days; `0` = keep forever. Cameras can override each independently |
| `SNAPSHOT_HISTORY` | `true` | `false` keeps only the latest snapshot per camera |
| `RETENTION_ENABLED` | `true` | `false` turns off daily cleanup and leaves existing TTL indexes unchanged |

## Security

- The Grafana API is read-only, and a query guard rejects operators that write, run JavaScript or read other
  collections (see [API.md](API.md)). Still, anyone with a token can read all paths, so keep the
  port on your internal network or put it behind a reverse proxy.
- Give Grafana its own token. To revoke a token, remove it from `API_TOKENS` and restart dataq-store.
- dataq-store never writes to the broker. The broker user needs read access only.

## Managing cameras

Set a strong, unique `DATAQ_ADMIN_PASSWORD` in the service's environment and restart it. Open
`http://localhost:3310/admin`. With no password the
interface is disabled. The admin password is separate from the Grafana API tokens. Sessions expire
after 12 hours or a service restart; sign-in attempts are rate limited.

The **Devices** tab lists active and archived cameras, archives or restores them, and permanently purges
an archived camera's paths, snapshots and occupancy after typed confirmation. Archiving hides the camera from
Grafana and stops this dataq-store instance ingesting its messages. Purging retains the archived
camera record, but removes its paths, occupancy, snapshot history and latest snapshot, including Analyzer's
latest snapshot when present. A failed purge can be partial; check the logs before retrying.
The **Delete** action removes a device's camera record, paths, snapshots and occupancy after typed confirmation,
whether it is active or archived. New MQTT messages can create it again. A failed delete can be
partial; check the logs before retrying.
The **Counters** tab is a placeholder; counter management is not yet available.
Actions are logged. Other applications sharing the database may still write to it, and multiple
dataq-store instances do not coordinate their ingestion with these actions.

Per-camera path and snapshot retention values apply at the next daily cleanup. Blank uses the
corresponding global default; `0` keeps that type of data forever. Cleanup runs at 03:00 UTC while
the service is running, including for archived cameras. If the service is down at that time, that
day's run is missed. Paths use their own epoch-millisecond `timestamp`, including migrated history;
snapshot history uses its BSON Date `timestamp`. Data without a matching camera or with a missing or
wrong-type timestamp is not cleaned up. The camera's latest image is retained separately.

**Before deploying this version:** review existing per-camera values, global defaults and backups.
The first cleanup can permanently delete older data. On startup, the service automatically rebuilds
existing `pathevents.createdAt` and `snapshots.timestamp` TTL indexes without TTL, preserving their
other supported options. This affects all applications sharing the database. The MongoDB user needs
`dropIndex` and `createIndex` privileges as well as read/write access to the data and the
`dataq_store_metadata` collection; `readWrite` on the database normally provides these privileges.
The rebuild is not atomic. An interrupted migration is recorded and retried on startup; errors or
unexpected TTL indexes stop startup. Only run one writable dataq-store instance per database.
Rolling back to an older version can recreate TTL expiry and requires separate review.

The admin page shows the next run and the last result for that instance; these are reset on restart.
Cleanup failures are logged and shown there; some cameras may already have been cleaned up, and the
next daily run is still scheduled.

The admin interface uses password sessions, not multi-user accounts. Use it only on a trusted network
or through an HTTPS reverse proxy; set `ADMIN_COOKIE_SECURE=true` when using HTTPS.

## Running next to DataQ Analyzer

dataq-store can subscribe to the same broker as DataQ Analyzer. Both receive every message, and each
writes to its own database. Use a different `MQTT_CLIENT_ID` and `MONGO_DB` from Analyzer.

To replace Analyzer with dataq-store and keep the path history on the same MongoDB server, follow
[doc/migrate-from-analyzer.md](doc/migrate-from-analyzer.md).

## Development

Build and run the same Compose stack described above. After source or dashboard changes, run
`docker compose up -d --build --wait` to rebuild the images. Plan and test any database migration
separately before replacing an existing installation.

### Tests

```bash
npm install
npm test               # unit tests
npm run test:e2e       # Mongo + Mosquitto in Docker, real MQTT -> API round trip
test/e2e/stack.sh up   # isolated compose stack incl. Grafana on http://localhost:3301 (anonymous viewer)
test/e2e/stack.sh down
```
