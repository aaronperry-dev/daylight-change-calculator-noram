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
    layer: 'daylight', tz: true, style: 'original', scheme: 'bins', ramp: 'turbo',
    places: true, placeVals: false, tzLines: true, hover: true, ext: true,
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
  const classIdx = (h) => { let i = 0; while (i < CLASS_EDGES.length && h >= CLASS_EDGES[i]) i++; return i; };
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

  // returns an RGB triple for value v
  // 9 fixed hour bands, ordered by increasing magnitude (direct ramps: low values cool, high values warm)
  const classColors = (f) => (f.pal.direct ? (f.mode === 'pos' ? f.pal.rgb9 : f.pal.rgb9.slice().reverse()) : f.pal.rgb);

  function colorOf(v, f) {
    const P = f.pal, n = P.rgb.length;
    if (state.scheme === 'classes' && f.classes) return classColors(f)[classIdx(Math.abs(v))];
    let t;
    if (P.direct && f.mode !== 'mixed') t = f.cmax > f.cmin ? (v - f.cmin) / (f.cmax - f.cmin) : 1;   // value-direct: warm = high
    else if (P.div || P.direct) { const m = Math.max(Math.abs(f.min), Math.abs(f.max)) || 1; t = (v / m + 1) / 2; }   // symmetric about zero
    else if (f.mode === 'neg') t = f.max > f.min ? (f.max - v) / (f.max - f.min) : 1;               // darkest = largest loss / earlier shift
    else t = f.cmax > f.cmin ? (v - f.cmin) / (f.cmax - f.cmin) : 1;                                 // darkest = largest value
    return P.rgb[Math.min(n - 1, Math.max(0, Math.floor(t * n)))];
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
    const row = Math.floor((tzLat0 - lat) / tzRes), col = Math.floor((lon - tzLon0) / tzRes);
    if (row < 0 || row >= tzNLAT || col < 0 || col >= tzNLON) return -1;
    return tzIdx[row * tzNLON + col];
  };

  // ------------------------------------------------------------------ field construction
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

  const HOURS_LADDER = [0.1, 0.25, 0.5, 1, 2, 3, 4, 6];
  const MIN_LADDER = [1, 2, 5, 10, 15, 20, 30, 60, 120];
  const CLOCK_LADDER = [5, 10, 15, 20, 30, 60, 120, 180];

  function contourLevels() {
    const f = field, ladder = f.unit === 'h' ? HOURS_LADDER : f.unit === 'clock' ? CLOCK_LADDER : MIN_LADDER;
    const lo = f.min, hi = f.max, range = hi - lo;
    if (!(range > 1e-9)) return [];
    if (state.scheme === 'classes' && f.classes) {        // contour the class boundaries (like the reference map)
      const sign = f.mode === 'pos' ? 1 : -1, out = [];
      for (const e of CLASS_EDGES) { const v = sign * e; if (v >= lo - 1e-9 && v <= hi + 1e-9) out.push(v); }
      return out;
    }
    let k = ladder.findIndex((s) => range / s <= 14); if (k < 0) k = ladder.length - 1;
    k = clamp(k + state.density, 0, ladder.length - 1);
    const step = ladder[k], out = [];
    for (let m = Math.ceil(lo / step - 1e-9); m * step <= hi + 1e-9; m++) out.push(Math.round(m * step * 1e6) / 1e6);
    return out;
  }
  function fmtClock12(v) {                 // minutes after midnight -> "6:42 AM"
    const m = ((Math.round(v) % 1440) + 1440) % 1440, h = Math.floor(m / 60);
    return `${h % 12 || 12}:${pad(m % 60)} ${h >= 12 ? 'PM' : 'AM'}`;
  }
  function fmtLevel(v) {
    if (field.unit === 'clock') return fmtClock12(v);
    const t = Number(v.toFixed(2));
    const s = (f) => (f > 0 && field.kind !== 'length' ? '+' : '') + f;
    return field.unit === 'h' ? `${s(t)} hours` : `${s(t)} min`;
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
      L.polyline(chains, { color: '#000', weight: lv === 0 && field.unit !== 'clock' ? 2 : field.unit === 'clock' ? 0.9 : 1.2, opacity: field.unit === 'clock' ? 0.75 : 0.9, interactive: false, smoothFactor: 0.6, pane: 'linesPane' }).addTo(linesGroup);
    }
    placeLabels();
  }

  // Contour labels: at most 2 per level (spread apart), only on fairly straight stretches, never overlapping each other
  // (rotated boxes are tested).  The layout is shared by the on-screen map and the image export; `u` scales sizes.
  function layoutContourLabels(proj, u, center, blocked, boxes) {
    const out = [], perLevel = 2, minSep = 300 * u;
    for (const { lv, chains } of lineSets) {
      const text = fmtLevel(lv), w = (text.length * 6.4 + 12) * u, h = 16 * u, cand = [];
      for (const c of chains) {
        if (c.length < 14) continue;
        for (let k = 6; k < c.length - 6; k += 3) {
          const p = proj(c[k]);
          if (blocked(p.x, p.y)) continue;
          cand.push({ x: p.x, y: p.y, c, k, d: (p.x - center.x) * (p.x - center.x) + (p.y - center.y) * (p.y - center.y) });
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
  let labelBoxes = [];
  function placeLabels() {
    labelGroup.clearLayers(); labelBoxes = extBoxes.slice();
    if (state.lines && state.labels && lineSets.length) {
      const size = map.getSize(), panelOpen = !$('panel').classList.contains('hidden');
      const x0 = (panelOpen ? $('panel').offsetWidth + 40 : 40), x1 = size.x - 90, y0 = 90, y1 = size.y - 140;
      const items = layoutContourLabels((c) => map.latLngToContainerPoint(c), 1, { x: size.x / 2, y: size.y / 2 },
        (x, y) => x < x0 || x > x1 || y < y0 || y > y1, labelBoxes);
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
    if (field.unit === 'h') return `${v.toFixed(1)} h`;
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
      items.push({ i, x: px, y: py, big, name, sub });
    }
    return items;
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
    if (!places || !state.places) return;
    const ctx = placesCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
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
        halo: L.polyline(ll, { pane: 'tzPane', color: '#fff', weight: 4.8, opacity: 0.75, interactive: false, smoothFactor: 0.6, fill: false }),
        main: L.polyline(ll, { pane: 'tzPane', color: '#4b1c8f', weight: 2.2, opacity: 0.95, interactive: false, smoothFactor: 0.6, fill: false }) };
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
    const nm = `${places.name[i]}, ${places.reg[i]}`;
    if (km <= 40) return nm;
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
      if (!inside(S.X[k], S.Y[k])) continue;
      idx.push(k); const v = S.v[k];
      if (v < mn) mn = v; if (v > mx) mx = v;
    }
    if (!idx.length) return null;
    const tol = field.unit === 'clock' ? 0.5 : field.unit === 'h' ? 0.005 : 0.05;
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
    if (Math.abs(E.mx - E.mn) < 1e-9) items.pop();                          // flat field: a single dot is enough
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
      const side = (p.x + 12 + w > size.x - 70) ? 'l' : 'r';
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
    const R = viewStats(), E = screenExtremes();                // R: everything in view (title wording);  E: over land only
    drawExtremes(E);
    const { mn, mx } = R, sm = E ? E.mn : R.mn, sx = E ? E.mx : R.mx, clock = field.unit === 'clock';
    if (clock) {
      const f = (x) => (isFinite(x) ? fmtClock12(x) : 'n/a');
      $('stats').innerHTML = `Earliest: ${f(sm)}<br>Latest: ${f(sx)}${E ? '<div class="sub">over land in view</div>' : ''}`;
    } else {
      const u = field.unit === 'h' ? 'hours' : 'min';
      const f1 = (x) => (isFinite(x) ? (Math.round(x * 10) / 10).toFixed(1) : 'n/a');
      $('stats').innerHTML = `Max: ${f1(sx)} ${u}<br>Min: ${f1(sm)} ${u}${E ? '<div class="sub">over land in view</div>' : ''}`;
    }
    let t1, t2;
    if (state.mode === 'day') {
      const D = longDate(state.day) + eventTag(state.day);
      t1 = state.layer === 'srise' ? 'Sunrise Time on' : state.layer === 'sset' ? 'Sunset Time on' : 'Length of Day on';
      t2 = D + (clock ? (state.tz ? ' (local clock time, DST applied)' : ' (local mean solar time)') : '');
    } else {
      const A = longDate(state.a) + eventTag(state.a), B = longDate(state.b) + eventTag(state.b);
      if (state.layer === 'daylight') {
        const word = mx <= 1e-6 ? 'Lost' : mn >= -1e-6 ? 'Gained' : 'Gained / Lost';
        t1 = `Total Daylight Hours ${word} between`;
      } else t1 = `${state.layer === 'rise' ? 'Sunrise' : 'Sunset'} Clock-Time Shift between`;
      t2 = `${A} and ${B}`;
      if (state.layer === 'rise' || state.layer === 'set') t2 += state.tz ? ' (local time zones & DST)' : ' (no time-zone / DST adjustment)';
    }
    $('title1').textContent = t1; $('title2').textContent = t2;
  }

  let legSegs = [], legNotes = [];
  function updateLegend() {
    const f = field, warm = $('legWarm'), dark = $('legDark');
    const useClasses = state.scheme === 'classes' && f.classes;
    if (useClasses) {
      const rgb = classColors(f), n = rgb.length;
      legSegs = rgb.map((c, i) => [c, i / n, (i + 1) / n]);
      $('bar').style.background = `linear-gradient(to right, ${rgb.map((c, i) =>
        `rgb(${c[0]},${c[1]},${c[2]}) ${(i / n * 100).toFixed(2)}% ${((i + 1) / n * 100).toFixed(2)}%`).join(',')})`;
      $('ticks').innerHTML = CLASS_EDGES.map((e, i) => `<span style="left:${((i + 1) / n * 100).toFixed(2)}%">${e}</span>`).join('');
      warm.textContent = f.mode === 'pos' ? 'Daylight gained, hours (band edges)' : 'Daylight lost, hours (band edges)';
      dark.textContent = '';
    } else {
      const lo = f.mode === 'neg' ? f.min : f.cmin, hi = f.mode === 'neg' ? f.max : f.cmax;
      const N = 4 * f.pal.rgb.length, segs = []; legSegs = [];
      for (let k = 0; k < N; k++) {                           // discrete classes: sample the middle of each quarter-class
        const v = lo + (hi - lo) * (k + 0.5) / N, c = colorOf(v, f), a = (k / N * 100).toFixed(2), b = ((k + 1) / N * 100).toFixed(2);
        segs.push(`rgb(${c[0]},${c[1]},${c[2]}) ${a}% ${b}%`); legSegs.push([c, k / N, (k + 1) / N]);
      }
      $('bar').style.background = `linear-gradient(to right, ${segs.join(',')})`;
      const fmt = (v) => (f.unit === 'clock' ? fmtClock12(v) : f.unit === 'h' ? `${Number(v.toFixed(1))} h` : `${Math.round(v)} min`);
      const ticks = [lo, hi]; if (lo < 0 && hi > 0 && f.unit !== 'clock') ticks.splice(1, 0, 0);
      $('ticks').innerHTML = ticks.map((v) => `<span style="left:${hi > lo ? ((v - lo) / (hi - lo) * 100) : 0}%">${fmt(v)}</span>`).join('');
      const mixed = f.mode === 'mixed';
      if (f.pal.direct) {
        const T = {
          daylight: mixed ? ['Warm = daylight gained \u00b7 Cool = daylight lost', ''] : f.mode === 'pos' ? ['Warmer = most daylight gained', 'Cooler = least daylight gained'] : ['Warmer = least daylight lost', 'Cooler = most daylight lost'],
          length: ['Warmer = longer days', 'Cooler = shorter days'],
          srise: ['Warmer = later sunrise', 'Cooler = earlier sunrise'],
          sset: ['Warmer = later sunset', 'Cooler = earlier sunset'],
        }[f.kind] || [mixed ? 'Warm = later \u00b7 Cool = earlier' : 'Warmer = later (or smaller advance)', mixed ? '' : 'Cooler = earlier'];
        warm.textContent = T[0]; dark.textContent = T[1];
      } else if (f.kind === 'daylight') {
        warm.textContent = mixed ? 'Brown = daylight lost · Teal = daylight gained' : `Lighter = least daylight ${f.mode === 'pos' ? 'gained' : 'lost'}`;
        dark.textContent = mixed ? '' : `Darker = most daylight ${f.mode === 'pos' ? 'gained' : 'lost'}`;
      } else if (f.kind === 'length') { warm.textContent = 'Lighter = shorter days'; dark.textContent = 'Darker = longer days'; }
      else if (f.kind === 'srise') { warm.textContent = 'Lighter = earlier sunrise'; dark.textContent = 'Darker = later sunrise'; }
      else if (f.kind === 'sset') { warm.textContent = 'Lighter = earlier sunset'; dark.textContent = 'Darker = later sunset'; }
      else {
        warm.textContent = mixed ? 'Orange = earlier · Purple = later' : `Lighter = least clock-time change`;
        dark.textContent = mixed ? '' : (f.mode === 'pos' ? 'Darker purple = later' : 'Darker orange = earlier');
      }
    }
    // notes: regions with no rise / set, and the palette used
    let night = false, up = false;
    if (f.kind !== 'length') for (let k = 0; k < NLAT * NC; k++) {
      const a = dayA.len[k], b = dayB.len[k];
      if (a < 0.02 && b < 0.02) night = true; else if (a > 23.98 && b > 23.98) up = true;
    }
    const when = state.mode === 'day' ? 'all day' : 'on both dates';
    const notes = []; legNotes = [];
    if (night) { notes.push(`<span class="sw" style="background:#d9d9d9"></span>Sun stays down ${when}`); legNotes.push({ sw: '#d9d9d9', text: `Sun stays down ${when}` }); }
    if (up) { notes.push(`<span class="sw" style="background:#fff"></span>Sun stays up ${when}`); legNotes.push({ sw: '#ffffff', text: `Sun stays up ${when}` }); }
    if (state.tzLines) {
      const t = state.mode === 'day' ? 'Time-zone boundary' : 'Zone boundary (dashed = DST difference on one date)';
      notes.push(`<span class="tzk"></span>${t}`); legNotes.push({ tz: true, text: t });
    }
    notes.push(`<span class="cb">${f.pal.label}</span>`); legNotes.push({ text: f.pal.label, plain: true });
    $('legNote').innerHTML = notes.join(' &nbsp; ');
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
    return { hemi, zone, day, ea, eb, cell, dlt, value: valueAt(lat, lon) };
  }
  function infoHTML(d, compact, place) {
    const head = place ? `<b>${place.name}</b>, ${place.reg} <span class="tzn">pop. ${place.pop.toLocaleString('en-US')}</span><div class="tzn">${d.hemi}</div>` : `<b>${d.hemi}</b>`;
    if (d.outside) return `${head}<div class="note">Outside the gridded domain (${DOM.latS}°N–${DOM.latN}°N, ${-DOM.lonW}°W–${-DOM.lonE}°W): no sun data or time-zone info here.</div>`;
    const nz = nowIn(d.zone), { ea, eb, cell, dlt } = d;
    const zoneLine = `<div class="zone"><b>${d.zone.replace(/_/g, ' ')}</b> · ${nz.utc}<br>Now: ${nz.text}</div>`;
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
    const nz = nowIn(d.zone), { ea, eb } = d, zname = d.zone.replace(/_/g, ' ').replace('/', ' / ');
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
    return `${head}<div class="zone">${zline}<br>Now <b>${nz.text}</b></div><div class="lay">${line}</div>`;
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
  function moveTip(e) {
    if (!state.hover || !dayA || !dayB || (e.originalEvent && e.originalEvent.pointerType === 'touch')) return;
    tipEvt = e;
    if (tipRaf) return;
    tipRaf = requestAnimationFrame(() => {
      tipRaf = 0;
      const ev = tipEvt, tip = $('tip');
      const lat = ev.latlng.lat, lon = wrapLon(ev.latlng.lng);
      tip.innerHTML = tipHTML(describe(lat, lon), placeAt(ev.containerPoint));
      tip.classList.add('show');
      const W = window.innerWidth, H = window.innerHeight, w = tip.offsetWidth, h = tip.offsetHeight;
      let x = ev.containerPoint.x + 18, y = ev.containerPoint.y + 18;
      if (x + w > W - 8) x = ev.containerPoint.x - w - 14;
      if (y + h > H - 8) y = Math.max(8, H - h - 8);
      tip.style.transform = `translate(${Math.max(8, x)}px, ${Math.max(8, y)}px)`;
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
    $('tzLabel').textContent = clock ? 'Apply time zones & DST (local clock time)' : 'Apply time zones & DST (local clock time)';
    $('tzHint').textContent = clock
      ? (state.tz ? 'Times are local clock times, using each location\u2019s time zone and its DST rule on that date.'
                  : 'Times are local mean solar time (solar noon = 12:00 at every longitude), with no time zones.')
      : shift
        ? (state.tz ? 'Sunrise/sunset shifts are in local clock time, including any DST change between the two dates.'
                    : 'Shifts are relative to mean solar time (no time-zone or DST change applied).')
        : 'Daylight duration is a property of the Sun, so it is unaffected by time zones or DST. The toggle applies to the sunrise / sunset layers; map clicks always show local clock times.';
  }

  // ------------------------------------------------------------------ basemap (vector, Natural Earth 1:50m)
  const STYLES = {
    original: { ocean: '#add8e6', land: '#98fb98', lake: '#add8e6', coast: '#000', state: '#000', border: '#000', coastW: 0.7, stateW: 0.45, borderW: 0.9, lineOp: 0.85 },
    light: { ocean: '#dfe6ee', land: '#f6f7f9', lake: '#dfe6ee', coast: '#59677a', state: '#7a8797', border: '#59677a', coastW: 0.7, stateW: 0.45, borderW: 0.9, lineOp: 0.8 },
    dark: { ocean: '#0f1724', land: '#1c2636', lake: '#0f1724', coast: '#9fb0c6', state: '#74869e', border: '#9fb0c6', coastW: 0.7, stateW: 0.45, borderW: 0.9, lineOp: 0.8 },
  };
  const toLL = (ring) => ring.map(([x, y]) => [y, x]);
  function buildBasemap() {
    landGroup = L.featureGroup().addTo(map); lakeGroup = L.featureGroup().addTo(map);
    coastGroup = L.featureGroup().addTo(map); stateGroup = L.featureGroup().addTo(map); borderGroup = L.featureGroup().addTo(map);
    const poly = (g, pane) => (p) => L.polygon(p.map(toLL), { pane, stroke: false, fillOpacity: 1, interactive: false }).addTo(g);
    basemap.land.forEach(poly(landGroup, 'landPane'));
    basemap.lakes.forEach(poly(lakeGroup, 'landPane'));
    const line = (g) => (l) => L.polyline(toLL(l), { pane: 'baseLinesPane', interactive: false, smoothFactor: 0.5, fill: false }).addTo(g);
    basemap.coast.forEach(line(coastGroup)); basemap.states.forEach(line(stateGroup)); basemap.borders.forEach(line(borderGroup));
    applyStyle();
  }
  function applyStyle() {
    const s = STYLES[state.style] || STYLES.original;
    $('map').style.background = s.ocean;
    landGroup.setStyle({ fillColor: s.land }); lakeGroup.setStyle({ fillColor: s.lake });
    coastGroup.setStyle({ color: s.coast, weight: s.coastW, opacity: s.lineOp });
    stateGroup.setStyle({ color: s.state, weight: s.stateW, opacity: s.lineOp });
    borderGroup.setStyle({ color: s.border, weight: s.borderW, opacity: s.lineOp });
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

  // Builds the four info cards (title, legend, stats, credit) for a page; returns their rectangles and painters.
  function exportCards(ctx, Wo, Ho, u) {
    const F = (w, px) => `${w} ${px * u}px ${PFONT}`, M = 12 * u, cards = {};
    // title
    {
      const t1 = $('title1').textContent, t2 = $('title2').textContent;
      ctx.font = F(700, 17); const w1 = ctx.measureText(t1).width; ctx.font = F(700, 15); const w2 = ctx.measureText(t2).width;
      const w = Math.min(Wo - 2 * M, Math.max(w1, w2) + 36 * u), h = 62 * u, x = (Wo - w) / 2, y = M;
      cards.title = { x, y, w, h, paint() {
        cardBox(ctx, x, y, w, h, u); ctx.fillStyle = '#16202b'; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
        ctx.font = F(700, 17); ctx.fillText(t1, Wo / 2, y + 25 * u); ctx.font = F(700, 15); ctx.fillText(t2, Wo / 2, y + 47 * u); ctx.textAlign = 'left';
      } };
    }
    // legend
    {
      const w = 470 * u, warm = $('legWarm').textContent, dark = $('legDark').textContent;
      const ticks = [...$('ticks').children].map((e) => ({ pos: parseFloat(e.style.left) / 100, text: e.textContent }));
      ctx.font = F(400, 11.5);
      const noteItems = legNotes.map((n) => ({ ...n, tw: ctx.measureText(n.text).width, w: (n.plain ? 0 : 18 * u) + ctx.measureText(n.text).width }));
      const lines = []; let cur = [], cw = 0, gap = 14 * u;
      for (const n of noteItems) { if (cur.length && cw + gap + n.w > w - 24 * u) { lines.push(cur); cur = []; cw = 0; } cw += (cur.length ? gap : 0) + n.w; cur.push(n); }
      if (cur.length) lines.push(cur);
      const h = (12 + 15 + 8 + 15 + 17 + (dark ? 17 : 0) + lines.length * 17 + 6) * u, x = (Wo - w) / 2, y = Ho - M - h;
      cards.legend = { x, y, w, h, paint() {
        cardBox(ctx, x, y, w, h, u); let yy = y + 8 * u;
        ctx.fillStyle = '#333'; ctx.textAlign = 'center'; ctx.font = F(400, 12.5); ctx.fillText(warm, Wo / 2, yy + 11 * u); yy += 18 * u;
        const bx = x + 24 * u, bw = w - 48 * u, bh = 14 * u;
        for (const [c, a, b] of legSegs) { ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`; ctx.fillRect(bx + a * bw - 0.4 * u, yy, (b - a) * bw + 0.8 * u, bh); }
        ctx.strokeStyle = '#777'; ctx.lineWidth = u; ctx.strokeRect(bx, yy, bw, bh); yy += bh;
        ctx.font = F(400, 11.5); ctx.fillStyle = '#333';
        for (const t of ticks) { ctx.textAlign = t.pos < 0.03 ? 'left' : t.pos > 0.97 ? 'right' : 'center'; ctx.fillText(t.text, bx + t.pos * bw + (t.pos < 0.03 ? -2 * u : t.pos > 0.97 ? 2 * u : 0), yy + 13 * u); }
        yy += 17 * u; ctx.textAlign = 'center';
        if (dark) { ctx.font = F(400, 12.5); ctx.fillText(dark, Wo / 2, yy + 11 * u); yy += 17 * u; }
        ctx.font = F(400, 11.5); ctx.fillStyle = '#444';
        for (const ln of lines) {
          const tot = ln.reduce((a, n, i) => a + n.w + (i ? gap : 0), 0); let xx = Wo / 2 - tot / 2; ctx.textAlign = 'left';
          for (const n of ln) {
            if (n.sw) { ctx.fillStyle = n.sw; ctx.fillRect(xx, yy + 1 * u, 12 * u, 11 * u); ctx.strokeStyle = '#888'; ctx.lineWidth = u; ctx.strokeRect(xx, yy + 1 * u, 12 * u, 11 * u); }
            if (n.tz) { ctx.strokeStyle = '#4b1c8f'; ctx.lineWidth = 2.2 * u; ctx.beginPath(); ctx.moveTo(xx, yy + 7 * u); ctx.lineTo(xx + 13 * u, yy + 7 * u); ctx.stroke(); }
            ctx.fillStyle = '#444'; ctx.fillText(n.text, xx + (n.plain ? 0 : 18 * u), yy + 10.5 * u); xx += n.w + gap;
          }
          yy += 17 * u;
        }
        ctx.textAlign = 'left';
      } };
    }
    // stats (bottom right)
    {
      const rows = $('stats').innerText.split('\n').filter(Boolean);
      ctx.font = F(400, 13); const w = Math.max(...rows.map((r) => ctx.measureText(r).width)) + 22 * u, h = (rows.length * 18 + 8) * u;
      const x = Wo - M - w, y = Ho - M - h;
      cards.stats = { x, y, w, h, paint() {
        cardBox(ctx, x, y, w, h, u); ctx.textAlign = 'right'; let yy = y + 18 * u;
        rows.forEach((r, i) => { const small = /over land/.test(r); ctx.font = F(400, small ? 10.5 : 13); ctx.fillStyle = small ? '#5a6573' : '#16202b'; ctx.fillText(r, x + w - 11 * u, yy - (small ? 3 : 0) * u); yy += (small ? 14 : 18) * u; });
        ctx.textAlign = 'left';
      } };
    }
    // credit (bottom left)
    {
      const rows = [['Generated using PyEphem', 12.5], ['Data compiled and map created by', 12.5], ['Aaron Perry (aaronperry-dev.github.io)', 12.5],
                    ['Basemap: Natural Earth · Places: GeoNames (CC BY 4.0)', 10]];
      let w = 0; for (const [t, px] of rows) { ctx.font = F(400, px); w = Math.max(w, ctx.measureText(t).width); }
      w += 22 * u; const h = (3 * 17 + 15 + 10) * u, x = M, y = Ho - M - h;
      cards.credit = { x, y, w, h, paint() {
        cardBox(ctx, x, y, w, h, u); let yy = y + 18 * u; ctx.textAlign = 'left';
        rows.forEach(([t, px], i) => { ctx.font = F(400, px); ctx.fillStyle = i === 3 ? '#5a6573' : '#16202b'; ctx.fillText(t, x + 11 * u, yy); yy += (i === 2 ? 17 : 17) * u; });
      } };
    }
    return cards;
  }

  async function renderExport(Wo, Ho, progress) {
    const st = STYLES[state.style] || STYLES.original, f = field;
    const sz = map.getSize(), panelOpen = !$('panel').classList.contains('hidden'), X0 = panelOpen ? $('panel').offsetWidth + 16 : 0;
    const s = Math.min(Wo / (sz.x - X0), Ho / sz.y);                      // current view (minus side panel) fitted into the page
    const ui = Math.min(Wo / 1400, Ho / 900);                           // sizes of text / lines, relative to a 1400 px wide screen
    const z = map.getZoom(), o = map.project(map.containerPointToLatLng([0, 0]), z), mpp = RES0 / Math.pow(2, z);
    const cxm = (o.x + (X0 + sz.x) / 2) * mpp, cym = -(o.y + sz.y / 2) * mpp, k = s / mpp;   // page centre in metres, px per metre
    const tx = (X) => (X - cxm) * k + Wo / 2, ty = (Y) => -(Y - cym) * k + Ho / 2;
    const P = (lat, lon) => { const q = LCC.project({ lat, lng: lon > 84 ? lon - 360 : lon }); return [tx(q.x), ty(q.y)]; };
    const PP = (c) => { const q = P(c[0], c[1]); return { x: q[0], y: q[1] }; };
    const cv = document.createElement('canvas'); cv.width = Wo; cv.height = Ho;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = st.ocean; ctx.fillRect(0, 0, Wo, Ho);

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
    const fc = document.createElement('canvas'); fc.width = Wo; fc.height = Ho;
    const fctx = fc.getContext('2d'), img = fctx.createImageData(Wo, Ho), data = img.data, ll = [0, 0];
    for (let py = 0; py < Ho; py++) {
      const Y = cym - (py + 0.5 - Ho / 2) / k;
      for (let px = 0; px < Wo; px++) {
        LCC.inverse(cxm + (px + 0.5 - Wo / 2) / k, Y, ll);
        const lat = ll[0];
        if (lat < DOM.latS || lat > DOM.latN) continue;
        const lon = wrapLon(ll[1]);
        if (lon < DOM.lonW || lon > DOM.lonE) continue;
        const v = valueAt(lat, lon);
        let c;
        if (v !== v) { const sp = specialAt(lat, lon); if (!sp) continue; c = SPECIAL_RGB[sp]; } else c = colorOf(v, f);
        const o4 = (py * Wo + px) * 4; data[o4] = c[0]; data[o4 + 1] = c[1]; data[o4 + 2] = c[2]; data[o4 + 3] = 255;
      }
      if (py % 48 === 47) { progress('Colouring the map', 0.05 + 0.75 * py / Ho); await yieldUI(); }
    }
    fctx.putImageData(img, 0, 0);
    ctx.globalAlpha = state.opacity; ctx.drawImage(fc, 0, 0); ctx.globalAlpha = 1;
    fc.width = fc.height = 1;                                              // release the memory
    progress('Lines', 0.82); await yieldUI();

    // --- vector lines
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    const stroke = (list, color, w) => {
      ctx.strokeStyle = color; ctx.lineWidth = w * ui; ctx.globalAlpha = st.lineOp;
      ctx.beginPath();
      for (const l of list) l.forEach(([x, y], i) => { const q = P(y, x); if (i) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); });
      ctx.stroke(); ctx.globalAlpha = 1;
    };
    stroke(basemap.coast, st.coast, st.coastW * 1.3); stroke(basemap.states, st.state, st.stateW * 1.3); stroke(basemap.borders, st.border, st.borderW * 1.3);

    // time-zone boundaries (only where clocks differ on the selected date(s))
    if (state.tzLines && tzPairs.length) {
      const dates = state.mode === 'day' ? [state.day] : [state.a, state.b], offs = dates.map(zoneOffsetsFor);
      const path = (p) => { ctx.beginPath(); for (const ring of p.main.getLatLngs()) ring.forEach((q, i) => { const c = P(q.lat, q.lng); if (i) ctx.lineTo(c[0], c[1]); else ctx.moveTo(c[0], c[1]); }); ctx.stroke(); };
      for (const pass of [0, 1]) for (const p of tzPairs) {
        const n = offs.filter((oo) => oo[p.a] !== oo[p.b]).length; if (!n) continue;
        ctx.setLineDash(n < dates.length ? [6 * ui, 5 * ui] : []);
        if (pass === 0) { ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 4.8 * ui; } else { ctx.strokeStyle = 'rgba(75,28,143,.95)'; ctx.lineWidth = 2.2 * ui; }
        path(p);
      }
      ctx.setLineDash([]);
    }

    // contour lines
    if (state.lines) {
      ctx.strokeStyle = '#000'; ctx.globalAlpha = f.unit === 'clock' ? 0.75 : 0.9;
      for (const { lv, chains } of lineSets) {
        ctx.lineWidth = (lv === 0 && f.unit !== 'clock' ? 2 : f.unit === 'clock' ? 0.9 : 1.2) * ui * 1.2;
        ctx.beginPath();
        for (const c of chains) c.forEach((q, i) => { const p = P(q[0], q[1]); if (i) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]); });
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
    progress('Labels', 0.88); await yieldUI();

    // --- info cards first (their rectangles are kept clear of labels and markers)
    const cards = exportCards(ctx, Wo, Ho, ui), pd = 10 * ui, rects = Object.values(cards).map((c) => [c.x - pd, c.y - pd, c.x + c.w + pd, c.y + c.h + pd]);
    const inRects = (x, y) => rects.some((r) => x > r[0] && x < r[2] && y > r[1] && y < r[3]);
    const boxes = rects.slice();

    // markers at the extremes (over land, inside the page, clear of the cards)
    let ext = [];
    if (state.ext) {
      const mTop = cards.title.y + cards.title.h + 40 * ui, mBot = cards.legend.y - 40 * ui, mSide = 40 * ui;
      const E = landExtremes((X, Y) => { const px = tx(X), py = ty(Y); return px > mSide && px < Wo - mSide && py > mTop && py < mBot && !inRects(px, py); }, { x: cxm, y: cym });
      if (E) for (const it of extremeItems(E)) {
        const [px, py] = P(it.e.lat, it.e.lon);
        ctx.font = `400 ${11.5 * ui}px ${PFONT}`; const w1 = ctx.measureText(it.place).width; ctx.font = `700 ${13 * ui}px ${PFONT}`;
        const w = Math.max(w1, ctx.measureText(it.val).width, ctx.measureText(it.label.toUpperCase()).width * 1.05) + 18 * ui, h = 48 * ui;
        const side = px + 12 * ui + w > Wo - 20 * ui ? 'l' : 'r', bx = side === 'r' ? px + 12 * ui : px - 12 * ui - w;
        boxes.push([bx - 4 * ui, py - h / 2 - 4 * ui, bx + w + 4 * ui, py + h / 2 + 4 * ui]);
        ext.push({ it, px, py, w, h, bx, side });
      }
    }

    // contour labels
    if (state.lines && state.labels && lineSets.length) {
      const m = 30 * ui;
      const items = layoutContourLabels(PP, ui, { x: Wo / 2, y: Ho / 2 }, (x, y) => x < m || x > Wo - m || y < m || y > Ho - m || inRects(x, y), boxes);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (const it of items) {
        ctx.save(); ctx.translate(it.x, it.y); ctx.rotate(it.ang * Math.PI / 180);
        ctx.fillStyle = 'rgba(255,255,255,.92)'; roundRect(ctx, -it.w / 2, -it.h / 2, it.w, it.h, 3 * ui); ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,.2)'; ctx.lineWidth = ui; ctx.stroke();
        ctx.fillStyle = '#000'; ctx.font = `600 ${11 * ui}px ${PFONT}`; ctx.fillText(it.text, 0, 0.5 * ui); ctx.restore();
      }
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }

    // cities and towns
    if (places && state.places) {
      const ze = z + Math.log2(s / ui);                                    // same density of towns as on screen
      const items = layoutPlaces(ctx, Wo, Ho, (i) => [tx(places.X[i]), ty(places.Y[i])], ui, popThreshold(ze), boxes, 1400);
      paintPlaces(ctx, items, ui);
    }

    // extreme markers
    for (const { it, px, py, w, h, bx, side } of ext) {
      ctx.save(); ctx.shadowColor = 'rgba(0,0,0,.25)'; ctx.shadowBlur = 5 * ui; ctx.shadowOffsetY = ui;
      ctx.fillStyle = 'rgba(255,255,255,.97)'; roundRect(ctx, bx, py - h / 2, w, h, 5 * ui); ctx.fill(); ctx.restore();
      ctx.strokeStyle = 'rgba(0,0,0,.28)'; ctx.lineWidth = ui; roundRect(ctx, bx, py - h / 2, w, h, 5 * ui); ctx.stroke();
      ctx.fillStyle = '#e00000'; ctx.fillRect(side === 'r' ? bx : bx + w - 3 * ui, py - h / 2 + 1 * ui, 3 * ui, h - 2 * ui);
      const tx0 = side === 'r' ? bx + 9 * ui : bx + w - 9 * ui; ctx.textAlign = side === 'r' ? 'left' : 'right'; ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = '#a30000'; ctx.font = `600 ${10.5 * ui}px ${PFONT}`; ctx.fillText(it.label.toUpperCase(), tx0, py - h / 2 + 14 * ui);
      ctx.fillStyle = '#111'; ctx.font = `700 ${11.5 * ui}px ${PFONT}`; ctx.fillText(it.place, tx0, py - h / 2 + 28 * ui);
      ctx.font = `700 ${13 * ui}px ${PFONT}`; ctx.fillText(it.val, tx0, py - h / 2 + 43 * ui);
      ctx.textAlign = 'left';
      ctx.beginPath(); ctx.arc(px, py, 7 * ui, 0, 6.2832); ctx.fillStyle = '#e00000'; ctx.fill(); ctx.lineWidth = 2 * ui; ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.lineWidth = ui; ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.beginPath(); ctx.arc(px, py, 8 * ui, 0, 6.2832); ctx.stroke();
    }
    for (const c of Object.values(cards)) c.paint();
    return cv;
  }

  function exportDims() {
    const key = $('expSize').value, [wi, hi] = EXPORT_SIZES[key] || EXPORT_SIZES.letter;
    const Wo = Math.round(wi * EXPORT_DPI);
    if (hi) return [Wo, Math.round(hi * EXPORT_DPI)];
    const sz = map.getSize(), panelOpen = !$('panel').classList.contains('hidden'), X0 = panelOpen ? $('panel').offsetWidth + 16 : 0;
    return [Wo, clamp(Math.round(Wo * sz.y / (sz.x - X0)), 1500, 5100)];
  }
  async function exportPNG() {
    if (exporting || !field) return;
    exporting = true; const btn = $('expBtn'); btn.disabled = true;
    try {
      const [Wo, Ho] = exportDims(), t0 = performance.now();
      const prog = (what, f) => toast(`Exporting ${Wo} × ${Ho} px · ${what} ${Math.round(f * 100)}%`, false, 0);
      prog('Starting', 0); await yieldUI();
      const cv = await renderExport(Wo, Ho, prog);
      toast('Encoding PNG…', false, 0); await yieldUI();
      const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
      if (!blob) throw new Error('the browser could not encode an image this large');
      const out = pngWithDpi(new Uint8Array(await blob.arrayBuffer()), EXPORT_DPI);
      const when = state.mode === 'day' ? state.day : `${state.a}_to_${state.b}`;
      const name = `daylight_${state.layer}_${when}_${EXPORT_DPI}dpi.png`;
      const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([out], { type: 'image/png' })); a.download = name;
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      toast(`Saved ${name} (${Wo} × ${Ho} px, ${(out.length / 1048576).toFixed(1)} MB, ${((performance.now() - t0) / 1000).toFixed(0)} s)`, false, 6000);
      return { name, Wo, Ho, bytes: out.length, bytesArr: out };
    } catch (err) {
      console.error(err); toast('Export failed: ' + err.message, true, 8000);
    } finally { exporting = false; btn.disabled = false; }
  }

  function fitDomain(animate = false) {      // zoom/centre on the projected extent of the data domain
    const pts = [];
    for (let la = DOM.latS; la <= DOM.latN; la += 2) { pts.push([la, DOM.lonW], [la, DOM.lonE]); }
    for (let lo = DOM.lonW; lo <= DOM.lonE; lo += 2) { pts.push([DOM.latS, lo], [DOM.latN, lo]); }
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [la, lo] of pts) { const p = LCC.project({ lat: la, lng: lo }); x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
    const sz = map.getSize(), w = (x1 - x0) / RES0, h = (y1 - y0) / RES0;
    const z = Math.floor(Math.log2(Math.min(sz.x * 0.97 / w, sz.y * 0.93 / h)) * 4) / 4;
    map.setView(LCC.unproject(L.point((x0 + x1) / 2, (y0 + y1) / 2)), z, { animate });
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
      const h = `m=${state.mode}&a=${state.a}&b=${state.b}&d=${state.day}&l=${state.layer}&tz=${state.tz ? 1 : 0}&st=${state.style}&sc=${state.scheme}&rp=${state.ramp}&pl=${state.places ? 1 : 0}&pv=${state.placeVals ? 1 : 0}&zl=${state.tzLines ? 1 : 0}&ho=${state.hover ? 1 : 0}&ex=${state.ext ? 1 : 0}&v=${c.lat.toFixed(2)},${c.lng.toFixed(2)},${map.getZoom()}`;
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
    for (const [k, key] of [['pl', 'places'], ['pv', 'placeVals'], ['zl', 'tzLines'], ['ho', 'hover'], ['ex', 'ext']]) if (p.get(k) !== null) state[key] = p.get(k) === '1';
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
    map = L.map('map', { crs: LCC_CRS, center: [40, -96], zoom: 1, minZoom: 0, maxZoom: 7, zoomSnap: 0.25, zoomDelta: 0.5, wheelPxPerZoomLevel: 90,
                         zoomControl: false, preferCanvas: true, attributionControl: true, zoomAnimation: false, fadeAnimation: false });
    map.attributionControl.setPrefix('<a href="https://leafletjs.com">Leaflet</a>');
    map.attributionControl.addAttribution('Basemap: Natural Earth \u00b7 Places: <a href="https://www.geonames.org" target="_blank" rel="noopener">GeoNames</a> (CC BY 4.0)');
    L.control.zoom({ position: 'topright' }).addTo(map);
    L.control.scale({ position: 'topright', imperial: true }).addTo(map);
    const pane = (name, z, ptr = false) => { const p = map.createPane(name); p.style.zIndex = z; if (!ptr) p.style.pointerEvents = 'none'; };
    pane('landPane', 200); pane('fieldPane', 250); pane('baseLinesPane', 300); pane('linesPane', 420); pane('labelsPane', 450); pane('tzPane', 410); pane('placesPane', 470); pane('extPane', 480);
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
    $('scheme').onchange = () => { state.scheme = $('scheme').value; if (field) { fieldLayer.redraw(); updateLegend(); drawContours(); } writeHash(); };
    $('dateD').onchange = () => { if ($('dateD').value) { state.day = $('dateD').value; debounced(); } };
    $('dateA').onchange = () => { if ($('dateA').value) { state.a = $('dateA').value; debounced(); } };
    $('dateB').onchange = () => { if ($('dateB').value) { state.b = $('dateB').value; debounced(); } };
    $('swap').onclick = () => { [state.a, state.b] = [state.b, state.a]; syncInputs(); refresh(); };
    $('useTz').onchange = () => { state.tz = $('useTz').checked; refresh(); };
    $('showLines').onchange = () => { state.lines = $('showLines').checked; drawContours(); };
    $('showLabels').onchange = () => { state.labels = $('showLabels').checked; placeLabels(); };
    $('showPlaces').checked = state.places; $('showPlaceVals').checked = state.placeVals; $('showTzLines').checked = state.tzLines; $('showHover').checked = state.hover; $('showExt').checked = state.ext;
    $('ramp').value = state.ramp;
    $('showPlaces').onchange = () => { state.places = $('showPlaces').checked; drawPlaces(); writeHash(); };
    $('showPlaceVals').onchange = () => { state.placeVals = $('showPlaceVals').checked; drawPlaces(); writeHash(); };
    $('showTzLines').onchange = () => { state.tzLines = $('showTzLines').checked; updateTzLines(); writeHash(); };
    $('showExt').onchange = () => { state.ext = $('showExt').checked; updateStatsAndTitle(); placeLabels(); writeHash(); };
    $('showHover').onchange = () => { state.hover = $('showHover').checked; if (!state.hover) hideTip(); writeHash(); };
    $('ramp').onchange = () => {
      state.ramp = $('ramp').value;
      if (field) { field.pal = paletteFor(field.kind, field.mode); fieldLayer.redraw(); updateLegend(); }
      writeHash();
    };
    $('density').onchange = () => { state.density = +$('density').value; drawContours(); };
    $('opacity').oninput = () => { state.opacity = +$('opacity').value; fieldLayer.setOpacity(state.opacity); };
    $('style').onchange = () => { state.style = $('style').value; applyStyle(); writeHash(); };
    $('reset').onclick = () => fitDomain(true);
    $('expBtn').onclick = () => exportPNG();
    window.__exportPNG = exportPNG;
    $('panel-toggle').onclick = () => { const h = $('panel').classList.toggle('hidden'); $('panel-toggle').setAttribute('aria-expanded', String(!h)); placeLabels(); };
    if (window.innerWidth < 760) $('panel').classList.add('hidden');

    $('about').innerHTML = `Sunrise and sunset are computed with <a href="https://rhodesmill.org/pyephem/" target="_blank" rel="noopener">PyEphem</a>
      ${meta.pyephem} for North America (${DOM.latS}°N–${DOM.latN}°N, ${-DOM.lonW}°W–${-DOM.lonE}°W, the extent of the CartoPy notebook) on a
      ${Math.abs(LATSTEP)}° × ${LONSTEP}° grid for every day of ${meta.years.join(', ')}, using the U.S. Naval Observatory definition
      (Sun's upper limb, 34′ refraction; centre at −50′) at sea level. These values vary smoothly over hundreds of km, so the map interpolates
      them continuously. Time-zone and DST borders are the only thing that changes at finer scales, so they are rasterised at about 2.5 km
      (${tzNLON} × ${tzNLAT} cells, IANA zones from timezonefinder; your browser supplies the DST rules). The map uses a spherical Lambert Conformal Conic projection
      (central meridian 96°W, standard parallels 33° and 45°N). Colours default to the Turbo rainbow (or ColorBrewer Spectral, or per-product ColorBrewer palettes), binned into 9 or 11 classes. Cities and towns are from GeoNames (CC BY 4.0) and appear by population as you zoom in. Time-zone boundaries are traced from the same ~2.5 km raster and drawn only where clocks differ on the selected date(s).
      Dates in a year that has no grid use the nearest generated year's solar data. Generated ${meta.generated}.`;

    applyModeUI(); updateTzHint();
    let moveT; map.on('moveend resize', () => { clearTimeout(moveT); moveT = setTimeout(() => { updateStatsAndTitle(); placeLabels(); writeHash(); }, 120); });
    map.on('click', showPopup);
    map.on('mousemove', moveTip); map.on('mouseout', hideTip); map.on('movestart zoomstart', hideTip);
    map.on('zoomstart', () => { if (placesCanvas) placesCanvas.style.visibility = 'hidden'; });
    await refresh();
    window.__map = map; window.__ready = true;
    loadPlaces().catch((e) => console.warn('places', e));
    loadTzLines().catch((e) => console.warn('tz lines', e));
  }

  init().catch((e) => { console.error(e); toast('Failed to start: ' + e.message, true, 0); });
})();
