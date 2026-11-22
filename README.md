# dataq-store

dataq-store saves what DataQ cameras publish over MQTT
(object paths and scene snapshots) in MongoDB, and serves it read-only to Grafana. It ships with a
ready-made Grafana dashboard, **DataQ Scene**, with these panels:

- **Flow:** paths drawn over the camera view.
- **Dwell:** a heatmap of where objects spend time.
- **Placement:** a heatmap of where objects move.
- **Objects per label:** counts per label and direction.

It is a lightweight alternative to DataQ Analyzer when Grafana is your front end. Both have the same
API (see [API.md](API.md)), so the dashboard works against either one.

```
Cameras (DataQ) ──MQTT──▶ broker ──▶ dataq-store ──▶ MongoDB
                                         │
                       Grafana ◀──REST───┘  (Infinity datasource, bearer token)
```

## What you need

- **Required:** Axis cameras with DataQ, publishing to an MQTT broker you can reach.
- **Required:** Docker with Compose.
- **Optional:** your own MongoDB (6 or later) and Grafana (11 or later). If you don't have them,
  the compose file can start both.

Grafana can't read MongoDB directly (the MongoDB datasource is Enterprise-only), which is why
dataq-store has an API.

## How the data is stored

| Collection | Content | Retention |
|---|---|---|
| `pathevents` | One document per DataQ path, stored exactly as published, plus `serial` and `createdAt` | TTL on `createdAt`, `PATH_RETENTION_DAYS` (default 365) |
| `snapshots` | Snapshot history: `{serial, timestamp, image: <binary JPEG>, rotation, aspectRatio}` | TTL on `timestamp`, `SNAPSHOT_RETENTION_DAYS` (default 90) |
| `cameras` | One document per camera: metadata from `connect`, `lastSeen`, `latestImage` | kept |

Design choices:

- **DataQ field names are kept unchanged.** Dashboards and queries written for DataQ work as they are.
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

dataq-store subscribes, with QoS 1, to `<prefix>/path/+`, `<prefix>/image/+` and `<prefix>/connect/+`.
The default prefix is `dataq`, which is DataQ's own default. All other topics are ignored.

The broker user only needs read access to `dataq/#`.

## Install

```bash
git clone <this repo> dataq-store && cd dataq-store
cp .env.example .env
openssl rand -hex 32   # use as API_TOKENS (and DATAQ_STORE_TOKEN if you use the bundled Grafana)
$EDITOR .env           # MQTT_URL / credentials, MONGO_URL, API_TOKENS
```

Then start the variant that matches what you have:

| You have | Start | Set in `.env` |
|---|---|---|
| MongoDB and Grafana | `docker compose up -d` | `MONGO_URL` to your MongoDB |
| Grafana, no MongoDB | `docker compose --profile mongo up -d` | `MONGO_URL=mongodb://mongo:27017` |
| Neither | `docker compose --profile mongo --profile grafana up -d` | also `GRAFANA_ADMIN_PASSWORD`, `DATAQ_STORE_TOKEN` |

Check that data is coming in:

```bash
curl -s http://localhost:3310/api/health
```

`mqttConnected` should be `true`, and `messages.stored` should grow as cameras publish.
Snapshots arrive at the interval set in DataQ, typically hourly.

### MongoDB you already run

Create a database user for dataq-store with `readWrite` on its own database, for example
`dataq-store`. Then put that user in `MONGO_URL`:

```
MONGO_URL=mongodb://dataq-store:<password>@mongo.example:27017/dataq-store?authSource=dataq-store
```

### Grafana you already run

Grafana never talks to MongoDB. The dashboard reads everything from dataq-store's REST API
through the Infinity datasource, using a bearer token:

```text
dataq-store (REST) ◀── Infinity datasource "dataq-store" ◀── DataQ Scene dashboard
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

## Configuration

All settings are environment variables; see [.env.example](.env.example).

| Variable | Default | Purpose |
|---|---|---|
| `MQTT_URL` | `mqtt://localhost:1883` | Broker. Use `mqtts://` for TLS |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | – | Broker credentials |
| `MQTT_TOPIC_PREFIX` | `dataq` | DataQ topic prefix |
| `MQTT_CLIENT_ID` | random | Set a fixed id so the broker keeps the QoS 1 session across restarts |
| `MONGO_URL`, `MONGO_DB` | `mongodb://localhost:27017`, `dataq-store` | MongoDB |
| `API_TOKENS` | (required) | Comma-separated bearer tokens for the API |
| `ADMIN_PASSWORD` | (empty, disabled) | Password for the separate admin interface |
| `ADMIN_COOKIE_SECURE` | `false` | Set to `true` when the admin interface is served over HTTPS |
| `PORT` | `3310` | API port |
| `API_MAX_RESULTS`, `API_MAX_TIME_MS` | `50000`, `30000` | Caps per request |
| `PATH_RETENTION_DAYS`, `SNAPSHOT_RETENTION_DAYS` | `365`, `90` | `0` = keep forever. Changing a value updates the TTL index at startup |
| `SNAPSHOT_HISTORY` | `true` | `false` keeps only the latest snapshot per camera |

## Security

- The Grafana API is read-only, and a query guard rejects operators that write, run JavaScript or read other
  collections (see [API.md](API.md)). Still, anyone with a token can read all paths, so keep the
  port on your internal network or put it behind a reverse proxy.
- Give Grafana its own token. To revoke a token, remove it from `API_TOKENS` and restart dataq-store.
- dataq-store never writes to the broker. The broker user needs read access only.

## Managing cameras

Set a strong, unique `ADMIN_PASSWORD` in the service's environment and restart it. Open
`http://localhost:3310/admin` (development: `http://localhost:3311/admin`). With no password the
interface is disabled. The admin password is separate from the Grafana API tokens. Sessions expire
after 12 hours or a service restart; sign-in attempts are rate limited.

The interface lists active and archived cameras, archives or restores them, and permanently purges
an archived camera's paths and snapshots after typed confirmation. Archiving hides the camera from
Grafana and stops this dataq-store instance ingesting its messages. Purging retains the archived
camera record, but removes its paths, snapshot history and latest snapshot, including Analyzer's
latest snapshot when present. A failed purge can be partial; check the logs before retrying.
Actions are logged. Other applications sharing the database may still write to it, and multiple
dataq-store instances do not coordinate their ingestion with these actions.

Per-camera retention values can be saved as **proposals only**: they are not enforced. The interface
shows existing TTL indexes, which continue to expire data. A cleanup job and TTL migration need
separate review before per-camera policies become effective.

The admin interface uses password sessions, not multi-user accounts. Use it only on a trusted network
or through an HTTPS reverse proxy; set `ADMIN_COOKIE_SECURE=true` when using HTTPS. The development
stack's `READ_ONLY=true` blocks every admin write, even if its database credentials allow writes.

## Running next to DataQ Analyzer

dataq-store can subscribe to the same broker as DataQ Analyzer. Both receive every message, and each
writes to its own database. Use a different `MQTT_CLIENT_ID` and `MONGO_DB` from Analyzer.

To replace Analyzer with dataq-store and keep the path history on the same MongoDB server, follow
[doc/migrate-from-analyzer.md](doc/migrate-from-analyzer.md).

## Development

### Dev stack against production data

`docker-compose.dev.yml` runs a development dataq-store and its own Grafana on this PC. Both read
production's MongoDB on dart:

- **API:** http://localhost:3311, run from `./src`. Node restarts on every change.
  It runs with `READ_ONLY=true`, meaning no MQTT ingest and no index or retention changes, and
  connects as the MongoDB user `dataq-dev`, which has only the `read` role.
- **Grafana:** http://localhost:3300, with anonymous Admin and only local access.
  It provisions the repo's `grafana/provisioning/` folder.
- **Admin:** set `ADMIN_PASSWORD` in `.env.dev` and restart the stack to inspect cameras and
  retention at http://localhost:3311/admin. Changes are disabled against production data.

```bash
dev/create-mongo-user.sh   # once: creates read-only user dataq-dev on dart, writes .env.dev (asks for the Mongo admin password)
./dev.sh up                # build and start
./dev.sh dashboard         # after editing grafana/*.js|hbs|css: rebuild, Grafana reloads within ~10 s
./dev.sh logs
./dev.sh down
```

### Workflow: dev → GitHub → production

1. Make changes on a branch here and try them in the dev stack.
2. Merge into `main` and push to GitHub (`pandosme/dataq-store`, private).
3. On the production host, pull and rebuild:

```bash
ssh dart /home/fred/docker-services/dataq-store/deploy/update.sh           # deploy origin/main
ssh dart /home/fred/docker-services/dataq-store/deploy/update.sh --check   # only show what would change
ssh dart /home/fred/docker-services/dataq-store/deploy/update.sh <commit>  # roll back to <commit>
```

`deploy/update.sh` rebuilds only what changed:
- **Backend:** when `src/`, `package*.json`, `Dockerfile` or `docker-compose.yml` change, it runs
  `docker compose up -d --build` and waits until the health check shows MQTT connected.
- **Dashboard:** when `grafana/` changes, it builds the dashboard into Grafana's provisioning folder
  and keeps the old file as `.bak-<stamp>`.

Each deploy is logged in `DEPLOYED`. Site settings (dashboard path, uid and default camera) live in
the host's git-ignored `deploy.env`; see [deploy/deploy.env.example](deploy/deploy.env.example).
Never edit tracked files on the production host: `update.sh` refuses to run while it has local edits.

### Tests

```bash
npm install
npm test               # unit tests
npm run test:e2e       # Mongo + Mosquitto in Docker, real MQTT -> API round trip
test/e2e/stack.sh up   # full compose stack incl. Grafana on http://localhost:3301 (anonymous viewer)
test/e2e/stack.sh down
```
