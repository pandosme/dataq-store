#!/usr/bin/env python3
"""Build the DataQ Flow Grafana dashboard from the panel sources in this folder.

Defaults target dataq-store (datasource uid `dataq-store`). The same dashboard
also works against DataQ Analyzer, which has the same API:

    python3 build-dashboard.py                      # -> provisioning/dashboards/dataq-scene.json
    python3 build-dashboard.py --ds-uid dataq-api --uid dataq-flow \
        --title "DataQ Flow" --out dataq-flow.json # DataQ Analyzer variant
"""
import argparse, json, pathlib

here = pathlib.Path(__file__).parent
ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument("--ds-uid", default="dataq-store", help="Infinity datasource uid (default dataq-store)")
ap.add_argument("--uid", default="dataq-scene", help="dashboard uid (default dataq-scene)")
ap.add_argument("--camera", help="serial number of the camera selected by default (default: first by name)")
ap.add_argument("--title", default="DataQ Flow", help="dashboard title")
ap.add_argument("--out", default=str(here / "provisioning" / "dashboards" / "dataq-scene.json"),
                help="output file")
ap.add_argument("--occupancy", action="store_true", help="build the Occupancy dashboard instead")
ap.add_argument("--counter", action="store_true", help="build the Counter dashboard instead")
ap.add_argument("--speed", action="store_true", help="build the Speed dashboard instead")
args = ap.parse_args()
if sum((args.occupancy, args.counter, args.speed)) > 1:
    ap.error("choose one dashboard")
DS = {"type": "yesoreyeram-infinity-datasource", "uid": args.ds_uid}

# Filters shared by all queries (direction is added separately: the stats
# table breaks counts down by direction, so it must not filter on it).
base_match = (
    '"serial":"${serial}","class":{"$in":${class:json}},'
    '"timestamp":{"$gte":${__from},"$lte":${__to}},'
    '"age":{"$gte":${minAge:raw}},"dwell":{"$gte":${minDwell:raw}},'
    '${birthArea:raw},${deathArea:raw}'
)

paths_body = (
    '{"query":{' + base_match + ',${direction:raw}},'
    '"options":{"sort":{"timestamp":-1},"limit":${limit},'
    '"projection":{"_id":0,"class":1,"path":1}}}'
)


def count_if(cond):
    return '{"$sum":{"$cond":[' + cond + ',1,0]}}'


# Per-label counts over ALL matching paths (not capped by Max paths).
stats_body = (
    '{"pipeline":[{"$match":{' + base_match + '}},'
    # Not "$class": Grafana interpolates that as the $class (Label) variable,
    # collapsing every path into one group named {Animal,Bag,...}.
    '{"$group":{"_id":{"$getField":"class"},"total":{"$sum":1},'
    '"left":' + count_if('{"$lt":["$dx",0]}') + ','
    '"right":' + count_if('{"$gt":["$dx",0]}') + ','
    '"up":' + count_if('{"$lt":["$dy",0]}') + ','
    '"down":' + count_if('{"$gt":["$dy",0]}') + '}},'
    '{"$sort":{"total":-1}}]}'
)

def infinity(ref, url, root, columns, method="GET", body=None):
    q = {
        "refId": ref, "datasource": DS, "type": "json", "source": "url",
        "parser": "backend", "format": "table", "url": url,
        "root_selector": root, "columns": columns,
        "url_options": {"method": method},
    }
    if body:
        q["url_options"].update(
            {"body_type": "raw", "body_content_type": "application/json", "data": body})
    return q

# Direction = sign of the path's total displacement (dx, dy). Image y grows downwards.
DIRECTIONS = [
    ("Any", '"dx":{"$exists":true}'),
    ("Left", '"dx":{"$lt":0}'),
    ("Right", '"dx":{"$gt":0}'),
    ("Up", '"dy":{"$lt":0}'),
    ("Down", '"dy":{"$gt":0}'),
]

def code(*files, mode=None):
    js = (here / "common.js").read_text()
    js += f"\nconst BIRTH_ANY = {json.dumps(BIRTH_ANY)};\nconst DEATH_ANY = {json.dumps(DEATH_ANY)};\n"
    if mode:
        js += f"\nconst MODE = '{mode}';\n"
    for f in files:
        js += "\n" + (here / f).read_text()
    return js


def echarts(js):
    return {"renderer": "canvas", "editorMode": "code", "editor": {"format": "auto"}, "getOption": js}


# Dwell and Placement reuse panel 1's query results (no extra DataQ calls).
DASH_DS = {"type": "datasource", "uid": "-- Dashboard --"}


def heat_panel(pid, title, mode, x):
    return {
        "id": pid, "type": "volkovlabs-echarts-panel", "title": title,
        "gridPos": {"x": x, "y": 15, "w": 12, "h": 15},
        "datasource": DASH_DS,
        "targets": [{"refId": "A", "datasource": DASH_DS, "panelId": 1}],
        "options": echarts(code("heat-panel.js", mode=mode)),
    }


# Birth/death areas are Mongo query fragments written by the Flow panel's draw
# tools (flow-panel.js). "Any" defaults must stay valid fragments without digits:
# panels parse the area rectangle back out of the fragment's numbers.
BIRTH_ANY = '"bx":{"$exists":true}'
DEATH_ANY = '"$expr":{"$literal":true}'

classes = ["Animal", "Bag", "Bike", "Bus", "Car", "Head", "Human", "Truck", "Vehicle"]

dashboard = {
    "uid": args.uid,
    "title": args.title,
    "tags": ["dataq"],
    "timezone": "browser",
    "schemaVersion": 41,
    "time": {"from": "now-24h", "to": "now"},
    "refresh": "",
    "templating": {"list": [
        {
            "name": "serial", "label": "Camera", "type": "query", "datasource": DS,
            "refresh": 1, "sort": 1,
            **({"current": {"text": args.camera, "value": args.camera}} if args.camera else {}),
            "query": {"queryType": "infinity", "refId": "variable",
                      "infinityQuery": infinity("variable", "/api/cameras", "data", [
                          {"selector": "name", "text": "__text", "type": "string"},
                          {"selector": "serialNumber", "text": "__value", "type": "string"},
                      ])},
        },
        {
            "name": "class", "label": "Label", "type": "custom", "multi": True,
            "includeAll": True, "query": ",".join(classes),
            "current": {"text": ["All"], "value": ["$__all"]},
            "options": [],
        },
        {
            "name": "direction", "label": "Direction", "type": "custom",
            "query": ", ".join(f"{k} : {v}" for k, v in DIRECTIONS),
            "current": {"text": "Any", "value": DIRECTIONS[0][1]}, "options": [],
        },
        {
            "name": "minAge", "label": "Min age (s)", "type": "textbox",
            "query": "0", "current": {"text": "0", "value": "0"}, "options": [],
        },
        {
            "name": "minDwell", "label": "Min dwell (s)", "type": "textbox",
            "query": "0", "current": {"text": "0", "value": "0"}, "options": [],
        },
        {
            "name": "birthArea", "label": "Birth area", "type": "textbox", "hide": 2,
            "query": BIRTH_ANY, "current": {"text": BIRTH_ANY, "value": BIRTH_ANY}, "options": [],
        },
        {
            "name": "deathArea", "label": "Death area", "type": "textbox", "hide": 2,
            "query": DEATH_ANY, "current": {"text": DEATH_ANY, "value": DEATH_ANY}, "options": [],
        },
        {
            "name": "limit", "label": "Max paths", "type": "custom",
            "query": "500,1000,2000,5000,10000",
            "current": {"text": "2000", "value": "2000"}, "options": [],
        },
        {
            "name": "alpha", "label": "Line opacity", "type": "custom",
            "query": "0.2,0.3,0.5,0.7,1",
            "current": {"text": "0.7", "value": "0.7"}, "options": [],
        },
    ]},
    "panels": [
        {
            "id": 1, "type": "volkovlabs-echarts-panel", "title": "Flow — ${serial:text}",
            "gridPos": {"x": 0, "y": 0, "w": 12, "h": 15},
            "datasource": DS,
            "targets": [
                infinity("A", "/api/paths/query", "data", [
                    {"selector": "class", "text": "class", "type": "string"},
                    {"selector": "path", "text": "path", "type": "string"},
                ], method="POST", body=paths_body),
                infinity("B", "/api/cameras/${serial}/snapshot", "data", [
                    {"selector": "image", "text": "image", "type": "string"},
                    {"selector": "aspectRatio", "text": "aspectRatio", "type": "string"},
                    {"selector": "rotation", "text": "rotation", "type": "number"},
                ]),
            ],
            "options": echarts(code("flow-panel.js")),
        },
        heat_panel(2, "Dwell — where objects spend time (sum of path.d)", "dwell", 0),
        heat_panel(3, "Placement — where objects move (distance travelled)", "placement", 12),
        {
            # Business Text instead of a table: the table panel has no font-size option.
            # Font size and layout are in label-table.css.
            "id": 4, "type": "marcusolsson-dynamictext-panel",
            "title": "Objects per label (all matching paths; Direction filter not applied)",
            "gridPos": {"x": 12, "y": 0, "w": 12, "h": 15},
            "datasource": DS,
            "targets": [infinity("S", "/api/paths/aggregate", "data", [
                {"selector": "_id", "text": "Label", "type": "string"},
                {"selector": "total", "text": "Total", "type": "number"},
                {"selector": "left", "text": "Left", "type": "number"},
                {"selector": "right", "text": "Right", "type": "number"},
                {"selector": "up", "text": "Up", "type": "number"},
                {"selector": "down", "text": "Down", "type": "number"},
            ], method="POST", body=stats_body)],
            "options": {
                "renderMode": "allRows",
                "content": (here / "label-table.hbs").read_text(),
                "defaultContent": "No paths match the filters.",
                "helpers": (here / "label-table.helpers.js").read_text(),
                "styles": (here / "label-table.css").read_text(),
                "wrap": False,
                "editors": ["helpers", "styles"],
                "editor": {"format": "auto", "language": "html"},
                "contentPartials": [], "externalStyles": [], "afterRender": "", "status": "",
            },
        },
    ],
}

if args.occupancy:
    dashboard["uid"] = "dataq-occupancy" if args.uid == "dataq-scene" else args.uid
    dashboard["title"] = "Occupancy" if args.title == "DataQ Flow" else args.title

    def occupancy_variable(name, label, endpoint):
        return {
            "name": name, "label": label, "type": "query", "datasource": DS,
            "refresh": 1, "sort": 1, "multi": True, "includeAll": True,
            "current": {"text": ["All"], "value": ["$__all"]},
            "query": {"queryType": "infinity", "refId": "variable",
                      "infinityQuery": infinity("variable", "/api/occupancy/options/" + endpoint + "?grafana=1", "data", [
                          {"selector": "text", "text": "__text", "type": "string"},
                          {"selector": "value", "text": "__value", "type": "string"},
                      ])},
        }

    dashboard["templating"]["list"] = [
        occupancy_variable("occupancySerial", "Device", "devices"),
        occupancy_variable("occupancyArea", "Area", "areas"),
        occupancy_variable("occupancyLabel", "Label", "labels"),
        occupancy_variable("occupancyCount", "Count mode", "counts"),
        {"name": "groupMinutes", "label": "Time group (minutes)", "type": "custom",
         "query": "1,2,5,10,15,30,60,120,360,1440",
         "current": {"text": "5", "value": "5"}, "options": []},
        {"name": "occupancyView", "label": "View", "type": "custom",
         "query": "Combined : combined, By device : device, By device and area : area",
         "current": {"text": "Combined", "value": "combined"}, "options": []},
    ]
    occupancy_body = (
        '{"serials":${occupancySerial:json},"areas":${occupancyArea:json},'
        '"labels":${occupancyLabel:json},"counts":${occupancyCount:json},"from":${__from},"to":${__to},'
        '"groupMinutes":${groupMinutes:raw}}'
    )
    dashboard["panels"] = [{
        "id": 1, "type": "volkovlabs-echarts-panel", "title": "Average occupancy",
        "description": "Sample averages are grouped by their publish timestamps and rounded for display. "
                       "Empty groups are gaps. Tooltip shows the unrounded average and sample count. "
                       "If the panel reports HTTP 413, narrow the filters or time range, or use a larger time group.",
        "gridPos": {"x": 0, "y": 0, "w": 24, "h": 24},
        "datasource": DS,
        "targets": [infinity("A", "/api/occupancy/query", "data", [
            {"selector": name, "text": name, "type": kind}
            for name, kind in [
                ("serial", "string"), ("name", "string"), ("area", "string"), ("label", "string"), ("count", "string"),
                ("time", "number"), ("value", "number"), ("average", "number"), ("samples", "number"),
            ]
        ], method="POST", body=occupancy_body),
            infinity("B", "/api/occupancy/options/devices?grafana=1", "data", [
                {"selector": "text", "text": "optionText", "type": "string"},
                {"selector": "value", "text": "optionValue", "type": "string"},
            ])],
        "options": echarts((here / "occupancy-panel.js").read_text()),
    }]
    if args.out == str(here / "provisioning" / "dashboards" / "dataq-scene.json"):
        args.out = str(here / "provisioning" / "dashboards" / "dataq-occupancy.json")

if args.counter:
    dashboard.update(uid="dataq-counter" if args.uid == "dataq-scene" else args.uid,
                     title="Counter" if args.title == "DataQ Flow" else args.title)

    def counter_variable(name, label, url, value="none", multi=False, text_field="text", value_field="value"):
        current = {"text": ["All"], "value": ["$__all"]} if multi else {"text": value, "value": value}
        return {
            "name": name, "label": label, "type": "query", "datasource": DS, "refresh": 1,
            "multi": multi, "includeAll": multi, "current": current,
            "query": {"queryType": "infinity", "refId": "variable",
                      "infinityQuery": infinity("variable", url, "data", [
                          {"selector": text_field, "text": "__text", "type": "string"},
                          {"selector": value_field, "text": "__value", "type": "string"},
                      ])},
        }

    def counter_choice(name, label, choices, text, value):
        return {"name": name, "label": label, "type": "custom", "query": choices,
                "current": {"text": text, "value": value}, "options": []}

    opts = "/api/counters/options/"
    counter_arg = "?grafana=1&counter=${counterId:percentencode}"
    version_arg = counter_arg + "&version=${counterVersion:percentencode}"
    dashboard["templating"]["list"] = [
        counter_variable("counterDevice", "Device", opts + "devices?grafana=1"),
        counter_variable("counterId", "Counter", opts + "counters?grafana=1&serial=${counterDevice:percentencode}"),
        counter_variable("counterVersion", "Rules", opts + "versions" + counter_arg, "latest"),
        counter_variable("counterTransition", "Transition", opts + "transitions" + version_arg, multi=True),
        counter_variable("counterLabel", "Label", opts + "labels" + version_arg, multi=True),
        counter_choice("counterView", "View", "Overview : overview,Patterns : patterns", "Overview", "overview"),
        counter_choice("counterGroup", "Time group", "Auto : auto,15 min : 15m,Hourly : hour,Daily : day,Weekly : week,Monthly : month", "Auto", "auto"),
        counter_choice("counterPart", "Time of day", "All day : all,Morning (06–11) : morning,Midday (11–15) : midday,Evening (15–22) : evening,Night (22–06) : night", "All day", "all"),
        counter_choice("counterWeekday", "Weekday", "All days : all,Mon : 1,Tue : 2,Wed : 3,Thu : 4,Fri : 5,Sat : 6,Sun : 7", "All days", "all"),
    ]
    counter_body = (
        '{"counter":"${counterId:raw}","version":"${counterVersion:raw}","from":${__from},"to":${__to},'
        '"group":"${counterGroup:raw}","part":"${counterPart:raw}","weekday":"${counterWeekday:raw}",'
        '"view":"${counterView:raw}","labels":${counterLabel:json},"transitions":${counterTransition:json}}'
    )
    dashboard["panels"] = [
        {"id": 1, "type": "volkovlabs-echarts-panel", "title": "Counter analysis",
         "description": "Arrows summarize start-to-end transitions, not exact routes. Circular badges count tracks "
                        "whose first and last points are in the same area. Click an arrow or badge to filter. "
                        "Bars for different directions and labels appear side by side. "
                        "Blank intervals have no recorded transitions; coverage is not inferred.",
         "gridPos": {"x": 0, "y": 0, "w": 24, "h": 29}, "datasource": DS,
         "targets": [infinity("A", "/api/counters/query", "data", [
             {"selector": "scene", "text": "scene", "type": "string"},
         ], method="POST", body=counter_body)],
         "options": echarts((here / "counter-panel.js").read_text())},
        {"id": 2, "type": "table", "title": "Totals by transition and label",
         "gridPos": {"x": 0, "y": 29, "w": 24, "h": 10}, "datasource": DS,
         "targets": [infinity("A", "/api/counters/query", "totals", [
             {"selector": "transition", "text": "Transition", "type": "string"},
             {"selector": "pair", "text": "From → To", "type": "string"},
             {"selector": "label", "text": "Label", "type": "string"},
             {"selector": "count", "text": "Count", "type": "number"},
         ], method="POST", body=counter_body[:-1] + ',"tableOnly":true}')]}
    ]
    if args.out == str(here / "provisioning" / "dashboards" / "dataq-scene.json"):
        args.out = str(here / "provisioning" / "dashboards" / "dataq-counter.json")

if args.speed:
    dashboard.update(uid="dataq-speed" if args.uid == "dataq-scene" else args.uid,
                     title="Speed" if args.title == "DataQ Flow" else args.title)
    dashboard["templating"]["list"] = [{
        "name": "radar", "label": "Radar", "type": "query", "datasource": DS,
        "refresh": 1, "sort": 1,
        "query": {"queryType": "infinity", "refId": "variable",
                  "infinityQuery": infinity("variable", "/api/speed/devices", "data", [
                      {"selector": "text", "text": "__text", "type": "string"},
                      {"selector": "value", "text": "__value", "type": "string"},
                  ])},
    }]
    # Speed is a running total over all recorded readings (from=0 up to now), so the time picker is hidden.
    dashboard["timepicker"] = {"hidden": True}

    def speed_panel(pid, view, title, label, count, description, x, y, w, h):
        return {
            "id": pid, "title": title, "description": description,
            "type": "barchart",
            "gridPos": {"x": x, "y": y, "w": w, "h": h}, "datasource": DS,
            "targets": [infinity("A", f"/api/speed/{view}?serial=${{radar:percentencode}}&from=0&to=${{__to}}", "data", [
                {"selector": "category", "text": label, "type": "string"},
                {"selector": "count", "text": count, "type": "number"},
            ])],
            "fieldConfig": {"defaults": {"decimals": 0, "min": 0}, "overrides": []},
            **({"transformations": [{"id": "sortBy", "options": {"sort": [{"field": label, "desc": False}]}}]}
               if view == "hours" else {}),
            "options": {
                "xField": label, "orientation": "vertical", "showValue": "never",
                "xTickLabelSpacing": 100 if view == "distribution" else 0,
                "legend": {"showLegend": False},
            },
        }

    def speed_stat_panel(pid, title, field, description, x, unit, decimals):
        return {
            "id": pid, "title": title, "description": description, "type": "stat",
            "gridPos": {"x": x, "y": 0, "w": 12, "h": 5}, "datasource": DS,
            "targets": [infinity("A", "/api/speed/summary?serial=${radar:percentencode}&from=0&to=${__to}",
                                "data", [{"selector": field, "text": title, "type": "number"}])],
            "fieldConfig": {"defaults": {"decimals": decimals, "min": 0, "unit": unit}, "overrides": []},
            "options": {
                "colorMode": "value", "graphMode": "none", "justifyMode": "auto",
                "orientation": "auto", "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False},
                "textMode": "auto",
            },
        }

    dashboard["panels"] = [
        speed_stat_panel(4, "Total vehicles", "totalVehicles",
                         "Unique recorded vehicle readings, all time.",
                         0, "short", 0),
        speed_stat_panel(5, "Vehicles speeding", "speedingPercentage",
                         "Percentage of all recorded vehicles strictly over the current radar limit.",
                         12, "percent", 1),
        speed_panel(1, "distribution", "Maximum speed distribution", "Speed (km/h)", "Vehicles",
                    "One count per vehicle path in recorded history. Each bar starts at the displayed whole km/h; "
                    "only speeds from 1 to below 141 km/h appear here. Set up the radar in /admin → Max Speed.",
                    0, 5, 24, 13),
        speed_panel(2, "hours", "Speeding by hour", "Local hour", "Speeding vehicles",
                    "Counts vehicles strictly over the current radar limit, by path start time in the radar's time zone.",
                    0, 18, 24, 14),
        speed_panel(3, "weekdays", "Speeding by weekday", "Local weekday", "Speeding vehicles",
                    "Counts vehicles strictly over the current radar limit, by path start weekday in the radar's time zone.",
                    0, 32, 24, 14),
    ]
    if args.out == str(here / "provisioning" / "dashboards" / "dataq-scene.json"):
        args.out = str(here / "provisioning" / "dashboards" / "dataq-speed.json")

out = pathlib.Path(args.out)
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps(dashboard, indent=2) + "\n")
print("wrote", out)
