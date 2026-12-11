# Daylight Change Explorer

Pan/zoom map of **daylight hours gained or lost between any two dates**, recreated from the static
"Total Daylight Hours Lost" plot as a GitHub Pages dashboard.

* Sunrise/sunset are computed with **PyEphem** on a global 1° (lat) × 2° (lon) grid for every day of
  2025 and 2026, using the **U.S. Naval Observatory convention** (Sun's upper limb, 34′ refraction,
  i.e. `observer.pressure = 0`, `observer.horizon = '-0:34'`, `use_center=False`).
* The browser draws the filled field, contour lines with labels, a legend and a viewport Max/Min box,
  and shows sunrise/sunset/daylight for both dates when you click anywhere on the map.
* **Time zones / DST:** daylight *duration* does not depend on clocks, so that layer is unaffected.
  The *Sunrise* and *Sunset clock-time shift* layers (and the click popup) apply each location's
  IANA time zone and DST rules, so a span that crosses a DST change shows the 1-hour step
  (e.g. 2026-10-31 → 2026-11-01 shows about −59 min over the U.S. and Canada). Untick
  "Apply time zones & DST" to see the shift in mean solar time instead.

Everything is static: `index.html` + `assets/` + `data/`. Leaflet is vendored in `vendor/`.
Basemap tiles come from CARTO / Esri / OpenStreetMap at runtime.

## Deploy

1. Push this folder to a GitHub repo (e.g. `daylight-change-map`).
2. Settings → Pages → *Deploy from a branch* → `main` / `/ (root)`.
3. Open `https://<user>.github.io/daylight-change-map/`.

Local preview: `python3 -m http.server 8000` and open <http://localhost:8000>.

Shareable views: the URL hash stores dates, layer, time-zone toggle, basemap and map position.

## Regenerate / extend the data

```bash
pip install -r requirements.txt
python scripts/generate_data.py --years 2027 --out data      # ~10 min per year on 2 cores
```

`.github/workflows/update-data.yml` does this automatically on 1 December for the next year and can be
run manually with a list of years. Dates in a year that has no grid yet use the nearest generated year's
solar data (differences are small, a couple of minutes at the highest latitudes).

### Data format

| file | content |
| --- | --- |
| `data/meta.json` | grid definition, years, zone list, equinox/solstice times, PyEphem version |
| `data/tz.bin.gz` | `uint16` IANA-zone index on a 0.5° grid (zones from `timezonefinder`; open ocean uses nautical zones) |
| `data/<year>/<MMDD>.bin.gz` | gzip of two `int32` grids (rise, set), north→south, west→east, **delta-encoded along longitude** |

Rise/set are stored as minutes × 100 relative to nominal local mean solar noon
(12:00 UTC − longitude/15 h); `±10 000 000` marks polar day / polar night. Each longitude is
evaluated for its own local calendar date, so there is a small step at the International Date Line.

## Validation

* `scripts/crosscheck.py` compares the stored grids with an independent Meeus solar-position implementation
  (no PyEphem): agreement within about 0.1 min (7 s) between 60°S and 60°N.
* `scripts/validate_usno.py` compares PyEphem against the USNO Astronomical Applications API for a set of
  cities and dates (needs internet access to `aa.usno.navy.mil`; run it locally).

## Credits

Data compiled and map created by Aaron Perry (aaronperry-dev.github.io). Generated using PyEphem.
Map libraries: [Leaflet](https://leafletjs.com) (BSD-2). Basemaps © OpenStreetMap contributors © CARTO / Esri.
