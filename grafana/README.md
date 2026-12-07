# DataQ Flow dashboard

All bundled dashboards use the viewer’s browser time zone for the Grafana time picker and displayed
timestamps. DataQ Store continues to store and return UTC timestamps. Counter’s weekday and day-part
filters and Patterns heatmap still use the configured scene time zone.

The dashboard is called **DataQ Flow**. It is uid `dataq-scene` against dataq-store, and uid `dataq-flow` in the DataQ Analyzer variant. It has three scene panels, each drawn over the camera's latest snapshot, plus a stats table:

- **Flow:** the DataQ Flow view (`web/src/components/FlowHeatmap.jsx`) rebuilt. It draws one polyline per path,
  coloured by class, with green entry and red exit dots.
- **Dwell:** a heatmap of where objects spend time, using the sum of `path[].d`, the seconds stayed at a
  sample before moving.
- **Placement:** a heatmap of where objects move, using distance travelled. DataQ samples a point only
  after about 5% of the view (~50 units) of movement, so each segment between samples is interpolated
  into the grid rather than counting only the raw sample points.

How the heatmaps are built:
- **Grid:** 100×100, smoothed with a 3-pass box blur. The colour scale tops out at the 99th
  percentile, so one hotspot doesn't wash out the rest.
- **Data:** they reuse the Flow panel's query results through the `-- Dashboard --` datasource. DataQ is queried once,
  and all filters apply to all three panels. The heatmaps are therefore capped by **Max paths** as well.

- **Objects per label:** a Business Text panel (`marcusolsson-dynamictext-panel`) that renders Label, Total, Left, Right, Up and Down as an HTML table, plus a sum row. The built-in table panel has no font-size option, which is why it is not used.
  - Template `label-table.hbs`, `sum` helper in `label-table.helpers.js`, styling and **font size** in `label-table.css`.
  - It is counted in DataQ through `POST /api/paths/aggregate`, so it covers every matching path, not just the Max paths sample.
  - It uses every filter except Direction, because its columns are the directions.
  - Left means `dx<0`, Right `dx>0`, Up `dy<0` and Down `dy>0`. A path is counted once horizontally and once vertically.

**Filters:** Camera, Label, Direction (sign of `dx`/`dy`), Min age, Min dwell, Max paths, Line opacity
and the time picker.

**Birth / death areas:** the Flow panel's toolbar, at top right, has three buttons:
- **green box:** draw a birth area
- **red box:** draw a death area
- **✕:** clear both areas

After clicking a box, drag a rectangle on the Flow panel. The rectangle is stored in the hidden variables
`$birthArea` and `$deathArea` as a Mongo query fragment, so DataQ applies it before Max paths:
- **Birth:** `bx`/`by` inside the rectangle.
- **Death:** `bx+dx` / `by+dy` inside the rectangle, using `$expr`. That sum is the path's last point.

To change an area later, edit it on the Flow panel:
- **Move:** drag the box. It keeps its size and is pushed back inside the image if dragged past an edge.
- **Resize:** drag one of its four corner handles. A box can't be turned inside out: the opposite corner
  stays fixed, and the box is at least 10 px in each direction.

The new rectangle is written to the area variable on release, and the panels re-query. This works
because each area is drawn as a draggable ECharts graphic group, separate from the brush used to draw new
areas.

All three panels draw the active areas as dashed rectangles. Only Flow lets you edit them. Areas are rectangles only, because a
polygon can't be tested in the database query: `bx`/`by` aren't stored as a geo point.

## Pieces

| File | What it is |
|---|---|
| `common.js` | Shared prelude: frame lookup, snapshot background, aspect-fit box |
| `flow-panel.js` | Flow panel (ECharts option code for Business Charts) |
| `heat-panel.js` | Dwell / Placement heatmap. `MODE` is injected by the generator |
| `label-table.hbs` / `.helpers.js` / `.css` | Objects per label panel: template, sum helper, styling and font size |
| `build-dashboard.py` | Generates the dashboard JSON with the JS, template and CSS embedded |
| `provisioning/dashboards/dataq-scene.json` | Generated dashboard for dataq-store (uid `dataq-scene`, datasource uid `dataq-store`) |
| `provisioning/datasources/dataq-store.yaml` | Infinity datasource, URL and token from `DATAQ_STORE_URL` / `DATAQ_STORE_TOKEN` |
| `provisioning/dashboards/dataq-store.yaml` | Dashboard provider (folder **DataQ**, UI edits allowed) |

Plugins:
- `yesoreyeram-infinity-datasource` (Infinity)
- `volkovlabs-echarts-panel` (Business Charts)
- `marcusolsson-dynamictext-panel` (Business Text)

## Queries

- **A**: `POST /api/paths/query`. Filters on `serial`, on `class $in ${class:json}`, and on
  `timestamp` between `${__from}` and `${__to}` (epoch ms). Sorted newest first, limited to `${limit}`,
  and projects only `class` and `path`.
- **B**: `GET /api/cameras/${serial}/snapshot`. Returns `image` (raw base64 JPEG), `aspectRatio` and `rotation`.
- **S** (Objects per label): `POST /api/paths/aggregate`. It groups on `{"$getField": "class"}` because
  Grafana would replace `"$class"` with the Label variable.
- **Camera variable**: `GET /api/cameras`. `name` is the text, `serialNumber` is the value.

## Building

Edit the `.js`, `.hbs` or `.css` sources, never the generated JSON. Then rebuild:

```bash
python3 grafana/build-dashboard.py                    # dataq-store: provisioning/dashboards/dataq-scene.json
python3 grafana/build-dashboard.py --ds-uid <uid>     # your Infinity datasource has another uid
python3 grafana/build-dashboard.py --ds-uid dataq-api --uid dataq-flow \
    --title "DataQ Flow" --out /tmp/dataq-flow.json  # DataQ Analyzer variant
```

Grafana re-reads provisioned dashboards every 10 s by default.

## Occupancy dashboard

**Occupancy** (uid `dataq-occupancy`) graphs periodic samples by device, area, label and count mode.
Device, Area, Label and Count mode accept one, multiple or all values. Count modes (`All`,
`Stationary`, `Moving` and `Unspecified` for older messages) are separate series and are never
averaged together. `All objects` in the count-mode list is DataQ's `All` mode; the selector's
`All` option selects every available mode. The time-group selector controls grouping from
1 minute to 24 hours; View switches between a combined chart and separate charts by device or by
device and area. Split view supports at most six charts; narrow the filters or use Combined for more.

Each plotted integer is the nearest whole number to the arithmetic mean of the samples in that
epoch-aligned time group. Hover over a point for the unrounded average and sample count. Sample
timestamps mark the end of their DataQ reporting intervals, but grouping uses the timestamps
themselves, not duration weighting. Gaps mean no samples, not zero occupancy. A group can be
partial at the edges of the selected time range. On-change messages are not stored.

The dashboard is generated with `python3 grafana/build-dashboard.py --occupancy` and included
in the Grafana image. Its data comes from dataq-store's occupancy API, not DataQ Analyzer.

## Counter dashboard

In dataq-store Admin, open **Counters**, select a device, choose one or more object labels from
the dropdown, and set the scene time zone. For radar counters, select **Vehicle** rather than
**Car**; the dashboard offers labels from the selected rule. To update an existing radar counter,
save it with Vehicle selected and backfill retained paths if historical counts are needed.
Choose **Add area**, name the area, then draw its
polygon. Click a polygon in the scene to select it. Draw at least two non-touching polygons over the camera
image. Entry and exit overlays use up to five days of retained paths; the editor displays the number
of preview paths and flags a capped preview. Name individual directions under **Transition names**.
The editor preserves the JPEG's aspect ratio and maps the stored 0–1000 coordinates to the full image.

Saving activates live counting. Each stored path contributes at most one count: its first and
last points must fall in configured areas. If both are in the same area, it is counted as
**Stayed in** that area, even if intermediate points leave it. This counts completed tracks,
not current occupancy. Backfill retained paths to add these counts for existing counters.
When the final sample has no timestamp, the counter
estimates exit time from the path's birth timestamp plus its duration (`age`). Changing area
geometry or labels starts a new rule version for incoming paths. Renaming areas or directions does
not change classification. **Backfill all retained paths** fills missing counts in the background:
it uses the latest rules at the time the job starts for all retained paths, without changing counts
under older rule versions. Re-running it does not duplicate counts within a version. Normal path retention keeps the derived counts; device purge removes
counts but keeps definitions, and device deletion removes both.

In Grafana, open **Counter** (`dataq-counter`). Choose a device, counter, rule version, transitions
and labels. **Overview** overlays arrows on the latest camera image and compares direction and
label counts as side-by-side bars in each interval. Each area has its own color and a centered name;
distinct colors separate the directional arrows. Each area's left edge has a circular-arrow
icon followed by its count for tracks starting and ending in that area. The icon and count use
the area's color; hover for the area name and per-label counts, or click to filter that area.
Each configured area has a badge, including **0** when no recorded counts match the current filters.
Select **Latest rules** to see newly saved labels such as Vehicle, and reload the dashboard after
editing a counter so its label and transition options refresh.
The rule selector lists each version's object labels. A notice identifies historical rules or
latest rules without a completed backfill. Older rules are kept so their counts remain tied to
the areas and labels used to classify them; versions are not added together. After changing
areas or labels, backfill the latest rules to populate historical counts from retained paths.
The dashboard's time range does not extend device retention or recover deleted paths.
Arrowheads point toward the destination; the curves summarize endpoints, not actual routes. Click an arrow label to filter
the dashboard to that transition. **Patterns** shows observed totals by local weekday and hour.
Both views include a table by direction and label and support day-part and weekday filters.
Stored path timestamps stay in UTC. The Overview timeline displays the viewer's local time;
weekday and day-part filters and the Patterns heatmap use the scene's time zone. Night is
assigned to the weekday it starts. Unobserved intervals are not shown as confirmed zeroes:
the store cannot infer full recording coverage from object paths alone.

Regenerate the dashboard with `python3 grafana/build-dashboard.py --counter`.

## Speed dashboard

**Speed** (`dataq-speed`) uses Grafana's built-in bar charts with the Infinity
datasource. Enroll discovered radars in dataq-store's **Max Speed** admin tab. Select the radar to view
all-time totals (every panel queries from the first reading up to now; the time picker is hidden): the total number of recorded vehicles and the percentage exceeding the
current radar limit, plus its full-width 1–140 km/h distribution, speeding by local hour
from 00:00 to 23:00, and counts by weekday.
Readings survive path retention, and the current radar settings apply to all of them.

Regenerate the dashboard with `python3 grafana/build-dashboard.py --speed`.
