#!/usr/bin/env python3
"""
Build data/basemap.json.gz: a vector basemap of the WHOLE WORLD north of 60S (land, lakes, coastline, state/province
lines, country borders) for the Lambert map, from Natural Earth 1:50m (public domain) - the same 50m layers the
CartoPy notebook uses. The gridded sun data covers North America only; the basemap shows the rest of the world.

    python scripts/build_basemap.py [--out data/basemap.json.gz]

Needs: pip install shapely
Lines are simplified, then re-segmentised (<= 0.5 deg) so that long straight lat/lon segments (e.g. the 49th parallel)
follow the curved Lambert grid instead of cutting corners.
"""
import argparse
import gzip
import json
import os
import urllib.request

import shapely
from shapely import affinity
from shapely.geometry import box, shape

BASE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/"
LAYERS = {
    "land": "ne_50m_land",
    "lakes": "ne_50m_lakes",
    "coast": "ne_50m_coastline",
    "states": "ne_50m_admin_1_states_provinces_lines",
    "borders": "ne_50m_admin_0_boundary_lines_land",
}
CLIP = box(-180, -60, 180, 89.9)    # whole world except the far south (a Lambert cone explodes toward the S pole)
CUT = 84.0                          # antimeridian of the projection (central meridian 96W + 180)
WEST = box(-180, -60, CUT, 89.9)
EAST = box(CUT, -60, 180, 89.9)
SIMPLIFY = 0.02                     # degrees
SEGMENT = 0.5                       # degrees


def load(name, cache):
    path = os.path.join(cache, name + ".geojson")
    if not os.path.exists(path):
        urllib.request.urlretrieve(BASE + name + ".geojson", path)
    return json.load(open(path))


def rings(poly):
    out = [[[round(x, 2), round(y, 2)] for x, y in poly.exterior.coords]]
    for h in poly.interiors:
        out.append([[round(x, 2), round(y, 2)] for x, y in h.coords])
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
        g = shapely.segmentize(g, SEGMENT)
        # Lambert cone is centred on 96W, so it is cut along 84E: split there and move the eastern part (84E-180E, i.e. Russia's
        # far east, Asia, the western Aleutians) beside Alaska as longitudes -276..-180.
        west = g.intersection(WEST)
        east = affinity.translate(g.intersection(EAST), xoff=-360)
        for part in (west, east):
            if not part.is_empty:
                geoms.append(part)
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
            lines.append([[round(x, 2), round(y, 2)] for x, y in g.coords])
        elif hasattr(g, "geoms"):
            stack.extend(g.geoms)
    return polys if kind in ("land", "lakes") else lines


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(here, "..", "data", "basemap.json.gz"))
    ap.add_argument("--cache", default=os.path.join(here, ".ne_cache"))
    a = ap.parse_args()
    os.makedirs(a.cache, exist_ok=True)
    out = {k: build(k, load(v, a.cache)) for k, v in LAYERS.items()}
    out["source"] = "Natural Earth 1:50m (public domain), simplified"
    with gzip.open(a.out, "wt", compresslevel=9) as f:
        json.dump(out, f, separators=(",", ":"))
    print({k: len(v) for k, v in out.items() if isinstance(v, list)}, os.path.getsize(a.out) // 1024, "KB")


if __name__ == "__main__":
    main()
