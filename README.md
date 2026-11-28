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
The **Speed** dashboard shows maximum-speed distribution and speeding patterns for monitored devices.

It is a lightweight alternative to DataQ Analyzer when Grafana is your front end. DataQ Flow uses
API endpoints shared with DataQ Analyzer (see [API.md](API.md)). Occupancy uses dataq-store's
occupancy API.

```
Cameras (DataQ) ──MQTT──▶ broker ──▶ dataq-store ──▶ MongoDB
                                         │
                       Grafana ◀──REST───┘  (Infinity datasource, bearer token)
```

## What you need

- Axis cameras with DataQ, publishing to an MQTT broker.
- A Docker host with Docker Compose v2 that can reach the broker.

That is all. The Compose stack brings its own MongoDB and Grafana, with the DataQ dashboards,
datasource and plugins already set up, so you do not need to run either yourself. It does not
include an MQTT broker.

Grafana can't read MongoDB directly (the MongoDB datasource is Enterprise-only), which is why
dataq-store has an API.

## How the data is stored

| Collection | Content | Retention |
|---|---|---|
| `pathevents` | One document per DataQ path, stored exactly as published, plus `serial` and `createdAt` | Daily cleanup by path `timestamp`; per-camera or `PATH_RETENTION_DAYS` (default 365) |
| `snapshots` | Snapshot history: `{serial, timestamp, image: <binary JPEG>, rotation, aspectRatio, name, location}`; name and location are included when supplied | Daily cleanup by `timestamp`; per-camera or `SNAPSHOT_RETENTION_DAYS` (default 90) |
| `occupancy` | Periodic samples, including original numeric `timestamp`, `periodic`, area, count mode, location and label values | Kept until the device is purged or deleted; no automatic occupancy retention |
| `speed_readings` | One maximum speed and path start timestamp per eligible vehicle track on monitored devices | Kept until the device is purged or deleted; independent of path retention |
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

## Installation

The stack runs three containers from published images: `pandosme/dataq-store` (ingest, API and
admin), `pandosme/dataq-store-grafana` (Grafana with the dashboards, datasource and plugins) and
`mongo:8`. Nothing is built on the host. MongoDB and Grafana data persist in named Docker
volumes, and MongoDB is not exposed on a host port.

This starts with an **empty database**. To keep data from DataQ Analyzer, see
[doc/migrate-from-analyzer.md](doc/migrate-from-analyzer.md). Never point two writable instances
at the same database.

### 1. Get the files

You only need `docker-compose.yml` and `.env.example`:

```bash
mkdir dataq-store && cd dataq-store
curl -fsSLO https://raw.githubusercontent.com/pandosme/dataq-store/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/pandosme/dataq-store/main/.env.example -o .env
chmod 600 .env
```

(A `git clone` of this repository works too; then `cp .env.example .env`.)

### 2. Configure `.env`

Every setting is explained in the file. At minimum set:

| Setting | Value |
|---|---|
| `STACK_MQTT_URL` | Your broker as seen from inside a container, e.g. `mqtt://broker.example:1883` or `mqtts://broker.example:8883`. `localhost` means the container itself, not the host |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | Broker login, if required. Read access to `dataq/#` is enough |
| `MQTT_CLIENT_ID` | Unique per running instance; two instances with the same id disconnect each other |
| `DATAQ_STORE_TOKEN` | API token Grafana uses: `openssl rand -hex 32` |
| `DATAQ_ADMIN_PASSWORD` | Password for the camera admin page |
| `GRAFANA_ADMIN_PASSWORD` | Initial password of Grafana's `admin` user |
| `PATH_RETENTION_DAYS`, `SNAPSHOT_RETENTION_DAYS` | How long paths and snapshot history are kept (`0` = forever) |

Use different strong values for the token and the two passwords. If you set `API_TOKENS`, it must
include `DATAQ_STORE_TOKEN`.

### 3. Start

```bash
docker compose up -d --wait
curl -s http://localhost:3310/api/health
```

`mqttConnected` should be `true`, and `messages.stored` grows as cameras publish. Cameras appear
on their own when they first publish. Snapshots arrive at the interval set in DataQ, typically hourly.

- Grafana: `http://localhost:3300`, user `admin`. The dashboards are in folder **DataQ**. Grafana
  applies `GRAFANA_ADMIN_PASSWORD` only when its volume is created; later, change it in Grafana.
  Create accounts for other people in Grafana (Administration → Users); sign-up is off.
- Camera admin: `http://localhost:3310/admin`, see [Managing cameras](#managing-cameras).

### Remote access

Both ports bind to `127.0.0.1` by default (`BIND_ADDRESS`, `DATAQ_API_PORT`, `GRAFANA_PORT` in
`.env`). For access from other machines, put an HTTPS reverse proxy (nginx, Caddy, Traefik) in front
of Grafana and, if needed, of dataq-store, and set `ADMIN_COOKIE_SECURE=true` when the admin page
is served over HTTPS. For Grafana behind a proxy, also set its public URL, for example by adding
`GF_SERVER_ROOT_URL: https://grafana.example` to the `grafana` service's environment in a
`docker-compose.override.yml`.

### Upgrading

```bash
docker compose pull
docker compose up -d --wait
```

`latest` follows the newest release. To control upgrades, pin a version with `DATAQ_STORE_TAG`
(the 7-character commit, listed on Docker Hub) and change it when you want to move. Back up first:
a new version can change indexes on startup, and retention runs daily at 03:00 UTC. Keep
`COMPOSE_PROJECT_NAME` unchanged; changing it creates new, empty volumes. When upgrading from a
version with the GeoLocation dashboard, add `--remove-orphans` to remove the old map container;
the old `map-data/` folder is not removed automatically.

### Stopping, backups and data

`docker compose down` stops the stack and keeps the data; `docker compose down -v` **deletes**
the MongoDB and Grafana volumes. Back up MongoDB with, for example:

```bash
docker compose exec -T mongo mongodump --archive --gzip > dataq-store-$(date +%F).archive.gz
```

MongoDB has no authentication in this bundled configuration. It is isolated on a private Docker
network and not published to the host; do not expose it or attach untrusted containers to it.

## Other deployments

Only needed if you already run Grafana or MongoDB and want dataq-store to use them.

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
`deploy/publish.sh` first), waits for `/api/health`, writes the Flow, Occupancy, Counter and Speed dashboards into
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

## Speed monitoring

In **`/admin` → Max Speed**, select a discovered device and click **Add device**. Set the
posted limit in km/h, the unit of the radar's raw `maxSpeed` field (m/s or km/h), and the site's
IANA time zone (for example `Europe/Stockholm`). Open **Speed** in Grafana and select the radar
and date range.

New readings survive path retention. Use **Backfill** to collect readings from existing paths
that are still in storage; use **Refresh** to check progress. Re-running backfill does not add
duplicate readings. Removing a device from monitoring stops collection without deleting its
readings. A device purge or deletion removes its speed history.

The histogram shows 1–140 km/h in whole-number bins (each bin includes speeds up to, but not
including, the next whole km/h). All readings strictly above the current limit count in the
24-hour and seven-weekday bar charts, even if they fall outside the histogram. Changing the limit
reclassifies past readings. Hour and weekday use the local path start time because the time of
peak speed is not recorded.

## Running next to DataQ Analyzer

dataq-store can subscribe to the same broker as DataQ Analyzer. Both receive every message, and each
writes to its own database. Use a different `MQTT_CLIENT_ID` and `MONGO_DB` from Analyzer.

To replace Analyzer with dataq-store and keep the path history on the same MongoDB server, follow
[doc/migrate-from-analyzer.md](doc/migrate-from-analyzer.md).

## Development

Development uses the same stack, but builds both images from the checkout with
`docker-compose.dev.yml`:

```bash
git clone <this repo> dataq-store && cd dataq-store
cp .env.example .env
echo COMPOSE_FILE=docker-compose.yml:docker-compose.dev.yml >> .env
$EDITOR .env
docker compose up -d --build --wait     # rebuild after source or dashboard changes
```

Without `COMPOSE_FILE`, pass both files: `docker compose -f docker-compose.yml -f docker-compose.dev.yml ...`.
Plan and test any database migration separately before replacing an existing installation.

### Releasing images

`deploy/publish.sh` (after `docker login`) builds both images from a pushed commit with
`git archive` and pushes `pandosme/dataq-store:<commit>` and `pandosme/dataq-store-grafana:<commit>`,
plus `:latest`. The tag is the 7-character commit. `--no-latest` pushes only the commit tag, for
example to republish an older version; `DATAQ_IMAGE_NAMESPACE` selects another Docker Hub account.
Installations pick it up with `docker compose pull && docker compose up -d --wait`.

### Tests

```bash
npm install
npm test               # unit tests
npm run test:e2e       # Mongo + Mosquitto in Docker, real MQTT -> API round trip
test/e2e/stack.sh up   # isolated compose stack incl. Grafana on http://localhost:3301 (anonymous viewer)
test/e2e/stack.sh down
```
