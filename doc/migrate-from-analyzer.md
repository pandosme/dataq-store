# Replacing DataQ Analyzer with dataq-store

This guide moves path history from DataQ Analyzer to dataq-store and reuses the MongoDB server
Analyzer already uses. dataq-store gets its own database on that server, and Analyzer's database is
left untouched until you delete it.

`src/migrate.js` does the copying. It is safe to run several times: paths are upserted on
`(serial, id, timestamp)`, so anything already present is skipped.

**What is copied:**

| From Analyzer | Into dataq-store |
|---|---|
| `pathevents` | As-is, minus Analyzer's `__v` and `updatedAt`. `serial` is upper-cased |
| `cameras` | Only `name`, `location`, `model`, `labels`, address, and the latest snapshot (converted from base64 to binary) |

**What is not copied:**

- Camera credentials (`username`, `password`) and Analyzer's per-camera settings.
- Archived (removed) cameras.
- Users, counters and occupancy data.
- Paths older than `PATH_RETENTION_DAYS`. The TTL index would delete them immediately anyway. Set it
  to `0` before migrating if you want to keep everything.

## 1. Create a database user for dataq-store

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

## 2. Dry run

The dry run reads everything and writes nothing, not even indexes. It reports how many paths would be
inserted or are already there, how many are invalid, how many are too old for the retention, and the
oldest one kept.

```bash
docker compose run --rm \
  -e MONGO_URL='mongodb://dataq-store:<pw>@<host>:27017/dataq-store?authSource=dataq-store' \
  dataq-store node src/migrate.js \
    --from 'mongodb://admin:<pw>@<host>:27017/?authSource=admin' --from-db dataq-analyzer --dry-run
```

## 3. Switch over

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

## 4. Afterwards

- In Grafana, remove the Analyzer datasource and its copy of the dashboard.
- Once you are satisfied, drop Analyzer's database (`dataq-analyzer`) and delete the bundled
  `mongo` volume or folder, if you had one.
