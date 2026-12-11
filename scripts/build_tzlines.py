#!/usr/bin/env python3
"""
Build data/tzlines.json.gz: time-zone boundary lines traced from the ~2.5 km time-zone raster (data/tz.bin.gz).

    python scripts/build_tzlines.py [--data data]

Boundaries are kept per pair of IANA zones (ocean "Etc/..." zones are ignored), so the browser can draw only the pairs whose
UTC offsets differ on the selected date(s). Cell-edge staircases are smoothed and simplified (about 1-2 km accuracy).
Output: {"pairs": [[zoneIndexA, zoneIndexB, [[lat, lon, lat, lon, ...], ...]], ...]}.
"""
import argparse
import gzip
import json
import os
from collections import defaultdict

import numpy as np
from shapely.geometry import LineString


def load_raster(data):
    meta = json.load(open(os.path.join(data, "meta.json")))
    t = meta["tz"]
    raw = np.frombuffer(gzip.open(os.path.join(data, "tz.bin.gz")).read(), dtype=np.uint8 if t["dtype"] == "u1" else "<u2")
    r = raw.reshape(t["nlat"], t["nlon"]).copy()
    if t.get("vdelta"):
        np.bitwise_xor.accumulate(r, axis=0, out=r)
    return t, r


def smooth(pts, closed, w=7):
    """Moving average of a polyline (keeps end points of open lines fixed)."""
    n = len(pts)
    if n < w + 2:
        return pts
    k = w // 2
    if closed:
        ext = np.vstack([pts[-k - 1:-1], pts, pts[1:k + 1]])
        out = np.stack([np.convolve(ext[:, d], np.ones(w) / w, mode="valid") for d in (0, 1)], axis=1)
        return out
    ext = np.vstack([np.repeat(pts[:1], k, 0), pts, np.repeat(pts[-1:], k, 0)])
    out = np.stack([np.convolve(ext[:, d], np.ones(w) / w, mode="valid") for d in (0, 1)], axis=1)
    out[0], out[-1] = pts[0], pts[-1]
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data"))
    a = ap.parse_args()
    t, R = load_raster(a.data)
    nlat, nlon, res, lat0, lon0 = t["nlat"], t["nlon"], t["res"], t["lat0"], t["lon0"]
    zones = t["zones"]
    land = np.array([not z.startswith("Etc/") for z in zones] + [False] * (256 - len(zones)))
    W = nlon + 1                                       # corner grid is (nlat+1) x (nlon+1)

    segs = []                                          # (lo, hi, v1, v2)
    # vertical edges between (i,j) and (i,j+1): along corner column j+1 from row i to i+1
    A, B = R[:, :-1], R[:, 1:]
    ii, jj = np.nonzero((A != B) & land[A] & land[B])
    segs.append((np.minimum(A[ii, jj], B[ii, jj]), np.maximum(A[ii, jj], B[ii, jj]), ii * W + jj + 1, (ii + 1) * W + jj + 1))
    # horizontal edges between (i,j) and (i+1,j): along corner row i+1 from col j to j+1
    A, B = R[:-1, :], R[1:, :]
    ii, jj = np.nonzero((A != B) & land[A] & land[B])
    segs.append((np.minimum(A[ii, jj], B[ii, jj]), np.maximum(A[ii, jj], B[ii, jj]), (ii + 1) * W + jj, (ii + 1) * W + jj + 1))
    lo = np.concatenate([s[0] for s in segs]); hi = np.concatenate([s[1] for s in segs])
    v1 = np.concatenate([s[2] for s in segs]); v2 = np.concatenate([s[3] for s in segs])
    print("boundary edges:", len(lo))

    order = np.lexsort((hi, lo))
    lo, hi, v1, v2 = lo[order], hi[order], v1[order], v2[order]
    key = lo.astype(np.int32) * 256 + hi
    cuts = np.flatnonzero(np.diff(key)) + 1
    starts = np.concatenate([[0], cuts]); ends = np.concatenate([cuts, [len(key)]])

    pairs = []
    total_pts = 0
    for s, e in zip(starts, ends):
        adj = defaultdict(list)
        for p, q in zip(v1[s:e].tolist(), v2[s:e].tolist()):
            adj[p].append(q); adj[q].append(p)
        used = set()

        def walk(start):
            line = [start]; cur = start
            while True:
                nxt = None
                for q in adj[cur]:
                    if (min(cur, q), max(cur, q)) not in used:
                        nxt = q; break
                if nxt is None:
                    break
                used.add((min(cur, nxt), max(cur, nxt))); line.append(nxt); cur = nxt
            return line

        chains = []
        for v in [v for v, nb in adj.items() if len(nb) != 2]:          # open ends and junctions first
            while any((min(v, q), max(v, q)) not in used for q in adj[v]):
                chains.append((walk(v), False))
        for v in list(adj):                                              # then closed loops
            if any((min(v, q), max(v, q)) not in used for q in adj[v]):
                chains.append((walk(v), True))

        out = []
        for line, closed in chains:
            arr = np.array([(c // W, c % W) for c in line], dtype=float)   # (row, col) corner coordinates
            if len(arr) < 3:
                continue
            closed = closed and np.array_equal(arr[0], arr[-1])
            arr = smooth(arr, closed)
            ls = LineString(arr[:, ::-1]).simplify(0.35, preserve_topology=False)
            xy = np.array(ls.coords)                                       # (col, row)
            if len(xy) < 2:
                continue
            lat = lat0 - xy[:, 1] * res; lon = lon0 + xy[:, 0] * res
            flat = np.round(np.stack([lat, lon], 1), 3).ravel().tolist()
            out.append(flat); total_pts += len(flat) // 2
        if out:
            pairs.append([int(lo[s]), int(hi[s]), out])
    print("zone pairs:", len(pairs), "points:", total_pts)
    p = os.path.join(a.data, "tzlines.json.gz")
    with gzip.open(p, "wt", compresslevel=9) as f:
        json.dump({"pairs": pairs}, f, separators=(",", ":"))
    print(p, os.path.getsize(p) // 1024, "KB")


if __name__ == "__main__":
    main()
