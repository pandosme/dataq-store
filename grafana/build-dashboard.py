#!/usr/bin/env python3
"""Build the DataQ Scene Grafana dashboard from the panel sources in this folder.

Defaults target dataq-store (datasource uid `dataq-store`). The same dashboard
also works against DataQ Analyzer, which has the same API:

    python3 build-dashboard.py                      # -> provisioning/dashboards/dataq-scene.json
    python3 build-dashboard.py --ds-uid dataq-api --uid dataq-flow \
        --title "DataQ Scene" --out dataq-flow.json # DataQ Analyzer variant
"""
import argparse, json, pathlib

here = pathlib.Path(__file__).parent
ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument("--ds-uid", default="dataq-store", help="Infinity datasource uid (default dataq-store)")
ap.add_argument("--uid", default="dataq-scene", help="dashboard uid (default dataq-scene)")
ap.add_argument("--camera", help="serial number of the camera selected by default (default: first by name)")
ap.add_argument("--title", default="DataQ Scene", help="dashboard title")
ap.add_argument("--out", default=str(here / "provisioning" / "dashboards" / "dataq-scene.json"),
                help="output file")
args = ap.parse_args()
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

out = pathlib.Path(args.out)
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps(dashboard, indent=2) + "\n")
print("wrote", out)
