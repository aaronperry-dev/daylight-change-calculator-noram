#!/usr/bin/env python3
"""
Independent sanity check of the generated grids.

Compares the stored PyEphem rise/set offsets with an independent implementation of Meeus' low-precision
Sun (Astronomical Algorithms ch. 25; Sun's centre at -50' = USNO upper limb + 34' refraction).
Expect differences of well under a minute away from the polar regions.

    python scripts/crosscheck.py [data_dir] [year] [MMDD ...]
"""
import gzip
import json
import math
import os
import sys

import numpy as np


def load_day(data_dir, year, mmdd, meta):
    raw = gzip.decompress(open(os.path.join(data_dir, str(year), f"{mmdd}.bin.gz"), "rb").read())
    g = meta["grid"]
    n = g["nlat"] * g["nlon"]
    D = np.frombuffer(raw, dtype="<i4")
    out = []
    for k in range(2):
        A = D[k * n:(k + 1) * n].reshape(g["nlat"], g["nlon"]).astype(np.int64)
        out.append(np.cumsum(A, axis=1))
    return out  # R, S in 0.01 min


def _sun(jd):
    """Meeus (Astronomical Algorithms, ch. 25) low-precision Sun: declination (rad) and equation of time (min)."""
    T = (jd - 2451545.0) / 36525.0
    L0 = (280.46646 + 36000.76983 * T + 0.0003032 * T * T) % 360
    M = math.radians((357.52911 + 35999.05029 * T - 0.0001537 * T * T) % 360)
    C = ((1.914602 - 0.004817 * T - 0.000014 * T * T) * math.sin(M) + (0.019993 - 0.000101 * T) * math.sin(2 * M)
         + 0.000289 * math.sin(3 * M))
    om = math.radians(125.04 - 1934.136 * T)
    lam = math.radians(L0 + C - 0.00569 - 0.00478 * math.sin(om))
    eps = math.radians(23.439291 - 0.0130042 * T + 0.00256 * math.cos(om))
    ra = math.degrees(math.atan2(math.cos(eps) * math.sin(lam), math.cos(lam)))
    dec = math.asin(math.sin(eps) * math.sin(lam))
    eqt = 4 * (((L0 - 0.0057183 - ra) + 180) % 360 - 180)
    return dec, eqt


def reference(lat, lon, year, month, day):
    """Independent (non-PyEphem) rise/set offsets in minutes from nominal local mean noon, or None if polar."""
    import datetime as dt
    jd_noon = (dt.date(year, month, day) - dt.date(2000, 1, 1)).days + 2451544.5 + (720 - 4 * lon) / 1440.0
    la, out = math.radians(lat), []
    for sign in (-1, 1):                                    # rise, set
        t = jd_noon
        for _ in range(4):                                  # iterate: evaluate the Sun at the event time itself
            dec, eqt = _sun(t)
            c = (math.sin(math.radians(-50 / 60)) - math.sin(la) * math.sin(dec)) / (math.cos(la) * math.cos(dec))
            if abs(c) >= 1:
                return None
            ha = math.degrees(math.acos(c))
            off = sign * 4 * ha - eqt
            t = jd_noon + off / 1440.0
        out.append(off)
    return tuple(out)


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    data_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, "..", "data")
    meta = json.load(open(os.path.join(data_dir, "meta.json")))
    year = int(sys.argv[2]) if len(sys.argv) > 2 else meta["years"][0]
    days = sys.argv[3:] or ["0101", "0321", "0621", "0820", "0922", "1221"]
    g, unit = meta["grid"], meta["unitMin"]
    worst = 0.0
    for mmdd in days:
        R, S = load_day(data_dir, year, mmdd, meta)
        errs = []
        for lat in range(10, 81, 10):
            i = int(round((g["latStart"] - lat) / -g["latStep"]))
            for lon in (-160, -120, -80, -40):
                j = int(round((lon - g["lonStart"]) / g["lonStep"]))
                ref = reference(lat, lon, year, int(mmdd[:2]), int(mmdd[2:]))
                if ref is None or abs(R[i, j]) >= abs(meta["PD"]) // 2:
                    continue
                errs += [abs(R[i, j] * unit - ref[0]), abs(S[i, j] * unit - ref[1])]
        w = max(errs)
        worst = max(worst, w)
        print(f"{year}-{mmdd}: {len(errs)} samples, max |PyEphem - Meeus| = {w:.2f} min, mean = {np.mean(errs):.2f} min")
    print("OK" if worst < 1.0 else "CHECK: larger than expected")


if __name__ == "__main__":
    main()
