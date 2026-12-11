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
    layer: 'daylight', tz: true, style: 'original', scheme: 'bins',
    lines: true, labels: true, cities: false, density: 0, opacity: 1,
  };

  let meta, NLAT, NLON, NC, LAT0, LATSTEP, LON0, LONSTEP, UNIT, PD, PN, DOM;
  let tzIdx, tzNLON, tzNLAT, tzRes, tzLat0, tzLon0, zones, zoneAtGrid;
  const dayCache = new Map();
  let dayA, dayB, field, lineSets = [], basemap;
  let map, fieldLayer, linesGroup, labelGroup, cityGroup, landGroup, lakeGroup, coastGroup, stateGroup, borderGroup;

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
  for (const [name, hex] of Object.entries(CB)) PAL[name] = { name, rgb: hex.map(hex2rgb), div: name === 'BrBG' || name === 'PuOr' };

  // fixed daylight-change bands (hours), classified like the reference map
  const CLASS_EDGES = [0.75, 1, 1.25, 1.5, 2, 2.5, 3, 3.5];
  const classIdx = (h) => { let i = 0; while (i < CLASS_EDGES.length && h >= CLASS_EDGES[i]) i++; return i; };
  const SPECIAL_RGB = [null, hex2rgb('#d9d9d9'), hex2rgb('#ffffff')];   // 1 = sun down all day (grey), 2 = sun up all day (white)

  function paletteFor(kind, mode) {
    if (kind === 'daylight') return mode === 'mixed' ? PAL.BrBG : mode === 'pos' ? PAL.YlGnBu : PAL.YlOrBr;
    if (kind === 'length') return PAL.YlOrRd;
    if (kind === 'srise') return PAL.PuBu;
    if (kind === 'sset') return PAL.OrRd;
    return mode === 'mixed' ? PAL.PuOr : mode === 'pos' ? PAL.Purples : PAL.Oranges;     // clock-time shifts
  }

  // returns an RGB triple for value v
  function colorOf(v, f) {
    const P = f.pal, n = P.rgb.length;
    if (state.scheme === 'classes' && f.classes) return P.rgb[classIdx(Math.abs(v))];       // 9 sequential classes
    let t;
    if (P.div) { const m = Math.max(Math.abs(f.min), Math.abs(f.max)) || 1; t = (v / m + 1) / 2; }   // symmetric about zero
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
      L.polyline(chains, { color: '#000', weight: lv === 0 && field.unit !== 'clock' ? 2 : 1.2, opacity: 0.9, interactive: false, smoothFactor: 0.6, pane: 'linesPane' }).addTo(linesGroup);
    }
    placeLabels();
  }

  function placeLabels() {
    labelGroup.clearLayers();
    if (!state.lines || !state.labels || !lineSets.length) return;
    const size = map.getSize(), cx = size.x / 2, cy = size.y / 2;
    const panelOpen = !$('panel').classList.contains('hidden');
    const x0 = (panelOpen ? $('panel').offsetWidth + 30 : 40), x1 = size.x - 60, y0 = 80, y1 = size.y - 120;
    const placed = [], perLevel = field.unit === 'clock' ? 5 : 1;
    for (const { lv, chains } of lineSets) {
      const text = fmtLevel(lv), w = text.length * 7 + 14, h = 20, cand = [];
      for (const c of chains) {
        for (let k = 0; k < c.length; k += 2) {
          const p = map.latLngToContainerPoint(c[k]);
          if (p.x < x0 || p.x > x1 || p.y < y0 || p.y > y1) continue;
          cand.push({ x: p.x, y: p.y, c, k, d: (p.x - cx) * (p.x - cx) + (p.y - cy) * (p.y - cy) });
        }
      }
      cand.sort((p, q) => p.d - q.d);
      const mine = [];
      for (const cd of cand.slice(0, 1500)) {
        if (mine.length >= perLevel) break;
        if (placed.some((b) => Math.abs(b.x - cd.x) < (b.w + w) / 2 && Math.abs(b.y - cd.y) < (b.h + h) / 2)) continue;
        if (mine.some((b) => Math.hypot(b.x - cd.x, b.y - cd.y) < 220)) continue;     // spread repeats of the same level
        const a = cd.c[Math.max(0, cd.k - 3)], b = cd.c[Math.min(cd.c.length - 1, cd.k + 3)];
        const pa = map.latLngToContainerPoint(a), pb = map.latLngToContainerPoint(b);
        let ang = Math.atan2(pb.y - pa.y, pb.x - pa.x) * 180 / Math.PI;
        if (ang > 90) ang -= 180; if (ang < -90) ang += 180;
        L.marker(cd.c[cd.k], {
          interactive: false, keyboard: false, pane: 'labelsPane',
          icon: L.divIcon({ className: 'clabel', iconSize: [0, 0],
            html: `<span style="transform:translate(-50%,-50%) rotate(${ang.toFixed(1)}deg)">${text}</span>` }),
        }).addTo(labelGroup);
        const box = { x: cd.x, y: cd.y, w, h };
        placed.push(box); mine.push(box);
      }
    }
  }

  // ------------------------------------------------------------------ cities (list from the notebook)
  const CITIES = {
    'Boston, MA': [42.3601, -71.0589], 'Marquette, MI': [46.5537, -87.3885], 'Dallas, TX': [32.7767, -96.7970],
    'Denver, CO': [39.7424, -104.9914], 'Seattle, WA': [47.6062, -122.3321], 'Miami, FL': [25.7599, -80.1926],
    'San Diego, CA': [32.7166, -117.1614], 'Raleigh, NC': [35.7802, -78.6374], 'Springfield, IL': [39.7824, -89.6564],
    'Minot, ND': [48.2384, -101.2911], 'Boise, ID': [43.6197, -116.2032], 'Caribou, ME': [46.8641, -67.9979],
  };
  function drawCities() {
    cityGroup.clearLayers();
    if (!state.cities || !field) return;
    for (const [name, [lat, lon]] of Object.entries(CITIES)) {
      const v = valueAt(lat, lon);
      if (v !== v) continue;
      const txt = field.unit === 'clock' ? fmtClock12(v) : field.unit === 'h' ? `${v.toFixed(1)} hours` : `${Math.round(v)} min`;
      L.circleMarker([lat, lon], { radius: 4, color: '#fff', weight: 2, fillColor: '#000', fillOpacity: 1, interactive: false, pane: 'citiesPane' }).addTo(cityGroup);
      L.marker([lat, lon], { interactive: false, keyboard: false, pane: 'citiesPane',
        icon: L.divIcon({ className: 'city', iconSize: [0, 0], html: `<span>${name}<br>${txt}</span>` }) }).addTo(cityGroup);
    }
  }

  // ------------------------------------------------------------------ legend, stats, title
  function viewStats() {
    const f = field, sz = map.getSize();
    let mn = Infinity, mx = -Infinity;
    const take = (v) => { if (v === v) { if (v < mn) mn = v; if (v > mx) mx = v; } };
    for (let i = 0; i < NLAT; i++) {                        // grid nodes that are inside the view
      const lat = LAT0 + i * LATSTEP;
      for (let j = 0; j < NC; j++) {
        const p = map.latLngToContainerPoint([lat, LON0 + j * LONSTEP]);
        if (p.x >= 0 && p.x <= sz.x && p.y >= 0 && p.y <= sz.y) take(f.cvals[i * NC + j]);
      }
    }
    for (let iy = 0; iy < 36; iy++) for (let ix = 0; ix < 56; ix++) {   // plus a pixel sample for deep zooms
      const ll = map.containerPointToLatLng([(ix + 0.5) / 56 * sz.x, (iy + 0.5) / 36 * sz.y]);
      take(valueAt(ll.lat, ll.lng));
    }
    return { mn, mx };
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
    const { mn, mx } = viewStats();
    const clock = field.unit === 'clock';
    if (clock) {
      const f = (x) => (isFinite(x) ? fmtClock12(x) : 'n/a');
      $('stats').innerHTML = `Earliest: ${f(mn)}<br>Latest: ${f(mx)}`;
    } else {
      const u = field.unit === 'h' ? 'hours' : 'min';
      const f1 = (x) => (isFinite(x) ? (Math.round(x * 10) / 10).toFixed(1) : 'n/a');
      $('stats').innerHTML = `Max: ${f1(mx)} ${u}<br>Min: ${f1(mn)} ${u}`;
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

  function updateLegend() {
    const f = field, warm = $('legWarm'), dark = $('legDark');
    const useClasses = state.scheme === 'classes' && f.classes;
    if (useClasses) {
      const rgb = f.pal.rgb, n = rgb.length;
      $('bar').style.background = `linear-gradient(to right, ${rgb.map((c, i) =>
        `rgb(${c[0]},${c[1]},${c[2]}) ${(i / n * 100).toFixed(2)}% ${((i + 1) / n * 100).toFixed(2)}%`).join(',')})`;
      $('ticks').innerHTML = CLASS_EDGES.map((e, i) => `<span style="left:${((i + 1) / n * 100).toFixed(2)}%">${e}</span>`).join('');
      warm.textContent = f.mode === 'pos' ? 'Daylight gained, hours (band edges)' : 'Daylight lost, hours (band edges)';
      dark.textContent = '';
    } else {
      const lo = f.mode === 'neg' ? f.min : f.cmin, hi = f.mode === 'neg' ? f.max : f.cmax;
      const N = 4 * f.pal.rgb.length, segs = [];
      for (let k = 0; k < N; k++) {                           // discrete classes: sample the middle of each quarter-class
        const v = lo + (hi - lo) * (k + 0.5) / N, c = colorOf(v, f), a = (k / N * 100).toFixed(2), b = ((k + 1) / N * 100).toFixed(2);
        segs.push(`rgb(${c[0]},${c[1]},${c[2]}) ${a}% ${b}%`);
      }
      $('bar').style.background = `linear-gradient(to right, ${segs.join(',')})`;
      const fmt = (v) => (f.unit === 'clock' ? fmtClock12(v) : f.unit === 'h' ? `${Number(v.toFixed(1))} h` : `${Math.round(v)} min`);
      const ticks = [lo, hi]; if (lo < 0 && hi > 0 && f.unit !== 'clock') ticks.splice(1, 0, 0);
      $('ticks').innerHTML = ticks.map((v) => `<span style="left:${hi > lo ? ((v - lo) / (hi - lo) * 100) : 0}%">${fmt(v)}</span>`).join('');
      const mixed = f.mode === 'mixed';
      if (f.kind === 'daylight') {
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
    const notes = [];
    if (night) notes.push(`<span class="sw" style="background:#d9d9d9"></span>Sun stays down ${when}`);
    if (up) notes.push(`<span class="sw" style="background:#fff"></span>Sun stays up ${when}`);
    notes.push(`<span class="cb">ColorBrewer ${f.pal.name}</span>`);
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
  const fmtClock = (ms, zone) => new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(ms);
  const clockMin = (ms, zone) => (((ms + zoneOffsetMin(zone, ms) * 60000) / 60000) % 1440 + 1440) % 1440;
  const fmtDur = (h) => { const m = Math.round(h * 60); return `${Math.floor(m / 60)}h ${pad(m % 60)}m`; };
  const fmtDelta = (min) => { const s = min < 0 ? '−' : '+', a = Math.round(Math.abs(min)); return a >= 60 ? `${s}${Math.floor(a / 60)}h ${pad(a % 60)}m` : `${s}${a} min`; };
  const shortDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); };

  function showPopup(e) {
    if (!dayA || !dayB) return;
    const lat = e.latlng.lat, lon = wrapLon(e.latlng.lng), zi = tzCell(lat, lon);
    if (zi < 0 || lat > DOM.latN || lat < DOM.latS) {
      L.popup().setLatLng(e.latlng).setContent(`Outside the gridded domain (${DOM.latS}°N–${DOM.latN}°N, ${-DOM.lonW}°W–${-DOM.lonE}°W).`).openOn(map);
      return;
    }
    const zone = zones[zi];
    const dateA = state.mode === 'day' ? state.day : state.a;
    const ea = dayEvents(dayA, dateA, lat, lon), eb = dayEvents(dayB, state.b, lat, lon);
    const hemi = `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? 'E' : 'W'}`;
    const cell = (ev, k) => (ev.kind === 'N' ? fmtClock(ev[k], zone) : ev.kind === 'PD' ? 'Sun up all day' : 'Sun down all day');
    const dlt = (k) => {
      if (ea.kind !== 'N' || eb.kind !== 'N') return '—';
      let d = clockMin(eb[k], zone) - clockMin(ea[k], zone); if (d > 720) d -= 1440; if (d < -720) d += 1440;
      return fmtDelta(d);
    };
    const html = state.mode === 'day' ? `<b>${hemi}</b> <span class="tzn">${zone.replace(/_/g, ' ')}</span>
      <table><tr><th></th><th>${shortDate(state.day)}</th></tr>
      <tr><td>Sunrise</td><td>${cell(ea, 'rise')}</td></tr>
      <tr><td>Sunset</td><td>${cell(ea, 'set')}</td></tr>
      <tr><td>Daylight</td><td>${fmtDur(ea.len)}</td></tr></table>
      <div class="note">Local clock time in this zone (its DST rules applied).</div>` : `<b>${hemi}</b> <span class="tzn">${zone.replace(/_/g, ' ')}</span>
      <table><tr><th></th><th>${shortDate(state.a)}</th><th>${shortDate(state.b)}</th><th>Change</th></tr>
      <tr><td>Sunrise</td><td>${cell(ea, 'rise')}</td><td>${cell(eb, 'rise')}</td><td>${dlt('rise')}</td></tr>
      <tr><td>Sunset</td><td>${cell(ea, 'set')}</td><td>${cell(eb, 'set')}</td><td>${dlt('set')}</td></tr>
      <tr><td>Daylight</td><td>${fmtDur(ea.len)}</td><td>${fmtDur(eb.len)}</td><td>${fmtDelta((eb.len - ea.len) * 60)}</td></tr></table>
      <div class="note">Sunrise/sunset shown in local clock time (this zone's DST rules applied); change = clock-time difference.
      Daylight length does not depend on the clock.</div>`;
    L.popup({ maxWidth: 360 }).setLatLng(e.latlng).setContent(html).openOn(map);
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
      buildField(); updateLegend(); fieldLayer.redraw(); drawContours(); drawCities(); updateStatsAndTitle();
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
      const h = `m=${state.mode}&a=${state.a}&b=${state.b}&d=${state.day}&l=${state.layer}&tz=${state.tz ? 1 : 0}&st=${state.style}&sc=${state.scheme}&v=${c.lat.toFixed(2)},${c.lng.toFixed(2)},${map.getZoom()}`;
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

    const view = readHash();
    map = L.map('map', { crs: LCC_CRS, center: [40, -96], zoom: 1, minZoom: 0, maxZoom: 7, zoomSnap: 0.25, zoomDelta: 0.5, wheelPxPerZoomLevel: 90,
                         zoomControl: false, preferCanvas: true, attributionControl: true });
    map.attributionControl.setPrefix('<a href="https://leafletjs.com">Leaflet</a>');
    map.attributionControl.addAttribution('Basemap: Natural Earth');
    L.control.zoom({ position: 'topright' }).addTo(map);
    L.control.scale({ position: 'topright', imperial: true }).addTo(map);
    const pane = (name, z, ptr = false) => { const p = map.createPane(name); p.style.zIndex = z; if (!ptr) p.style.pointerEvents = 'none'; };
    pane('landPane', 200); pane('fieldPane', 250); pane('baseLinesPane', 300); pane('linesPane', 420); pane('labelsPane', 450); pane('citiesPane', 460);
    buildBasemap();
    fieldLayer = new FieldLayer({ pane: 'fieldPane', opacity: state.opacity, tileSize: 256, keepBuffer: 2, updateWhenZooming: false, minZoom: 0, maxZoom: 7 }).addTo(map);
    linesGroup = L.layerGroup().addTo(map); labelGroup = L.layerGroup().addTo(map); cityGroup = L.layerGroup().addTo(map);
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
    $('showCities').onchange = () => { state.cities = $('showCities').checked; drawCities(); };
    $('density').onchange = () => { state.density = +$('density').value; drawContours(); };
    $('opacity').oninput = () => { state.opacity = +$('opacity').value; fieldLayer.setOpacity(state.opacity); };
    $('style').onchange = () => { state.style = $('style').value; applyStyle(); writeHash(); };
    $('reset').onclick = () => fitDomain(true);
    $('panel-toggle').onclick = () => { const h = $('panel').classList.toggle('hidden'); $('panel-toggle').setAttribute('aria-expanded', String(!h)); placeLabels(); };
    if (window.innerWidth < 760) $('panel').classList.add('hidden');

    $('about').innerHTML = `Sunrise and sunset are computed with <a href="https://rhodesmill.org/pyephem/" target="_blank" rel="noopener">PyEphem</a>
      ${meta.pyephem} for North America (${DOM.latS}°N–${DOM.latN}°N, ${-DOM.lonW}°W–${-DOM.lonE}°W, the extent of the CartoPy notebook) on a
      ${Math.abs(LATSTEP)}° × ${LONSTEP}° grid for every day of ${meta.years.join(', ')}, using the U.S. Naval Observatory definition
      (Sun's upper limb, 34′ refraction; centre at −50′) at sea level. These values vary smoothly over hundreds of km, so the map interpolates
      them continuously. Time-zone and DST borders are the only thing that changes at finer scales, so they are rasterised at about 2.5 km
      (${tzNLON} × ${tzNLAT} cells, IANA zones from timezonefinder; your browser supplies the DST rules). The map uses a spherical Lambert Conformal Conic projection
      (central meridian 96°W, standard parallels 33° and 45°N). Colours are ColorBrewer palettes (sequential for one-signed fields, diverging when a field has both signs), binned into 9 or 11 classes.
      Dates in a year that has no grid use the nearest generated year's solar data. Generated ${meta.generated}.`;

    applyModeUI(); updateTzHint();
    let moveT; map.on('moveend', () => { clearTimeout(moveT); moveT = setTimeout(() => { placeLabels(); updateStatsAndTitle(); writeHash(); }, 120); });
    map.on('click', showPopup);
    await refresh();
    window.__map = map; window.__ready = true;
  }

  init().catch((e) => { console.error(e); toast('Failed to start: ' + e.message, true, 0); });
})();
