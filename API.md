# dataq-store API

The Grafana API is read-only and listens on port `3310`. Every `/api` endpoint except `/api/health`
needs `Authorization: Bearer <token>`, where the token is one of the values in `API_TOKENS`.
The separate password-protected `/admin` interface can change camera records when enabled; see
[README.md](README.md#managing-cameras).

The endpoints and response shapes are the same as in the DataQ Analyzer API. The Grafana dashboard
uses the `/api/cameras`, `/snapshot`, `/paths/query` and `/paths/aggregate` endpoints, so it works
unchanged against both. Responses are wrapped as `{"success": true, "data": ...}`; errors are
`{"success": false, "error": "..."}`.

## Cameras

| Method and path | Returns |
|---|---|
| `GET /api/cameras` | All cameras: `serialNumber`, `name`, `location`, `model`, `address`, `labels`, `connected`, `firstSeen`, `lastSeen` |
| `GET /api/cameras/<serial>` | One camera |
| `GET /api/cameras/<serial>/snapshot` | Latest snapshot: `image` (base64 JPEG), `timestamp`, `rotation`, `aspectRatio` |
| `GET /api/cameras/<serial>/snapshot.jpg` | Latest snapshot as `image/jpeg` |
| `GET /api/cameras/<serial>/snapshots?from=&to=&limit=` | Snapshot history, metadata only, newest first; includes `name` and `location` when provided with the image. `from`/`to` are epoch ms or ISO dates; `limit` is at most 1000, default 100 |
| `GET /api/snapshots/<id>.jpg` | One snapshot from the history as `image/jpeg` (without `.jpg`: JSON with base64) |

A camera appears automatically the first time it publishes a connect, image, path or valid periodic
occupancy message.

## Occupancy

These token-protected endpoints return periodic occupancy for non-archived devices only:

| Method and path | Returns |
|---|---|
| `GET /api/occupancy/options/devices` | Device options as `{text, value}`; value is the serial |
| `GET /api/occupancy/options/areas` | Distinct area options as `{text, value}` |
| `GET /api/occupancy/options/labels` | Distinct label options as `{text, value}` |
| `GET /api/occupancy/options/counts` | Count-mode options as `{text, value}` |
| `POST /api/occupancy/query` | Grouped sample averages |

For Grafana's Infinity variables, append `?grafana=1` to an options endpoint. If there are no
options, it returns an explicit “No periodic occupancy data yet” placeholder with a NUL value;
this lets the datasource render the empty state without treating an empty result as an error.

```json
{
  "serials": ["CAM1", "CAM2"],
  "areas": ["Driveway"],
  "labels": ["Car", "Human"],
  "counts": ["All", "Stationary", "Moving", "Unspecified"],
  "from": 1795614000000,
  "to": 1795617600000,
  "groupMinutes": 5
}
```

Selections are arrays, including for a single value; an empty selection returns no rows.
`from` is inclusive and `to` exclusive, in epoch milliseconds. `groupMinutes` is a whole number
between 1 and 1440. Buckets are aligned to the Unix epoch; the first and last may cover only
part of the requested range. Rows contain `serial`, device `name`, `area`, `label`, bucket
start `time`, `count` mode, unrounded `average`, rounded `value` and `samples`. The name is from
the latest sample in that bucket, falling back to the serial when missing. Count modes are never
averaged together; `Unspecified` denotes messages without a mode. Each average is the arithmetic
mean of published values whose timestamps fall within the bucket and requested range, not a
duration-weighted average. Missing buckets are not returned. If results or options exceed
`API_MAX_RESULTS`, the API responds with 413 instead of returning partial data.

## Vehicle speed

`GET /api/speed/devices` lists active devices with speed settings as `{text, value}` options
(`value` is the device serial). Use that serial with
`GET /api/speed/{summary|distribution|hours|weekdays}?serial=...&from=...&to=...`.
Times are epoch milliseconds, inclusive at `from` and exclusive at `to`.

`summary` returns one row with `totalVehicles`, `speedingVehicles` and
`speedingPercentage` for the selected range. Total vehicles includes speeds outside the
histogram range; speeding means strictly above the radar's current limit. The percentage is
zero when there are no recorded vehicles.
For distribution, hours and weekdays, the response is
`{"success":true,"data":[{"category":"…","count":0},…]}`. All bins are returned, including
empty bins. `distribution` counts one valid numeric, nonnegative `maxSpeed` per `Car`, `Vehicle`,
`Bus` or `Truck` track. Speed is converted to km/h using the radar setting and grouped into
140 bins (`1` through `140`; e.g. `36` means 36 to below 37). Speeds outside this range are
omitted from the histogram.
`hours` and `weekdays` count only speeds strictly above the radar's current limit. They use
the local path start time in the configured radar time zone; hours are ranked by count.
These authenticated read-only endpoints query durable speed readings. Monitor a discovered
device in **Admin → Max Speed** and optionally backfill any paths still in storage.

## Paths

Path documents are stored exactly as DataQ publishes them. The fields are described in
[doc/path-data-structure.md](doc/path-data-structure.md) and include `class`, `timestamp` (epoch ms at
birth), `dx`, `dy`, `bx`, `by`, `age`, `dwell` and `path[]`. `_id` and `createdAt` are never returned.
Optional `path[].lat` and `path[].lon` coordinates are preserved and returned to clients.

### `POST /api/paths/query`

```json
{
  "query":   { "serial": "B8A44FF48F8F", "class": {"$in": ["Car"]}, "timestamp": {"$gte": 1763500000000} },
  "options": { "sort": {"timestamp": -1}, "limit": 2000, "skip": 0, "projection": {"class": 1, "path": 1} }
}
```

`limit` defaults to 100 and is capped at `API_MAX_RESULTS`, which defaults to 50000.

### `POST /api/paths/count`

The body is `{"query": {...}}`. The response is `{"data": {"count": n}}`.

### `POST /api/paths/aggregate`

The body is `{"pipeline": [...]}`. A `$limit` of `API_MAX_RESULTS` is appended to every pipeline.

```json
{"pipeline": [
  {"$match": {"serial": "B8A44FF48F8F"}},
  {"$group": {"_id": {"$getField": "class"}, "total": {"$sum": 1}}},
  {"$sort": {"total": -1}}
]}
```

In Grafana, write `{"$getField": "class"}` instead of `"$class"`. Grafana replaces `$class` with the
dashboard's Label variable before the query is sent.

### What is rejected

Queries and pipelines must be read-only and stay in the paths collection. A request that contains any
of the following operators, at any depth, is rejected with `400`:

- `$out`, `$merge`
- `$where`, `$function`, `$accumulator`
- `$lookup`, `$graphLookup`, `$unionWith`
- `$collStats`, `$indexStats`, `$currentOp`, and the other admin stages

Every query runs with `maxTimeMS` = `API_MAX_TIME_MS`, which defaults to 30000.

## Health

`GET /api/health` needs no token. It returns `mqttConnected`, message counters (`stored`, `duplicate`,
`skipped`, `invalid`, `error`), `lastStoredAt` and `startedAt`.
