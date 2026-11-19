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

1. Install the plugins **Infinity** (`yesoreyeram-infinity-datasource`), **Business Charts**
   (`volkovlabs-echarts-panel`) and **Business Text** (`marcusolsson-dynamictext-panel`).
   With Docker, list them in `GF_PLUGINS_PREINSTALL`.
2. Add the datasource. Either copy
   [`grafana/provisioning/datasources/dataq-store.yaml`](grafana/provisioning/datasources/dataq-store.yaml)
   and set `DATAQ_STORE_URL` and `DATAQ_STORE_TOKEN` in Grafana's environment, or create it in the UI:
   - type: **Infinity**
   - uid: `dataq-store`
   - authentication: **Bearer token**
   - allowed hosts: your dataq-store URL
3. Import [`grafana/provisioning/dashboards/dataq-scene.json`](grafana/provisioning/dashboards/dataq-scene.json),
   or provision it.

If your datasource has a different uid, rebuild the dashboard for it; see [grafana/README.md](grafana/README.md).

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
| `PORT` | `3310` | API port |
| `API_MAX_RESULTS`, `API_MAX_TIME_MS` | `50000`, `30000` | Caps per request |
| `PATH_RETENTION_DAYS`, `SNAPSHOT_RETENTION_DAYS` | `365`, `90` | `0` = keep forever. Changing a value updates the TTL index at startup |
| `SNAPSHOT_HISTORY` | `true` | `false` keeps only the latest snapshot per camera |

## Security

- The API is read-only, and a query guard rejects operators that write, run JavaScript or read other
  collections (see [API.md](API.md)). Still, anyone with a token can read all paths, so keep the
  port on your internal network or put it behind a reverse proxy.
- Give Grafana its own token. To revoke a token, remove it from `API_TOKENS` and restart dataq-store.
- dataq-store never writes to the broker. The broker user needs read access only.

## Running next to DataQ Analyzer

dataq-store can subscribe to the same broker as DataQ Analyzer. Both receive every message, and each
writes to its own database. Use a different `MQTT_CLIENT_ID` and `MONGO_DB` from Analyzer.

To replace Analyzer with dataq-store and keep the path history on the same MongoDB server, follow
[doc/migrate-from-analyzer.md](doc/migrate-from-analyzer.md).

## Development

```bash
npm install
npm test               # unit tests
npm run test:e2e       # Mongo + Mosquitto in Docker, real MQTT -> API round trip
test/e2e/stack.sh up   # full compose stack incl. Grafana on http://localhost:3301 (anonymous viewer)
test/e2e/stack.sh down
```
