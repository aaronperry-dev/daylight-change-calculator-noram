#!/usr/bin/env python3
"""
Generate gridded sunrise / sunset data with PyEphem for the daylight-change dashboard.

Conventions (match the U.S. Naval Observatory definition of sunrise/sunset):
  * Sun's UPPER LIMB on the horizon, standard refraction of 34 arc-minutes.
    In PyEphem that is: observer.pressure = 0, observer.horizon = '-0:34',
    use_center=False  (=> altitude of the Sun's centre = -50').
  * Sea-level observer, no terrain.

For every grid cell and every calendar day this script stores
    rise_offset, set_offset  = (event time - nominal local mean solar noon), in 0.01 min
where nominal local mean solar noon = 12:00 UTC - longitude/15 h.
Storing offsets from that reference (instead of absolute UTC) keeps the numbers small,
smooth in longitude, and compressible.  The browser adds the time-zone / DST offset
(from the IANA tz database via Intl) to turn them into local clock times.

Polar day / polar night are stored as sentinels (+1e7 / -1e7).

Domain: North America, lat 10N-80N, lon 165W-35W (extent [-165, -35, 10, 80]).  Sunrise/sunset vary smoothly (hundreds of km), so they are
stored on a coarse grid (0.25 deg lat x 5 deg lon) and interpolated by the browser.  Only time-zone / DST borders
vary at ~2.5 km, so those are rasterised separately on a ~2.5 km grid (tz.bin.gz).

Output (under --out):
    meta.json                      grid definitions, years, zone list, equinox/solstice times
    tz.bin.gz                      ~2.5 km IANA-zone index raster (uint8/uint16, vertical-XOR delta, gzip)
    <year>/<MMDD>.bin.gz           int32 [rise grid | set grid], lon-delta encoded, gzip

Usage:
    python generate_data.py --years 2025 2026 --out ../data
    python generate_data.py --years 2026 --days 0820 0922 --out /tmp/test     # quick test
"""
import argparse
import datetime as dt
import gzip
import json
import math
import os
import sys
import time
from multiprocessing import Pool

import ephem
import numpy as np

# ---------------------------------------------------------------- grid definition
LAT_TOP, LAT_BOTTOM = 80.0, 10.0       # North America domain (same extent as the Lambert notebook)
LON_W, LON_E = -165.0, -35.0
LAT_STEP = 0.25                        # degrees, rows run north -> south
LON_STEP = 5.0                         # degrees, columns run west -> east (field is ~linear in longitude)
LATS = np.arange(LAT_TOP, LAT_BOTTOM - 1e-9, -LAT_STEP)
LONS = np.arange(LON_W, LON_E + 1e-9, LON_STEP)
NLAT, NLON = len(LATS), len(LONS)

UNIT_MIN = 0.01     # stored resolution in minutes (0.6 s)
PD, PN = 10_000_000, -10_000_000  # sentinels: sun never sets / never rises

TZ_COARSE = 0.25    # degrees; coarse pass of the time zone raster
TZ_BLOCK = 11       # fine cells per coarse cell -> 0.25/11 deg = 2.53 km


# ---------------------------------------------------------------- core computation
def _events(obs, sun, noon):
    """Return (rise_jd, set_jd) for the solar day around `noon`, or a sentinel string."""
    obs.date = noon
    try:
        r = obs.previous_rising(sun, use_center=False)
        s = obs.next_setting(sun, use_center=False)
        if 0.0 < (s - r) < 1.0 and r <= noon + 0.25 and s >= noon - 0.25:
            return r, s
    except ephem.AlwaysUpError:
        return "PD"
    except ephem.NeverUpError:
        return "PN"
    # Ambiguous (e.g. Sun rises only after the nominal noon near the polar-night edge):
    # re-anchor on the actual solar transit of this local day.
    try:
        obs.date = noon - 0.5
        tr = obs.next_transit(sun)
        obs.date = tr
        r = obs.previous_rising(sun, use_center=False)
        s = obs.next_setting(sun, use_center=False)
        return r, s
    except ephem.AlwaysUpError:
        return "PD"
    except ephem.NeverUpError:
        return "PN"


def day_grids(date):
    """Return (rise, set) int16 arrays [NLAT, NLON] for one calendar date (UTC-noon based)."""
    sun = ephem.Sun()
    obs = ephem.Observer()
    obs.pressure = 0
    obs.horizon = "-0:34"
    obs.elevation = 0
    jd_noon_utc = ephem.Date(date.strftime("%Y/%m/%d 12:00:00"))
    scale = 1440.0 / UNIT_MIN  # days -> 0.1 min
    R = np.empty((NLAT, NLON), np.int32)
    S = np.empty((NLAT, NLON), np.int32)
    for i, lat in enumerate(LATS):
        obs.lat = math.radians(lat)
        for j, lon in enumerate(LONS):
            obs.lon = math.radians(lon)
            noon = jd_noon_utc - lon / 360.0
            res = _events(obs, sun, noon)
            if res == "PD":
                R[i, j] = S[i, j] = PD
            elif res == "PN":
                R[i, j] = S[i, j] = PN
            else:
                r, s = res
                R[i, j] = int(round((r - noon) * scale))
                S[i, j] = int(round((s - noon) * scale))
    return R, S


def encode(R, S):
    """lon-delta encode (first column raw), int32 little-endian -> gzip bytes."""
    out = []
    for A in (R, S):
        A32 = A.astype(np.int32)
        D = A32.copy()
        D[:, 1:] = np.diff(A32, axis=1)
        out.append(D.astype("<i4").tobytes())
    return gzip.compress(b"".join(out), compresslevel=9, mtime=0)


def work(args):
    year, month, day, out = args
    date = dt.date(year, month, day)
    path = os.path.join(out, str(year), f"{month:02d}{day:02d}.bin.gz")
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return path, 0.0
    t0 = time.time()
    R, S = day_grids(date)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".tmp", "wb") as f:
        f.write(encode(R, S))
    os.replace(path + ".tmp", path)
    return path, time.time() - t0


# ---------------------------------------------------------------- time zone raster (~2.5 km)
def build_tz_grid(out):
    """Hierarchical rasterisation: coarse 0.25 deg pass, then full ~2.5 km resolution only where zones change."""
    from timezonefinder import TimezoneFinder

    tf = TimezoneFinder(in_memory=True)
    names, index = [], {}

    def zid(lat, lon):
        z = tf.timezone_at(lat=lat, lng=lon)
        if z is None:  # open ocean fallback: nautical zone from longitude
            h = int(round(lon / 15.0))
            z = "Etc/GMT" if h == 0 else f"Etc/GMT{'-' if h > 0 else '+'}{abs(h)}"
        k = index.get(z)
        if k is None:
            k = index[z] = len(names)
            names.append(z)
        return k

    B, res = TZ_BLOCK, TZ_COARSE / TZ_BLOCK
    nci, ncj = int(round((LAT_TOP - LAT_BOTTOM) / TZ_COARSE)), int(round((LON_E - LON_W) / TZ_COARSE))
    coarse = np.empty((nci, ncj), np.int32)
    for ci in range(nci):
        lat = LAT_TOP - (ci + 0.5) * TZ_COARSE
        for cj in range(ncj):
            coarse[ci, cj] = zid(lat, LON_W + (cj + 0.5) * TZ_COARSE)
    P = np.pad(coarse, 1, mode="edge")
    bnd = np.zeros_like(coarse, dtype=bool)
    for di in (-1, 0, 1):
        for dj in (-1, 0, 1):
            bnd |= P[1 + di:1 + di + nci, 1 + dj:1 + dj + ncj] != coarse
    fine = np.repeat(np.repeat(coarse, B, axis=0), B, axis=1).astype(np.uint16)
    print(f"tz raster {fine.shape[1]} x {fine.shape[0]}; refining {int(bnd.sum())} of {bnd.size} coarse cells", flush=True)
    for ci, cj in zip(*np.nonzero(bnd)):
        for a in range(B):
            lat = LAT_TOP - (ci * B + a + 0.5) * res
            for b in range(B):
                fine[ci * B + a, cj * B + b] = zid(lat, LON_W + (cj * B + b + 0.5) * res)
    dtype = "u1" if len(names) < 256 else "u2"
    arr = fine.astype(np.uint8 if dtype == "u1" else np.uint16)
    delta = arr.copy()
    delta[1:] = arr[1:] ^ arr[:-1]          # vertical XOR delta: mostly zeros -> tiny after gzip
    with open(os.path.join(out, "tz.bin.gz"), "wb") as f:
        f.write(gzip.compress(delta.astype("<" + dtype).tobytes(), compresslevel=9, mtime=0))
    return {"res": res, "lat0": LAT_TOP, "lon0": LON_W, "nlat": int(arr.shape[0]), "nlon": int(arr.shape[1]),
            "dtype": dtype, "vdelta": True, "zones": names}


# ---------------------------------------------------------------- astronomical events
def season_events(year):
    d = ephem.Date(f"{year}/1/1")
    ev = {}
    for _ in range(4):
        e = ephem.next_equinox(d)
        s = ephem.next_solstice(d)
        for nm, v in (("equinox", e), ("solstice", s)):
            dtv = ephem.Date(v).datetime()
            if dtv.year == year:
                key = {(3, "equinox"): "March Equinox", (9, "equinox"): "September Equinox",
                       (6, "solstice"): "June Solstice", (12, "solstice"): "December Solstice"}[(dtv.month, nm)]
                ev[key] = dtv.strftime("%Y-%m-%dT%H:%MZ")
        d = ephem.Date(max(e, s) + 1)
    return ev


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--years", type=int, nargs="+", default=[dt.date.today().year])
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "data"))
    ap.add_argument("--days", nargs="*", help="optional MMDD subset (for testing)")
    ap.add_argument("--workers", type=int, default=os.cpu_count() or 1)
    ap.add_argument("--skip-tz", action="store_true")
    ap.add_argument("--rebuild-tz", action="store_true")
    args = ap.parse_args()
    out = os.path.abspath(args.out)
    os.makedirs(out, exist_ok=True)

    jobs = []
    for y in args.years:
        d = dt.date(y, 1, 1)
        while d.year == y:
            if not args.days or f"{d.month:02d}{d.day:02d}" in args.days:
                jobs.append((y, d.month, d.day, out))
            d += dt.timedelta(days=1)

    t0 = time.time()
    with Pool(args.workers) as pool:
        for n, (path, dtm) in enumerate(pool.imap_unordered(work, jobs), 1):
            if n % 10 == 0 or n == len(jobs):
                el = time.time() - t0
                print(f"[{n}/{len(jobs)}] {el:6.0f}s  eta {el / n * (len(jobs) - n):6.0f}s  {os.path.basename(path)}",
                      flush=True)

    meta_path = os.path.join(out, "meta.json")
    meta = json.load(open(meta_path)) if os.path.exists(meta_path) else {}
    tz_ok = bool(meta.get("tz", {}).get("lat0") is not None and os.path.exists(os.path.join(out, "tz.bin.gz")))
    if not args.skip_tz and (args.rebuild_tz or not tz_ok):
        print("building time zone raster ...", flush=True)
        meta["tz"] = build_tz_grid(out)
        with open(meta_path, "w") as f:                    # tzlines needs the new meta/raster on disk
            json.dump(meta, f, separators=(",", ":"))
        import subprocess
        subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "build_tzlines.py"), "--data", out], check=False)
    years = sorted(set(meta.get("years", [])) | set(args.years))
    meta.update({
        "domain": {"latN": LAT_TOP, "latS": LAT_BOTTOM, "lonW": LON_W, "lonE": LON_E},
        "grid": {"latStart": float(LATS[0]), "latStep": -LAT_STEP, "nlat": NLAT,
                 "lonStart": float(LONS[0]), "lonStep": LON_STEP, "nlon": NLON},
        "unitMin": UNIT_MIN, "PD": PD, "PN": PN,
        "horizon": "USNO: upper limb, 34' refraction (centre at -50')",
        "years": years,
        "events": {str(y): season_events(y) for y in range(min(years), max(years) + 2)},
        "generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
        "pyephem": ephem.__version__,
    })
    with open(meta_path, "w") as f:
        json.dump(meta, f, separators=(",", ":"))
    print("done", round(time.time() - t0), "s")


if __name__ == "__main__":
    sys.exit(main())
