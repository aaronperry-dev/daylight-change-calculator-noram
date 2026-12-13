#!/usr/bin/env python3
"""
Build the files behind the region names and the detailed borders (Natural Earth 1:10m, public domain).

  data/regions.bin.gz   uint8 region-id raster (0 = water / none), vertical-XOR delta, gzip
  data/regions.json.gz  raster definition, region names, and country label points for the whole world
  data/detail.json.gz   1:10m coastline, lakes, state/province lines and borders for the data domain (+ Antarctica)

Regions are states / provinces for the United States, Canada and Mexico, and whole countries elsewhere.

    python scripts/build_admin.py [--data data] [--cache scripts/.ne_cache]

Needs: pip install numpy shapely
"""
import argparse
import gzip
import json
import os
import urllib.request

import numpy as np
import shapely
from shapely.geometry import box, shape

BASE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/"
SUBDIVIDED = {"USA", "CAN", "MEX"}
LON0, LON1, LAT0, LAT1 = -170.0, -30.0, 5.0, 84.0      # covers the 10-80N, 165-35W data domain with a margin
RES = 0.025                                            # raster cell (about 2.5 km, like the time-zone raster)
LINES = {
    "coast": "ne_10m_coastline",
    "lakes": "ne_10m_lakes",
    "states": "ne_10m_admin_1_states_provinces_lines",
    "borders": "ne_10m_admin_0_boundary_lines_land",
}
SHORT = {"United States of America": "United States", "Dominican Republic": "Dominican Rep."}


def load(name, cache):
    path = os.path.join(cache, name + ".geojson")
    if not os.path.exists(path):
        urllib.request.urlretrieve(BASE + name + ".geojson", path)
    with open(path, encoding="utf-8") as f:
        return json.load(f)["features"]


def clean(geom):
    g = shape(geom)
    return g if g.is_valid else shapely.make_valid(g)


def parts(g, kind):
    if g.is_empty:
        return
    if g.geom_type == kind:
        yield g
    elif hasattr(g, "geoms"):
        for p in g.geoms:
            yield from parts(p, kind)


def rasterise(geoms):
    nlon, nlat = round((LON1 - LON0) / RES), round((LAT1 - LAT0) / RES)
    out = np.zeros((nlat, nlon), np.uint8)
    lons = LON0 + (np.arange(nlon) + 0.5) * RES
    lats = LAT1 - (np.arange(nlat) + 0.5) * RES
    for rid, geom in geoms:
        for poly in parts(geom, "Polygon"):
            x0, y0, x1, y1 = poly.bounds
            j0, j1 = max(0, int((x0 - LON0) / RES)), min(nlon, int((x1 - LON0) / RES) + 2)
            i0, i1 = max(0, int((LAT1 - y1) / RES)), min(nlat, int((LAT1 - y0) / RES) + 2)
            if j0 >= j1 or i0 >= i1:
                continue
            xx, yy = np.meshgrid(lons[j0:j1], lats[i0:i1])
            inside = shapely.contains_xy(poly, xx, yy)
            out[i0:i1, j0:j1][inside] = rid
    return out


def pack(line):
    """[x0, y0, dx1, dy1, ...] in thousandths of a degree."""
    q = np.rint(np.asarray(line.coords) * 1000).astype(np.int64)
    q[1:] -= q[:-1].copy()
    return q.ravel().tolist()


def build_lines(features):
    domain = box(LON0, LAT0, LON1, LAT1)
    out = []
    for f in features:
        if not f["geometry"]:
            continue
        g = clean(f["geometry"])
        if g.geom_type in ("Polygon", "MultiPolygon"):
            g = g.boundary
        g = g.intersection(domain)
        if g.is_empty:
            continue
        g = shapely.segmentize(shapely.simplify(g, 0.004), 0.25)
        for line in parts(g, "LineString"):
            if len(line.coords) > 1 and line.length > 0.02:
                out.append(pack(line))
        for ring in parts(g, "LinearRing"):
            if ring.length > 0.02:
                out.append(pack(ring))
    return out


def dump(path, obj):
    with open(path, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=9, mtime=0) as f:
        f.write(json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=os.path.join(here, "..", "data"))
    ap.add_argument("--cache", default=os.path.join(here, ".ne_cache"))
    a = ap.parse_args()
    os.makedirs(a.cache, exist_ok=True)

    admin0 = load("ne_10m_admin_0_countries", a.cache)
    admin1 = load("ne_10m_admin_1_states_provinces", a.cache)
    domain = box(LON0, LAT0, LON1, LAT1)
    regions, geoms, world = [], [], []

    def add(info, geom):
        regions.append(info)
        geoms.append((len(regions), geom))

    names = {}
    for f in admin0:
        p = f["properties"]
        name = SHORT.get(p["NAME_LONG"], p["NAME_LONG"])
        names[p["ADM0_A3"]] = name
        world.append([name, round(p["LABEL_Y"], 2), round(p["LABEL_X"], 2), p["LABELRANK"]])
        if p["ADM0_A3"] not in SUBDIVIDED:
            g = clean(f["geometry"])
            if g.intersects(domain):
                add({"n": name, "c": name}, g)
    for f in admin1:
        p = f["properties"]
        if p["adm0_a3"] in SUBDIVIDED and p["name"]:
            country = names[p["adm0_a3"]]
            add({"n": p["name"], "c": country, "k": p.get("postal") or ""}, clean(f["geometry"]))
    assert len(regions) < 256, len(regions)

    ids = rasterise(geoms)
    delta = ids.copy()
    delta[1:] ^= ids[:-1]
    with open(os.path.join(a.data, "regions.bin.gz"), "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=9, mtime=0) as f:
        f.write(delta.tobytes())
    dump(os.path.join(a.data, "regions.json.gz"), {
        "grid": {"lat1": LAT1, "lon0": LON0, "res": RES, "nlat": ids.shape[0], "nlon": ids.shape[1]},
        "regions": regions, "countries": world})
    detail = {k: build_lines(load(v, a.cache)) for k, v in LINES.items()}
    # Antarctica's outline, for the globe (the flat map's basemap stops at 60S)
    ice = next(clean(f["geometry"]) for f in admin0 if f["properties"]["ADM0_A3"] == "ATA")
    detail["antarctica"] = [pack(p.exterior) for p in parts(shapely.simplify(ice, 0.2), "Polygon") if p.area > 1]
    dump(os.path.join(a.data, "detail.json.gz"), detail)
    for n in ("regions.bin.gz", "regions.json.gz", "detail.json.gz"):
        print(n, os.path.getsize(os.path.join(a.data, n)) // 1024, "KB")
    print(len(regions), "regions")


if __name__ == "__main__":
    main()
