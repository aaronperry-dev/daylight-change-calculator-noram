/* Daylight Change Explorer (North America, Lambert Conformal Conic)
 * Pan/zoom map of daylight hours gained/lost between two dates, built from PyEphem grids
 * (see scripts/generate_data.py).  Projection parameters follow the CartoPy notebook:
 * LambertConformal(central_longitude=-96, central_latitude=37.5, standard_parallels=(33, 45)).
 * Time-zone / DST handling uses a ~2.5 km zone raster plus the browser's IANA tz database (Intl).
 */
(() => {
  'use strict';

  // ------------------------------------------------------------------ helpers
  const $ = (id) => document.getElementById(id);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const pad = (n) => String(n).padStart(2, '0');

  const state = {
    mode: 'change',                          // 'change' = between two dates, 'day' = one day / solar event
    a: '2025-08-20', b: '2025-09-22',        // default reproduces the original plot
    day: '',                                 // single-day mode date (defaults to today)
    layer: 'daylight', tz: true, style: 'light', scheme: 'bins', ramp: 'turbo',
    places: true, placeVals: false, regions: true, view: 'map', tzLines: true, hover: true, ext: true,
    lines: true, labels: true, cities: false, density: 0, opacity: 1,
  };

  let meta, NLAT, NLON, NC, LAT0, LATSTEP, LON0, LONSTEP, UNIT, PD, PN, DOM;
  let tzIdx, tzNLON, tzNLAT, tzRes, tzLat0, tzLon0, zones, zoneAtGrid;
  const dayCache = new Map();
  let dayA, dayB, field, lineSets = [], basemap;
  let map, fieldLayer, linesGroup, labelGroup, tzGroup, landGroup, lakeGroup, coastGroup, stateGroup, borderGroup;

  // ------------------------------------------------------------------ Lambert conformal conic (spherical)
  const LCC = (() => {
    const R = 6371000, D = Math.PI / 180, P1 = 33 * D, P2 = 45 * D, P0 = 37.5 * D, L0 = -96 * D;
    const n = Math.log(Math.cos(P1) / Math.cos(P2)) / Math.log(Math.tan(Math.PI / 4 + P2 / 2) / Math.tan(Math.PI / 4 + P1 / 2));
    const F = Math.cos(P1) * Math.pow(Math.tan(Math.PI / 4 + P1 / 2), n) / n;
    const rho = (phi) => R * F / Math.pow(Math.tan(Math.PI / 4 + phi / 2), n);
    const RHO0 = rho(P0);
    return {
      project(ll) {
        const phi = clamp(ll.lat, -89.5, 89.5) * D, r = rho(phi), th = n * (ll.lng * D - L0);
        return L.point(r * Math.sin(th), RHO0 - r * Math.cos(th));
      },
      inverse(x, y, out) {                 // metres -> [lat, lon] (degrees), allocation-free
        const dy = RHO0 - y, r = Math.hypot(x, dy), th = Math.atan2(x, dy);
        out[0] = (2 * Math.atan(Math.pow(R * F / r, 1 / n)) - Math.PI / 2) / D;
        out[1] = (L0 + th / n) / D;
      },
      unproject(pt) { const o = [0, 0]; this.inverse(pt.x, pt.y, o); return L.latLng(o[0], o[1]); },
      bounds: null,
    };
  })();
  const RES0 = 20000;                      // metres per pixel at zoom 0
  const LCC_CRS = L.Util.extend({}, L.CRS, {
    code: 'LCC:NA', projection: LCC,
    transformation: new L.Transformation(1 / RES0, 0, -1 / RES0, 0),
    scale: (z) => Math.pow(2, z), zoom: (s) => Math.log(s) / Math.LN2, infinite: true,
    distance(a, b) { return this.project(a).distanceTo(this.project(b)); },
  });

  // ------------------------------------------------------------------ status toast
  let statusTimer;
  function toast(msg, err = false, ms = 2500) {
    const el = $('status');
    el.textContent = msg; el.className = 'show' + (err ? ' err' : '');
    clearTimeout(statusTimer);
    if (ms) statusTimer = setTimeout(() => { el.className = ''; }, ms);
  }

  // ------------------------------------------------------------------ colour maps: ColorBrewer (colorbrewer2.org) palettes only
  // Sequential palettes (9 classes) for one-signed quantities, diverging palettes (11 classes) when a field has both signs.
  const hex2rgb = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  const CB = {
    YlOrBr: ['#ffffe5', '#fff7bc', '#fee391', '#fec44f', '#fe9929', '#ec7014', '#cc4c02', '#993404', '#662506'],
    YlGnBu: ['#ffffd9', '#edf8b1', '#c7e9b4', '#7fcdbb', '#41b6c4', '#1d91c0', '#225ea8', '#253494', '#081d58'],
    YlOrRd: ['#ffffcc', '#ffeda0', '#fed976', '#feb24c', '#fd8d3c', '#fc4e2a', '#e31a1c', '#bd0026', '#800026'],
    PuBu: ['#fff7fb', '#ece7f2', '#d0d1e6', '#a6bddb', '#74a9cf', '#3690c0', '#0570b0', '#045a8d', '#023858'],
    OrRd: ['#fff7ec', '#fee8c8', '#fdd49e', '#fdbb84', '#fc8d59', '#ef6548', '#d7301f', '#b30000', '#7f0000'],
    Oranges: ['#fff5eb', '#fee6ce', '#fdd0a2', '#fdae6b', '#fd8d3c', '#f16913', '#d94801', '#a63603', '#7f2704'],
    Purples: ['#fcfbfd', '#efedf5', '#dadaeb', '#bcbddc', '#9e9ac8', '#807dba', '#6a51a3', '#54278f', '#3f007d'],
    BrBG: ['#543005', '#8c510a', '#bf812d', '#dfc27d', '#f6e8c3', '#f5f5f5', '#c7eae5', '#80cdc1', '#35978f', '#01665e', '#003c30'],
    PuOr: ['#7f3b08', '#b35806', '#e08214', '#fdb863', '#fee0b6', '#f7f7f7', '#d8daeb', '#b2abd2', '#8073ac', '#542788', '#2d004b'],
  };
  const PAL = {};
  for (const [name, hex] of Object.entries(CB)) PAL[name] = { name, label: 'ColorBrewer ' + name, rgb: hex.map(hex2rgb), div: name === 'BrBG' || name === 'PuOr' };

  // Rainbow-type ramps, "direct": low values = cool (blue/purple), high values = warm (red)
  function turboRGB(t) {                    // polynomial approximation of Google's Turbo colormap (Apache-2.0)
    t = clamp(t, 0, 1);
    const r = 0.13572138 + t * (4.61539260 + t * (-42.66032258 + t * (132.13108234 + t * (-152.94239396 + t * 59.28637943))));
    const g = 0.09140261 + t * (2.19418839 + t * (4.84296658 + t * (-14.18503333 + t * (4.27729857 + t * 2.82956604))));
    const b = 0.10667330 + t * (12.64194608 + t * (-60.58204836 + t * (110.36276771 + t * (-89.90310912 + t * 27.34824973))));
    return [r, g, b].map((x) => Math.round(255 * clamp(x, 0, 1)));
  }
  const turboN = (n) => Array.from({ length: n }, (_, i) => turboRGB(0.04 + 0.92 * i / (n - 1)));
  PAL.Turbo = { name: 'Turbo', label: 'Turbo colormap', rgb: turboN(11), rgb9: turboN(9), direct: true };
  PAL.Spectral = {
    name: 'Spectral', label: 'ColorBrewer Spectral (rainbow)', direct: true,
    rgb: ['#9e0142', '#d53e4f', '#f46d43', '#fdae61', '#fee08b', '#ffffbf', '#e6f598', '#abdda4', '#66c2a5', '#3288bd', '#5e4fa2'].reverse().map(hex2rgb),
    rgb9: ['#d53e4f', '#f46d43', '#fdae61', '#fee08b', '#ffffbf', '#e6f598', '#abdda4', '#66c2a5', '#3288bd'].reverse().map(hex2rgb),
  };

  // fixed daylight-change bands (hours), classified like the reference map
  const CLASS_EDGES = [0.75, 1, 1.25, 1.5, 2, 2.5, 3, 3.5];
  const SPECIAL_RGB = [null, hex2rgb('#d9d9d9'), hex2rgb('#ffffff')];   // 1 = sun down all day (grey), 2 = sun up all day (white)

  function paletteFor(kind, mode) {
    if (state.ramp === 'turbo') return PAL.Turbo;
    if (state.ramp === 'spectral') return PAL.Spectral;
    if (kind === 'daylight') return mode === 'mixed' ? PAL.BrBG : mode === 'pos' ? PAL.YlGnBu : PAL.YlOrBr;
    if (kind === 'length') return PAL.YlOrRd;
    if (kind === 'srise') return PAL.PuBu;
    if (kind === 'sset') return PAL.OrRd;
    return mode === 'mixed' ? PAL.PuOr : mode === 'pos' ? PAL.Purples : PAL.Oranges;     // clock-time shifts
  }

  // ---- colour classes: round-number edges shared by the map, the contour lines, the legend and the export
  // hour steps widen as the values grow, so the populated mid-latitudes get as much colour detail as the Arctic
  const HOUR_EDGES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 22];
  const tidy = (v) => Math.round(v * 1e6) / 1e6;
  function uniformEdges(lo, hi, ladder, maxClasses) {
    const step = ladder.find((s) => (hi - lo) / s <= maxClasses) || ladder[ladder.length - 1], out = [];
    for (let m = Math.floor(lo / step + 1e-9) + 1; m * step < hi - 1e-9; m++) out.push(tidy(m * step));
    return out;
  }
  function niceEdges(f) {                   // sets f.minutes when an hour field is better read in minutes
    const lo = f.cmin, hi = f.cmax;
    f.minutes = false;
    if (!(hi - lo > 1e-9)) return [];
    if (f.unit === 'clock') return uniformEdges(lo, hi, [15, 30, 60, 120, 180], 18);
    if (f.unit === 'min') return uniformEdges(lo, hi, [1, 2, 5, 10, 15, 20, 30, 60, 120], 13);
    if (f.kind === 'length') return uniformEdges(lo, hi, [0.25, 0.5, 1, 2], 14);
    if (Math.max(Math.abs(lo), Math.abs(hi)) <= 2) { f.minutes = true; return uniformEdges(lo * 60, hi * 60, [1, 2, 5, 10, 15, 20, 30], 13).map((m) => m / 60); }
    if (f.mode === 'mixed') return uniformEdges(lo, hi, [0.5, 1, 2, 3, 4], 13);
    const sign = f.mode === 'neg' ? -1 : 1;
    const out = HOUR_EDGES.map((e) => sign * e).filter((e) => e > lo + 1e-9 && e < hi - 1e-9).sort((a, b) => a - b);
    return out.length >= 6 ? out : uniformEdges(lo, hi, [0.25, 0.5, 1, 2], 13);
  }
  function rampAt(stops, t) {               // linear interpolation through a list of RGB stops
    const x = clamp(t, 0, 1) * (stops.length - 1), i = Math.min(stops.length - 2, x | 0), u = x - i;
    return [0, 1, 2].map((c) => Math.round(stops[i][c] + (stops[i + 1][c] - stops[i][c]) * u));
  }
  // 9 fixed hour bands, returned in order of increasing magnitude
  const classColors = (f) => (f.pal.direct ? (f.mode === 'pos' ? f.pal.rgb9 : f.pal.rgb9.slice().reverse()) : f.pal.rgb);

  // f.edges (ascending values) and f.colors (one more than edges), both ordered from low to high value
  function setColors(f) {
    const P = f.pal;
    if (state.scheme === 'classes' && f.classes) {
      f.minutes = false;
      const neg = f.mode === 'neg';
      f.edges = neg ? CLASS_EDGES.map((e) => -e).reverse() : CLASS_EDGES.slice();
      f.colors = neg ? classColors(f).slice().reverse() : classColors(f);
      return;
    }
    const edges = niceEdges(f), n = edges.length + 1, m = Math.max(Math.abs(f.cmin), Math.abs(f.cmax)) || 1;
    f.edges = edges;
    f.colors = Array.from({ length: n }, (_, i) => {
      let t = n > 1 ? i / (n - 1) : 0.5;
      if (f.mode === 'mixed') {             // symmetric about zero
        const a = i ? edges[i - 1] : f.cmin, b = i < edges.length ? edges[i] : f.cmax;
        t = ((a + b) / 2 / m + 1) / 2;
      } else if (!P.direct && f.mode === 'neg') t = 1 - t;            // ColorBrewer: darkest = largest loss / earlier shift
      return P.name === 'Turbo' ? turboRGB(0.04 + 0.92 * clamp(t, 0, 1)) : rampAt(P.rgb, t);
    });
  }
  function colorOf(v, f) {
    const e = f.edges; let a = 0, b = e.length;
    while (a < b) { const m = (a + b) >> 1; if (v >= e[m]) a = m + 1; else b = m; }
    return f.colors[a];
  }

  // ------------------------------------------------------------------ binary data loading
  async function gunzip(buf) {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).arrayBuffer();
  }
  async function fetchGz(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return gunzip(await r.arrayBuffer());
  }

  function dataRef(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const years = meta.years;
    const dy = years.includes(y) ? y : years.reduce((p, c) => (Math.abs(c - y) < Math.abs(p - y) ? c : p), years[0]);
    let mmdd = pad(m) + pad(d);
    if (mmdd === '0229' && !(dy % 4 === 0 && (dy % 100 !== 0 || dy % 400 === 0))) mmdd = '0228';
    return { dy, mmdd, approx: dy !== y, y, m, d };
  }

  async function loadDay(dateStr) {
    const ref = dataRef(dateStr);
    const key = `${ref.dy}/${ref.mmdd}`;
    if (!dayCache.has(key)) {
      dayCache.set(key, (async () => {
        const buf = await fetchGz(`data/${key}.bin.gz`);
        const D = new Int32Array(buf);
        const n = NLAT * NLON;
        const R = new Int32Array(n), S = new Int32Array(n);
        for (let k = 0; k < 2; k++) {                       // undo longitude-delta encoding
          const out = k ? S : R, off = k * n;
          for (let i = 0; i < NLAT; i++) {
            let acc = 0;
            for (let j = 0; j < NLON; j++) { acc += D[off + i * NLON + j]; out[i * NLON + j] = acc; }
          }
        }
        const len = new Float32Array(n), rise = new Float32Array(n), set = new Float32Array(n);
        for (let q = 0; q < n; q++) {
          const r = R[q], s = S[q];
          if (r === PD) { len[q] = 24; rise[q] = set[q] = NaN; }
          else if (r === PN) { len[q] = 0; rise[q] = set[q] = NaN; }
          else { len[q] = (s - r) * UNIT / 60; rise[q] = r * UNIT; set[q] = s * UNIT; }
        }
        return { R, S, len, rise, set };
      })());
    }
    const day = await dayCache.get(key).catch((e) => { dayCache.delete(key); throw e; });
    return { ...day, ref };
  }

  // ------------------------------------------------------------------ time-zone helpers
  const dtfCache = new Map();
  function zoneOffsetMin(zone, ms) {
    let f = dtfCache.get(zone);
    if (!f) {
      try {
        f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric',
          day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
      } catch (e) { f = null; }
      dtfCache.set(zone, f);
    }
    if (!f) return 0;
    const p = {};
    for (const part of f.formatToParts(ms)) p[part.type] = part.value;
    const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
    return (asUTC - Math.floor(ms / 1000) * 1000) / 60000;
  }
  function zoneOffsetsFor(dateStr) {       // UTC offset (min) of every zone near local noon of that date
    const [y, m, d] = dateStr.split('-').map(Number);
    const t0 = Date.UTC(y, m - 1, d, 12);
    const out = new Float32Array(zones.length);
    for (let k = 0; k < zones.length; k++) {
      const o0 = zoneOffsetMin(zones[k], t0);
      out[k] = zoneOffsetMin(zones[k], t0 - o0 * 60000);
    }
    return out;
  }
  const tzCell = (lat, lon) => {           // ~2.5 km raster; -1 outside the domain
    const gr = (tzLat0 - lat) / tzRes, gc = (lon - tzLon0) / tzRes;
    if (!(gr >= 0 && gr < tzNLAT && gc >= 0 && gc < tzNLON)) return -1;
    // the zone with the most bilinear weight among the four nearest cell centres, so borders don't draw as stair steps
    const r0 = clamp(Math.floor(gr - 0.5), 0, tzNLAT - 2), c0 = clamp(Math.floor(gc - 0.5), 0, tzNLON - 2), o = r0 * tzNLON + c0;
    const a = tzIdx[o], b = tzIdx[o + 1], c = tzIdx[o + tzNLON], d = tzIdx[o + tzNLON + 1];
    if (a === b && a === c && a === d) return a;
    const tr = clamp(gr - 0.5 - r0, 0, 1), tc = clamp(gc - 0.5 - c0, 0, 1);
    const z = [a, b, c, d], w = [(1 - tr) * (1 - tc), (1 - tr) * tc, tr * (1 - tc), tr * tc];
    let best = a, bw = -1;
    for (let i = 0; i < 4; i++) { let sum = 0; for (let j = 0; j < 4; j++) if (z[j] === z[i]) sum += w[j]; if (sum > bw) { bw = sum; best = z[i]; } }
    return best;
  };

  // ------------------------------------------------------------------ states, provinces and countries
  let admin = null, detail = null, adminPromise = null;
  function loadAdmin() {
    if (!adminPromise) adminPromise = (async () => {
      const json = async (u) => JSON.parse(new TextDecoder().decode(await fetchGz(u)));
      const [names, raster, det] = await Promise.all([json('data/regions.json.gz'), fetchGz('data/regions.bin.gz'), json('data/detail.json.gz')]);
      const ids = new Uint8Array(raster), { nlat, nlon } = names.grid;
      for (let i = 1; i < nlat; i++) { const o = i * nlon, q = o - nlon; for (let j = 0; j < nlon; j++) ids[o + j] ^= ids[q + j]; }
      const countryNames = [...new Set(names.regions.map((r) => r.c))];
      admin = { ids, grid: names.grid, regions: names.regions, world: names.countries, countryNames,
                countryOf: Uint8Array.from([0, ...names.regions.map((r) => countryNames.indexOf(r.c) + 1)]) };
      detail = {};
      for (const [k, lines] of Object.entries(det)) detail[k] = lines.map((q) => {
        const pts = []; let x = 0, y = 0, x0 = 999, x1 = -999, y0 = 999, y1 = -999;
        for (let i = 0; i < q.length; i += 2) {
          x += q[i]; y += q[i + 1]; const lon = x / 1000, lat = y / 1000;
          pts.push([lon, lat]); x0 = Math.min(x0, lon); x1 = Math.max(x1, lon); y0 = Math.min(y0, lat); y1 = Math.max(y1, lat);
        }
        return { pts, box: [x0, y0, x1, y1] };
      });
    })().catch((e) => { adminPromise = null; throw e; });
    return adminPromise;
  }
  function regionId(lat, lon) {
    if (!admin) return 0;
    const g = admin.grid, i = Math.floor((g.lat1 - lat) / g.res), j = Math.floor((lon - g.lon0) / g.res);
    return i >= 0 && j >= 0 && i < g.nlat && j < g.nlon ? admin.ids[i * g.nlon + j] : 0;
  }
  const regionAt = (lat, lon) => { const id = regionId(lat, lon); return id ? admin.regions[id - 1] : null; };
  const regionText = (r) => (!r ? '' : r.n === r.c ? r.n : `${r.n}, ${r.c}`);

  // Where to write each name: sample the view on a grid, look every sample up, and put the label at the point of the
  // region that is farthest from its edges *in this view*.  Works for any projection and any zoom.
  // inv(x, y) -> [lat, lon] or null;  widthKm = ground width of the view.
  function regionLabels(ctx, rect, inv, u, widthKm, boxes) {
    const out = { items: [], present: [] };
    if (!admin) return out;
    const W = rect.x1 - rect.x0, H = rect.y1 - rect.y0, cell = Math.max(W / 140, 4 * u);
    const nx = Math.max(2, Math.floor(W / cell)), ny = Math.max(2, Math.floor(H / cell));
    const ids = new Uint8Array(nx * ny);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const p = inv(rect.x0 + (i + 0.5) * W / nx, rect.y0 + (j + 0.5) * H / ny);
      if (p) ids[j * nx + i] = regionId(p[0], wrapLon(p[1]));
    }
    const poles = (grid) => {               // chamfer distance to the nearest edge, then the best cells of each id
      const d = new Float32Array(nx * ny), count = new Map(), cells = new Map();
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const k = j * nx + i, v = grid[k];
        d[k] = !v ? 0 : (i === 0 || j === 0 || i === nx - 1 || j === ny - 1 || grid[k - 1] !== v || grid[k + 1] !== v || grid[k - nx] !== v || grid[k + nx] !== v) ? 1 : 1e6;
      }
      const relax = (k, q, c) => { if (d[q] + c < d[k]) d[k] = d[q] + c; };
      for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) { const k = j * nx + i; relax(k, k - 1, 1); relax(k, k - nx, 1); relax(k, k - nx - 1, 1.41); relax(k, k - nx + 1, 1.41); }
      for (let j = ny - 2; j > 0; j--) for (let i = nx - 2; i > 0; i--) { const k = j * nx + i; relax(k, k + 1, 1); relax(k, k + nx, 1); relax(k, k + nx + 1, 1.41); relax(k, k + nx - 1, 1.41); }
      for (let k = 0; k < nx * ny; k++) {
        const v = grid[k]; if (!v) continue;
        count.set(v, (count.get(v) || 0) + 1);
        let l = cells.get(v); if (!l) cells.set(v, (l = []));
        l.push(k);
      }
      for (const l of cells.values()) l.sort((a, b) => d[b] - d[a]);
      return { d, count, cells };
    };
    const put = (l, d, count, lines, style) => {      // try the roomiest spots first
      const size = (style === 'country' ? 15 : 12) * u, sp = (style === 'country' ? 2.2 : 0.8) * u;
      let tries = 0; const tried = [];
      for (const k of l) {
        const x = rect.x0 + (k % nx + 0.5) * W / nx, y = rect.y0 + (Math.floor(k / nx) + 0.5) * H / ny;
        if (tried.some((t) => Math.hypot(t[0] - x, t[1] - y) < 60 * u)) continue;
        tried.push([x, y]);
        for (const text of lines) {
          ctx.font = `700 ${size}px ${PFONT}`;
          const w = ctx.measureText(text[0]).width + text[0].length * sp, h = size * (text[1] ? 2.2 : 1.15);
          if (w > Math.max(2.6 * d[k] * W / nx, count * cell * cell / (size * 3))) continue;
          const b = [x - w / 2 - 3 * u, y - h / 2 - 2 * u, x + w / 2 + 3 * u, y + h / 2 + 2 * u];
          if (b[0] < rect.x0 || b[2] > rect.x1 || b[1] < rect.y0 || b[3] > rect.y1) continue;
          if (boxes.some((o) => b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1])) continue;
          boxes.push(b); out.items.push({ x, y, text: text[0], sub: text[1] || '', size, sp, style });
          return;
        }
        if (++tries >= 8) return;
      }
    };
    const states = poles(ids);
    let countries = null;
    if (widthKm > 2600) {                    // wide view: name the countries, and states by their short code if need be
      countries = poles(ids.map((v) => admin.countryOf[v]));
      for (const [cid, l] of [...countries.cells].sort((a, b) => b[1].length - a[1].length)) {
        if (l.length >= 14) put(l, countries.d, countries.count.get(cid), [[admin.countryNames[cid - 1].toUpperCase()]], 'country');
      }
    }
    for (const [id, l] of [...states.cells].sort((a, b) => b[1].length - a[1].length)) {
      const r = admin.regions[id - 1];
      out.present.push({ n: r.n, c: r.c, share: l.length / (nx * ny) });
      if (l.length < 6 || (widthKm > 2600 && r.n === r.c)) continue;
      const lines = [];
      if (widthKm <= 1800 && r.n !== r.c) lines.push([r.n.toUpperCase(), r.c]);
      lines.push([r.n.toUpperCase()]);
      if (r.k && (r.c === 'United States' || r.c === 'Canada')) lines.push([r.k]);
      put(l, states.d, states.count.get(id), widthKm > 9000 ? lines.slice(-1) : lines, r.n === r.c && widthKm <= 2600 ? 'country' : 'state');
    }
    out.present.sort((a, b) => b.share - a.share);
    return out;
  }
  function paintRegionLabels(ctx, items, u) {
    ctx.save(); ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
    for (const it of items) {
      const line = (t, y, font, sp) => {
        ctx.font = font; if ('letterSpacing' in ctx) ctx.letterSpacing = `${sp}px`;
        ctx.lineWidth = 3.6 * u; ctx.strokeStyle = 'rgba(255,255,255,.88)'; ctx.strokeText(t, it.x, y);
        ctx.fillStyle = it.style === 'country' ? '#111827' : '#1f2937'; ctx.fillText(t, it.x, y);
      };
      line(it.text, it.y - (it.sub ? it.size * 0.48 : 0), `700 ${it.size}px ${PFONT}`, it.sp);
      if (it.sub) line(it.sub, it.y + it.size * 0.68, `400 ${it.size * 0.85}px ${PFONT}`, 0);
    }
    ctx.restore();
  }
  function areaSentence(present) {         // "British Columbia and Alberta, Canada · Idaho and Montana, United States"
    const by = new Map();
    for (const p of present) {
      if (p.share < 0.008) continue;
      if (!by.has(p.c)) by.set(p.c, []);
      if (p.n !== p.c) by.get(p.c).push(p.n);
    }
    const join = (l) => (l.length > 1 ? `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}` : l[0]);
    return [...by].slice(0, 5).map(([c, l]) => (l.length ? `${l.length > 6 ? `${l.slice(0, 5).join(', ')} and more` : join(l)}, ${c}` : c)).join('  ·  ');
  }
  // which "no rise / set" colours are actually on show
  function specialInView(rect, inv) {
    const seen = { night: false, up: false };
    if (!field || field.kind === 'length') return seen;
    for (let j = 0; j < 40; j++) for (let i = 0; i < 60; i++) {
      const p = inv(rect.x0 + (i + 0.5) * (rect.x1 - rect.x0) / 60, rect.y0 + (j + 0.5) * (rect.y1 - rect.y0) / 40);
      if (!p) continue;
      const lon = wrapLon(p[1]);
      if (p[0] < DOM.latS || p[0] > DOM.latN || lon < DOM.lonW || lon > DOM.lonE) continue;
      const sp = specialAt(p[0], lon);
      if (sp === 1) seen.night = true; else if (sp === 2) seen.up = true;
    }
    return seen;
  }
  function screenInverse() {               // container pixel -> [lat, lon] on the flat map, without allocations
    const z = map.getZoom(), o = map.project(map.containerPointToLatLng([0, 0]), z), k = RES0 / Math.pow(2, z), ll = [0, 0];
    return (x, y) => { LCC.inverse((o.x + x) * k, -(o.y + y) * k, ll); return ll; };
  }

  // ------------------------------------------------------------------ field construction
  function buildField() {
    const kind = state.layer, N = NLAT * NC;
    const vals = new Float32Array(N);
    let tzDelta = null, unit = 'h';
    if (kind === 'daylight') {
      for (let k = 0; k < N; k++) {
        const la = dayA.len[k], lb = dayB.len[k];
        // no change to show where the Sun stays down (or up) on both dates: leave blank, drawn as a special colour
        vals[k] = (la < 0.02 && lb < 0.02) || (la > 23.98 && lb > 23.98) ? NaN : lb - la;
      }
    } else if (kind === 'length') { vals.set(dayA.len); }
    else if (kind === 'srise' || kind === 'sset') {
      unit = 'clock';                         // minutes after local midnight (unwrapped)
      const A = kind === 'srise' ? dayA.rise : dayA.set;
      for (let i = 0; i < NLAT; i++) for (let j = 0; j < NC; j++) {
        const k = i * NC + j;                 // 720 + offset from local mean solar noon (+ longitude/zone terms for clock time)
        vals[k] = A[k] + 720 - (state.tz ? 4 * (LON0 + j * LONSTEP) : 0);
      }
      if (state.tz) tzDelta = zoneOffsetsFor(state.day);      // absolute UTC offset of each zone
    } else {
      unit = 'min';
      const A = kind === 'rise' ? dayA.rise : dayA.set, B = kind === 'rise' ? dayB.rise : dayB.set;
      for (let k = 0; k < N; k++) vals[k] = B[k] - A[k];
      if (state.tz) {
        const oa = zoneOffsetsFor(state.a), ob = zoneOffsetsFor(state.b);
        tzDelta = new Float32Array(zones.length);
        for (let k = 0; k < zones.length; k++) tzDelta[k] = ob[k] - oa[k];
      }
    }
    const cvals = new Float32Array(N);       // statistics values include the per-zone clock term
    let mn = Infinity, mx = -Infinity;
    for (let k = 0; k < N; k++) {
      const v = tzDelta ? vals[k] + tzDelta[zoneAtGrid[k]] : vals[k];
      cvals[k] = v;
      if (v === v) { if (v < mn) mn = v; if (v > mx) mx = v; }
    }
    if (!isFinite(mn)) { mn = 0; mx = 0; }
    let mode;
    if (kind === 'length') mode = 'seq';
    else if (kind === 'srise') mode = 'early';
    else if (kind === 'sset') mode = 'late';
    else mode = mx <= 1e-9 ? 'neg' : (mn >= -1e-9 ? 'pos' : 'mixed');
    let cmin = mn, cmax = mx;                // colour range: clip polar extremes of the clock layers (2nd-98th percentile)
    if (unit === 'clock') {
      const a = Array.from(cvals).filter((x) => x === x).sort((p, q) => p - q);
      if (a.length > 50) { cmin = a[Math.floor(a.length * 0.02)]; cmax = a[Math.floor(a.length * 0.98)]; }
    }
    field = { kind, unit, vals, cvals, tzDelta, min: mn, max: mx, cmin, cmax, mode, classes: kind === 'daylight' && mode !== 'mixed', pal: paletteFor(kind, mode) };
    setColors(field);
  }

  // bilinear sample on the (lat, lon) grid, masked average where NaN; NaN outside the domain
  function sampleGrid(arr, lat, lon) {
    const fi = (lat - LAT0) / LATSTEP, fj = (lon - LON0) / LONSTEP;
    if (!(fi >= 0 && fi <= NLAT - 1 && fj >= 0 && fj <= NC - 1)) return NaN;
    const i0 = Math.min(NLAT - 2, fi | 0), ti = fi - i0;
    const j0 = Math.min(NC - 2, fj | 0), tj = fj - j0;
    const o = i0 * NC + j0;
    const a = arr[o], b = arr[o + 1], c = arr[o + NC], d = arr[o + NC + 1];
    const wa = (1 - ti) * (1 - tj), wb = (1 - ti) * tj, wc = ti * (1 - tj), wd = ti * tj;
    let s = 0, w = 0;
    if (a === a) { s += a * wa; w += wa; } if (b === b) { s += b * wb; w += wb; }
    if (c === c) { s += c * wc; w += wc; } if (d === d) { s += d * wd; w += wd; }
    return w >= 0.5 ? s / w : NaN;
  }
  function valueAt(lat, lon) {             // field value incl. time-zone clock term; NaN if unavailable
    let v = sampleGrid(field.vals, lat, lon);
    if (v === v && field.tzDelta) { const z = tzCell(lat, lon); if (z < 0) return NaN; v += field.tzDelta[z]; }
    return v;
  }
  const wrapLon = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;

  // 0 = normal, 1 = Sun down all day on both dates, 2 = Sun up all day on both dates (these cells have no rise/set or change)
  function specialAt(lat, lon) {
    if (field.kind === 'length') return 0;
    const a = sampleGrid(dayA.len, lat, lon), b = sampleGrid(dayB.len, lat, lon);
    if (a !== a || b !== b) return 0;
    if (a < 0.02 && b < 0.02) return 1;
    if (a > 23.98 && b > 23.98) return 2;
    return 0;
  }

  // ------------------------------------------------------------------ raster layer (per-pixel inverse Lambert)
  const FieldLayer = L.GridLayer.extend({
    createTile(coords) {                    // single-argument => Leaflet treats the tile as synchronous
      const RES = 128, tile = document.createElement('canvas');
      tile.width = tile.height = RES;
      const f = field; if (!f) return tile;
      const ctx = tile.getContext('2d'), img = ctx.createImageData(RES, RES), data = img.data;
      const mpp = RES0 / Math.pow(2, coords.z), step = 256 / RES, ll = [0, 0];
      for (let py = 0; py < RES; py++) {
        const y = -(coords.y * 256 + (py + 0.5) * step) * mpp;
        for (let px = 0; px < RES; px++) {
          LCC.inverse((coords.x * 256 + (px + 0.5) * step) * mpp, y, ll);
          const lon = wrapLon(ll[1]);
          const v = valueAt(ll[0], lon);
          let c;
          if (v !== v) {
            const sp = (ll[0] >= DOM.latS && ll[0] <= DOM.latN && lon >= DOM.lonW && lon <= DOM.lonE) ? specialAt(ll[0], lon) : 0;
            if (!sp) continue;
            c = SPECIAL_RGB[sp];
          } else c = colorOf(v, f);
          const o = (py * RES + px) * 4;
          data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      return tile;
    },
  });

  // ------------------------------------------------------------------ contours (marching squares + chaining)
  function contourChains(v, NR, NCc, thr, lat0, latStep, lon0, lonStep) {
    const adj = new Map(), pos = new Map();
    const H = (i, j) => (i * NCc + j) * 2, V = (i, j) => (i * NCc + j) * 2 + 1;
    const link = (a, b) => {
      for (const [p, q] of [[a, b], [b, a]]) { const l = adj.get(p); if (l) l.push(q); else adj.set(p, [q]); }
    };
    const edgePos = (id) => {
      if (pos.has(id)) return;
      const k = id >> 1, i = (k / NCc) | 0, j = k % NCc;
      if (id & 1) { const a = v[i * NCc + j], b = v[(i + 1) * NCc + j]; pos.set(id, [i + (thr - a) / (b - a), j]); }
      else { const a = v[i * NCc + j], b = v[i * NCc + j + 1]; pos.set(id, [i, j + (thr - a) / (b - a)]); }
    };
    const seg = (a, b) => { edgePos(a); edgePos(b); link(a, b); };
    for (let i = 0; i < NR - 1; i++) {
      for (let j = 0; j < NCc - 1; j++) {
        const tl = v[i * NCc + j], tr = v[i * NCc + j + 1], br = v[(i + 1) * NCc + j + 1], bl = v[(i + 1) * NCc + j];
        if (tl !== tl || tr !== tr || br !== br || bl !== bl) continue;
        const idx = (tl >= thr ? 8 : 0) | (tr >= thr ? 4 : 0) | (br >= thr ? 2 : 0) | (bl >= thr ? 1 : 0);
        if (idx === 0 || idx === 15) continue;
        const top = H(i, j), right = V(i, j + 1), bottom = H(i + 1, j), left = V(i, j);
        switch (idx) {
          case 1: case 14: seg(left, bottom); break;
          case 2: case 13: seg(bottom, right); break;
          case 3: case 12: seg(left, right); break;
          case 4: case 11: seg(top, right); break;
          case 6: case 9: seg(top, bottom); break;
          case 7: case 8: seg(top, left); break;
          case 5: case 10: {
            const centre = (tl + tr + br + bl) / 4 >= thr, inTRBL = idx === 5;
            if (centre === inTRBL) { seg(top, left); seg(bottom, right); } else { seg(top, right); seg(left, bottom); }
            break;
          }
        }
      }
    }
    const seen = new Set(), chains = [];
    const walk = (s) => {
      const line = [s]; seen.add(s); let cur = s;
      for (;;) {
        let nx = -1; for (const q of adj.get(cur)) if (!seen.has(q)) { nx = q; break; }
        if (nx < 0) break; seen.add(nx); line.push(nx); cur = nx;
      }
      return line;
    };
    for (const [id, nb] of adj) if (nb.length === 1 && !seen.has(id)) chains.push(walk(id));
    for (const [id] of adj) if (!seen.has(id)) {
      const line = walk(id);
      if (line.length > 2 && adj.get(line[line.length - 1]).includes(line[0])) line.push(line[0]);
      chains.push(line);
    }
    return chains.map((c) => c.map((id) => { const [r, q] = pos.get(id); return [lat0 + r * latStep, lon0 + q * lonStep]; }));
  }

  function contourLevels() {
    const e = field.edges;
    if (state.scheme === 'classes' && field.classes) return e.filter((v) => v >= field.min - 1e-9 && v <= field.max + 1e-9);
    if (state.density > 0) return e.filter((v, i) => v === 0 || i % 2 === 0);
    if (state.density < 0) return e.flatMap((v, i) => (i + 1 < e.length ? [v, tidy((v + e[i + 1]) / 2)] : [v]));
    return e;
  }
  function fmtClock12(v) {                 // minutes after midnight -> "6:42 AM"
    const m = ((Math.round(v) % 1440) + 1440) % 1440, h = Math.floor(m / 60);
    return `${h % 12 || 12}:${pad(m % 60)} ${h >= 12 ? 'PM' : 'AM'}`;
  }
  const signed = (x, plus) => (x < 0 ? '−' : x > 0 && plus ? '+' : '') + Math.abs(x);
  function fmtLevel(v) {
    if (field.unit === 'clock') return fmtClock12(v);
    const plus = field.kind !== 'length';
    if (field.unit === 'h') return field.minutes ? `${signed(Math.round(v * 60), plus)} min` : `${signed(Number(v.toFixed(2)), plus)} h`;
    return `${signed(Number(v.toFixed(1)), plus)} min`;
  }

  // Contours are traced on a finer 0.25 deg grid (interpolated from the 5 deg sun grid), one set per group of cells
  // that share the same clock offset, so time-zone / DST steps don't pile contour lines on top of each other.
  const CSTEP = 0.25;
  function contourFieldSets() {
    const NR = NLAT, NC2 = Math.round((DOM.lonE - DOM.lonW) / CSTEP) + 1, N2 = NR * NC2;
    const base = new Float32Array(N2), zi = new Int16Array(N2);
    for (let i = 0; i < NR; i++) {
      const lat = LAT0 + i * LATSTEP;
      for (let j = 0; j < NC2; j++) {
        const lon = DOM.lonW + j * CSTEP, k = i * NC2 + j;
        base[k] = sampleGrid(field.vals, lat, lon);
        zi[k] = field.tzDelta ? tzCell(clamp(lat, DOM.latS + 1e-6, DOM.latN - 1e-6), clamp(lon, DOM.lonW + 1e-6, DOM.lonE - 1e-6)) : 0;
      }
    }
    let sets;
    if (!field.tzDelta) sets = [base];
    else {
      const groups = new Map();
      for (let k = 0; k < N2; k++) {
        if (zi[k] < 0) continue;
        const d = Math.round(field.tzDelta[zi[k]] * 1000) / 1000;
        let g = groups.get(d); if (!g) { g = new Float32Array(N2).fill(NaN); groups.set(d, g); }
        g[k] = base[k] + d;
      }
      sets = [...groups.values()];
    }
    return { sets, NR, NC2 };
  }

  function drawContours() {
    linesGroup.clearLayers(); labelGroup.clearLayers(); lineSets = [];
    if (!state.lines) return;
    const { sets, NR, NC2 } = contourFieldSets();
    for (const lv of contourLevels()) {
      const chains = [];
      for (const set of sets) for (const c of contourChains(set, NR, NC2, lv, LAT0, LATSTEP, DOM.lonW, CSTEP)) chains.push(c);
      if (!chains.length) continue;
      lineSets.push({ lv, chains });
      L.polyline(chains, { color: '#111', weight: lv === 0 && field.unit !== 'clock' ? 1.8 : 0.8, opacity: 0.65, interactive: false, smoothFactor: 0.6, pane: 'linesPane' }).addTo(linesGroup);
    }
    placeLabels();
  }

  function densify(chain, proj, step) {     // when zoomed in, the 0.25 deg contour vertices are far apart on screen
    const out = [];
    let a = chain.length ? proj(chain[0]) : null;
    for (let i = 0; i < chain.length - 1; i++) {
      const b = proj(chain[i + 1]), len = Math.hypot(b.x - a.x, b.y - a.y);
      const n = len > step && len < 3e4 ? Math.min(400, Math.ceil(len / step)) : 1;
      for (let k = 0; k < n; k++) out.push([chain[i][0] + (chain[i + 1][0] - chain[i][0]) * k / n, chain[i][1] + (chain[i + 1][1] - chain[i][1]) * k / n]);
      a = b;
    }
    if (chain.length) out.push(chain[chain.length - 1]);
    return out;
  }
  // Contour labels: at most 2 per level (spread apart), only on fairly straight stretches, never overlapping each other
  // (rotated boxes are tested).  The layout is shared by the on-screen map and the image export; `u` scales sizes.
  function layoutContourLabels(proj, u, center, blocked, boxes) {
    const out = [], perLevel = lineSets.length > 8 ? 1 : 2, minSep = 300 * u;
    for (const { lv, chains } of lineSets) {
      const text = fmtLevel(lv), w = (text.length * 6.4 + 12) * u, h = 16 * u, cand = [];
      for (const raw of chains) {
        const c = densify(raw, proj, 14 * u);
        if (c.length < 14) continue;
        for (let k = 6; k < c.length - 6; k += 3) {
          const p = proj(c[k]);
          if (blocked(p.x, p.y)) continue;
          const land = isLand(c[k][0], c[k][1]) ? 1e12 : 0;                    // land is where the town names go
          cand.push({ x: p.x, y: p.y, c, k, d: land + (p.x - center.x) * (p.x - center.x) + (p.y - center.y) * (p.y - center.y) });
        }
      }
      cand.sort((p, q) => p.d - q.d);
      const mine = [];
      for (const cd of cand.slice(0, 2500)) {
        if (mine.length >= perLevel) break;
        if (mine.some((m) => Math.hypot(m.x - cd.x, m.y - cd.y) < minSep)) continue;
        const pa = proj(cd.c[cd.k - 6]), pb = proj(cd.c[cd.k + 6]);
        const a1 = Math.atan2(cd.y - pa.y, cd.x - pa.x), a2 = Math.atan2(pb.y - cd.y, pb.x - cd.x);
        let turn = Math.abs(a2 - a1); if (turn > Math.PI) turn = 2 * Math.PI - turn;
        if (turn > 0.35) continue;                                              // skip bends
        let ang = Math.atan2(pb.y - pa.y, pb.x - pa.x) * 180 / Math.PI;
        if (ang > 90) ang -= 180; if (ang < -90) ang += 180;
        const r = ang * Math.PI / 180, ew = Math.abs(w * Math.cos(r)) + Math.abs(h * Math.sin(r)), eh = Math.abs(w * Math.sin(r)) + Math.abs(h * Math.cos(r));
        const box = [cd.x - ew / 2 - 6 * u, cd.y - eh / 2 - 6 * u, cd.x + ew / 2 + 6 * u, cd.y + eh / 2 + 6 * u];
        if (boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
        boxes.push(box); mine.push({ x: cd.x, y: cd.y });
        out.push({ x: cd.x, y: cd.y, ang, text, w, h, pos: cd.c[cd.k] });
      }
    }
    return out;
  }
  let labelBoxes = [], regionItems = [], globe = null;
  function placeLabels() {
    if (globe && state.view === 'globe') { globe.redraw(); return; }
    labelGroup.clearLayers(); labelBoxes = extBoxes.slice(); regionItems = [];
    const size = map.getSize();
    let keep = [];                         // the biggest cities are reserved first, then areas, then contour labels
    if (places && placesCanvas) {
      const z = map.getZoom(), o = map.project(map.containerPointToLatLng([0, 0]), z), sc = Math.pow(2, z) / RES0;
      keep = reserveCities(placesCanvas.getContext('2d'), size.x, size.y, (i) => [places.X[i] * sc - o.x, -places.Y[i] * sc - o.y], 1, popThreshold(z), labelBoxes);
    }
    if (state.regions && admin && placesCanvas) {
      const v = visibleRect(), mpp = RES0 / Math.pow(2, map.getZoom()), taken = labelBoxes.concat(keep), n0 = taken.length;
      regionItems = regionLabels(placesCanvas.getContext('2d'), v, screenInverse(), 1, (v.x1 - v.x0) * mpp / 1000, taken).items;
      labelBoxes = labelBoxes.concat(taken.slice(n0));
    }
    if (state.lines && state.labels && lineSets.length) {
      const panelOpen = !$('panel').classList.contains('hidden');
      const x0 = (panelOpen && size.x > 760 ? $('panel').offsetWidth + 40 : 40), x1 = size.x - 70, y0 = 90, y1 = $('legend').getBoundingClientRect().top - 16;
      const n0 = labelBoxes.length, taken = labelBoxes.concat(keep);
      const items = layoutContourLabels((c) => map.latLngToContainerPoint(c), 1, { x: size.x / 2, y: size.y / 2 },
        (x, y) => x < x0 || x > x1 || y < y0 || y > y1, taken);
      labelBoxes = labelBoxes.concat(taken.slice(n0 + keep.length));
      for (const it of items) {
        L.marker(it.pos, {
          interactive: false, keyboard: false, pane: 'labelsPane',
          icon: L.divIcon({ className: 'clabel', iconSize: [0, 0],
            html: `<span style="transform:translate(-50%,-50%) rotate(${it.ang.toFixed(1)}deg)">${it.text}</span>` }),
        }).addTo(labelGroup);
      }
    }
    drawPlaces();
  }

  // ------------------------------------------------------------------ cities & towns (GeoNames, zoom-dependent)
  let places = null, placesCanvas = null, placesDrawn = [];
  async function loadPlaces() {
    const d = JSON.parse(new TextDecoder().decode(await fetchGz('data/places.json.gz'))).p, n = d.length;
    places = { n, name: new Array(n), reg: new Array(n), lat: new Float32Array(n), lon: new Float32Array(n),
               pop: new Float64Array(n), X: new Float64Array(n), Y: new Float64Array(n) };
    for (let i = 0; i < n; i++) {
      const r = d[i]; places.name[i] = r[0]; places.lat[i] = r[1]; places.lon[i] = r[2]; places.pop[i] = r[3]; places.reg[i] = r[4];
      const pt = LCC.project({ lat: r[1], lng: r[2] > 84 ? r[2] - 360 : r[2] }); places.X[i] = pt.x; places.Y[i] = pt.y;   // cut of the cone is at 84E
    }
    if (field) { updateStatsAndTitle(); placeLabels(); } else drawPlaces();
  }
  const popThreshold = (z) => Math.max(1000, 1e6 * Math.pow(4, 1.2 - z));     // minimum population shown at zoom z
  function valueText(v) {
    if (v !== v) return '';
    if (field.unit === 'clock') return fmtClock12(v);
    if (field.unit === 'h') return field.minutes ? `${signed(Math.round(v * 60), true)} min` : `${signed(Number(v.toFixed(1)), false)} h`;
    return `${Math.round(v)} min`;
  }
  const PFONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';
  // greedy, population-ordered label layout; `pos(i)` gives the pixel position of place i, `boxes` holds already-occupied boxes
  function layoutPlaces(ctx, W, H, pos, u, thr, boxes, maxN) {
    const hash = new Map(), CELL = 64 * u, items = [];
    const cells = (b, fn) => { for (let cx = Math.floor(b[0] / CELL); cx <= Math.floor(b[2] / CELL); cx++) for (let cy = Math.floor(b[1] / CELL); cy <= Math.floor(b[3] / CELL); cy++) { const r = fn(cx * 100003 + cy); if (r === false) return false; } return true; };
    const free = (b) => cells(b, (k) => { const l = hash.get(k); if (l) for (const q of l) if (b[0] < q[2] && b[2] > q[0] && b[1] < q[3] && b[3] > q[1]) return false; });
    const mark = (b) => cells(b, (k) => { const l = hash.get(k); if (l) l.push(b); else hash.set(k, [b]); });
    for (const lb of boxes) mark(lb);
    for (let i = 0; i < places.n && items.length < maxN; i++) {
      if (places.pop[i] < thr) break;                                     // sorted by population, largest first
      const [px, py] = pos(i);
      if (px < -20 * u || py < -20 * u || px > W + 20 * u || py > H + 20 * u) continue;
      const big = places.pop[i] >= 1e6, name = places.name[i];
      ctx.font = `${big ? '600 ' : ''}${(big ? 13 : 12) * u}px ${PFONT}`;
      let sub = '';
      if (state.placeVals && field) sub = valueText(valueAt(places.lat[i], places.lon[i]));
      const w = Math.max(ctx.measureText(name).width, sub ? ctx.measureText(sub).width : 0), h = (sub ? 27 : 14) * u;
      const box = [px - 4 * u, py - 9 * u, px + 9 * u + w, py - 9 * u + h];
      if (!free(box)) continue;
      mark(box);
      items.push({ i, x: px, y: py, big, name, sub, box });
    }
    return items;
  }
  function reserveCities(ctx, W, H, pos, u, thr, boxes) {    // boxes of the largest cities, which outrank contour labels
    if (!places || !state.places) return [];
    return layoutPlaces(ctx, W, H, pos, u, Math.max(thr, 1e6), boxes.slice(), 16).map((t) => t.box);
  }
  function paintPlaces(ctx, items, u) {
    ctx.textBaseline = 'alphabetic'; ctx.lineJoin = 'round';
    for (const it of items) {
      const { i, x: px, y: py, big, name, sub } = it;
      ctx.font = `${big ? '600 ' : ''}${(big ? 13 : 12) * u}px ${PFONT}`;
      const r = (big ? 4 : places.pop[i] >= 1e5 ? 3.4 : 2.6) * u;
      ctx.beginPath(); ctx.arc(px, py, r, 0, 6.2832); ctx.fillStyle = '#111'; ctx.fill();
      ctx.lineWidth = 1.5 * u; ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.lineWidth = 3 * u; ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.strokeText(name, px + 7 * u, py + 4 * u);
      ctx.fillStyle = '#111'; ctx.fillText(name, px + 7 * u, py + 4 * u);
      if (sub) {
        ctx.font = `600 ${11 * u}px ${PFONT}`;
        ctx.strokeText(sub, px + 7 * u, py + 16 * u); ctx.fillStyle = '#7a1f00'; ctx.fillText(sub, px + 7 * u, py + 16 * u);
      }
    }
  }
  function drawPlaces() {
    if (!placesCanvas) return;
    const size = map.getSize(), dpr = window.devicePixelRatio || 1;
    placesCanvas.width = size.x * dpr; placesCanvas.height = size.y * dpr;
    placesCanvas.style.width = size.x + 'px'; placesCanvas.style.height = size.y + 'px'; placesCanvas.style.visibility = 'visible';
    L.DomUtil.setPosition(placesCanvas, map.containerPointToLayerPoint([0, 0]));
    placesDrawn = [];
    const ctx = placesCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    paintRegionLabels(ctx, regionItems, 1);
    if (!places || !state.places) return;
    const z = map.getZoom(), o = map.project(map.containerPointToLatLng([0, 0]), z), sc = Math.pow(2, z) / RES0;
    const items = layoutPlaces(ctx, size.x, size.y, (i) => [places.X[i] * sc - o.x, -places.Y[i] * sc - o.y], 1, popThreshold(z), labelBoxes, 700);
    paintPlaces(ctx, items, 1);
    placesDrawn = items.map((t) => ({ i: t.i, x: t.x, y: t.y }));
  }
  function nearestPlace(pt, maxPx = 12) {
    let best = null, bd = maxPx * maxPx;
    for (const d of placesDrawn) { const dd = (d.x - pt.x) * (d.x - pt.x) + (d.y - pt.y) * (d.y - pt.y); if (dd < bd) { bd = dd; best = d; } }
    return best;
  }

  // ------------------------------------------------------------------ time-zone boundary lines
  let tzPairs = [];
  async function loadTzLines() {
    const d = JSON.parse(new TextDecoder().decode(await fetchGz('data/tzlines.json.gz'))).pairs;
    tzPairs = d.map(([a, b, lines]) => {
      const ll = lines.map((flat) => { const o = []; for (let k = 0; k < flat.length; k += 2) o.push([flat[k], flat[k + 1]]); return o; });
      return { a, b,
        halo: L.polyline(ll, { pane: 'tzPane', color: '#fff', weight: 3.4, opacity: 0.7, interactive: false, smoothFactor: 0.6, fill: false }),
        main: L.polyline(ll, { pane: 'tzPane', color: '#4b1c8f', weight: 1.5, opacity: 0.9, interactive: false, smoothFactor: 0.6, fill: false }) };
    });
    updateTzLines();
  }
  function updateTzLines() {              // draw boundaries only where clocks actually differ on the selected date(s)
    tzGroup.clearLayers();
    if (!state.tzLines || !tzPairs.length) return;
    const dates = state.mode === 'day' ? [state.day] : [state.a, state.b], offs = dates.map(zoneOffsetsFor);
    for (const p of tzPairs) {
      const n = offs.filter((o) => o[p.a] !== o[p.b]).length;
      if (!n) continue;
      p.main.setStyle({ dashArray: n < dates.length ? '6 5' : null });
      p.halo.addTo(tzGroup); p.main.addTo(tzGroup);
    }
  }
  const syncGlobe = () => { if (globe && state.view === 'globe') globe.update(); };

  // ------------------------------------------------------------------ legend, stats, title
  function viewStats() {
    const f = field, sz = map.getSize();
    // only the part of the map you can actually see: not under the side panel, title, legend or map buttons
    const panelOpen = !$('panel').classList.contains('hidden');
    const X0 = panelOpen ? $('panel').offsetWidth + 16 : 8, X1 = sz.x - 80, Y0 = 76, Y1 = Math.min(sz.y - 140, $('legend').getBoundingClientRect().top - 34);
    const LA = [], LO = [], VA = [];
    let mn = Infinity, mx = -Infinity;
    const take = (v, lat, lon) => { if (v === v) { if (v < mn) mn = v; if (v > mx) mx = v; LA.push(lat); LO.push(lon); VA.push(v); } };
    for (let i = 0; i < NLAT; i++) {                        // grid nodes that are inside the view
      const lat = LAT0 + i * LATSTEP;
      for (let j = 0; j < NC; j++) {
        const lon = LON0 + j * LONSTEP, p = map.latLngToContainerPoint([lat, lon]);
        if (p.x >= X0 && p.x <= X1 && p.y >= Y0 && p.y <= Y1) take(f.cvals[i * NC + j], lat, lon);
      }
    }
    for (let iy = 0; iy < 36; iy++) for (let ix = 0; ix < 56; ix++) {   // plus a pixel sample for deep zooms
      const ll = map.containerPointToLatLng([X0 + (ix + 0.5) / 56 * (X1 - X0), Y0 + (iy + 0.5) / 36 * (Y1 - Y0)]);
      take(valueAt(ll.lat, ll.lng), ll.lat, ll.lng);
    }
    // where are the extremes?  Among near-ties pick the sample closest to the middle of the view
    const tol = f.unit === 'clock' ? 0.5 : f.unit === 'h' ? 0.005 : 0.05, mid = map.getCenter();
    const pick = (target) => {
      let best = -1, bd = Infinity;
      for (let k = 0; k < VA.length; k++) {
        if (Math.abs(VA[k] - target) > tol) continue;
        const d = (LA[k] - mid.lat) ** 2 + (LO[k] - mid.lng) ** 2;
        if (d < bd) { bd = d; best = k; }
      }
      return best < 0 ? null : { lat: LA[best], lon: LO[best], v: VA[best] };
    };
    return { mn, mx, lo: isFinite(mn) ? pick(mn) : null, hi: isFinite(mx) ? pick(mx) : null };
  }

  // ---- red-dot markers at the extremes of the current view, named after the nearest place
  let extGroup = null, extBoxes = [];
  function placeNear(lat, lon) {
    if (!places) return `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(1)}°${lon >= 0 ? 'E' : 'W'}`;
    const q = LCC.project({ lat, lng: lon > 84 ? lon - 360 : lon });
    const rid = regionId(lat, lon), zid = tzCell(lat, lon);
    if (rid) {                                   // never borrow a town from across a state line or clock change
      let near = -1, nd = 3e5, big = -1, bp = -1;
      for (let i = 0; i < places.n; i++) {
        const dx = places.X[i] - q.x, dy = places.Y[i] - q.y;
        if (Math.abs(dx) > 3e5 || Math.abs(dy) > 3e5) continue;
        const d = Math.hypot(dx, dy);
        if (d >= nd && (d >= 40000 || places.pop[i] <= bp)) continue;
        if (regionId(places.lat[i], places.lon[i]) !== rid || tzCell(places.lat[i], places.lon[i]) !== zid) continue;
        if (d < nd) { nd = d; near = i; }
        if (d < 40000 && places.pop[i] > bp) { bp = places.pop[i]; big = i; }
      }
      const i = big >= 0 ? big : near;
      if (i >= 0) return describeFrom(i, q);
    }
    let bi = -1, bd = Infinity, pi = -1, pp = -1;
    for (let i = 0; i < places.n; i++) {
      const d = Math.hypot(places.X[i] - q.x, places.Y[i] - q.y);
      if (d < bd) { bd = d; bi = i; }
      if (d < 40000 && places.pop[i] > pp) { pp = places.pop[i]; pi = i; }       // prefer the biggest town within 40 km
    }
    let i = pi >= 0 ? pi : bi, km = Math.round(Math.hypot(places.X[i] - q.x, places.Y[i] - q.y) / 1000);
    if (km > 1500) {                                                 // far from everything: anchor on a recognisable city instead of a hamlet
      let bj = -1, dj = Infinity;
      for (let t = 0; t < places.n; t++) if (places.pop[t] >= 100000) { const d = Math.hypot(places.X[t] - q.x, places.Y[t] - q.y); if (d < dj) { dj = d; bj = t; } }
      if (bj >= 0) { i = bj; km = Math.round(dj / 1000); }
    }
    if (km > 2500) return `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(1)}°${lon >= 0 ? 'E' : 'W'}`;
    return describeFrom(i, q);
  }
  function describeFrom(i, q) {
    const km = Math.round(Math.hypot(places.X[i] - q.x, places.Y[i] - q.y) / 1000);
    const area = regionAt(places.lat[i], places.lon[i]);
    const nm = `${places.name[i]}, ${area && area.c !== 'United States' && area.c !== 'Canada' ? area.c : places.reg[i]}`;
    if (km <= 25) return nm;
    if (km <= 150) return `near ${nm}`;
    const brg = (Math.atan2(q.x - places.X[i], q.y - places.Y[i]) * 180 / Math.PI + 360) % 360;     // bearing from the town to the point
    const dir = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(brg / 45) % 8];
    return `${Math.round(km / 10) * 10} km ${dir} of ${nm}`;
  }
  function extremeLabels(r) {              // [label for the minimum, label for the maximum]
    const f = field, k = f.kind, v0 = r.mn, v1 = r.mx;
    if (f.unit === 'clock') { const w = k === 'srise' ? 'sunrise' : 'sunset'; return [`Earliest ${w}`, `Latest ${w}`]; }
    if (k === 'length') return ['Shortest day', 'Longest day'];
    if (k === 'daylight') return [v0 < 0 ? 'Most daylight lost' : 'Least daylight gained', v1 > 0 ? 'Most daylight gained' : 'Least daylight lost'];
    return [v0 < 0 ? 'Largest earlier shift' : 'Smallest later shift', v1 > 0 ? 'Largest later shift' : 'Smallest earlier shift'];
  }
  function extremeValue(v) {
    if (field.unit === 'clock') return fmtClock12(v);
    if (field.kind === 'length') return fmtDur(v);
    return field.kind === 'daylight' ? fmtDelta(v * 60) : fmtDelta(v);
  }
  // ---- land mask (from the basemap polygons) and the land-only samples used for the extremes
  let landMask = null, landSamples = null;
  const LM_STEP = 0.1;
  function buildLandMask() {
    const W = Math.round((DOM.lonE - DOM.lonW) / LM_STEP), H = Math.round((DOM.latN - DOM.latS) / LM_STEP);
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const g = cv.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
    const fillPolys = (polys, color) => {
      g.fillStyle = color;
      for (const poly of polys) {
        g.beginPath();
        for (const ring of poly) { ring.forEach(([x, y], k) => { const px = (x - DOM.lonW) / LM_STEP, py = (DOM.latN - y) / LM_STEP; if (k) g.lineTo(px, py); else g.moveTo(px, py); }); g.closePath(); }
        g.fill('evenodd');
      }
    };
    fillPolys(basemap.land, '#fff'); fillPolys(basemap.lakes, '#000');       // lakes are not "land"
    const d = g.getImageData(0, 0, W, H).data, m = new Uint8Array(W * H);
    for (let k = 0; k < m.length; k++) m[k] = d[k * 4] > 127 ? 1 : 0;
    landMask = { W, H, m };
  }
  const isLand = (lat, lon) => {
    if (!landMask) return true;
    const i = Math.floor((DOM.latN - lat) / LM_STEP), j = Math.floor((lon - DOM.lonW) / LM_STEP);
    return i >= 0 && j >= 0 && i < landMask.H && j < landMask.W && landMask.m[i * landMask.W + j] === 1;
  };
  function buildLandSamples() {            // field values on a fine (0.25 deg) grid, land only
    const LA = [], LO = [], V = [], X = [], Y = [];
    for (let lat = DOM.latS; lat <= DOM.latN + 1e-9; lat += 0.25) for (let lon = DOM.lonW; lon <= DOM.lonE + 1e-9; lon += 0.25) {
      if (!isLand(lat, lon)) continue;
      const v = valueAt(lat, lon);
      if (v !== v) continue;
      const q = LCC.project({ lat, lng: lon });
      LA.push(lat); LO.push(lon); V.push(v); X.push(q.x); Y.push(q.y);
    }
    landSamples = { n: V.length, lat: LA, lon: LO, v: V, X, Y };
  }
  // earliest / latest (or max / min) over land samples that satisfy inside(X, Y); ties go to the sample nearest `mid` (metres)
  function landExtremes(inside, mid) {
    const S = landSamples;
    if (!S || !S.n) return null;
    let mn = Infinity, mx = -Infinity;
    const idx = [];
    for (let k = 0; k < S.n; k++) {
      if (!inside(S.X[k], S.Y[k], S.lat[k], S.lon[k])) continue;
      idx.push(k); const v = S.v[k];
      if (v < mn) mn = v; if (v > mx) mx = v;
    }
    if (!idx.length) return null;
    const tol = Math.min(field.unit === 'clock' ? 0.5 : field.unit === 'h' ? 0.005 : 0.05, (mx - mn) * 0.02 + 1e-9);
    const pick = (target) => {
      let best = -1, bd = Infinity;
      for (const k of idx) {
        if (Math.abs(S.v[k] - target) > tol) continue;
        const d = (S.X[k] - mid.x) ** 2 + (S.Y[k] - mid.y) ** 2;
        if (d < bd) { bd = d; best = k; }
      }
      return { lat: S.lat[best], lon: S.lon[best], v: S.v[best] };
    };
    return { mn, mx, lo: pick(mn), hi: pick(mx) };
  }
  function screenExtremes() {
    if (!landSamples) return null;
    const sz = map.getSize(), panelOpen = !$('panel').classList.contains('hidden');
    const X0 = panelOpen ? $('panel').offsetWidth + 16 : 8, X1 = sz.x - 80, Y0 = 76, Y1 = Math.min(sz.y - 140, $('legend').getBoundingClientRect().top - 34);
    const z = map.getZoom(), o = map.project(map.containerPointToLatLng([0, 0]), z), sc = Math.pow(2, z) / RES0;
    return landExtremes((X, Y) => { const px = X * sc - o.x, py = -Y * sc - o.y; return px >= X0 && px <= X1 && py >= Y0 && py <= Y1; }, LCC.project(map.getCenter()));
  }
  function extremeItems(E) {               // what to print for each marker
    const names = extremeLabels(E), items = [[names[0], E.lo], [names[1], E.hi]];
    if (extremeValue(E.mn) === extremeValue(E.mx)) { items.pop(); items[0][0] = 'Same across this area'; }   // one dot is enough
    return items.map(([label, e]) => ({ label, e, place: placeNear(e.lat, e.lon), val: extremeValue(e.v) }));
  }
  function drawExtremes(E) {
    if (!extGroup) return;
    extGroup.clearLayers(); extBoxes = [];
    if (!state.ext || !E) return;
    const size = map.getSize();
    for (const { label, e, place, val } of extremeItems(E)) {
      const p = map.latLngToContainerPoint([e.lat, e.lon]);
      const w = Math.max(label.length, place.length, val.length) * 6.4 + 16, h = 46;
      const side = (p.x + 12 + w > size.x - 8 && p.x - 12 - w > 0) ? 'l' : 'r';
      const bx = side === 'r' ? p.x + 12 : p.x - 12 - w;
      extBoxes.push([bx - 4, p.y - h / 2 - 4, bx + w + 4, p.y + h / 2 + 4]);
      L.marker([e.lat, e.lon], {
        interactive: false, keyboard: false, pane: 'extPane',
        icon: L.divIcon({ className: 'extmk', iconSize: [0, 0],
          html: `<i class="dot"></i><div class="lbl ${side}"><span class="k">${label}</span><b>${place}</b><b class="t">${val}</b></div>` }),
      }).addTo(extGroup);
    }
  }

  const EVENT_NAMES = { 'March Equinox': 'Vernal Equinox', 'June Solstice': 'Summer Solstice',
                        'September Equinox': 'Autumnal Equinox', 'December Solstice': 'Winter Solstice' };
  function eventTag(dateStr) {
    const y = +dateStr.slice(0, 4), ev = meta.events[String(y)];
    if (!ev) return '';
    for (const [k, iso] of Object.entries(ev)) {
      const t = new Date(iso.replace('Z', ':00Z'));
      const local = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
      if (iso.slice(0, 10) === dateStr || local === dateStr) return ` (${EVENT_NAMES[k]})`;
    }
    return '';
  }
  const longDate = (s) => { const [y, m, d] = s.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }); };

  function updateStatsAndTitle() {
    if (!field) return;
    const R = (state.view === 'globe' && globe && globe.range()) || viewStats(), E = screenExtremes();                // R: everything in view (title wording);  E: over land only
    drawExtremes(E);
    const { mn, mx } = R, clock = field.unit === 'clock';
    const stats = $('stats');
    stats.hidden = state.ext || !E;              // the red markers already show these two numbers
    if (!stats.hidden) {
      const [lo, hi] = extremeLabels(E);
      stats.innerHTML = `<div class="sub">In view, over land</div>${lo}: <b>${extremeValue(E.mn)}</b><br>${hi}: <b>${extremeValue(E.mx)}</b>`;
    }
    let t1, t2;
    if (state.mode === 'day') {
      t1 = state.layer === 'srise' ? 'Sunrise Time' : state.layer === 'sset' ? 'Sunset Time' : 'Length of Day';
      t2 = longDate(state.day) + eventTag(state.day) + (clock ? (state.tz ? ' · local clock time' : ' · local mean solar time') : '');
    } else {
      t2 = `${shortDate(state.a)}${eventTag(state.a)} → ${shortDate(state.b)}${eventTag(state.b)}`;
      if (state.layer === 'daylight') {
        t1 = `Total Daylight Hours ${mx <= 1e-6 ? 'Lost' : mn >= -1e-6 ? 'Gained' : 'Gained and Lost'}`;
      } else {
        t1 = `Change in ${state.layer === 'rise' ? 'Sunrise' : 'Sunset'} Time`;
        t2 += state.tz ? ' · local clock time, including DST' : ' · mean solar time';
      }
    }
    $('title1').textContent = t1; $('title2').textContent = t2;
  }

  let legNotes = [];
  function legendModel() {                  // the same description of the colour bar for screen and export
    const f = field, k = f.kind, neg = f.mode === 'neg', mixed = f.mode === 'mixed';
    let title, ends;
    if (k === 'daylight') {
      title = `${mixed ? 'Change in daylight' : neg ? 'Daylight lost' : 'Daylight gained'} (${f.minutes ? 'minutes' : 'hours'})`;
      ends = mixed ? ['Daylight lost', 'Daylight gained'] : neg ? ['More lost', 'Less lost'] : ['Less gained', 'More gained'];
    } else if (k === 'length') { title = 'Length of day (hours)'; ends = ['Shorter days', 'Longer days']; }
    else if (f.unit === 'clock') {
      title = `${k === 'srise' ? 'Sunrise' : 'Sunset'} (${state.tz ? 'local clock time' : 'mean solar time'})`; ends = ['Earlier', 'Later'];
    } else { title = `Change in ${k === 'rise' ? 'sunrise' : 'sunset'} time (minutes, + is later)`; ends = ['Earlier', 'Later']; }
    const label = (v) => {
      if (f.unit === 'clock') return fmtClock12(v).replace(':00 ', ' ');
      if (f.unit === 'h') return signed(tidy(f.minutes ? Math.round(v * 60) : v), k !== 'length');
      return signed(tidy(v), true);
    };
    return { title, ends, colors: f.colors, labels: f.edges.map(label) };
  }
  function updateLegend() {
    const f = field, m = legendModel(), n = m.colors.length, rgb = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
    $('legTitle').textContent = m.title;
    $('bar').style.background = n > 1 ? `linear-gradient(to right, ${m.colors.map((c, i) =>
      `${rgb(c)} ${(i / n * 100).toFixed(2)}% ${((i + 1) / n * 100).toFixed(2)}%`).join(',')})` : rgb(m.colors[0]);
    // thin the labels when the bar is too narrow for all of them
    const spacing = $('bar').clientWidth / n, widest = Math.max(1, ...m.labels.map((t) => t.length)) * 6.2 + 5;
    const every = Math.max(1, Math.ceil(widest / Math.max(1, spacing)));
    $('ticks').innerHTML = m.labels.map((t, i) => (i % every ? '' : `<span style="left:${((i + 1) / n * 100).toFixed(2)}%">${t}</span>`)).join('');
    $('legLow').textContent = `◂ ${m.ends[0]}`; $('legHigh').textContent = `${m.ends[1]} ▸`;
    // notes: regions with no rise / set, and the boundary line style
    legNotes = keyNotes(state.view === 'globe' && globe ? globe.special() : specialInView(visibleRect(), screenInverse()));
    $('legNote').innerHTML = legNotes.map((n) => `<span class="note">${n.tz ? '<span class="tzk"></span>' : `<span class="sw" style="background:${n.sw}"></span>`}${n.text}</span>`).join('');
  }
  function keyNotes({ night, up }) {
    const when = state.mode === 'day' ? 'all day' : 'on both dates', notes = [];
    if (night) notes.push({ sw: '#d9d9d9', text: `Sun stays down ${when}` });
    if (up) notes.push({ sw: '#ffffff', text: `Sun stays up ${when}` });
    if (state.tzLines) notes.push({ tz: true, text: state.mode === 'day' ? 'Time-zone boundary' : 'Time-zone boundary (dashed: clocks differ on one date only)' });
    return notes;
  }

  // ------------------------------------------------------------------ popup
  function nominalNoonMs(dateStr, lon) { const [y, m, d] = dateStr.split('-').map(Number); return Date.UTC(y, m - 1, d, 12) - lon * 4 * 60000; }
  function sampleRaw(arr, lat, lon) {      // bilinear on int32 offsets, nearest if a sentinel is involved
    const fi = clamp((lat - LAT0) / LATSTEP, 0, NLAT - 1), i0 = Math.min(NLAT - 2, fi | 0), ti = fi - i0;
    const fj = clamp((lon - LON0) / LONSTEP, 0, NLON - 1), j0 = Math.min(NLON - 2, fj | 0), tj = fj - j0;
    const g = (i, j) => arr[i * NLON + j];
    const a = g(i0, j0), b = g(i0, j0 + 1), c = g(i0 + 1, j0), d = g(i0 + 1, j0 + 1);
    if ([a, b, c, d].some((x) => x === PD || x === PN)) return g(Math.round(fi), Math.round(fj));
    return (a * (1 - tj) + b * tj) * (1 - ti) + (c * (1 - tj) + d * tj) * ti;
  }
  function dayEvents(day, dateStr, lat, lon) {
    const r = sampleRaw(day.R, lat, lon), s = sampleRaw(day.S, lat, lon);
    if (r === PD) return { kind: 'PD', len: 24 };
    if (r === PN) return { kind: 'PN', len: 0 };
    const noon = nominalNoonMs(dateStr, lon);
    return { kind: 'N', rise: noon + r * UNIT * 60000, set: noon + s * UNIT * 60000, len: (s - r) * UNIT / 60 };
  }
  const fmtCache = new Map();
  const fmtClock = (ms, zone) => {
    let f = fmtCache.get(zone);
    if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }); fmtCache.set(zone, f); }
    return f.format(ms);
  };
  const nowCache = new Map();
  function nowIn(zone) {                   // "Fri 3:41 PM EST" right now in that zone, plus its UTC offset
    let f = nowCache.get(zone);
    if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }); nowCache.set(zone, f); }
    const t = Date.now(), off = zoneOffsetMin(zone, t), a = Math.abs(off);
    return { text: f.format(t), utc: `UTC${off < 0 ? '\u2212' : '+'}${pad(Math.floor(a / 60))}:${pad(a % 60)}` };
  }
  const clockMin = (ms, zone) => (((ms + zoneOffsetMin(zone, ms) * 60000) / 60000) % 1440 + 1440) % 1440;
  const fmtDur = (h) => { const m = Math.round(h * 60); return `${Math.floor(m / 60)}h ${pad(m % 60)}m`; };
  const fmtDelta = (min) => { const s = min < 0 ? '−' : '+', a = Math.round(Math.abs(min)); return a >= 60 ? `${s}${Math.floor(a / 60)}h ${pad(a % 60)}m` : `${s}${a} min`; };
  const shortDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); };

  const LAYER_NAMES = { daylight: 'Daylight gained / lost', rise: 'Sunrise clock-time shift', set: 'Sunset clock-time shift',
                        srise: 'Sunrise time', sset: 'Sunset time', length: 'Length of day' };
  function fmtLayerValue(v) {
    if (v !== v) return 'no value (Sun stays up/down)';
    if (field.unit === 'clock') return fmtClock12(v);
    if (field.unit === 'h') return field.kind === 'length' ? fmtDur(v) : fmtDelta(v * 60);
    return fmtDelta(v);
  }
  function describe(lat, lon) {            // everything shown in the popup / hover tooltip for a point
    const hemi = `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? 'E' : 'W'}`;
    const zi = tzCell(lat, lon);
    if (zi < 0 || lat > DOM.latN || lat < DOM.latS) return { hemi, outside: true };
    const zone = zones[zi], day = state.mode === 'day';
    const ea = dayEvents(dayA, day ? state.day : state.a, lat, lon), eb = dayEvents(dayB, day ? state.day : state.b, lat, lon);
    const cell = (ev, k) => (ev.kind === 'N' ? fmtClock(ev[k], zone) : ev.kind === 'PD' ? 'Sun up all day' : 'Sun down all day');
    const dlt = (k) => {
      if (ea.kind !== 'N' || eb.kind !== 'N') return '—';
      let d = clockMin(eb[k], zone) - clockMin(ea[k], zone); if (d > 720) d -= 1440; if (d < -720) d += 1440;
      return fmtDelta(d);
    };
    return { hemi, zone, day, ea, eb, cell, dlt, value: valueAt(lat, lon), area: regionText(regionAt(lat, lon)) };
  }
  const zoneName = (z) => (z.startsWith('Etc/') ? 'Open ocean' : z.replace(/_/g, ' '));
  function infoHTML(d, compact, place) {
    const head = place ? `<b>${place.name}</b>, ${place.reg} <span class="tzn">pop. ${place.pop.toLocaleString('en-US')}</span><div class="tzn">${d.hemi}</div>` : `<b>${d.hemi}</b>`;
    if (d.outside) return `${head}<div class="note">Outside the gridded domain (${DOM.latS}°N–${DOM.latN}°N, ${-DOM.lonW}°W–${-DOM.lonE}°W): no sun data or time-zone info here.</div>`;
    const nz = nowIn(d.zone), { ea, eb, cell, dlt } = d;
    const zoneLine = `${d.area ? `<div><b>${d.area}</b></div>` : ''}<div class="zone"><b>${zoneName(d.zone)}</b> · ${nz.utc}<br>Now: ${nz.text}</div>`;
    const lay = `<div class="lay">${LAYER_NAMES[state.layer]}: <b>${fmtLayerValue(d.value)}</b></div>`;
    const table = d.day
      ? `<table><tr><th></th><th>${shortDate(state.day)}</th></tr>
         <tr><td>Sunrise</td><td>${cell(ea, 'rise')}</td></tr><tr><td>Sunset</td><td>${cell(ea, 'set')}</td></tr>
         <tr><td>Daylight</td><td>${fmtDur(ea.len)}</td></tr></table>`
      : `<table><tr><th></th><th>${shortDate(state.a)}</th><th>${shortDate(state.b)}</th><th>Change</th></tr>
         <tr><td>Sunrise</td><td>${cell(ea, 'rise')}</td><td>${cell(eb, 'rise')}</td><td>${dlt('rise')}</td></tr>
         <tr><td>Sunset</td><td>${cell(ea, 'set')}</td><td>${cell(eb, 'set')}</td><td>${dlt('set')}</td></tr>
         <tr><td>Daylight</td><td>${fmtDur(ea.len)}</td><td>${fmtDur(eb.len)}</td><td>${fmtDelta((eb.len - ea.len) * 60)}</td></tr></table>`;
    const note = compact ? '' : `<div class="note">Sunrise/sunset are local clock times (this zone's DST rules applied)${d.day ? '' : '; change = clock-time difference'}.
      Daylight length does not depend on the clock.</div>`;
    return `${head}${zoneLine}${lay}${table}${note}`;
  }
  const shortCache = new Map();
  const fmtShort = (ms, zone) => {
    let f = shortCache.get(zone);
    if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' }); shortCache.set(zone, f); }
    return f.format(ms);
  };
  function tipHTML(d, place) {             // brief: place/zone, local time, and the one value for the active layer (no coordinates)
    if (d.outside) return place ? `<b>${place.name}, ${place.reg}</b><div class="note">Outside the data domain</div>` : `<div class="note"><b>Outside the data domain</b></div>`;
    const nz = nowIn(d.zone), { ea, eb } = d, zname = zoneName(d.zone).replace('/', ' / ');
    const head = place ? `<b>${place.name}, ${place.reg}</b>` : `<b>${zname}</b>`;
    const zline = place ? `${zname} · ${nz.utc}` : nz.utc;
    const SD = 'Sun below horizon all day', SU = 'Sun above horizon all day';
    const sp = (ev) => (ev.kind === 'PD' ? SU : ev.kind === 'PN' ? SD : null);
    const one = (ev, k) => sp(ev) || fmtShort(ev[k], d.zone);
    // single-date value, or "A → B" for two dates; identical special states collapse into one plain phrase
    const pair = (label, k, dl) => {
      const pa = sp(ea), pb = sp(eb);
      if (pa && pa === pb) return `<b>${pa}</b>`;
      if (pa || pb) { const f = (sv, ev) => (sv ? `<b>${sv}</b>` : `${label.toLowerCase()} <b>${one(ev, k)}</b>`); return `${f(pa, ea)} \u2192 ${f(pb, eb)}`; }
      return `${label} <b>${one(ea, k)}</b> \u2192 <b>${one(eb, k)}</b> (<b>${dl}</b>)`;
    };
    const single = (label, k) => (sp(ea) ? `<b>${sp(ea)}</b>` : `${label} <b>${fmtShort(ea[k], d.zone)}</b>`);
    let line;
    switch (state.layer) {
      case 'daylight': line = (sp(ea) && sp(ea) === sp(eb)) ? `<b>${sp(ea)}</b>` : `Daylight <b>${fmtDur(ea.len)}</b> → <b>${fmtDur(eb.len)}</b> (<b>${fmtDelta((eb.len - ea.len) * 60)}</b>)`; break;
      case 'rise': line = pair('Sunrise', 'rise', d.dlt('rise')); break;
      case 'set': line = pair('Sunset', 'set', d.dlt('set')); break;
      case 'srise': line = single('Sunrise', 'rise'); break;
      case 'sset': line = single('Sunset', 'set'); break;
      default: line = sp(ea) ? `<b>${sp(ea)}</b>` : `Day length <b>${fmtDur(ea.len)}</b>`;
    }
    const area = d.area ? `<div>${d.area}</div>` : '';
    return `${head}${area}<div class="zone">${zline}<br>Now <b>${nz.text}</b></div><div class="lay">${line}</div>`;
  }
  const placeAt = (pt) => { const n = nearestPlace(pt, 14); return n ? { name: places.name[n.i], reg: places.reg[n.i], pop: places.pop[n.i] } : null; };

  function showPopup(e) {
    if (!dayA || !dayB) return;
    const lat = e.latlng.lat, lon = wrapLon(e.latlng.lng);
    L.popup({ maxWidth: 380 }).setLatLng(e.latlng).setContent(infoHTML(describe(lat, lon), false, placeAt(e.containerPoint))).openOn(map);
  }

  // ------------------------------------------------------------------ hover tooltip
  let tipRaf = 0, tipEvt = null;
  function hideTip() { $('tip').classList.remove('show'); }
  function showTip(lat, lon, town, point) {
    const tip = $('tip');
    tip.innerHTML = tipHTML(describe(lat, lon), town);
    tip.classList.add('show');
    const W = window.innerWidth, H = window.innerHeight, w = tip.offsetWidth, h = tip.offsetHeight;
    let x = point.x + 18, y = point.y + 18;
    if (x + w > W - 8) x = point.x - w - 14;
    if (y + h > H - 8) y = Math.max(8, H - h - 8);
    tip.style.transform = `translate(${Math.max(8, x)}px, ${Math.max(8, y)}px)`;
  }
  function moveTip(e) {
    if (!state.hover || !dayA || !dayB || (e.originalEvent && e.originalEvent.pointerType === 'touch')) return;
    if (map._popup && map.hasLayer(map._popup)) return hideTip();   // the popup already shows these values
    tipEvt = e;
    if (tipRaf) return;
    tipRaf = requestAnimationFrame(() => {
      tipRaf = 0;
      const ev = tipEvt;
      showTip(ev.latlng.lat, wrapLon(ev.latlng.lng), placeAt(ev.containerPoint), ev.containerPoint);
    });
  }

  // ------------------------------------------------------------------ orchestration
  let refreshToken = 0;
  async function refresh() {
    const my = ++refreshToken;
    try {
      toast('Loading…', false, 0);
      let a, b;
      if (state.mode === 'day') { a = b = await loadDay(state.day); }
      else [a, b] = await Promise.all([loadDay(state.a), loadDay(state.b)]);
      if (my !== refreshToken) return;
      dayA = a; dayB = b;
      buildField(); buildLandSamples(); updateLegend(); fieldLayer.redraw(); updateStatsAndTitle(); drawContours(); drawPlaces(); updateTzLines();
      syncGlobe();
      const ap = [a, b].find((d) => d.ref.approx);
      if (ap) toast(`Solar data for ${ap.ref.y} has not been generated; using ${ap.ref.dy} (differences are small).`, false, 6000);
      else $('status').className = '';
    } catch (err) {
      console.error(err); toast('Could not load data: ' + err.message, true, 8000);
    }
    updateTzHint(); writeHash();
  }

  function updateTzHint() {
    const clock = state.layer === 'srise' || state.layer === 'sset', shift = state.layer === 'rise' || state.layer === 'set';
    $('tzSection').hidden = !(clock || shift);   // day length does not depend on clocks
    $('tzHint').textContent = state.tz
      ? (clock ? 'Off: mean solar time, with solar noon at 12:00 everywhere.' : 'Includes any daylight saving change between the two dates.')
      : 'Showing mean solar time, with no time zones or daylight saving.';
  }

  // ------------------------------------------------------------------ basemap (vector, Natural Earth 1:50m)
  const STYLES = {
    original: { ocean: '#add8e6', land: '#98fb98', lake: '#add8e6', casing: 'rgba(255,255,255,.55)', coast: '#000', state: '#000', border: '#000', coastW: 0.7, stateW: 0.45, borderW: 0.9, lineOp: 0.85 },
    light: { ocean: '#dfe6ee', land: '#f6f7f9', lake: '#dfe6ee', casing: 'rgba(255,255,255,.55)', coast: '#27313f', state: '#3d4858', border: '#1b2330', coastW: 0.7, stateW: 0.5, borderW: 0.9, lineOp: 0.75 },
    dark: { ocean: '#0f1724', land: '#1c2636', lake: '#0f1724', casing: 'rgba(0,0,0,.45)', coast: '#9fb0c6', state: '#74869e', border: '#9fb0c6', coastW: 0.7, stateW: 0.45, borderW: 0.9, lineOp: 0.8 },
  };
  const toLL = (ring) => ring.map(([x, y]) => [y, x]);
  function buildBasemap() {
    landGroup = L.featureGroup().addTo(map); lakeGroup = L.featureGroup().addTo(map);
    coastGroup = L.featureGroup().addTo(map); stateGroup = L.featureGroup().addTo(map); borderGroup = L.featureGroup().addTo(map);
    nearCoast = L.featureGroup().addTo(map); nearState = L.featureGroup().addTo(map); nearBorder = L.featureGroup().addTo(map);
    fineCoast = L.featureGroup(); fineState = L.featureGroup(); fineBorder = L.featureGroup(); fineCasing = L.featureGroup();
    const poly = (g, pane) => (p) => L.polygon(p.map(toLL), { pane, stroke: false, fillOpacity: 1, interactive: false }).addTo(g);
    basemap.land.forEach(poly(landGroup, 'landPane'));
    basemap.lakes.forEach(poly(lakeGroup, 'landPane'));
    const line = (g, l) => L.polyline(toLL(l), { pane: 'baseLinesPane', interactive: false, smoothFactor: 0.5, fill: false }).addTo(g);
    for (const [kind, far, near] of [['coast', coastGroup, nearCoast], ['states', stateGroup, nearState], ['borders', borderGroup, nearBorder]]) {
      for (const part of splitByDomain(basemap[kind])) line(part.inside ? near : far, part.line);
    }
    applyStyle();
  }
  function applyStyle() {
    const s = STYLES[state.style] || STYLES.original;
    $('map').style.background = s.ocean;
    landGroup.setStyle({ fillColor: s.land }); lakeGroup.setStyle({ fillColor: s.lake });
    const deep = map.getZoom() >= 4.5 ? 1.7 : 1;           // state and national lines get heavier as they get rarer
    for (const g of [coastGroup, nearCoast, fineCoast]) g.setStyle({ color: s.coast, weight: s.coastW * (deep > 1 ? 1.3 : 1), opacity: s.lineOp });
    for (const g of [stateGroup, nearState, fineState]) g.setStyle({ color: s.state, weight: s.stateW * deep * (deep > 1 ? 1.3 : 1), opacity: s.lineOp });
    for (const g of [borderGroup, nearBorder, fineBorder]) g.setStyle({ color: s.border, weight: s.borderW * deep, opacity: deep > 1 ? 0.95 : s.lineOp });
    fineCasing.setStyle({ color: s.casing, weight: s.borderW * deep + 2.2, opacity: 1 });
  }
  const DETAIL_ZOOM = 3.25;
  let nearCoast, nearState, nearBorder, fineCoast, fineState, fineBorder, fineCasing, fineBuilt = false, detailOn = false;
  function splitByDomain(lines) {           // the 1:50m lines inside the data domain are swapped for 1:10m ones when zoomed in
    const inDom = ([x, y]) => x >= DOM.lonW && x <= DOM.lonE && y >= DOM.latS && y <= DOM.latN;
    const out = [];
    for (const l of lines) {
      let cur = [l[0]], inside = inDom(l[0]);
      for (let i = 1; i < l.length; i++) {
        cur.push(l[i]);
        const now = inDom(l[i]);
        if (now !== inside) { if (cur.length > 1) out.push({ inside, line: cur }); cur = [l[i]]; inside = now; }
      }
      if (cur.length > 1) out.push({ inside, line: cur });
    }
    return out;
  }
  function updateDetail() {
    if (!detail) return;
    const want = map.getZoom() >= DETAIL_ZOOM;
    if (want && !fineBuilt) {
      const add = (g, lines, pane = 'baseLinesPane') => lines.forEach((l) => L.polyline(l.pts.map(([x, y]) => [y, x]), { pane, interactive: false, smoothFactor: 0.7, fill: false }).addTo(g));
      add(fineCasing, detail.states, 'casingPane'); add(fineCasing, detail.borders, 'casingPane');
      add(fineCoast, detail.coast); add(fineCoast, detail.lakes); add(fineState, detail.states); add(fineBorder, detail.borders);
      fineBuilt = true;
    }
    if (want !== detailOn) {
      detailOn = want;
      for (const g of [nearCoast, nearState, nearBorder]) { if (want) g.remove(); else g.addTo(map); }
      for (const g of [fineCasing, fineCoast, fineState, fineBorder]) { if (want) g.addTo(map); else g.remove(); }
    }
    applyStyle();
  }

  // ------------------------------------------------------------------ high-resolution image export (PNG, 300 DPI)
  const EXPORT_DPI = 300;
  const EXPORT_SIZES = {                    // inches
    letter: [11, 8.5], tabloid: [17, 11], a4: [11.69, 8.27], view: [11, 0],
  };
  let exporting = false;
  const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(b) { let c = -1; for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
  function pngWithDpi(bytes, dpi) {          // insert a pHYs chunk right after IHDR so viewers / print software know the resolution
    const ppm = Math.round(dpi / 0.0254), chunk = new Uint8Array(21), dv = new DataView(chunk.buffer);
    dv.setUint32(0, 9); chunk.set([0x70, 0x48, 0x59, 0x73], 4); dv.setUint32(8, ppm); dv.setUint32(12, ppm); chunk[16] = 1;
    dv.setUint32(17, crc32(chunk.subarray(4, 17)));
    const out = new Uint8Array(bytes.length + 21);
    out.set(bytes.subarray(0, 33), 0); out.set(chunk, 33); out.set(bytes.subarray(33), 54);
    return out;
  }
  const yieldUI = () => new Promise((r) => setTimeout(r, 0));

  function wrapText(ctx, text, maxW) {
    const words = text.split(' '), lines = []; let cur = '';
    for (const w of words) { const t = cur ? cur + ' ' + w : w; if (cur && ctx.measureText(t).width > maxW) { lines.push(cur); cur = w; } else cur = t; }
    if (cur) lines.push(cur);
    return lines;
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }
  function cardBox(ctx, x, y, w, h, u) {
    ctx.save(); ctx.shadowColor = 'rgba(0,0,0,.28)'; ctx.shadowBlur = 8 * u; ctx.shadowOffsetY = 2 * u;
    ctx.fillStyle = 'rgba(255,255,255,.95)'; roundRect(ctx, x, y, w, h, 8 * u); ctx.fill(); ctx.restore();
    ctx.strokeStyle = 'rgba(0,0,0,.18)'; ctx.lineWidth = u; roundRect(ctx, x, y, w, h, 8 * u); ctx.stroke();
  }

  // Publication layout: header, framed map, colour bar, source and credit line.  Nothing floats over the data except
  // the two extreme-value call-outs and the scale bar.
  const PAGE_MARGIN_IN = 0.4;
  const pageScale = (Wo) => clamp(Math.sqrt(Wo / (11 * EXPORT_DPI)), 1, 1.3);
  function pageChrome(Wo, areas) {          // fixed page metrics (px) for a page Wo wide
    const s = pageScale(Wo), pt = EXPORT_DPI / 72 * s, M = Math.round(PAGE_MARGIN_IN * EXPORT_DPI * s);
    return { s, pt, M, header: Math.round((areas ? 61 : 46) * pt), bottom: Math.round(92 * pt) };
  }
  // zoomed-in exports list the areas shown and carry a locator map
  const isCloseUp = (box) => { const d = domainBoxMetres(); return !!admin && box.x1 - box.x0 < 0.55 * (d.x1 - d.x0); };

  // Small "you are here" map of North America; `outline` is the exported area as [lat, lon] points.
  function paintLocator(ctx, x, y, w, h, outline, pt) {
    const d = domainBoxMetres(), k = Math.min(w / (d.x1 - d.x0), h / (d.y1 - d.y0));
    const P = (lat, lon) => { const q = LCC.project({ lat, lng: lon > 84 ? lon - 360 : lon }); return [x + w / 2 + (q.x - (d.x0 + d.x1) / 2) * k, y + h / 2 - (q.y - (d.y0 + d.y1) / 2) * k]; };
    ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
    ctx.fillStyle = '#dfe6ee'; ctx.fillRect(x, y, w, h);
    ctx.fillStyle = '#f6f7f9';
    for (const poly of basemap.land) {
      ctx.beginPath();
      for (const ring of poly) { ring.forEach(([lo, la], i) => { const q = P(la, lo); if (i) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); }); ctx.closePath(); }
      ctx.fill('evenodd');
    }
    ctx.strokeStyle = '#64748b'; ctx.lineWidth = 0.35 * pt; ctx.beginPath();
    for (const l of [...basemap.coast, ...basemap.borders]) l.forEach(([lo, la], i) => { const q = P(la, lo); if (i) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); });
    ctx.stroke();
    ctx.beginPath(); outline.forEach(([la, lo], i) => { const q = P(la, lo); if (i) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); }); ctx.closePath();
    const xs = outline.map((c) => P(c[0], c[1]));
    const bw = Math.max(...xs.map((q) => q[0])) - Math.min(...xs.map((q) => q[0])), bh = Math.max(...xs.map((q) => q[1])) - Math.min(...xs.map((q) => q[1]));
    ctx.fillStyle = 'rgba(224,0,0,.25)'; ctx.fill(); ctx.strokeStyle = '#c40000'; ctx.lineWidth = 1.2 * pt; ctx.stroke();
    if (bw < 7 * pt && bh < 7 * pt) {            // too small to see: ring it
      const cx = xs.reduce((a, q) => a + q[0], 0) / xs.length, cy = xs.reduce((a, q) => a + q[1], 0) / xs.length;
      ctx.beginPath(); ctx.arc(cx, cy, 6 * pt, 0, 6.2832); ctx.stroke();
    }
    ctx.restore();
    ctx.strokeStyle = '#1b2330'; ctx.lineWidth = 0.9 * pt; ctx.strokeRect(x, y, w, h);
  }
  // first corner of the frame where a w x h box overlaps none of `boxes` (other than the margins around the frame)
  function freeCorner(fr, w, h, boxes, pad, order) {
    const xs = [fr.x + pad, fr.x + fr.w - pad - w], ys = [fr.y + pad, fr.y + fr.h - pad - h];
    const at = { tl: [xs[0], ys[0]], tr: [xs[1], ys[0]], bl: [xs[0], ys[1]], br: [xs[1], ys[1]] };
    const inner = boxes.filter((r) => r[0] >= fr.x - w * 4 && r[1] >= fr.y - h * 4 && r[2] <= fr.x + fr.w + w * 4 && r[3] <= fr.y + fr.h + h * 4);
    for (const k of order) { const [x, y] = at[k]; if (!inner.some((r) => x < r[2] && x + w > r[0] && y < r[3] && y + h > r[1])) return { x, y, w, h }; }
    return null;
  }
  function visibleRect() {                  // part of the map container not hidden behind the side panel
    const sz = map.getSize(), panelOpen = !$('panel').classList.contains('hidden') && sz.x > 760;
    const y0 = $('title').getBoundingClientRect().bottom + 4, y1 = $('legend').getBoundingClientRect().top - 4;
    return { x0: panelOpen ? $('panel').offsetWidth + 16 : 0, x1: sz.x, y0, y1: Math.max(y0 + 100, y1) };
  }
  function domainBoxMetres() {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    const add = (la, lo) => { const p = LCC.project({ lat: la, lng: lo }); x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); };
    for (let lo = DOM.lonW; lo <= DOM.lonE; lo += 1) { add(DOM.latS, lo); add(DOM.latN, lo); }
    add(DOM.latS, DOM.lonE); add(DOM.latN, DOM.lonE);
    return { x0, x1, y0, y1 };
  }
  function viewBoxMetres() {
    const v = visibleRect(), a = LCC.project(map.containerPointToLatLng([0, 0])), mpp = RES0 / Math.pow(2, map.getZoom());
    return { x0: a.x + v.x0 * mpp, x1: a.x + v.x1 * mpp, y0: a.y - v.y1 * mpp, y1: a.y - v.y0 * mpp };
  }
  function exportBox() {                    // what goes inside the map frame
    const choice = $('expFrame').value, view = viewBoxMetres(), dom = domainBoxMetres();
    if (choice === 'view') return view;
    if (choice === 'domain') return dom;
    const cx = (view.x0 + view.x1) / 2, cy = (view.y0 + view.y1) / 2;          // auto: zoomed out => whole grid
    const zoomedOut = view.x1 - view.x0 >= 0.9 * (dom.x1 - dom.x0) || view.y1 - view.y0 >= 0.9 * (dom.y1 - dom.y0);
    return zoomedOut && cx > dom.x0 && cx < dom.x1 && cy > dom.y0 && cy < dom.y1 ? dom : view;
  }
  function niceDistance(max) { const p = Math.pow(10, Math.floor(Math.log10(max))); return (max >= 5 * p ? 5 : max >= 2 * p ? 2 : 1) * p; }

  function calloutBox(ctx, it, px, py, mu, rightEdge) {
    ctx.font = `600 ${10 * mu}px ${PFONT}`; const w0 = ctx.measureText(it.label.toUpperCase()).width;
    ctx.font = `700 ${13 * mu}px ${PFONT}`; const w1 = ctx.measureText(it.val).width;
    ctx.font = `400 ${11.5 * mu}px ${PFONT}`; const w2 = ctx.measureText(it.place).width;
    const w = Math.max(w0, w1 + 8 * mu + w2) + 18 * mu, h = 34 * mu;
    let bx = px + 12 * mu + w > rightEdge - 6 * mu ? px - 12 * mu - w : px + 12 * mu, cy = py;
    if (bx < 4 * mu) {          // narrow screens: no room on either side of the dot, so sit above it
      bx = Math.max(4 * mu, Math.min(px - w / 2, rightEdge - w - 4 * mu));
      cy = py - h / 2 - 12 * mu;
    }
    return { it, px, py, cy, w, h, bx, w1, box: [Math.min(bx, px - 9 * mu), Math.min(cy - h / 2 - 3 * mu, py - 9 * mu), Math.max(bx + w, px + 9 * mu), Math.max(cy + h / 2 + 3 * mu, py + 9 * mu)] };
  }
  function paintCallout(ctx, { it, px, py, cy, w, h, bx, w1 }, mu) {
    ctx.fillStyle = 'rgba(255,255,255,.96)'; roundRect(ctx, bx, cy - h / 2, w, h, 4 * mu); ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,.35)'; ctx.lineWidth = mu * 0.8; ctx.stroke();
    const x0 = bx + 9 * mu; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#a30000'; ctx.font = `600 ${10 * mu}px ${PFONT}`; ctx.fillText(it.label.toUpperCase(), x0, cy - h / 2 + 13 * mu);
    ctx.fillStyle = '#111'; ctx.font = `700 ${13 * mu}px ${PFONT}`; ctx.fillText(it.val, x0, cy - h / 2 + 28 * mu);
    ctx.fillStyle = '#333'; ctx.font = `400 ${11.5 * mu}px ${PFONT}`; ctx.fillText(it.place, x0 + w1 + 8 * mu, cy - h / 2 + 28 * mu);
    ctx.beginPath(); ctx.arc(px, py, 6.5 * mu, 0, 6.2832); ctx.fillStyle = '#e00000'; ctx.fill(); ctx.lineWidth = 2 * mu; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.lineWidth = 0.8 * mu; ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.beginPath(); ctx.arc(px, py, 7.8 * mu, 0, 6.2832); ctx.stroke();
  }
  function pageText(ctx, Wo, Ho, pt, M, fr, areaLine, projection, special) {   // header, colour bar, key and credit
    const screenNotes = legNotes;
    legNotes = keyNotes(special);
    paintPageText(ctx, Wo, Ho, pt, M, fr, areaLine, projection);
    legNotes = screenNotes;
  }

  async function renderExport(Wo, Ho, progress) {
    const st = STYLES[state.style] || STYLES.original, f = field;
    const box = exportBox(), closeUp = isCloseUp(box);
    const { s, pt, M, header, bottom } = pageChrome(Wo, closeUp);
    const fr = { x: M, y: M + header, w: Wo - 2 * M, h: Ho - 2 * M - header - bottom };
    const mu = 2.7 * s;                                                  // size of one "screen pixel" of map text on paper
    const pad0 = 0.015;
    const k = Math.min(fr.w / ((box.x1 - box.x0) * (1 + 2 * pad0)), fr.h / ((box.y1 - box.y0) * (1 + 2 * pad0)));   // px per metre
    const cxm = (box.x0 + box.x1) / 2, cym = (box.y0 + box.y1) / 2, ccx = fr.x + fr.w / 2, ccy = fr.y + fr.h / 2;
    const tx = (X) => (X - cxm) * k + ccx, ty = (Y) => -(Y - cym) * k + ccy;
    const P = (lat, lon) => { const q = LCC.project({ lat, lng: lon > 84 ? lon - 360 : lon }); return [tx(q.x), ty(q.y)]; };
    const PP = (c) => { const q = P(c[0], c[1]); return { x: q[0], y: q[1] }; };
    const cv = document.createElement('canvas'); cv.width = Wo; cv.height = Ho;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, Wo, Ho);
    ctx.save(); ctx.beginPath(); ctx.rect(fr.x, fr.y, fr.w, fr.h); ctx.clip();
    ctx.fillStyle = st.ocean; ctx.fillRect(fr.x, fr.y, fr.w, fr.h);

    // --- land and lakes
    const polys = (list, color) => {
      ctx.fillStyle = color;
      for (const poly of list) {
        ctx.beginPath();
        for (const ring of poly) { ring.forEach(([x, y], i) => { const q = P(y, x); if (i) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); }); ctx.closePath(); }
        ctx.fill('evenodd');
      }
    };
    polys(basemap.land, st.land); polys(basemap.lakes, st.lake);
    progress('Land', 0.02); await yieldUI();

    // --- the data field, one page pixel at a time
    const fc = document.createElement('canvas'); fc.width = fr.w; fc.height = fr.h;
    const fctx = fc.getContext('2d'), img = fctx.createImageData(fr.w, fr.h), data = img.data, ll = [0, 0];
    for (let py = 0; py < fr.h; py++) {
      const Y = cym - (fr.y + py + 0.5 - ccy) / k;
      for (let px = 0; px < fr.w; px++) {
        LCC.inverse(cxm + (fr.x + px + 0.5 - ccx) / k, Y, ll);
        const lat = ll[0];
        if (lat < DOM.latS || lat > DOM.latN) continue;
        const lon = wrapLon(ll[1]);
        if (lon < DOM.lonW || lon > DOM.lonE) continue;
        const v = valueAt(lat, lon);
        let c;
        if (v !== v) { const sp = specialAt(lat, lon); if (!sp) continue; c = SPECIAL_RGB[sp]; } else c = colorOf(v, f);
        const o4 = (py * fr.w + px) * 4; data[o4] = c[0]; data[o4 + 1] = c[1]; data[o4 + 2] = c[2]; data[o4 + 3] = 255;
      }
      if (py % 48 === 47) { progress('Colouring the map', 0.05 + 0.75 * py / fr.h); await yieldUI(); }
    }
    fctx.putImageData(img, 0, 0);
    ctx.globalAlpha = state.opacity; ctx.drawImage(fc, fr.x, fr.y); ctx.globalAlpha = 1;
    fc.width = fc.height = 1;                                              // release the memory
    progress('Lines', 0.82); await yieldUI();

    // --- vector lines
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    const stroke = (list, color, w) => {
      ctx.strokeStyle = color; ctx.lineWidth = w * pt; ctx.globalAlpha = st.lineOp;
      ctx.beginPath();
      for (const l of list) l.forEach(([x, y], i) => { const q = P(y, x); if (i) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); });
      ctx.stroke(); ctx.globalAlpha = 1;
    };
    const fine = detail && box.x1 - box.x0 < 7.5e6;           // 1:10m lines on regional maps
    if (fine) {
      const vis = { x0: cxm - fr.w / 2 / k, x1: cxm + fr.w / 2 / k, y0: cym - fr.h / 2 / k, y1: cym + fr.h / 2 / k };
      let la0 = 90, la1 = -90, lo0 = 180, lo1 = -180;
      const llp = [0, 0];
      for (let i = 0; i <= 24; i++) for (let j = 0; j <= 24; j++) {
        LCC.inverse(vis.x0 + (vis.x1 - vis.x0) * i / 24, vis.y0 + (vis.y1 - vis.y0) * j / 24, llp);
        const lo = wrapLon(llp[1]); la0 = Math.min(la0, llp[0]); la1 = Math.max(la1, llp[0]); lo0 = Math.min(lo0, lo); lo1 = Math.max(lo1, lo);
      }
      const seen = (l) => l.box[2] >= lo0 - 1 && l.box[0] <= lo1 + 1 && l.box[3] >= la0 - 1 && l.box[1] <= la1 + 1;
      const pick = (kind) => detail[kind].filter(seen).map((l) => l.pts).concat(splitByDomain(basemap[kind] || []).filter((p) => !p.inside).map((p) => p.line));
      const close = box.x1 - box.x0 < 3.5e6 ? 1.5 : 1;
      stroke(pick('coast'), st.coast, 0.55); stroke(detail.lakes.filter(seen).map((l) => l.pts), st.coast, 0.4);
      const states = pick('states'), nations = pick('borders');
      ctx.save(); ctx.strokeStyle = st.casing; ctx.beginPath(); ctx.lineWidth = (0.45 * close + 1.3) * pt;
      for (const l of [...states, ...nations]) l.forEach(([x, y], i) => { const q = P(y, x); if (i) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); });
      ctx.stroke(); ctx.restore();
      stroke(states, st.state, 0.5 * close); stroke(nations, st.border, 0.95 * close);
    } else {
      stroke(basemap.coast, st.coast, 0.5); stroke(basemap.states, st.state, 0.3); stroke(basemap.borders, st.border, 0.7);
    }

    // contour lines (on the colour boundaries)
    if (state.lines) {
      ctx.strokeStyle = '#111'; ctx.globalAlpha = 0.65;
      for (const { lv, chains } of lineSets) {
        ctx.lineWidth = (lv === 0 && f.unit !== 'clock' ? 1.3 : 0.45) * pt;
        ctx.beginPath();
        for (const c of chains) c.forEach((q, i) => { const p = P(q[0], q[1]); if (i) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]); });
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // time-zone boundaries (only where clocks differ on the selected date(s))
    if (state.tzLines && tzPairs.length) {
      const dates = state.mode === 'day' ? [state.day] : [state.a, state.b], offs = dates.map(zoneOffsetsFor);
      const path = (p) => { ctx.beginPath(); for (const ring of p.main.getLatLngs()) ring.forEach((q, i) => { const c = P(q.lat, q.lng); if (i) ctx.lineTo(c[0], c[1]); else ctx.moveTo(c[0], c[1]); }); ctx.stroke(); };
      for (const pass of [0, 1]) for (const p of tzPairs) {
        const n = offs.filter((oo) => oo[p.a] !== oo[p.b]).length; if (!n) continue;
        ctx.setLineDash(n < dates.length ? [4 * pt, 3 * pt] : []);
        ctx.strokeStyle = pass ? 'rgba(75,28,143,.9)' : 'rgba(255,255,255,.7)'; ctx.lineWidth = (pass ? 0.9 : 2) * pt;
        path(p);
      }
      ctx.setLineDash([]);
    }
    progress('Labels', 0.88); await yieldUI();

    // --- areas that labels must avoid: outside the frame, and the scale bar
    const boxes = [[-1e5, -1e5, 1e5, fr.y], [-1e5, fr.y + fr.h, 1e5, 1e5], [-1e5, -1e5, fr.x, 1e5], [fr.x + fr.w, -1e5, 1e5, 1e5]];
    const barM = niceDistance(fr.w / 7 / k / 1000) * 1000, barMi = niceDistance(fr.w / 7 / k / 1609.344);
    const sb = { w: Math.max(barM, barMi * 1609.344) * k + 16 * pt, h: 30 * pt };
    const left = fr.x + 8 * pt, right = fr.x + fr.w - 8 * pt - sb.w, top = fr.y + 8 * pt, low = fr.y + fr.h - 8 * pt - sb.h;
    const corners = [[left, low], [right, low], [left, top], [right, top]];
    const inBoxes = (x, y) => boxes.some((r) => x > r[0] && x < r[2] && y > r[1] && y < r[3]);

    // markers at the extremes (over land, inside the frame)
    const ext = [];
    if (state.ext) {
      const inset = 14 * mu;
      const E = landExtremes((X, Y) => { const px = tx(X), py = ty(Y); return px > fr.x + inset && px < fr.x + fr.w - inset && py > fr.y + inset * 2 && py < fr.y + fr.h - inset * 2 && !inBoxes(px, py); }, { x: cxm, y: cym });
      if (E) for (const it of extremeItems(E)) {
        const [px, py] = P(it.e.lat, it.e.lon), c = calloutBox(ctx, it, px, py, mu, fr.x + fr.w);
        boxes.push(c.box); ext.push(c);
      }
    }

    const hits = ([x, y]) => boxes.some((r) => x < r[2] && x + sb.w > r[0] && y < r[3] && y + sb.h > r[1] && r[0] >= fr.x - 100 * mu && r[1] >= fr.y - 100 * mu && r[2] <= fr.x + fr.w + 100 * mu && r[3] <= fr.y + fr.h + 100 * mu);
    [sb.x, sb.y] = corners.find((c) => !hits(c)) || corners[0];
    boxes.push([sb.x, sb.y, sb.x + sb.w, sb.y + sb.h]);

    const inv = (() => { const ll = [0, 0]; return (x, y) => { LCC.inverse(cxm + (x - ccx) / k, cym - (y - ccy) / k, ll); return ll; }; })();
    let loc = null;
    if (closeUp) {
      loc = freeCorner(fr, 108 * pt, 84 * pt, boxes, 8 * pt, ['tr', 'tl', 'br', 'bl']);
      if (loc) boxes.push([loc.x - 4 * pt, loc.y - 4 * pt, loc.x + loc.w + 4 * pt, loc.y + loc.h + 4 * pt]);
    }

    // cities and towns stay inside the data grid so the surroundings stay quiet
    const ze = Math.log2(k / (3 * s) * RES0) + 1.2;                       // paper holds more names than a screen
    const pos = (i) => (places.lat[i] < DOM.latS || places.lat[i] > DOM.latN || places.lon[i] < DOM.lonW || places.lon[i] > DOM.lonE
      ? [-1e6, -1e6] : [tx(places.X[i]), ty(places.Y[i])]);
    const keep = reserveCities(ctx, Wo, Ho, pos, mu, popThreshold(ze), boxes);

    // state, province and country names
    const taken0 = boxes.concat(keep), nBefore = taken0.length;
    const areas = regionLabels(ctx, { x0: fr.x, y0: fr.y, x1: fr.x + fr.w, y1: fr.y + fr.h }, inv, mu, fr.w / k / 1000, taken0);
    if (state.regions) { boxes.push(...taken0.slice(nBefore)); paintRegionLabels(ctx, areas.items, mu); }

    // contour labels
    if (state.lines && state.labels && lineSets.length) {
      const m = 24 * mu, n0 = boxes.length, taken = boxes.concat(keep);
      const items = layoutContourLabels(PP, mu, { x: ccx, y: ccy }, (x, y) => x < fr.x + m || x > fr.x + fr.w - m || y < fr.y + m || y > fr.y + fr.h - m || inBoxes(x, y), taken);
      boxes.push(...taken.slice(n0 + keep.length));
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (const it of items) {
        ctx.save(); ctx.translate(it.x, it.y); ctx.rotate(it.ang * Math.PI / 180);
        ctx.font = `600 ${11 * mu}px ${PFONT}`;
        const w = ctx.measureText(it.text).width + 8 * mu;
        ctx.fillStyle = 'rgba(255,255,255,.93)'; roundRect(ctx, -w / 2, -it.h / 2, w, it.h, 3 * mu); ctx.fill();
        ctx.fillStyle = '#111'; ctx.fillText(it.text, 0, 0.5 * mu); ctx.restore();
      }
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }

    if (places && state.places) paintPlaces(ctx, layoutPlaces(ctx, Wo, Ho, pos, mu, popThreshold(ze), boxes, 1400), mu);

    for (const c of ext) paintCallout(ctx, c, mu);

    // scale bar (kilometres above, miles below)
    ctx.fillStyle = 'rgba(255,255,255,.92)'; ctx.fillRect(sb.x, sb.y, sb.w, sb.h);
    const bx0 = sb.x + 8 * pt, mid = sb.y + sb.h / 2;
    ctx.strokeStyle = '#111'; ctx.lineWidth = 0.9 * pt; ctx.lineCap = 'butt'; ctx.beginPath();
    ctx.moveTo(bx0, mid); ctx.lineTo(bx0 + Math.max(barM, barMi * 1609.344) * k, mid);
    ctx.moveTo(bx0, mid - 5 * pt); ctx.lineTo(bx0, mid + 5 * pt);
    ctx.moveTo(bx0 + barM * k, mid - 5 * pt); ctx.lineTo(bx0 + barM * k, mid);
    ctx.moveTo(bx0 + barMi * 1609.344 * k, mid); ctx.lineTo(bx0 + barMi * 1609.344 * k, mid + 5 * pt); ctx.stroke();
    ctx.fillStyle = '#111'; ctx.font = `600 ${7.5 * pt}px ${PFONT}`; ctx.textAlign = 'left';
    ctx.fillText(`${barM / 1000} km`, bx0 + 3 * pt, mid - 3 * pt); ctx.fillText(`${barMi} mi`, bx0 + 3 * pt, mid + 9 * pt);
    ctx.restore();                                                         // end of map clip
    ctx.strokeStyle = '#1b2330'; ctx.lineWidth = 0.9 * pt; ctx.strokeRect(fr.x, fr.y, fr.w, fr.h);

    if (loc) {
      const outline = [];
      const edge = (x0, y0, x1, y1) => { for (let i = 0; i < 12; i++) { const p = inv(x0 + (x1 - x0) * i / 12, y0 + (y1 - y0) * i / 12); outline.push([p[0], wrapLon(p[1])]); } };
      edge(fr.x, fr.y, fr.x + fr.w, fr.y); edge(fr.x + fr.w, fr.y, fr.x + fr.w, fr.y + fr.h);
      edge(fr.x + fr.w, fr.y + fr.h, fr.x, fr.y + fr.h); edge(fr.x, fr.y + fr.h, fr.x, fr.y);
      paintLocator(ctx, loc.x, loc.y, loc.w, loc.h, outline, pt);
    }

    pageText(ctx, Wo, Ho, pt, M, fr, closeUp ? areaSentence(areas.present) : '', '',
      specialInView({ x0: fr.x, y0: fr.y, x1: fr.x + fr.w, y1: fr.y + fr.h }, inv));
    return cv;
  }

  function paintPageText(ctx, Wo, Ho, pt, M, fr, areaLine, projection) {
    const F = (weight, size) => `${weight} ${size * pt}px ${PFONT}`;
    const fit = (text, weight, size, maxW) => { let z = size; do { ctx.font = F(weight, z); z -= 0.5; } while (ctx.measureText(text).width > maxW && z > 6); };
    ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
    // header
    ctx.fillStyle = '#111827'; fit($('title1').textContent, 700, 22, fr.w); ctx.fillText($('title1').textContent, M, M + 19 * pt);
    ctx.fillStyle = '#374151'; fit($('title2').textContent, 400, 13, fr.w); ctx.fillText($('title2').textContent, M, M + 36 * pt);
    if (areaLine) { ctx.fillStyle = '#111827'; fit(areaLine, 600, 11, fr.w); ctx.fillText(areaLine, M, M + 52 * pt); }
    // colour bar
    const m = legendModel(), n = m.colors.length;
    const bw = Math.min(fr.w, 560 * pt), bx = (Wo - bw) / 2;
    let y = fr.y + fr.h + 17 * pt;
    ctx.textAlign = 'center'; ctx.fillStyle = '#111827'; ctx.font = F(600, 10); ctx.fillText(m.title, Wo / 2, y);
    y += 5 * pt;
    const bh = 11 * pt;
    m.colors.forEach((c, i) => { const a = Math.round(bx + i / n * bw), b = Math.round(bx + (i + 1) / n * bw); ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`; ctx.fillRect(a, y, b - a, bh); });
    ctx.strokeStyle = '#374151'; ctx.lineWidth = 0.6 * pt; ctx.strokeRect(bx, y, bw, bh);
    ctx.font = F(400, 8.5); ctx.fillStyle = '#111827';
    const widest = Math.max(0, ...m.labels.map((t) => ctx.measureText(t).width)) + 4 * pt, every = Math.max(1, Math.ceil(widest / (bw / n)));
    ctx.beginPath();
    m.labels.forEach((t, i) => { const x = bx + (i + 1) / n * bw; ctx.moveTo(x, y); ctx.lineTo(x, y + bh + 3 * pt); if (!(i % every)) ctx.fillText(t, x, y + bh + 11.5 * pt); });
    ctx.stroke();
    y += bh + 23 * pt;
    ctx.fillStyle = '#4b5563'; ctx.font = F(400, 8);
    ctx.textAlign = 'left'; ctx.fillText(`◂ ${m.ends[0]}`, bx, y);
    ctx.textAlign = 'right'; ctx.fillText(`${m.ends[1]} ▸`, bx + bw, y);
    // symbol key, centred between the two end labels
    if (legNotes.length) {
      const gap = 14 * pt, sym = 15 * pt;
      ctx.textAlign = 'left';
      const widths = legNotes.map((nt) => sym + ctx.measureText(nt.text).width), total = widths.reduce((a, b) => a + b, 0) + gap * (legNotes.length - 1);
      const endW = Math.max(ctx.measureText(m.ends[0]).width, ctx.measureText(m.ends[1]).width) + 24 * pt;
      if (total > bw - 2 * endW) y += 12 * pt;
      let x = Wo / 2 - total / 2;
      legNotes.forEach((nt, i) => {
        if (nt.sw) { ctx.fillStyle = nt.sw; ctx.fillRect(x, y - 7.5 * pt, 10 * pt, 8.5 * pt); ctx.strokeStyle = '#6b7280'; ctx.lineWidth = 0.6 * pt; ctx.strokeRect(x, y - 7.5 * pt, 10 * pt, 8.5 * pt); }
        if (nt.tz) { ctx.strokeStyle = '#4b1c8f'; ctx.lineWidth = 1.6 * pt; ctx.beginPath(); ctx.moveTo(x, y - 3 * pt); ctx.lineTo(x + 11 * pt, y - 3 * pt); ctx.stroke(); }
        ctx.fillStyle = '#4b5563'; ctx.fillText(nt.text, x + sym, y); x += widths[i] + gap;
      });
    }
    // source and credit
    const fy = Ho - M;
    ctx.strokeStyle = '#d1d5db'; ctx.lineWidth = 0.6 * pt; ctx.beginPath(); ctx.moveTo(M, fy - 22 * pt); ctx.lineTo(Wo - M, fy - 22 * pt); ctx.stroke();
    ctx.font = F(400, 7); ctx.fillStyle = '#4b5563'; ctx.textAlign = 'left';
    ctx.fillText('Sunrise and sunset computed with PyEphem (U.S. Naval Observatory rise/set convention).', M, fy - 10 * pt);
    ctx.fillText(`${projection || 'Lambert Conformal Conic, 33°/45°N, 96°W'}. Basemap and boundaries: Natural Earth. Places: GeoNames (CC BY 4.0).`, M, fy);
    ctx.textAlign = 'right';
    ctx.font = F(600, 8); ctx.fillStyle = '#111827'; ctx.fillText('Data compiled and map created by Aaron Perry', Wo - M, fy - 10 * pt);
    ctx.font = F(400, 7); ctx.fillStyle = '#4b5563'; ctx.fillText('aaronperry-dev.github.io', Wo - M, fy);
    ctx.textAlign = 'left';
  }

  function exportDims() {
    const key = $('expSize').value, [wi, hi] = EXPORT_SIZES[key] || EXPORT_SIZES.letter;
    const Wo = Math.round(wi * EXPORT_DPI);
    if (hi) return [Wo, Math.round(hi * EXPORT_DPI)];
    const onGlobe = state.view === 'globe' && globe, b = exportBox();                     // page height follows the map's shape
    const { M, header, bottom } = pageChrome(Wo, !onGlobe && isCloseUp(b)), aspect = onGlobe ? globe.exportAspect() : (b.y1 - b.y0) / (b.x1 - b.x0);
    return [Wo, clamp(Math.round((Wo - 2 * M) * aspect) + 2 * M + header + bottom, 1800, 4500)];
  }
  async function exportPNG() {
    if (exporting || !field) return;
    exporting = true; const btn = $('expBtn'); btn.disabled = true;
    try {
      const [Wo, Ho] = exportDims(), t0 = performance.now();
      const prog = (what, f) => toast(`Exporting ${Wo} × ${Ho} px · ${what} ${Math.round(f * 100)}%`, false, 0);
      prog('Starting', 0); await yieldUI();
      const onGlobe = state.view === 'globe' && globe;
      const cv = onGlobe ? await globe.renderExport(Wo, Ho, prog) : await renderExport(Wo, Ho, prog);
      toast('Encoding PNG…', false, 0); await yieldUI();
      const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
      if (!blob) throw new Error('the browser could not encode an image this large');
      const out = pngWithDpi(new Uint8Array(await blob.arrayBuffer()), EXPORT_DPI);
      const when = state.mode === 'day' ? state.day : `${state.a}_to_${state.b}`;
      const name = `daylight_${state.layer}_${when}${onGlobe ? '_globe' : ''}_${EXPORT_DPI}dpi.png`;
      const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([out], { type: 'image/png' })); a.download = name;
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      toast(`Saved ${name} (${Wo} × ${Ho} px, ${(out.length / 1048576).toFixed(1)} MB, ${((performance.now() - t0) / 1000).toFixed(0)} s)`, false, 6000);
      return { name, Wo, Ho, bytes: out.length, bytesArr: out };
    } catch (err) {
      console.error(err); toast('Export failed: ' + err.message, true, 8000);
    } finally { exporting = false; btn.disabled = false; }
  }

  function fitDomain(animate = false) {      // zoom/centre the data domain in the unobstructed part of the map
    const b = domainBoxMetres(), sz = map.getSize(), wide = sz.x > 760;
    const left = wide && !$('panel').classList.contains('hidden') ? $('panel').offsetWidth + 16 : 0, top = wide ? 76 : 84, low = wide ? 140 : 150;
    const z = Math.floor(Math.log2(Math.min((sz.x - left - 16) / ((b.x1 - b.x0) / RES0), (sz.y - top - low) / ((b.y1 - b.y0) / RES0))) * 4) / 4;
    const mpp = RES0 / Math.pow(2, z);
    map.setView(LCC.unproject(L.point((b.x0 + b.x1) / 2 - left / 2 * mpp, (b.y0 + b.y1) / 2 + (top - low) / 2 * mpp)), z, { animate });
  }

  // ------------------------------------------------------------------ URL hash
  const LAYERS = { change: ['daylight', 'rise', 'set'], day: ['srise', 'sset', 'length'] };
  const isoRe = /^\d{4}-\d{2}-\d{2}$/;
  const localISO = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  let hashTimer;
  function writeHash() {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(() => {
      const c = map.getCenter();
      const h = `m=${state.mode}&a=${state.a}&b=${state.b}&d=${state.day}&l=${state.layer}&tz=${state.tz ? 1 : 0}&st=${state.style}&sc=${state.scheme}&rp=${state.ramp}&pl=${state.places ? 1 : 0}&pv=${state.placeVals ? 1 : 0}&zl=${state.tzLines ? 1 : 0}&ho=${state.hover ? 1 : 0}&ex=${state.ext ? 1 : 0}&rg=${state.regions ? 1 : 0}&vw=${state.view}${globe && globe.camera() ? `&g=${globe.camera().join(',')}` : ''}&v=${c.lat.toFixed(2)},${c.lng.toFixed(2)},${map.getZoom()}`;
      history.replaceState(null, '', '#' + h);
    }, 300);
  }
  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1)); let view = null;
    state.day = localISO(new Date());
    if (isoRe.test(p.get('a') || '')) state.a = p.get('a');
    if (isoRe.test(p.get('b') || '')) state.b = p.get('b');
    if (isoRe.test(p.get('d') || '')) state.day = p.get('d');
    if (['change', 'day'].includes(p.get('m'))) state.mode = p.get('m');
    const l = p.get('l');
    if (l === 'length' && !p.get('m')) { state.mode = 'day'; if (!p.get('d')) state.day = state.b; }   // old links
    if ([...LAYERS.change, ...LAYERS.day].includes(l)) state.layer = l;
    if (!LAYERS[state.mode].includes(state.layer)) state.layer = LAYERS[state.mode][0];
    if (p.get('tz') !== null) state.tz = p.get('tz') !== '0';
    if (STYLES[p.get('st')]) state.style = p.get('st');
    if (['bins', 'classes'].includes(p.get('sc'))) state.scheme = p.get('sc');
    if (['turbo', 'spectral', 'brewer'].includes(p.get('rp'))) state.ramp = p.get('rp');
    for (const [k, key] of [['pl', 'places'], ['pv', 'placeVals'], ['zl', 'tzLines'], ['ho', 'hover'], ['ex', 'ext'], ['rg', 'regions']]) if (p.get(k) !== null) state[key] = p.get(k) === '1';
    if (p.get('vw') === 'globe') state.view = 'globe';
    if (p.get('g')) { const g = p.get('g').split(',').map(Number); if (g.length === 5 && g.every(isFinite)) globeCamera = { center: [g[1], g[0]], zoom: g[2], bearing: g[3], pitch: g[4] }; }
    if (p.get('v')) { const v = p.get('v').split(',').map(Number); if (v.length === 3 && v.every(isFinite)) view = v; }
    return view;
  }

  // ------------------------------------------------------------------ presets
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const nice = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${MONTHS[m - 1]} ${d}, ${y}`; };
  const addDays = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, d + n)); return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`; };
  function solarEvents() {                 // solstices / equinoxes, with the date in the viewer's own time zone
    const evs = [];
    for (const [y, o] of Object.entries(meta.events)) for (const [k, iso] of Object.entries(o)) {
      evs.push({ name: EVENT_NAMES[k], key: k, y: +y, date: localISO(new Date(iso.replace('Z', ':00Z'))) });
    }
    return evs.sort((p, q) => (p.date < q.date ? -1 : 1));
  }
  function buildPresets() {
    const today = localISO(new Date()), evs = solarEvents(), sel = $('preset');
    const upcoming = evs.filter((e) => e.date > today).slice(0, 4);
    const prev = evs.filter((e) => e.date <= today).slice(-1);
    const list = [];
    if (state.mode === 'day') {
      list.push({ label: `Today (${nice(today)})`, day: today });
      list.push({ label: 'Tomorrow', day: addDays(today, 1) });
      for (const e of [...prev, ...upcoming]) list.push({ label: `${e.name} ${e.y} (${nice(e.date)})`, day: e.date });
      for (const e of evs.filter((x) => x.y === new Date().getFullYear() + 1 && !upcoming.includes(x)).slice(0, 4)) list.push({ label: `${e.name} ${e.y} (${nice(e.date)})`, day: e.date });
    } else {
      list.push({ label: 'Original plot: Aug 20 → Autumnal Equinox 2025', a: '2025-08-20', b: (evs.find((e) => e.key === 'September Equinox' && e.y === 2025) || {}).date || '2025-09-22' });
      for (const e of upcoming) list.push({ label: `Today → ${e.name} ${e.y} (${nice(e.date)})`, a: today, b: e.date });
      list.push({ label: 'Today → 30 days from now', a: today, b: addDays(today, 30) });
      list.push({ label: '30 days ago → Today', a: addDays(today, -30), b: today });
      const seq = [...prev, ...upcoming];
      for (let i = 0; i + 1 < seq.length; i++) list.push({ label: `${seq[i].name} ${seq[i].y} → ${seq[i + 1].name} ${seq[i + 1].y}`, a: seq[i].date, b: seq[i + 1].date });
      const find = (k, y) => (evs.find((e) => e.key === k && e.y === y) || {}).date;
      const Y = new Date().getFullYear();
      const pair = (label, a, b) => { if (a && b && !list.some((p) => p.a === a && p.b === b)) list.push({ label, a, b }); };
      pair(`Vernal → Autumnal Equinox ${Y}`, find('March Equinox', Y), find('September Equinox', Y));
      pair(`Summer → Winter Solstice ${Y}`, find('June Solstice', Y), find('December Solstice', Y));
      pair(`Winter Solstice ${Y} → Summer Solstice ${Y + 1}`, find('December Solstice', Y), find('June Solstice', Y + 1));
    }
    sel.innerHTML = '<option value="">Presets…</option>' + list.map((p, i) => `<option value="${i}">${p.label}</option>`).join('');
    sel.onchange = () => {
      const p = list[+sel.value]; if (!p) return;
      if (p.day) state.day = p.day; else { state.a = p.a; state.b = p.b; }
      syncInputs(); refresh(); sel.value = '';
    };
  }
  function syncInputs() { $('dateA').value = state.a; $('dateB').value = state.b; $('dateD').value = state.day; }

  function applyModeUI() {
    const day = state.mode === 'day';
    $('rowChange').hidden = day; $('rowDay').hidden = !day; $('swap').hidden = day;
    $('layersChange').hidden = day; $('layersDay').hidden = !day;
    $('datesHead').textContent = day ? 'Date / solar event' : 'Dates';
    document.querySelectorAll('input[name=mode]').forEach((r) => { r.checked = r.value === state.mode; });
    document.querySelectorAll('input[name=layer]').forEach((r) => { r.checked = r.value === state.layer; });
    buildPresets(); syncInputs();
  }
  function setMode(m) {
    if (m === state.mode) return;
    state.mode = m; state.layer = LAYERS[m][0];
    if (m === 'day' && state.day === '') state.day = localISO(new Date());
    applyModeUI(); refresh();
  }

  // ------------------------------------------------------------------ flat map <-> globe
  let globeCamera = null, mapLibre = null;
  const loadMapLibre = () => mapLibre || (mapLibre = new Promise((ok, no) => {
    const add = (tag, props) => { const el = document.head.appendChild(Object.assign(document.createElement(tag), props)); el.onerror = () => { mapLibre = null; no(new Error(`could not load ${props.src || props.href}`)); }; return el; };
    const css = add('link', { rel: 'stylesheet', href: 'vendor/maplibre/maplibre-gl.css' });
    document.head.insertBefore(css, document.querySelector('link[href="assets/style.css"]'));      // our styles win
    add('script', { src: 'vendor/maplibre/maplibre-gl.js' }).onload = () => add('script', { src: 'assets/globe.js' }).onload = ok;
  }));
  function globeApi() {
    return {
      state, $, STYLES, SPECIAL_RGB, PFONT, LCC,
      dom: () => DOM, field: () => field, basemap: () => basemap, detail: () => detail, admin: () => admin,
      places: () => places, lineSets: () => lineSets, tzPairs: () => tzPairs,
      wrapLon, valueAt, specialAt, colorOf, splitByDomain, zoneOffsetsFor, visibleRect,
      layoutPlaces, paintPlaces, popThreshold, reserveCities, regionLabels, paintRegionLabels, areaSentence, specialInView,
      layoutContourLabels, landExtremes, extremeItems, calloutBox, paintCallout,
      niceDistance, paintLocator, pageChrome, pageText, roundRect, yieldUI,
      showTip, hideTip,
      popupHTML: (lat, lon, town) => infoHTML(describe(lat, lon), false, town),
      viewChanged: () => { if (state.view === 'globe' && field) { updateLegend(); updateStatsAndTitle(); writeHash(); } },
    };
  }
  function applyViewUI() {
    const g = state.view === 'globe';
    document.body.classList.toggle('globe', g);
    document.querySelectorAll('input[name=view]').forEach((r) => { r.checked = r.value === state.view; });
    $('globeHint').hidden = !g;
    $('viewBtn').setAttribute('aria-pressed', String(g));
    $('viewBtn').title = $('viewBtn').ariaLabel = g ? 'Switch to the flat map' : 'Switch to the 3D globe';
    $('expFrame').options[2].textContent = g ? 'Whole globe' : 'Whole map';
  }
  async function setView(v) {
    state.view = v; applyViewUI(); hideTip(); map.closePopup();
    if (v === 'globe') {
      try {
        if (!(globe && globe.map)) toast('Loading the globe…', false, 0);
        await loadMapLibre();
        if (!globe) globe = window.createGlobe(globeApi());
        if (state.view !== 'globe') return;
        await globe.show(globeCamera);
        $('status').className = '';
      } catch (err) {
        console.warn('globe', err);
        globe = null; state.view = 'map'; applyViewUI(); $('globe').hidden = true; $('globe').innerHTML = '';
        toast('The 3D globe needs WebGL, which this browser could not start.', true, 7000);
      }
    } else if (globe) globe.hide();
    if (field) { updateLegend(); updateStatsAndTitle(); }
    placeLabels(); writeHash();
  }

  // ------------------------------------------------------------------ init
  async function init() {
    if (typeof DecompressionStream === 'undefined') { toast('This browser lacks DecompressionStream; please use a current Chrome, Edge, Firefox or Safari.', true, 0); return; }
    toast('Loading grids…', false, 0);
    meta = await (await fetch('data/meta.json')).json();
    const g = meta.grid;
    NLAT = g.nlat; NLON = g.nlon; NC = NLON; LAT0 = g.latStart; LATSTEP = g.latStep; LON0 = g.lonStart; LONSTEP = g.lonStep;
    UNIT = meta.unitMin; PD = meta.PD; PN = meta.PN; DOM = meta.domain;
    const T = meta.tz;
    zones = T.zones; tzRes = T.res; tzNLON = T.nlon; tzNLAT = T.nlat; tzLat0 = T.lat0; tzLon0 = T.lon0;
    {
      const raw = await fetchGz('data/tz.bin.gz');
      tzIdx = T.dtype === 'u1' ? new Uint8Array(raw) : new Uint16Array(raw);
      if (T.vdelta) for (let i = 1; i < tzNLAT; i++) { const o = i * tzNLON, q = o - tzNLON; for (let j = 0; j < tzNLON; j++) tzIdx[o + j] ^= tzIdx[q + j]; }
    }
    zoneAtGrid = new Uint16Array(NLAT * NC);
    for (let i = 0; i < NLAT; i++) for (let j = 0; j < NC; j++) {
      const z = tzCell(clamp(LAT0 + i * LATSTEP, DOM.latS + 1e-6, DOM.latN - 1e-6), clamp(LON0 + j * LONSTEP, DOM.lonW + 1e-6, DOM.lonE - 1e-6));
      zoneAtGrid[i * NC + j] = z < 0 ? 0 : z;
    }
    basemap = JSON.parse(new TextDecoder().decode(await fetchGz('data/basemap.json.gz')));
    buildLandMask();

    const view = readHash();
    if (window.innerWidth < 760) $('panel').classList.add('hidden');
    document.body.classList.toggle('panel-open', !$('panel').classList.contains('hidden'));
    map = L.map('map', { crs: LCC_CRS, center: [40, -96], zoom: 1, minZoom: 0, maxZoom: 7, zoomSnap: 0.25, zoomDelta: 0.5, wheelPxPerZoomLevel: 90,
                         zoomControl: false, preferCanvas: true, attributionControl: true, zoomAnimation: false, fadeAnimation: false });
    map.attributionControl.setPrefix(false);
    map.attributionControl.addAttribution('Generated using PyEphem \u00b7 Data compiled and map created by Aaron Perry (<a href="https://aaronperry-dev.github.io" target="_blank" rel="noopener">aaronperry-dev.github.io</a>) \u00b7 Natural Earth \u00b7 <a href="https://www.geonames.org" target="_blank" rel="noopener">GeoNames</a> (CC BY 4.0) \u00b7 <a href="https://leafletjs.com">Leaflet</a>');
    L.control.zoom({ position: 'topright' }).addTo(map);
    L.control.scale({ position: 'bottomright', imperial: true }).addTo(map);
    const pane = (name, z, ptr = false) => { const p = map.createPane(name); p.style.zIndex = z; if (!ptr) p.style.pointerEvents = 'none'; };
    pane('landPane', 200); pane('fieldPane', 250); pane('baseLinesPane', 300); pane('linesPane', 420); pane('labelsPane', 450); pane('tzPane', 410); pane('casingPane', 299); pane('placesPane', 470); pane('extPane', 480);
    buildBasemap();
    fieldLayer = new FieldLayer({ pane: 'fieldPane', opacity: state.opacity, tileSize: 256, keepBuffer: 2, updateWhenZooming: false, minZoom: 0, maxZoom: 7 }).addTo(map);
    linesGroup = L.layerGroup().addTo(map); labelGroup = L.layerGroup().addTo(map); extGroup = L.layerGroup().addTo(map); tzGroup = L.layerGroup().addTo(map);
    placesCanvas = L.DomUtil.create('canvas', 'places-canvas', map.getPane('placesPane'));
    if (view) map.setView([view[0], view[1]], view[2], { animate: false }); else fitDomain(false);

    // controls
    $('style').value = state.style; $('useTz').checked = state.tz; $('opacity').value = state.opacity;
    $('scheme').value = state.scheme;
    let dt; const debounced = () => { clearTimeout(dt); dt = setTimeout(refresh, 150); };
    document.querySelectorAll('input[name=layer]').forEach((r) => { r.onchange = () => { if (r.checked) { state.layer = r.value; refresh(); } }; });
    document.querySelectorAll('input[name=mode]').forEach((r) => { r.onchange = () => { if (r.checked) setMode(r.value); }; });
    $('scheme').onchange = () => { state.scheme = $('scheme').value; if (field) { setColors(field); fieldLayer.redraw(); updateLegend(); drawContours(); syncGlobe(); } writeHash(); };
    $('dateD').onchange = () => { if ($('dateD').value) { state.day = $('dateD').value; debounced(); } };
    $('dateA').onchange = () => { if ($('dateA').value) { state.a = $('dateA').value; debounced(); } };
    $('dateB').onchange = () => { if ($('dateB').value) { state.b = $('dateB').value; debounced(); } };
    $('swap').onclick = () => { [state.a, state.b] = [state.b, state.a]; syncInputs(); refresh(); };
    $('useTz').onchange = () => { state.tz = $('useTz').checked; refresh(); };
    $('showLines').onchange = () => { state.lines = $('showLines').checked; drawContours(); syncGlobe(); };
    $('showLabels').onchange = () => { state.labels = $('showLabels').checked; placeLabels(); };
    $('showPlaces').checked = state.places; $('showPlaceVals').checked = state.placeVals; $('showTzLines').checked = state.tzLines; $('showHover').checked = state.hover; $('showExt').checked = state.ext;
    $('ramp').value = state.ramp;
    $('showRegions').checked = state.regions;
    $('showRegions').onchange = () => { state.regions = $('showRegions').checked; placeLabels(); if (globe) globe.redraw(); writeHash(); };
    $('showPlaces').onchange = () => { state.places = $('showPlaces').checked; drawPlaces(); writeHash(); };
    $('showPlaceVals').onchange = () => { state.placeVals = $('showPlaceVals').checked; drawPlaces(); writeHash(); };
    $('showTzLines').onchange = () => { state.tzLines = $('showTzLines').checked; updateTzLines(); if (field) updateLegend(); syncGlobe(); writeHash(); };
    $('showExt').onchange = () => { state.ext = $('showExt').checked; updateStatsAndTitle(); placeLabels(); writeHash(); };
    $('showHover').onchange = () => { state.hover = $('showHover').checked; if (!state.hover) hideTip(); writeHash(); };
    $('ramp').onchange = () => {
      state.ramp = $('ramp').value;
      if (field) { field.pal = paletteFor(field.kind, field.mode); setColors(field); fieldLayer.redraw(); updateLegend(); drawContours(); syncGlobe(); }
      writeHash();
    };
    $('density').onchange = () => { state.density = +$('density').value; drawContours(); syncGlobe(); };
    $('opacity').oninput = () => { state.opacity = +$('opacity').value; fieldLayer.setOpacity(state.opacity); syncGlobe(); };
    $('style').onchange = () => { state.style = $('style').value; applyStyle(); syncGlobe(); writeHash(); };
    $('expBtn').onclick = () => exportPNG();
    $('reset').onclick = () => { if (globe && state.view === 'globe') globe.home(); else fitDomain(true); };
    document.querySelectorAll('input[name=view]').forEach((r) => { r.onchange = () => { if (r.checked) setView(r.value); }; });
    $('viewBtn').onclick = () => setView(state.view === 'globe' ? 'map' : 'globe');

    window.__exportPNG = exportPNG;
    $('panel-toggle').onclick = () => { const h = $('panel').classList.toggle('hidden'); $('panel-toggle').setAttribute('aria-expanded', String(!h)); document.body.classList.toggle('panel-open', !h); if (globe && state.view === 'globe') globe.resetPadding(); if (field) { updateLegend(); updateStatsAndTitle(); } placeLabels(); };

    $('about').innerHTML = `Sunrise and sunset are computed with <a href="https://rhodesmill.org/pyephem/" target="_blank" rel="noopener">PyEphem</a>
      ${meta.pyephem} for North America (${DOM.latS}°N–${DOM.latN}°N, ${-DOM.lonW}°W–${-DOM.lonE}°W, the extent of the CartoPy notebook) on a
      ${Math.abs(LATSTEP)}° × ${LONSTEP}° grid for every day of ${meta.years.join(', ')}, using the U.S. Naval Observatory definition
      (Sun's upper limb, 34′ refraction; centre at −50′) at sea level. These values vary smoothly over hundreds of km, so the map interpolates
      them continuously. Time-zone and DST borders are the only thing that changes at finer scales, so they are rasterised at about 2.5 km
      (${tzNLON} × ${tzNLAT} cells, IANA zones from timezonefinder; your browser supplies the DST rules). The map uses a spherical Lambert Conformal Conic projection
      (central meridian 96°W, standard parallels 33° and 45°N). Colours default to the Turbo rainbow (or ColorBrewer Spectral, or per-product ColorBrewer palettes), binned at round-number values that the contour lines follow. Cities and towns are from GeoNames (CC BY 4.0) and appear by population as you zoom in. Time-zone boundaries are traced from the same ~2.5 km raster and drawn only where clocks differ on the selected date(s).
      Dates in a year that has no grid use the nearest generated year's solar data. Generated ${meta.generated}.`;

    applyModeUI(); updateTzHint();
    let moveT; map.on('moveend resize', () => { clearTimeout(moveT); moveT = setTimeout(() => { updateDetail(); if (field) updateLegend(); updateStatsAndTitle(); placeLabels(); writeHash(); }, 120); });
    map.on('click', showPopup);
    map.on('mousemove', moveTip); map.on('mouseout', hideTip); map.on('movestart zoomstart', hideTip); map.on('popupopen', hideTip);
    map.on('zoomstart', () => { if (placesCanvas) placesCanvas.style.visibility = 'hidden'; });
    await refresh();
    window.__map = map;
    if (state.view === 'globe') { await loadAdmin().catch(() => {}); await setView('globe'); } else applyViewUI();
    window.__globe = () => globe && globe.map; window.__ready = true;
    loadPlaces().catch((e) => console.warn('places', e));
    loadTzLines().then(syncGlobe).catch((e) => console.warn('tz lines', e));
    loadAdmin().then(() => { updateDetail(); updateStatsAndTitle(); if (globe) globe.detailReady(); placeLabels(); }).catch((e) => console.warn('region names', e));
  }

  init().catch((e) => { console.error(e); toast('Failed to start: ' + e.message, true, 0); });
})();
