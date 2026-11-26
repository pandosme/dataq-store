# Replacing DataQ Analyzer with dataq-store

There are two ways to keep Analyzer's history:

- **A. Use Analyzer's database directly (simplest).** Point dataq-store at Analyzer's own database.
  Nothing is copied, and you can still go back to Analyzer.
- **B. Copy it into a separate database.** dataq-store gets its own database on the same server, and
  Analyzer's database is never written to.

## A. Use Analyzer's database directly

dataq-store understands Analyzer's documents:
- `pathevents` has the same format.
- In `cameras` it reads Analyzer's `name`, `location`, `deviceStatus` and its base64 `latestSnapshot`.
- It never returns camera credentials or other Analyzer settings. The camera API uses a field
  whitelist.
- It writes its latest image to its own field, `latestImage`, so Analyzer's fields stay as they were.
- Archived cameras are not listed.

Steps:

1. Create a user with `readWrite` on Analyzer's database (see step 1 below, with `dataq-analyzer`
   instead of `dataq-store`).
2. Check the oldest path, and set `PATH_RETENTION_DAYS` so daily cleanup doesn't delete history you
   want to keep (`0` = keep forever). Review any per-camera overrides as well.
3. Stop Analyzer.
4. Remove duplicate paths, which Analyzer may have stored on MQTT redeliveries. Dedupe only removes
   copies whose content is identical; different paths that share a timestamp are kept. Run a dry run first,
   and keep a backup:
   ```bash
   docker compose run --rm -e MONGO_URL='<url>' -e MONGO_DB=dataq-analyzer dataq-store node src/dedupe.js --dry-run
   docker compose run --rm -v "$PWD/backups:/backups" -e MONGO_URL='<url>' -e MONGO_DB=dataq-analyzer \
     dataq-store node src/dedupe.js --backup /backups/dedupe.jsonl
   ```
   If you skip this, dataq-store still starts, with a non-unique index and a warning in the log. Run
   dedupe later and restart to get the unique index.
5. Set `MONGO_URL` and `MONGO_DB=dataq-analyzer` in `.env`, and start dataq-store.
6. If dataq-store had already run with its own database, copy the gap from it with
   `src/migrate.js --format store`, as in section B step 3.5.

Before going back, review retention and indexes: daily cleanup may have deleted data, and dataq-store
rebuilds the old TTL indexes without expiry.

## B. Copy into a separate database

This moves the path history into a new `dataq-store` database on the MongoDB server Analyzer already
uses. Analyzer's database is left untouched until you delete it.

`src/migrate.js` does the copying. It is safe to run several times: paths are upserted on their
identity (see `src/identity.js`), so anything already present is skipped.

**What is copied:**

| From Analyzer | Into dataq-store |
|---|---|
| `pathevents` | As-is, minus Analyzer's `__v` and `updatedAt`. `serial` is upper-cased |
| `cameras` | Only `name`, `location`, `model`, `labels`, address, and the latest snapshot (converted from base64 to binary) |

**What is not copied:**

- Camera credentials (`username`, `password`) and Analyzer's per-camera settings.
- Archived (removed) cameras.
- Users, counters and occupancy data.
- Paths older than their target camera's retention, or `PATH_RETENTION_DAYS` when it has no override.
  Age is based on the path timestamp. Set the applicable value to `0` to keep all history.

### 1. Create a database user for dataq-store

Run this with an admin user on the MongoDB server. You are prompted for the new password.

```bash
mongosh -u admin -p --authenticationDatabase admin --eval '
  db.getSiblingDB("dataq-store").createUser({user: "dataq-store", pwd: passwordPrompt(),
    roles: [{role: "readWrite", db: "dataq-store"}]})'
```

The migration also needs to read Analyzer's database. Use an admin user for that, or a user with
`read` on `dataq-analyzer`.

Passwords in a MongoDB URL must be URL-encoded. Encode them like this:

```bash
python3 -c 'import urllib.parse,getpass; print(urllib.parse.quote(getpass.getpass(), safe=""))'
```

### 2. Dry run

The dry run reads everything and writes nothing, not even indexes. It reports how many paths would be
inserted or are already there, how many are invalid, how many are too old for the retention, and the
oldest one kept.

```bash
docker compose run --rm \
  -e MONGO_URL='mongodb://dataq-store:<pw>@<host>:27017/dataq-store?authSource=dataq-store' \
  dataq-store node src/migrate.js \
    --from 'mongodb://admin:<pw>@<host>:27017/?authSource=admin' --from-db dataq-analyzer --dry-run
```

### 3. Switch over

dataq-store and Analyzer can receive the same MQTT messages at the same time. You can therefore copy
the history while both run, and only stop Analyzer at the end.

1. Run the migration without `--dry-run`. This takes the bulk of the time.
2. Stop DataQ Analyzer.
3. Run the migration again. It copies only what arrived since step 1, so it is quick.
4. Point dataq-store at the new database: set `MONGO_URL` in `.env`, then run `docker compose up -d`.
   If dataq-store used the bundled `mongo` profile until now, see step 5 before you start it.
5. *Only if dataq-store ran with its own `mongo` profile:* stop dataq-store, then copy what it
   collected, using `--format store`:
   ```bash
   docker compose stop dataq-store
   docker compose run --rm -e MONGO_URL='<new MONGO_URL>' dataq-store node src/migrate.js \
     --from mongodb://mongo:27017 --from-db dataq-store --format store
   docker compose --profile mongo stop mongo
   docker compose up -d dataq-store
   ```
6. Check `curl -s localhost:3310/api/health`. `mqttConnected` should be `true` and `stored` should grow.

dataq-store uses a fixed `MQTT_CLIENT_ID` with a persistent QoS 1 session, so the broker queues
messages while dataq-store is stopped and delivers them when it is back. Mosquitto keeps that queue
in memory unless `persistence true` is set, so don't restart the broker during the switch.

### 4. Afterwards

- In Grafana, remove the Analyzer datasource and its copy of the dashboard.
- Once you are satisfied, drop Analyzer's database (`dataq-analyzer`) and delete the bundled
  `mongo` volume or folder, if you had one.
