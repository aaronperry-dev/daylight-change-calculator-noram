#!/usr/bin/env python3
"""
Build data/basemap.json: a small vector basemap (land, lakes, coastline, state/province lines, country borders)
for the Lambert map, from Natural Earth 1:50m (public domain) - the same 50m layers the CartoPy notebook uses.

    python scripts/build_basemap.py [--out data/basemap.json]

Needs: pip install shapely
Lines are simplified, then re-segmentised (<= 0.5 deg) so that long straight lat/lon segments (e.g. the 49th parallel)
follow the curved Lambert grid instead of cutting corners.
"""
import argparse
import json
import os
import urllib.request

import shapely
from shapely.geometry import box, shape

BASE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/"
LAYERS = {
    "land": "ne_50m_land",
    "lakes": "ne_50m_lakes",
    "coast": "ne_50m_coastline",
    "states": "ne_50m_admin_1_states_provinces_lines",
    "borders": "ne_50m_admin_0_boundary_lines_land",
}
CLIP = box(-180, 0, -5, 89.9)       # a little beyond the 165W-35W / 10N-80N data domain
SIMPLIFY = 0.015                    # degrees
SEGMENT = 0.5                       # degrees


def load(name, cache):
    path = os.path.join(cache, name + ".geojson")
    if not os.path.exists(path):
        urllib.request.urlretrieve(BASE + name + ".geojson", path)
    return json.load(open(path))


def rings(poly):
    out = [[[round(x, 3), round(y, 3)] for x, y in poly.exterior.coords]]
    for h in poly.interiors:
        out.append([[round(x, 3), round(y, 3)] for x, y in h.coords])
    return out


def build(kind, gj):
    geoms = []
    for f in gj["features"]:
        g = shape(f["geometry"])
        if not g.is_valid:
            g = g.buffer(0)
        g = g.intersection(CLIP)
        if g.is_empty:
            continue
        g = shapely.simplify(g, SIMPLIFY)
        if kind in ("coast", "states", "borders"):
            g = shapely.segmentize(g, SEGMENT)
        geoms.append(g)
    polys, lines = [], []
    stack = list(geoms)
    while stack:
        g = stack.pop()
        if g.is_empty:
            continue
        t = g.geom_type
        if t == "Polygon":
            polys.append(rings(g))
        elif t == "LineString":
            lines.append([[round(x, 3), round(y, 3)] for x, y in g.coords])
        elif hasattr(g, "geoms"):
            stack.extend(g.geoms)
    return polys if kind in ("land", "lakes") else lines


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(here, "..", "data", "basemap.json"))
    ap.add_argument("--cache", default=os.path.join(here, ".ne_cache"))
    a = ap.parse_args()
    os.makedirs(a.cache, exist_ok=True)
    out = {k: build(k, load(v, a.cache)) for k, v in LAYERS.items()}
    out["source"] = "Natural Earth 1:50m (public domain), simplified"
    with open(a.out, "w") as f:
        json.dump(out, f, separators=(",", ":"))
    print({k: len(v) for k, v in out.items() if isinstance(v, list)}, os.path.getsize(a.out) // 1024, "KB")


if __name__ == "__main__":
    main()
