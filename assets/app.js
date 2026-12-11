/* Daylight Change Explorer
 * Pan/zoom map of daylight hours gained/lost between two dates, built from PyEphem grids
 * (see scripts/generate_data.py).  Time-zone / DST handling uses the browser's IANA tz database (Intl).
 */
(() => {
  'use strict';

  // ------------------------------------------------------------------ helpers
  const $ = (id) => document.getElementById(id);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const pad = (n) => String(n).padStart(2, '0');
  const MAXLAT = 85;                       // Web-Mercator limit used for colour scaling / contours
  const SHIFTS = [-360, 0, 360];           // draw three world copies so panning across the date line works

  const state = {
    a: '2025-08-20', b: '2025-09-22',      // default reproduces the original plot
    layer: 'daylight', tz: true, base: 'light',
    lines: true, labels: true, density: 0, opacity: 0.72,
  };

  let meta, NLAT, NLON, NC, LAT0, LATSTEP, LON0, LONSTEP, UNIT, PD, PN;
  let tzIdx, tzNLON, tzNLAT, tzRes, zones, zoneAtGrid;
  const dayCache = new Map();
  let dayA, dayB, field, lineSets = [];
  let map, fieldLayer, baseLayer, labelTiles, lineGroup, labelGroup;

  // ------------------------------------------------------------------ status toast
  let statusTimer;
  function toast(msg, err = false, ms = 2500) {
    const el = $('status');
    el.textContent = msg; el.className = 'show' + (err ? ' err' : '');
    clearTimeout(statusTimer);
    if (ms) statusTimer = setTimeout(() => { el.className = ''; }, ms);
  }

  // ------------------------------------------------------------------ colour maps
  const CIVIDIS = ['#00224e', '#003170', '#2a3f6d', '#434e6c', '#575d6d', '#6a6c71', '#7d7c78', '#918b78',
                   '#a59c74', '#bcae6c', '#d2c060', '#e9d34e', '#fee838'];
  const GAIN = ['#fee838', '#c4dc5b', '#82c46c', '#3da06f', '#0b7a68', '#00504d'];
  const hex2rgb = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  function rampColor(stops, t) {
    t = clamp(t, 0, 1);
    const x = t * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(x)), f = x - i;
    const a = hex2rgb(stops[i]), b = hex2rgb(stops[i + 1]);
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  }
  function makeLUT(fn) {                   // 256-entry RGB lookup
    const lut = new Uint8ClampedArray(256 * 3);
    for (let k = 0; k < 256; k++) { const c = fn(k / 255); lut[k * 3] = c[0]; lut[k * 3 + 1] = c[1]; lut[k * 3 + 2] = c[2]; }
    return lut;
  }
  const LUT_LOSS = makeLUT((t) => rampColor(CIVIDIS, 1 - t));   // t=0 (no change) yellow -> t=1 navy
  const LUT_GAIN = makeLUT((t) => rampColor(GAIN, t));
  const LUT_SEQ = makeLUT((t) => rampColor(CIVIDIS, t));        // 0 h navy ... 24 h yellow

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
            for (let j = 0; j < NLON; j++) { acc += D[off + i * NLON + j]; out[i * NLON + j] = acc; if (j === 0) acc = out[i * NLON]; }
          }
        }
        // derived float grids with one wrap-around column (NC = NLON + 1)
        const len = new Float32Array(NLAT * NC), rise = new Float32Array(NLAT * NC), set = new Float32Array(NLAT * NC);
        for (let i = 0; i < NLAT; i++) {
          for (let j = 0; j <= NLON; j++) {
            const q = i * NLON + (j % NLON), o = i * NC + j, r = R[q], s = S[q];
            if (r === PD) { len[o] = 24; rise[o] = set[o] = NaN; }
            else if (r === PN) { len[o] = 0; rise[o] = set[o] = NaN; }
            else { len[o] = (s - r) * UNIT / 60; rise[o] = r * UNIT; set[o] = s * UNIT; }
          }
        }
        return { R, S, len, rise, set, ref };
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
  const tzCell = (lat, lon) => {
    const row = clamp(Math.floor((90 - lat) / tzRes), 0, tzNLAT - 1);
    const col = ((Math.floor((lon + 180) / tzRes) % tzNLON) + tzNLON) % tzNLON;
    return tzIdx[row * tzNLON + col];
  };

  // ------------------------------------------------------------------ field construction
  const HOURS_LADDER = [0.1, 0.25, 0.5, 1, 2, 3, 4, 6];
  const MIN_LADDER = [1, 2, 5, 10, 15, 20, 30, 60, 120];

  function buildField() {
    const kind = state.layer, N = NLAT * NC;
    const vals = new Float32Array(N);
    let tzDelta = null, unit = 'h';
    if (kind === 'daylight') { for (let k = 0; k < N; k++) vals[k] = dayB.len[k] - dayA.len[k]; }
    else if (kind === 'length') { vals.set(dayB.len); }
    else {
      unit = 'min';
      const A = kind === 'rise' ? dayA.rise : dayA.set, B = kind === 'rise' ? dayB.rise : dayB.set;
      for (let k = 0; k < N; k++) vals[k] = B[k] - A[k];
      if (state.tz) {
        const oa = zoneOffsetsFor(state.a), ob = zoneOffsetsFor(state.b);
        tzDelta = new Float32Array(zones.length);
        for (let k = 0; k < zones.length; k++) tzDelta[k] = ob[k] - oa[k];
      }
    }
    // values used for contours / stats: include the per-zone clock change
    const cvals = new Float32Array(N);
    for (let k = 0; k < N; k++) cvals[k] = tzDelta ? vals[k] + tzDelta[zoneAtGrid[k]] : vals[k];
    // global range inside the Mercator band
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < NLAT; i++) {
      const lat = LAT0 + i * LATSTEP; if (Math.abs(lat) > MAXLAT) continue;
      for (let j = 0; j < NC; j++) { const v = cvals[i * NC + j]; if (v === v) { if (v < mn) mn = v; if (v > mx) mx = v; } }
    }
    if (!isFinite(mn)) { mn = 0; mx = 0; }
    field = { kind, unit, vals, cvals, tzDelta, min: mn, max: mx };
  }

  function colorIndex(v, f) {              // returns [lut, index]
    if (f.kind === 'length') return [LUT_SEQ, Math.round(clamp(v / 24, 0, 1) * 255)];
    if (v < 0) return [LUT_LOSS, Math.round(clamp(v / (f.min || -1), 0, 1) * 255)];
    return [LUT_GAIN, Math.round(clamp(v / (f.max || 1), 0, 1) * 255)];
  }

  // bilinear sample of a field on the (lat, lon) grid, masked average where NaN
  function sampleGrid(arr, lat, lon) {
    const fi = clamp((lat - LAT0) / LATSTEP, 0, NLAT - 1.000001);
    const i0 = Math.min(NLAT - 2, fi | 0), ti = fi - i0;
    const fj = clamp((lon - LON0) / LONSTEP, 0, NC - 1.000001);
    const j0 = fj | 0, tj = fj - j0;
    const o = i0 * NC + j0;
    const a = arr[o], b = arr[o + 1], c = arr[o + NC], d = arr[o + NC + 1];
    const wa = (1 - ti) * (1 - tj), wb = (1 - ti) * tj, wc = ti * (1 - tj), wd = ti * tj;
    let s = 0, w = 0;
    if (a === a) { s += a * wa; w += wa; } if (b === b) { s += b * wb; w += wb; }
    if (c === c) { s += c * wc; w += wc; } if (d === d) { s += d * wd; w += wd; }
    return w >= 0.5 ? s / w : NaN;
  }
  const wrapLon = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;

  // ------------------------------------------------------------------ raster layer
  const FieldLayer = L.GridLayer.extend({
    createTile(coords) {                    // single-argument => Leaflet treats the tile as synchronous
      const RES = 128, tile = document.createElement('canvas');
      tile.width = tile.height = RES;
      const f = field; if (!f) return tile;
      const ctx = tile.getContext('2d'), img = ctx.createImageData(RES, RES), data = img.data;
      const z = coords.z, n = Math.pow(2, z) * 256, step = 256 / RES;
      const lons = new Float64Array(RES);
      for (let px = 0; px < RES; px++) lons[px] = wrapLon(((coords.x * 256 + (px + 0.5) * step) / n) * 360 - 180);
      for (let py = 0; py < RES; py++) {
        const yy = Math.PI * (1 - 2 * ((coords.y * 256 + (py + 0.5) * step) / n));
        const lat = Math.atan(Math.sinh(yy)) * 180 / Math.PI;
        for (let px = 0; px < RES; px++) {
          const lon = lons[px];
          let v = sampleGrid(f.vals, lat, lon);
          if (v !== v) continue;
          if (f.tzDelta) v += f.tzDelta[tzCell(lat, lon)];
          const [lut, ci] = colorIndex(v, f), o = (py * RES + px) * 4;
          data[o] = lut[ci * 3]; data[o + 1] = lut[ci * 3 + 1]; data[o + 2] = lut[ci * 3 + 2]; data[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      return tile;
    },
  });

  // ------------------------------------------------------------------ contours (marching squares + chaining)
  function contourChains(v, NR, NCc, thr) {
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
            const centre = (tl + tr + br + bl) / 4 >= thr;
            const inTRBL = idx === 5;                       // 5: TR+BL inside, 10: TL+BR inside
            if (centre === inTRBL) { seg(top, left); seg(bottom, right); }
            else { seg(top, right); seg(left, bottom); }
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
    // -> [lat, lon] arrays, split where outside the Mercator band
    const out = [];
    for (const c of chains) {
      let cur = [];
      for (const id of c) {
        const [r, q] = pos.get(id), lat = LAT0 + r * LATSTEP, lon = LON0 + q * LONSTEP;
        if (Math.abs(lat) > MAXLAT) { if (cur.length > 1) out.push(cur); cur = []; } else cur.push([lat, lon]);
      }
      if (cur.length > 1) out.push(cur);
    }
    return out;
  }

  function contourLevels() {
    const f = field, ladder = f.unit === 'h' ? HOURS_LADDER : MIN_LADDER;
    const lo = f.min, hi = f.max, range = hi - lo;
    if (!(range > 1e-9)) return [];
    let k = ladder.findIndex((s) => range / s <= 26); if (k < 0) k = ladder.length - 1;
    k = clamp(k + state.density, 0, ladder.length - 1);
    const step = ladder[k], out = [];
    for (let m = Math.ceil(lo / step - 1e-9); m * step <= hi + 1e-9; m++) out.push(Math.round(m * step * 1e6) / 1e6);
    return out;
  }

  function fmtLevel(v) {
    const t = Number(v.toFixed(2));
    const s = (f) => (f > 0 && field.kind !== 'length' ? '+' : '') + f;
    return field.unit === 'h' ? `${s(t)} hours` : `${s(t)} min`;
  }

  // With a time-zone adjustment the field has 1 h (or 30 min) steps at DST borders. Contour each group of
  // grid nodes that share the same clock offset separately so lines don't pile up along the step.
  function contourFieldSets() {
    if (!field.tzDelta) return [field.cvals];
    const N = NLAT * NC, groups = new Map();
    for (let k = 0; k < N; k++) {
      const d = Math.round(field.tzDelta[zoneAtGrid[k]] * 1000) / 1000;
      let g = groups.get(d); if (!g) { g = new Float32Array(N).fill(NaN); groups.set(d, g); }
      g[k] = field.vals[k] + d;
    }
    return [...groups.values()];
  }

  function drawContours() {
    lineGroup.clearLayers(); labelGroup.clearLayers(); lineSets = [];
    if (!state.lines) return;
    const sets = contourFieldSets();
    for (const lv of contourLevels()) {
      const chains = [];
      for (const set of sets) for (const c of contourChains(set, NLAT, NC, lv)) chains.push(c);
      if (!chains.length) continue;
      lineSets.push({ lv, chains });
      for (const sh of SHIFTS) {
        L.polyline(chains.map((c) => c.map(([la, lo]) => [la, lo + sh])),
          { color: '#000', weight: lv === 0 ? 2 : 1.2, opacity: 0.85, interactive: false, smoothFactor: 0.6, pane: 'linesPane' }).addTo(lineGroup);
      }
    }
    placeLabels();
  }

  function placeLabels() {
    labelGroup.clearLayers();
    if (!state.lines || !state.labels || !lineSets.length) return;
    const size = map.getSize(), cx = size.x / 2, cy = size.y / 2, bnd = map.getBounds().pad(-0.04);
    const placed = [];
    for (const { lv, chains } of lineSets) {
      const text = fmtLevel(lv), w = text.length * 7 + 14, h = 20, cand = [];
      for (const sh of SHIFTS) {
        for (const c of chains) {
          for (let k = 0; k < c.length; k++) {
            const lat = c[k][0], lon = c[k][1] + sh;
            if (lat < bnd.getSouth() || lat > bnd.getNorth() || lon < bnd.getWest() || lon > bnd.getEast()) continue;
            const p = map.latLngToContainerPoint([lat, lon]);
            cand.push({ x: p.x, y: p.y, c, k, sh, d: (p.x - cx) * (p.x - cx) + (p.y - cy) * (p.y - cy) });
          }
        }
      }
      cand.sort((p, q) => p.d - q.d);
      for (const cd of cand.slice(0, 600)) {
        if (placed.some((b) => Math.abs(b.x - cd.x) < (b.w + w) / 2 && Math.abs(b.y - cd.y) < (b.h + h) / 2)) continue;
        const a = cd.c[Math.max(0, cd.k - 2)], b = cd.c[Math.min(cd.c.length - 1, cd.k + 2)];
        const pa = map.latLngToContainerPoint([a[0], a[1] + cd.sh]), pb = map.latLngToContainerPoint([b[0], b[1] + cd.sh]);
        let ang = Math.atan2(pb.y - pa.y, pb.x - pa.x) * 180 / Math.PI;
        if (ang > 90) ang -= 180; if (ang < -90) ang += 180;
        L.marker([cd.c[cd.k][0], cd.c[cd.k][1] + cd.sh], {
          interactive: false, keyboard: false, pane: 'labelsPane',
          icon: L.divIcon({ className: 'clabel', iconSize: [0, 0],
            html: `<span style="transform:translate(-50%,-50%) rotate(${ang.toFixed(1)}deg)">${text}</span>` }),
        }).addTo(labelGroup);
        placed.push({ x: cd.x, y: cd.y, w, h });
        break;
      }
    }
  }

  // ------------------------------------------------------------------ legend, stats, title
  function viewStats() {
    const f = field, b = map.getBounds();
    const south = Math.max(-90, b.getSouth()), north = Math.min(90, b.getNorth());
    let mn = Infinity, mx = -Infinity;
    const take = (v) => { if (v === v) { if (v < mn) mn = v; if (v > mx) mx = v; } };
    const full = b.getEast() - b.getWest() >= 360;
    const i0 = clamp(Math.floor((north - LAT0) / LATSTEP), 0, NLAT - 1), i1 = clamp(Math.ceil((south - LAT0) / LATSTEP), 0, NLAT - 1);
    const c0 = Math.floor((b.getWest() + 180) / LONSTEP), c1 = Math.ceil((b.getEast() + 180) / LONSTEP);
    for (let i = Math.min(i0, i1); i <= Math.max(i0, i1); i++) {
      if (full) { for (let j = 0; j < NLON; j++) take(f.cvals[i * NC + j]); }
      else for (let j = c0; j <= c1; j++) take(f.cvals[i * NC + (((j % NLON) + NLON) % NLON)]);
    }
    // also sample the view centre and corners so very deep zooms still report something
    const sampleAt = (lat, lon) => {
      lon = wrapLon(lon); let v = sampleGrid(f.vals, lat, lon);
      if (v === v && f.tzDelta) v += f.tzDelta[tzCell(lat, lon)];
      take(v);
    };
    const ctr = b.getCenter();
    [[ctr.lat, ctr.lng], [south, b.getWest()], [south, b.getEast()], [north, b.getWest()], [north, b.getEast()]]
      .forEach(([la, lo]) => sampleAt(clamp(la, -89.9, 89.9), lo));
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
    const u = field.unit === 'h' ? 'hours' : 'min';
    const f1 = (x) => (isFinite(x) ? (Math.round(x * 10) / 10).toFixed(1) : 'n/a');
    $('stats').innerHTML = `Max: ${f1(mx)} ${u}<br>Min: ${f1(mn)} ${u}`;
    const A = longDate(state.a) + eventTag(state.a), B = longDate(state.b) + eventTag(state.b);
    let t1;
    if (state.layer === 'daylight') {
      const word = mx <= 1e-6 ? 'Lost' : mn >= -1e-6 ? 'Gained' : 'Gained / Lost';
      t1 = `Total Daylight Hours ${word} between`;
    } else if (state.layer === 'length') t1 = 'Hours of Daylight on';
    else {
      const w = state.layer === 'rise' ? 'Sunrise' : 'Sunset';
      t1 = `${w} Clock-Time Shift between`;
    }
    let t2 = state.layer === 'length' ? B : `${A} and ${B}`;
    if (state.layer === 'rise' || state.layer === 'set') t2 += state.tz ? ' (local time zones & DST)' : ' (no time-zone / DST adjustment)';
    $('title1').textContent = t1; $('title2').textContent = t2;
  }

  function updateLegend() {
    const f = field, N = 48, stops = [];
    const lo = f.kind === 'length' ? 0 : f.min, hi = f.kind === 'length' ? 24 : f.max;
    for (let k = 0; k <= N; k++) {
      const v = lo + (hi - lo) * k / N, [lut, ci] = colorIndex(v, f);
      stops.push(`rgb(${lut[ci * 3] | 0},${lut[ci * 3 + 1] | 0},${lut[ci * 3 + 2] | 0}) ${(k / N * 100).toFixed(1)}%`);
    }
    $('bar').style.background = `linear-gradient(to right, ${stops.join(',')})`;
    const fmt = (v) => (f.unit === 'h' ? `${Number(v.toFixed(1))} h` : `${Math.round(v)} min`);
    const ticks = [lo, hi]; if (lo < 0 && hi > 0) ticks.splice(1, 0, 0);
    $('ticks').innerHTML = ticks.map((v) => `<span style="left:${hi > lo ? ((v - lo) / (hi - lo) * 100) : 0}%">${fmt(v)}</span>`).join('');
    const warm = $('legWarm'), dark = $('legDark');
    if (f.kind === 'daylight') {
      warm.textContent = 'Warmer colors denote least daylight change';
      dark.textContent = (lo < 0 && hi > 0) ? 'Navy = most daylight lost · Green = most daylight gained' : 'Darker colors denote greatest daylight change';
    } else if (f.kind === 'length') { warm.textContent = 'Warmer colors denote longer days'; dark.textContent = 'Darker colors denote shorter days'; }
    else {
      warm.textContent = 'Warmer colors denote least clock-time change';
      dark.textContent = (lo < 0 && hi > 0) ? 'Navy = earlier · Green = later' : (hi > 0 ? 'Green = later' : 'Navy = earlier');
    }
  }

  // ------------------------------------------------------------------ popup
  function nominalNoonMs(dateStr, lon) { const [y, m, d] = dateStr.split('-').map(Number); return Date.UTC(y, m - 1, d, 12) - lon * 4 * 60000; }
  function sampleRaw(arr, lat, lon) {      // bilinear on int32 offsets, nearest if a sentinel is involved
    const fi = clamp((lat - LAT0) / LATSTEP, 0, NLAT - 1.000001), i0 = Math.min(NLAT - 2, fi | 0), ti = fi - i0;
    let fj = (lon - LON0) / LONSTEP; const j0 = Math.floor(fj) % NLON, tj = fj - Math.floor(fj), j1 = (j0 + 1) % NLON;
    const g = (i, j) => arr[i * NLON + j];
    const a = g(i0, j0), b = g(i0, j1), c = g(i0 + 1, j0), d = g(i0 + 1, j1);
    if ([a, b, c, d].some((x) => x === PD || x === PN)) return g(Math.round(fi), tj < 0.5 ? j0 : j1);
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
    const lat = clamp(e.latlng.lat, -89.9, 89.9), lon = wrapLon(e.latlng.lng);
    const zone = zones[tzCell(lat, lon)];
    const ea = dayEvents(dayA, state.a, lat, lon), eb = dayEvents(dayB, state.b, lat, lon);
    const hemi = `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? 'E' : 'W'}`;
    const cell = (ev, k) => (ev.kind === 'N' ? fmtClock(ev[k], zone) : ev.kind === 'PD' ? 'Sun up all day' : 'Sun down all day');
    const dlt = (k) => {
      if (ea.kind !== 'N' || eb.kind !== 'N') return '—';
      let d = clockMin(eb[k], zone) - clockMin(ea[k], zone); if (d > 720) d -= 1440; if (d < -720) d += 1440;
      return fmtDelta(d);
    };
    const html = `<b>${hemi}</b> <span class="tzn">${zone.replace(/_/g, ' ')}</span>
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
      const [a, b] = await Promise.all([loadDay(state.a), loadDay(state.b)]);
      if (my !== refreshToken) return;
      dayA = a; dayB = b;
      buildField(); updateLegend(); fieldLayer.redraw(); drawContours(); updateStatsAndTitle();
      const ap = [a, b].find((d) => d.ref.approx);
      if (ap) toast(`Solar data for ${ap.ref.y} has not been generated; using ${ap.ref.dy} (differences are small).`, false, 6000);
      else $('status').className = '';
    } catch (err) {
      console.error(err); toast('Could not load data: ' + err.message, true, 8000);
    }
    updateTzHint(); writeHash();
  }

  function updateTzHint() {
    const rs = state.layer === 'rise' || state.layer === 'set';
    $('tzHint').textContent = rs
      ? (state.tz ? 'Sunrise/sunset shifts are in local clock time, including any DST change between the two dates.'
                  : 'Shifts are relative to mean solar time (no time-zone or DST change applied).')
      : 'Daylight duration is a property of the Sun, so it is unaffected by time zones or DST. The toggle applies to the sunrise / sunset layers; map clicks always show local clock times.';
  }

  const baseDefs = {
    light: { tiles: 'https://{s}.basemaps.cartocdn.com/light_nolabels/{z}/{x}/{y}{r}.png', labels: 'https://{s}.basemaps.cartocdn.com/light_only_labels/{z}/{x}/{y}{r}.png',
             attr: '&copy; OpenStreetMap contributors &copy; CARTO' },
    dark: { tiles: 'https://{s}.basemaps.cartocdn.com/dark_nolabels/{z}/{x}/{y}{r}.png', labels: 'https://{s}.basemaps.cartocdn.com/dark_only_labels/{z}/{x}/{y}{r}.png',
            attr: '&copy; OpenStreetMap contributors &copy; CARTO' },
    imagery: { tiles: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', labels: 'https://{s}.basemaps.cartocdn.com/dark_only_labels/{z}/{x}/{y}{r}.png',
               attr: 'Imagery &copy; Esri, Maxar, Earthstar Geographics &middot; labels &copy; OpenStreetMap contributors &copy; CARTO' },
    osm: { tiles: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', labels: null, attr: '&copy; OpenStreetMap contributors' },
  };
  function setBase(name) {
    const d = baseDefs[name] || baseDefs.light;
    if (baseLayer) map.removeLayer(baseLayer); if (labelTiles) map.removeLayer(labelTiles);
    baseLayer = L.tileLayer(d.tiles, { attribution: d.attr, subdomains: 'abcd', maxZoom: 12, pane: 'tilePane' }).addTo(map);
    labelTiles = d.labels ? L.tileLayer(d.labels, { subdomains: 'abcd', maxZoom: 12, pane: 'tilesLabelPane' }).addTo(map) : null;
  }

  // ------------------------------------------------------------------ URL hash
  let hashTimer;
  function writeHash() {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(() => {
      const c = map.getCenter();
      const h = `a=${state.a}&b=${state.b}&l=${state.layer}&tz=${state.tz ? 1 : 0}&bm=${state.base}&v=${c.lat.toFixed(2)},${c.lng.toFixed(2)},${map.getZoom()}`;
      history.replaceState(null, '', '#' + h);
    }, 300);
  }
  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1)); let view = null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(p.get('a') || '')) state.a = p.get('a');
    if (/^\d{4}-\d{2}-\d{2}$/.test(p.get('b') || '')) state.b = p.get('b');
    if (['daylight', 'length', 'rise', 'set'].includes(p.get('l'))) state.layer = p.get('l');
    if (p.get('tz') !== null) state.tz = p.get('tz') !== '0';
    if (baseDefs[p.get('bm')]) state.base = p.get('bm');
    if (p.get('v')) { const v = p.get('v').split(',').map(Number); if (v.length === 3 && v.every(isFinite)) view = v; }
    return view;
  }

  // ------------------------------------------------------------------ presets
  function buildPresets() {
    const now = new Date(), today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`, Y = now.getFullYear();
    const evs = [];
    for (const [y, o] of Object.entries(meta.events)) for (const [k, iso] of Object.entries(o)) evs.push({ name: EVENT_NAMES[k], date: iso.slice(0, 10), key: k, y: +y });
    evs.sort((p, q) => (p.date < q.date ? -1 : 1));
    const ev = (k, y) => (evs.find((e) => e.key === k && e.y === y) || {}).date;
    const next = evs.find((e) => e.date > today);
    const list = [{ label: 'Original plot: Aug 20 → Autumnal Equinox 2025', a: '2025-08-20', b: ev('September Equinox', 2025) || '2025-09-22' }];
    if (next) list.push({ label: `Today → ${next.name} (${next.date})`, a: today, b: next.date });
    const add = (label, a, b) => { if (a && b) list.push({ label, a, b }); };
    add(`Summer → Winter Solstice ${Y}`, ev('June Solstice', Y), ev('December Solstice', Y));
    add(`Winter Solstice ${Y} → Summer Solstice ${Y + 1}`, ev('December Solstice', Y), ev('June Solstice', Y + 1));
    add(`Vernal → Autumnal Equinox ${Y}`, ev('March Equinox', Y), ev('September Equinox', Y));
    add(`Autumnal Equinox → Winter Solstice ${Y}`, ev('September Equinox', Y), ev('December Solstice', Y));
    const sel = $('preset');
    sel.innerHTML = '<option value="">Presets…</option>' + list.map((p, i) => `<option value="${i}">${p.label}</option>`).join('');
    sel.onchange = () => { const p = list[+sel.value]; if (!p) return; state.a = p.a; state.b = p.b; syncInputs(); refresh(); sel.value = ''; };
  }
  function syncInputs() { $('dateA').value = state.a; $('dateB').value = state.b; }

  // ------------------------------------------------------------------ init
  async function init() {
    if (typeof DecompressionStream === 'undefined') { toast('This browser lacks DecompressionStream; please use a current Chrome, Edge, Firefox or Safari.', true, 0); return; }
    toast('Loading grids…', false, 0);
    meta = await (await fetch('data/meta.json')).json();
    const g = meta.grid;
    NLAT = g.nlat; NLON = g.nlon; NC = NLON + 1; LAT0 = g.latStart; LATSTEP = g.latStep; LON0 = g.lonStart; LONSTEP = g.lonStep;
    UNIT = meta.unitMin; PD = meta.PD; PN = meta.PN;
    zones = meta.tz.zones; tzRes = meta.tz.res; tzNLON = meta.tz.nlon; tzNLAT = meta.tz.nlat;
    tzIdx = new Uint16Array(await fetchGz('data/tz.bin.gz'));
    zoneAtGrid = new Uint16Array(NLAT * NC);
    for (let i = 0; i < NLAT; i++) for (let j = 0; j < NC; j++) zoneAtGrid[i * NC + j] = tzCell(clamp(LAT0 + i * LATSTEP, -89.99, 89.99), clamp(LON0 + j * LONSTEP, -179.99, 179.99));

    const view = readHash();
    map = L.map('map', { center: view ? [view[0], view[1]] : [52, -98], zoom: view ? view[2] : (window.innerWidth < 760 ? 2 : 3), minZoom: 2, maxZoom: 10, zoomSnap: 0.5,
                         zoomControl: false, preferCanvas: true, worldCopyJump: false });
    if (!view) map.fitBounds([[12, -150], [78, -55]], { animate: false });
    L.control.zoom({ position: 'topright' }).addTo(map);
    L.control.scale({ position: 'topright', imperial: true }).addTo(map);
    map.createPane('fieldPane').style.zIndex = 250;
    map.createPane('tilesLabelPane').style.zIndex = 300; map.getPane('tilesLabelPane').style.pointerEvents = 'none';
    map.createPane('linesPane').style.zIndex = 420; map.getPane('linesPane').style.pointerEvents = 'none';
    map.createPane('labelsPane').style.zIndex = 450; map.getPane('labelsPane').style.pointerEvents = 'none';
    fieldLayer = new FieldLayer({ pane: 'fieldPane', opacity: state.opacity, tileSize: 256, keepBuffer: 2, updateWhenZooming: false }).addTo(map);
    lineGroup = L.layerGroup().addTo(map); labelGroup = L.layerGroup().addTo(map);
    setBase(state.base);

    // controls
    $('base').value = state.base; $('useTz').checked = state.tz; $('opacity').value = state.opacity;
    document.querySelectorAll('input[name=layer]').forEach((r) => { r.checked = r.value === state.layer; r.onchange = () => { state.layer = r.value; refresh(); }; });
    let dt; const debounced = () => { clearTimeout(dt); dt = setTimeout(refresh, 150); };
    $('dateA').onchange = () => { if ($('dateA').value) { state.a = $('dateA').value; debounced(); } };
    $('dateB').onchange = () => { if ($('dateB').value) { state.b = $('dateB').value; debounced(); } };
    $('swap').onclick = () => { [state.a, state.b] = [state.b, state.a]; syncInputs(); refresh(); };
    $('useTz').onchange = () => { state.tz = $('useTz').checked; refresh(); };
    $('showLines').onchange = () => { state.lines = $('showLines').checked; drawContours(); };
    $('showLabels').onchange = () => { state.labels = $('showLabels').checked; placeLabels(); };
    $('density').onchange = () => { state.density = +$('density').value; drawContours(); };
    $('opacity').oninput = () => { state.opacity = +$('opacity').value; fieldLayer.setOpacity(state.opacity); };
    $('base').onchange = () => { state.base = $('base').value; setBase(state.base); writeHash(); };
    $('panel-toggle').onclick = () => { const h = $('panel').classList.toggle('hidden'); $('panel-toggle').setAttribute('aria-expanded', String(!h)); };
    if (window.innerWidth < 760) $('panel').classList.add('hidden');

    $('about').innerHTML = `Sunrise and sunset are computed with <a href="https://rhodesmill.org/pyephem/" target="_blank" rel="noopener">PyEphem</a>
      ${meta.pyephem} for every ${Math.abs(LATSTEP)}° × ${LONSTEP}° grid cell and day of ${meta.years.join(' &amp; ')},
      using the U.S. Naval Observatory definition (Sun's upper limb, 34′ refraction; centre at −50′) at sea level.
      Time zones come from the IANA database (timezonefinder polygons at ${tzRes}°; Intl for DST rules in your browser).
      Each longitude is evaluated for its own local calendar date, so a small step appears at the International Date Line. Dates outside the generated years use the nearest generated year's solar data. Grid generated ${meta.generated}.`;

    buildPresets(); syncInputs(); updateTzHint();
    let moveT; map.on('moveend', () => { clearTimeout(moveT); moveT = setTimeout(() => { placeLabels(); updateStatsAndTitle(); writeHash(); }, 120); });
    map.on('click', showPopup);
    await refresh();
    window.__map = map; window.__ready = true;
  }

  init().catch((e) => { console.error(e); toast('Failed to start: ' + e.message, true, 0); });
})();
