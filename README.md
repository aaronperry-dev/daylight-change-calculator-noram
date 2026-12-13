# Daylight Change Explorer

Pan/zoom map of **daylight hours gained or lost between any two dates**, recreated from the static
"Total Daylight Hours Lost" plot as a GitHub Pages dashboard.

* Sunrise/sunset are computed with **PyEphem** for **North America (10°N–80°N, 165°W–35°W — the extent of the CartoPy notebook)** on a 0.25° × 5° grid for
  every day of 2025–2027, using the **U.S. Naval Observatory convention** (Sun's upper limb, 34′ refraction,
  i.e. `observer.pressure = 0`, `observer.horizon = '-0:34'`, `use_center=False`). These values vary smoothly over
  hundreds of km, so the browser interpolates them continuously instead of storing a ~2.5 km grid for every day.
* **~2.5 km time-zone raster:** the one thing that does change at kilometre scales is the time-zone / DST border, so
  those are rasterised at 0.25°/11 ≈ 2.5 km (5720 × 3080 cells, ~90 KB gzipped) and looked up per pixel.
* **Two map types:** *Change between two dates* (daylight hours gained/lost, plus sunrise / sunset clock-time shifts) and
  *Sunrise / sunset on one day or solar event* (sunrise time, sunset time, length of day for any date, solstice or equinox).
  Presets cover today → next solstice/equinox, event-to-event spans, ±30 days, and the original plot; the single-day mode has
  Today / Tomorrow / each solstice and equinox. Regions where the Sun stays down (or up) all day are drawn grey (or pale yellow).
  Colours: default is the **Turbo** rainbow (value-direct: warm = higher). Also available: ColorBrewer Spectral (rainbow) and **ColorBrewer palettes chosen per product**: daylight lost → YlOrBr, gained → YlGnBu, mixed → BrBG (diverging);
  length of day → YlOrRd; sunrise time → PuBu; sunset time → OrRd; clock-time shifts → Oranges / Purples, or PuOr (diverging) when both signs occur.
  Colour classes break at round values (hour steps widen toward the Arctic) and contour lines follow the class edges; fixed hour bands (< 0.75 h … > 3.5 h) are also available.
* **Cities & towns** (about 40,000 GeoNames places: every place ≥ 1,000 people in the North America grid, ≥ 25,000 elsewhere)
  appear progressively as you zoom in, largest first with overlap avoidance; optionally each shows the map value.
  Built by `scripts/build_places.js` from the `all-the-cities` npm package (GeoNames, CC BY 4.0).
* **Time-zone boundaries** (`data/tzlines.json.gz`, built by `scripts/build_tzlines.py` from the 2.5 km raster) are drawn in purple only where
  clocks actually differ on the selected date(s); dashed = differs on only one of the two dates (a DST effect).
* **Hover tooltip:** moving the cursor shows the zone, UTC offset and the current local time there, the nearest labelled place,
  the active layer's value, and sunrise / sunset / daylight for the selected date(s). Click for a pinned popup.
* The browser draws the filled field, contour lines with labels, a legend and a viewport Max/Min box,
  and shows sunrise/sunset/daylight for both dates when you click anywhere on the map.
* **Time zones / DST:** daylight *duration* does not depend on clocks, so that layer is unaffected.
  The *Sunrise* and *Sunset clock-time shift* layers (and the click popup) apply each location's
  IANA time zone and DST rules, so a span that crosses a DST change shows the 1-hour step
  (e.g. 2026-10-31 → 2026-11-01 shows about −59 min over the U.S. and Canada, with crisp edges at the zone borders). Untick
  "Apply time zones & DST" to see the shift in mean solar time instead.

Everything is static: `index.html` + `assets/` + `data/`. Leaflet and MapLibre GL are vendored in `vendor/`.
The map uses a **Lambert Conformal Conic** projection like the notebook (central meridian 96°W, standard
parallels 33°/45°N, spherical), drawn in Leaflet with a custom CRS. The basemap (land, lakes, coastline, state/province
lines, borders) is a small vector file, `data/basemap.json.gz`, built from Natural Earth 1:50m for the **whole world** (north of 60°S; the sun grid itself is North America only; the Lambert cone is cut at 84°E, so eastern Russia, Asia and the western Aleutians are placed beside Alaska) by
`scripts/build_basemap.py` (needs `shapely`; the generated file is already committed). Colours are ColorBrewer classes (see above). No external tile servers are used.

## 3D globe

The dashboard opens on the 3D globe, framed on the lower 48 states with about half of Canada and half of Mexico; the home
button returns to that view and you can scroll out to see the whole globe. The *Flat map | 3D globe* switch (also the
globe button on the map) moves between the two. The globe shows the same field on a spinnable sphere
(`assets/globe.js`, MapLibre GL 5.24.1, loaded only when the globe is first opened). It uses the same basemap styles
as the flat map (Light, Green / blue, Dark). Drag to spin, scroll to zoom, right-drag or Ctrl-drag to tilt and rotate.
The sun data still covers North America only; the rest of the globe is plain basemap. *Download PNG* in this view
exports the globe as seen from the current angle; it takes longer than a flat-map export (about 20 s with software
graphics). The globe needs WebGL.

## State, province and country names

*State, province and country names* (under *Labels and lines*) labels the flat map, the globe and exports. Tooltips,
popups and zoomed-in exports also say which region is shown, and zoomed exports add a locator inset. Place names in the
extreme-value labels are taken from the same region and time zone as the point where possible.

The files behind this (`data/regions.bin.gz`, `data/regions.json.gz`, `data/detail.json.gz`: US states, Canadian
provinces and Mexican states, countries elsewhere, plus finer coastlines and borders for close zooms) are built from
Natural Earth 1:10m by `scripts/build_admin.py` (needs `shapely` and `numpy`):

```bash
python scripts/build_admin.py --data data --cache scripts/.ne_cache
```

## Deploy

1. Push this folder to a GitHub repo (e.g. `daylight-change-map`).
2. Settings → Pages → *Deploy from a branch* → `main` / `/ (root)`.
3. Open `https://<user>.github.io/daylight-change-map/`.

Local preview: `python3 -m http.server 8000` and open <http://localhost:8000>.

Shareable views: the URL hash stores dates, layer, time-zone toggle, basemap and flat-map position. A link always opens on
the globe start view.

## Regenerate / extend the data

```bash
pip install -r requirements.txt
python scripts/generate_data.py --years 2028 --out data      # ~1-2 min per year
python scripts/generate_data.py --years 2028 --out data --rebuild-tz   # only if time zone borders changed
```

`.github/workflows/update-data.yml` does this automatically on 1 December for the next year and can be
run manually with a list of years. Dates in a year that has no grid yet use the nearest generated year's
solar data (differences are small, a couple of minutes at the highest latitudes).

A ~2.5 km grid for the sunrise/sunset values themselves would be ~18 million cells per day (about a week of CPU time per
year and tens of GB) without adding any detail, which is why only the time-zone raster is that fine.

### Data format

| file | content |
| --- | --- |
| `data/meta.json` | domain, grid definitions, years, zone list, equinox/solstice times, PyEphem version |
| `data/tz.bin.gz` | `uint8` IANA-zone index raster, 7040 × 3520 (~2.5 km), vertical-XOR delta, gzip (zones from `timezonefinder`, built coarse-then-refine at zone borders; open ocean uses nautical zones) |
| `data/<year>/<MMDD>.bin.gz` | gzip of two `int32` grids (rise, set), north→south, west→east, **delta-encoded along longitude** |

Rise/set are stored as minutes × 100 relative to nominal local mean solar noon
(12:00 UTC − longitude/15 h); `±10 000 000` marks polar day / polar night.

## Validation

* `scripts/crosscheck.py` compares the stored grids with an independent Meeus solar-position implementation
  (no PyEphem): agreement within about 0.15 min (9 s) across the whole North America domain.
* `scripts/validate_usno.py` compares PyEphem against the USNO Astronomical Applications API for a set of
  cities and dates (needs internet access to `aa.usno.navy.mil`; run it locally).

## Credits

Data compiled and map created by Aaron Perry (aaronperry-dev.github.io). Generated using PyEphem.
Map libraries: [Leaflet](https://leafletjs.com) (BSD-2) and [MapLibre GL JS](https://maplibre.org) (BSD-3). Basemap: [Natural Earth](https://www.naturalearthdata.com) (public domain).
Places: [GeoNames](https://www.geonames.org) (CC BY 4.0). Colours: [ColorBrewer](https://colorbrewer2.org) (Cynthia Brewer, Apache-2.0) and the Turbo colormap (Google, Apache-2.0).

## Extremes markers

Red dots mark the highest and lowest values **over land** in the visible map area (ocean and lakes are excluded using the basemap polygons), labelled with the nearest place name and the value. If both round to the same value, one dot reads *Same across this area*. Toggle them under *Labels and lines*; with them off, a small box at the lower right gives the same two values. Far from any town the label reads e.g. "850 km N of Paramaribo, SR".

## Image export (300 DPI)

*Download PNG* at the bottom of the side panel draws a print layout at 300 DPI (metadata included): title and dates, a framed map with scale bar,
a colour bar with every class edge labelled, a symbol key, and a source and credit line. Page sizes: US Letter 3300 x 2550 px, Tabloid 5100 x 3300 px,
A4, or *Fit to map* (11 in wide, height follows the map). *Map area* chooses the whole gridded domain or the current view; *Automatic* uses the whole
domain unless you have zoomed in. Town names are limited to the data domain.
