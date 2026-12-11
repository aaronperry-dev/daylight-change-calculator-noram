#!/usr/bin/env python3
"""
Compare PyEphem sunrise/sunset (USNO convention) with the U.S. Naval Observatory
Astronomical Applications API.  Needs internet access to aa.usno.navy.mil.

    python scripts/validate_usno.py
    python scripts/validate_usno.py --tol 1.5

USNO rounds to the minute, so differences of up to ~1 minute are expected.
"""
import argparse
import datetime as dt
import json
import math
import urllib.request
from zoneinfo import ZoneInfo

import ephem

SITES = [  # name, lat, lon, IANA zone
    ("Fryeburg, ME", 44.0167, -70.9786, "America/New_York"),
    ("Chicago, IL", 41.8781, -87.6298, "America/Chicago"),
    ("Seattle, WA", 47.6062, -122.3321, "America/Los_Angeles"),
    ("Miami, FL", 25.7617, -80.1918, "America/New_York"),
    ("Fairbanks, AK", 64.8378, -147.7164, "America/Anchorage"),
    ("Edmonton, AB", 53.5461, -113.4938, "America/Edmonton"),
]
DATES = ["2025-08-20", "2025-09-22", "2025-12-21", "2026-03-20", "2026-06-21"]


def pyephem_times(date, lat, lon, zone):
    d = dt.date.fromisoformat(date)
    z = ZoneInfo(zone)
    noon_local = dt.datetime(d.year, d.month, d.day, 12, tzinfo=z)
    obs = ephem.Observer()
    obs.pressure = 0
    obs.horizon = "-0:34"
    obs.lat, obs.lon = math.radians(lat), math.radians(lon)
    obs.date = ephem.Date(noon_local.astimezone(dt.timezone.utc).replace(tzinfo=None))
    sun = ephem.Sun()
    rise = obs.previous_rising(sun, use_center=False).datetime().replace(tzinfo=dt.timezone.utc).astimezone(z)
    sset = obs.next_setting(sun, use_center=False).datetime().replace(tzinfo=dt.timezone.utc).astimezone(z)
    return rise, sset, noon_local.utcoffset().total_seconds() / 3600


def usno_times(date, lat, lon, tz_hours):
    url = (f"https://aa.usno.navy.mil/api/rstt/oneday?date={date}&coords={lat:.4f},{lon:.4f}"
           f"&tz={tz_hours:g}&dst=false")
    with urllib.request.urlopen(url, timeout=30) as r:
        data = json.load(r)
    props = data.get("properties", data)
    props = props.get("data", props)
    out = {}
    for item in props.get("sundata", []):
        out[item["phen"]] = item["time"]
    return out.get("Rise"), out.get("Set")


def minutes(hhmm):
    h, m = hhmm.split(":")[:2]
    return int(h) * 60 + int(m)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tol", type=float, default=1.5, help="max accepted |difference| in minutes")
    args = ap.parse_args()
    worst = 0.0
    print(f"{'site':14s} {'date':10s} {'event':7s} {'PyEphem':>8s} {'USNO':>6s} {'diff(min)':>9s}")
    for name, lat, lon, zone in SITES:
        for date in DATES:
            rise, sset, off = pyephem_times(date, lat, lon, zone)
            u_rise, u_set = usno_times(date, lat, lon, off)
            for label, py, us in (("rise", rise, u_rise), ("set", sset, u_set)):
                if us is None:
                    print(f"{name:14s} {date} {label:7s} {py:%H:%M:%S} {'n/a':>6s}")
                    continue
                py_min = py.hour * 60 + py.minute + py.second / 60
                diff = py_min - minutes(us)
                worst = max(worst, abs(diff))
                print(f"{name:14s} {date} {label:7s} {py:%H:%M}    {us:>6s} {diff:9.2f}")
    print(f"\nlargest difference: {worst:.2f} min ->", "OK" if worst <= args.tol else "CHECK")


if __name__ == "__main__":
    main()
