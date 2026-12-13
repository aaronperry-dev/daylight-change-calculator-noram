/*
 * 3D globe view (MapLibre GL, globe projection).  Loaded by app.js, which passes in the data and drawing helpers,
 * so both views share one colour scale, one set of labels and one export page layout.
 * Lines and colours are drawn by MapLibre; names, call-outs and contour labels are drawn on a canvas on top.
 */
'use strict';
window.createGlobe = function createGlobe(A) {
  const ML = window.maplibregl;
  const { state, $ } = A;
  const D2R = Math.PI / 180;
  const FINE_ZOOM = 4.2;                 // switch from 1:50m to 1:10m lines
  const SPACE = '#96a3b8';               // the backdrop around the globe

  let map = null, over = null, lay = null, popup = null;
  let ver = 0, sig = '', lastField = null, layTimer = 0;
  const host = document.getElementById('globe');

  // ---------------------------------------------------------------- raster tiles made in the browser
  const mercLat = (v) => Math.atan(Math.sinh(Math.PI * (1 - 2 * v))) / D2R;     // v = 0..1 from the top of the Mercator square

  ML.addProtocol('sun', async (req) => {          // sun://<version>/<pixels>/<z>/<x>/<y>  : the colour field
    const [, size, z, x, y] = req.url.slice(6).split('/').map(Number);
    const cv = document.createElement('canvas'); cv.width = cv.height = size;
    const ctx = cv.getContext('2d'), img = ctx.createImageData(size, size), data = img.data, f = A.field(), DOM = A.dom(), n = 2 ** z;
    if (f) for (let py = 0; py < size; py++) {
      const lat = mercLat((y + (py + 0.5) / size) / n);
      if (lat < DOM.latS || lat > DOM.latN) continue;
      for (let px = 0; px < size; px++) {
        const lon = A.wrapLon((x + (px + 0.5) / size) / n * 360 - 180);
        if (lon < DOM.lonW || lon > DOM.lonE) continue;
        const v = A.valueAt(lat, lon);
        let c;
        if (v !== v) { const sp = A.specialAt(lat, lon); if (!sp) continue; c = A.SPECIAL_RGB[sp]; } else c = A.colorOf(v, f);
        const o = (py * size + px) * 4; data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return { data: await createImageBitmap(cv) };
  });

  // ---------------------------------------------------------------- vector data
  const lines = (coords, props = {}) => ({ type: 'Feature', properties: props, geometry: { type: 'MultiLineString', coordinates: coords } });
  const polys = (coords) => ({ type: 'Feature', properties: {}, geometry: { type: 'MultiPolygon', coordinates: coords } });
  const fc = (features) => ({ type: 'FeatureCollection', features });

  const coarse = (kind, inside) => fc([lines(A.splitByDomain(A.basemap()[kind]).filter((p) => p.inside === inside).map((p) => p.line))]);
  const fine = (kind) => { const d = A.detail(); return fc(d ? [lines(d[kind].map((l) => l.pts))] : []); };
  const antarctica = () => { const d = A.detail(); return fc(d && d.antarctica ? [polys(d.antarctica.map((l) => [l.pts]))] : []); };
  const contourData = () => fc(state.lines ? A.lineSets().map(({ lv, chains }) =>
    lines(chains.filter((c) => c.length > 1).map((c) => c.map((q) => [q[1], q[0]])), { zero: lv === 0 && A.field().unit !== 'clock' })) : []);
  function tzData() {
    const pairs = A.tzPairs();
    if (!state.tzLines || !pairs.length) return fc([]);
    const dates = state.mode === 'day' ? [state.day] : [state.a, state.b], offs = dates.map(A.zoneOffsetsFor), out = [];
    for (const p of pairs) {
      const n = offs.filter((o) => o[p.a] !== o[p.b]).length;
      if (n) out.push(lines(p.main.getLatLngs().map((ring) => ring.map((q) => [q.lng, q.lat])), { dash: n < dates.length }));
    }
    return fc(out);
  }

  // the same basemap choice (Light, Green / blue, Dark) and colours as the flat map
  const basemapStyle = () => A.STYLES[state.style] || A.STYLES.light;
  const widths = { coast: 0.7, lakes: 0.5, states: 0.7, borders: 1.2 };

  function buildStyle(tilePx) {
    const st = basemapStyle(), DOM = A.dom();
    const geo = (data) => ({ type: 'geojson', data });
    const sources = {
      land: geo(fc([polys(A.basemap().land)])), lakes: geo(fc([polys(A.basemap().lakes)])),
      ant: geo(antarctica()),
      sun: { type: 'raster', tiles: [`sun://${ver}/${tilePx}/{z}/{x}/{y}`], tileSize: 256, maxzoom: 9, bounds: [DOM.lonW, DOM.latS, DOM.lonE, DOM.latN] },
      contours: geo(contourData()), tz: geo(tzData()),
    };
    const layers = [
      { id: 'bg', type: 'background', paint: { 'background-color': st.ocean } },
      { id: 'land', type: 'fill', source: 'land', paint: { 'fill-color': st.land } },
      { id: 'lakes', type: 'fill', source: 'lakes', paint: { 'fill-color': st.ocean } },
      { id: 'ant', type: 'fill', source: 'ant', paint: { 'fill-color': st.land } },
      { id: 'sun', type: 'raster', source: 'sun', paint: { 'raster-opacity': state.opacity, 'raster-fade-duration': 0 } },
    ];
    const line = (id, source, color, width, extra = {}) => layers.push({ id, type: 'line', source, ...extra,
      layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': color, 'line-width': width, ...(extra.paint || {}) } });
    for (const kind of ['coast', 'states', 'borders']) {
      const color = st[kind === 'coast' ? 'coast' : kind === 'states' ? 'state' : 'border'];
      sources['out-' + kind] = geo(coarse(kind, false));
      line('out-' + kind, 'out-' + kind, color, widths[kind]);
      sources['in-' + kind] = geo(coarse(kind, true));
      line('in-' + kind, 'in-' + kind, color, widths[kind], { maxzoom: FINE_ZOOM });
    }
    for (const kind of ['coast', 'lakes', 'states', 'borders']) sources['fine-' + kind] = geo(fine(kind));
    for (const kind of ['states', 'borders']) line('casing-' + kind, 'fine-' + kind, st.casing, widths[kind] + 2.2, { minzoom: FINE_ZOOM });
    line('fine-coast', 'fine-coast', st.coast, widths.coast, { minzoom: FINE_ZOOM });
    line('fine-lakes', 'fine-lakes', st.coast, widths.lakes, { minzoom: FINE_ZOOM });
    line('fine-states', 'fine-states', st.state, 1.1, { minzoom: FINE_ZOOM });
    line('fine-borders', 'fine-borders', st.border, 1.9, { minzoom: FINE_ZOOM });
    line('contours', 'contours', '#111', ['case', ['get', 'zero'], 1.8, 0.8], { paint: { 'line-opacity': 0.65 } });
    line('tz-halo', 'tz', '#fff', 3.4, { paint: { 'line-opacity': 0.7 } });
    line('tz', 'tz', '#4b1c8f', 1.5, { filter: ['!', ['get', 'dash']] });
    line('tz-dash', 'tz', '#4b1c8f', 1.5, { filter: ['get', 'dash'], paint: { 'line-dasharray': [4, 3] } });
    return { version: 8, projection: { type: 'globe' }, sources, layers };
  }

  // ---------------------------------------------------------------- geometry helpers for a given map
  const hidden = (m, lat, lon) => !!(m.transform.isLocationOccluded && m.transform.isLocationOccluded(new ML.LngLat(lon, lat)));
  const project = (m, lat, lon) => m.project([lon, lat]);
  function inverseOf(m) {                       // pixel -> [lat, lon], or null when the pixel is off the globe
    return (x, y) => {
      const ll = m.unproject([x, y]), q = m.project(ll);
      return Math.hypot(q.x - x, q.y - y) > 1.5 || Math.abs(ll.lat) > 89.5 ? null : [ll.lat, A.wrapLon(ll.lng)];
    };
  }
  const metresPerPixel = (m) => Math.cos(m.getCenter().lat * D2R) * 40075016.7 / (512 * 2 ** m.getZoom());

  // ---------------------------------------------------------------- label layout (geographic anchors, so labels follow the spin)
  function computeLayout(m, rect, W, H, ctx, reserved = []) {
    const u = 1, inv = inverseOf(m), mpp = metresPerPixel(m), widthKm = (rect.x1 - rect.x0) * mpp / 1000;
    const zoomEq = Math.log2(20000 / mpp);                    // the flat map's zoom with the same scale
    const boxes = [[-200, -200, W + 200, rect.y0], [-200, rect.y1, W + 200, H + 200], [-200, -200, rect.x0, H + 200], [rect.x1, -200, W + 200, H + 200]];   // off limits
    const clear = (b, list) => !list.some((o) => b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]);
    boxes.push(...reserved);
    const out = { region: [], towns: [], contour: [], ext: [], present: [] };
    const anchor = (x, y) => inv(x, y);
    const places = A.places(), inside = (x, y, pad) => x > rect.x0 + pad && x < rect.x1 - pad && y > rect.y0 + pad && y < rect.y1 - pad;

    if (state.ext && A.field()) {
      const E = A.landExtremes((X, Y, lat, lon) => { if (hidden(m, lat, lon)) return false; const p = project(m, lat, lon); return inside(p.x, p.y, 24); },
        A.LCC.project(m.getCenter()));
      if (E) for (const it of A.extremeItems(E)) {
        const p = project(m, it.e.lat, it.e.lon), c = A.calloutBox(ctx, it, p.x, p.y, u, rect.x1);
        boxes.push(c.box); out.ext.push({ lat: it.e.lat, lon: it.e.lon, it });
      }
    }
    const pos = (i) => { const lat = places.lat[i], lon = places.lon[i]; if (hidden(m, lat, lon)) return [-1e6, -1e6]; const p = project(m, lat, lon); return [p.x, p.y]; };
    const thr = places ? A.popThreshold(zoomEq + 0.3) : 0;
    const keep = places ? A.reserveCities(ctx, W, H, pos, u, thr, boxes) : [];

    const taken = boxes.concat(keep), n0 = taken.length;
    const areas = A.regionLabels(ctx, rect, inv, u, widthKm, taken);
    out.present = areas.present;
    if (state.regions) {
      for (const it of areas.items) { const ll = anchor(it.x, it.y); if (ll) out.region.push({ ...it, lat: ll[0], lon: ll[1] }); }
      boxes.push(...taken.slice(n0));
      const admin = A.admin();
      if (admin) {                                        // the rest of the world, from Natural Earth's label points
        const z = m.getZoom(), rank = z < 2 ? 2 : z < 3 ? 3 : z < 4.5 ? 4 : 6;
        for (const [name, lat, lon, r] of admin.world) {
          if (r > rank || (lat > 5 && lat < 84 && lon > -170 && lon < -30) || lat < -60 || hidden(m, lat, lon)) continue;
          const p = project(m, lat, lon), size = 12, text = name.toUpperCase();
          ctx.font = `700 ${size}px ${A.PFONT}`;
          const w = ctx.measureText(text).width + text.length * 1.4, b = [p.x - w / 2 - 3, p.y - 9, p.x + w / 2 + 3, p.y + 9];
          if (!inside(p.x, p.y, 0) || !clear(b, boxes) || !clear(b, keep)) continue;
          boxes.push(b); out.region.push({ lat, lon, text, sub: '', size, sp: 1.4, style: 'country' });
        }
      }
    }
    if (state.lines && state.labels && A.lineSets().length) {
      const proj = (c) => (hidden(m, c[0], c[1]) ? { x: -1e6, y: -1e6 } : project(m, c[0], c[1]));
      const list = boxes.concat(keep), k = list.length;
      const items = A.layoutContourLabels(proj, u, { x: (rect.x0 + rect.x1) / 2, y: (rect.y0 + rect.y1) / 2 }, (x, y) => !inside(x, y, 24), list);
      boxes.push(...list.slice(k));
      for (const it of items) {
        const ll = anchor(it.x, it.y), l2 = anchor(it.x + 24 * Math.cos(it.ang * D2R), it.y + 24 * Math.sin(it.ang * D2R));
        if (ll && l2) out.contour.push({ lat: ll[0], lon: ll[1], lat2: l2[0], lon2: l2[1], text: it.text, h: it.h });
      }
    }
    if (places && state.places) {
      for (const t of A.layoutPlaces(ctx, W, H, pos, u, thr, boxes, 500)) out.towns.push({ ...t, lat: places.lat[t.i], lon: places.lon[t.i] });
    }
    out.widthKm = widthKm;
    return out;
  }
  function drawLayout(ctx, m, L, rightEdge) {
    const u = 1;
    const at = (o) => (hidden(m, o.lat, o.lon) ? null : project(m, o.lat, o.lon));
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const c of L.contour) {
      const p = at(c); if (!p) continue;
      const q = project(m, c.lat2, c.lon2);
      let ang = Math.atan2(q.y - p.y, q.x - p.x);
      if (ang > Math.PI / 2) ang -= Math.PI; if (ang < -Math.PI / 2) ang += Math.PI;
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(ang);
      ctx.font = `600 11px ${A.PFONT}`;
      const w = ctx.measureText(c.text).width + 8;
      ctx.fillStyle = 'rgba(255,255,255,.93)'; A.roundRect(ctx, -w / 2, -c.h / 2, w, c.h, 3); ctx.fill();
      ctx.fillStyle = '#111'; ctx.fillText(c.text, 0, 0.5); ctx.restore();
    }
    const region = [];
    for (const r of L.region) { const p = at(r); if (p) region.push({ ...r, x: p.x, y: p.y }); }
    A.paintRegionLabels(ctx, region, u);
    ctx.textAlign = 'left';
    const towns = [];
    for (const t of L.towns) { const p = at(t); if (p) towns.push({ ...t, x: p.x, y: p.y }); }
    A.paintPlaces(ctx, towns, u);
    for (const e of L.ext) { const p = at(e); if (p) A.paintCallout(ctx, A.calloutBox(ctx, e.it, p.x, p.y, u, rightEdge), u); }
    return towns;
  }

  // ---------------------------------------------------------------- screen
  let drawn = [];
  function draw() {
    if (!map || state.view !== 'globe') return;
    const c = map.getCanvas(), w = c.clientWidth, h = c.clientHeight, dpr = window.devicePixelRatio || 1;
    if (over.width !== Math.round(w * dpr) || over.height !== Math.round(h * dpr)) { over.width = Math.round(w * dpr); over.height = Math.round(h * dpr); over.style.width = w + 'px'; over.style.height = h + 'px'; }
    const ctx = over.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
    if (lay) drawn = drawLayout(ctx, map, lay, A.visibleRect().x1 - 60);
  }
  function relayout() {
    clearTimeout(layTimer);
    layTimer = setTimeout(() => {
      if (!map || state.view !== 'globe') return;
      const c = map.getCanvas();
      lay = computeLayout(map, A.visibleRect(), c.clientWidth, c.clientHeight, over.getContext('2d'));
      draw();
    }, 90);
  }

  function padding() {
    const v = A.visibleRect(), h = host.clientHeight;
    return { left: v.x0, right: 0, top: v.y0, bottom: Math.max(0, h - v.y1) };
  }
  // Start view (and the home button): the lower 48, north to about half of Canada (60°N) and south to about half of Mexico (23°N).
  const HOME = { lon: -96, lat: 42.5, west: -125, east: -66.5, south: 23, north: 60 };
  function homeCamera() {
    const v = A.visibleRect(), sin0 = Math.sin(HOME.lat * D2R), cos0 = Math.cos(HOME.lat * D2R);
    let xmax = 0, ymin = Infinity, ymax = -Infinity;      // extent of that box on a globe of radius 1
    for (let i = 0; i <= 20; i++) for (let j = 0; j <= 20; j++) {
      const lat = (HOME.south + (HOME.north - HOME.south) * i / 20) * D2R, dl = (HOME.west + (HOME.east - HOME.west) * j / 20 - HOME.lon) * D2R;
      const x = Math.cos(lat) * Math.sin(dl), y = cos0 * Math.sin(lat) - sin0 * Math.cos(lat) * Math.cos(dl);
      xmax = Math.max(xmax, Math.abs(x)); ymin = Math.min(ymin, y); ymax = Math.max(ymax, y);
    }
    const r = Math.min((v.x1 - v.x0) / (2 * xmax), (v.y1 - v.y0) / (ymax - ymin)), lat = HOME.lat + (ymin + ymax) / 2 / D2R;
    return { center: [HOME.lon, lat], zoom: Math.log2(r * 2 * Math.PI * Math.cos(lat * D2R) / 512), bearing: 0, pitch: 0 };
  }
  function fullCamera() {                      // North America with the whole disc visible ("Whole globe" export)
    const v = A.visibleRect(), lat = 45, r = 0.51 * Math.min(v.x1 - v.x0, (v.y1 - v.y0) * 1.12);
    return { center: [-100, lat], zoom: Math.log2(r * 2 * Math.PI * Math.cos(lat * D2R) / 512), bearing: 0, pitch: 0 };
  }

  const onGlobe = (e) => { const q = map.project(e.lngLat); return Math.hypot(q.x - e.point.x, q.y - e.point.y) < 2 && !hidden(map, e.lngLat.lat, e.lngLat.lng); };
  function townAt(pt) {
    const places = A.places();
    let best = null, bd = 196;
    for (const d of drawn) { const dd = (d.x - pt.x) ** 2 + (d.y - pt.y) ** 2; if (dd < bd) { bd = dd; best = d.i; } }
    return best === null ? null : { name: places.name[best], reg: places.reg[best], pop: places.pop[best] };
  }

  function create() {
    return new Promise((ok, no) => {
      map = new ML.Map({ container: host, style: buildStyle(256), ...homeCamera(), maxZoom: 8.5, minZoom: 0.2, maxPitch: 60, attributionControl: false, fadeDuration: 0 });
      map.addControl(new ML.NavigationControl({ visualizePitch: true }), 'top-right');
      map.addControl(new ML.AttributionControl({ compact: false, customAttribution:
        'Generated using PyEphem · Data compiled and map created by Aaron Perry (<a href="https://aaronperry-dev.github.io" target="_blank" rel="noopener">aaronperry-dev.github.io</a>) · Natural Earth · GeoNames (CC BY 4.0) · MapLibre' }), 'bottom-right');
      map.addControl(new ML.ScaleControl({ maxWidth: 100 }), 'bottom-right');
      over = document.createElement('canvas'); over.className = 'globe-labels'; host.appendChild(over);
      map.on('render', draw);
      map.on('moveend', () => { relayout(); A.viewChanged(); });
      map.on('resize', relayout);
      map.on('movestart', A.hideTip);
      map.on('mousemove', (e) => {
        if (!state.hover || e.originalEvent.buttons || (popup && popup.isOpen())) return A.hideTip();
        if (!onGlobe(e)) return A.hideTip();
        A.showTip(e.lngLat.lat, A.wrapLon(e.lngLat.lng), townAt(e.point), e.point);
      });
      map.on('mouseout', A.hideTip);
      map.on('click', (e) => {
        if (!onGlobe(e)) return;
        if (popup) popup.remove();
        popup = new ML.Popup({ maxWidth: '380px' }).setLngLat(e.lngLat)
          .setHTML(`<div class="leaflet-popup-content">${A.popupHTML(e.lngLat.lat, A.wrapLon(e.lngLat.lng), townAt(e.point))}</div>`).addTo(map);
        A.hideTip();
      });
      let loaded = false;
      map.once('load', () => { loaded = true; lastField = A.field(); sig = signature(); ok(); });
      map.on('error', (e) => { console.warn('globe', e.error || e); if (!loaded && /webgl/i.test(String(e.error && e.error.message))) no(e.error); });
    });
  }

  const signature = () => [state.mode, state.layer, state.a, state.b, state.day, state.tz, state.scheme, state.ramp].join('|');

  function update() {                       // bring the globe in step with the controls
    if (!map || !map.getSource('sun') || state.view !== 'globe') return;
    const f = A.field(), s = signature();
    if (f && (f !== lastField || s !== sig)) { lastField = f; sig = s; map.getSource('sun').setTiles([`sun://${++ver}/256/{z}/{x}/{y}`]); }
    map.getSource('contours').setData(contourData());
    map.getSource('tz').setData(tzData());
    const st = basemapStyle();
    map.setPaintProperty('bg', 'background-color', st.ocean);
    map.setPaintProperty('lakes', 'fill-color', st.ocean);
    map.setPaintProperty('land', 'fill-color', st.land);
    map.setPaintProperty('ant', 'fill-color', st.land);
    map.setPaintProperty('sun', 'raster-opacity', state.opacity);
    for (const kind of ['coast', 'states', 'borders']) {
      const inside = st[kind === 'coast' ? 'coast' : kind === 'states' ? 'state' : 'border'];
      map.setPaintProperty('out-' + kind, 'line-color', inside);
      map.setPaintProperty('in-' + kind, 'line-color', inside);
      map.setPaintProperty('fine-' + kind, 'line-color', inside);
    }
    map.setPaintProperty('fine-lakes', 'line-color', st.coast);
    for (const kind of ['states', 'borders']) map.setPaintProperty('casing-' + kind, 'line-color', st.casing);
    relayout();
  }
  function detailReady() {
    if (!map || !map.getSource('fine-coast')) return;
    for (const kind of ['coast', 'lakes', 'states', 'borders']) map.getSource('fine-' + kind).setData(fine(kind));
    map.getSource('ant').setData(antarctica());
    relayout();
  }

  // ---------------------------------------------------------------- what is in view (title wording, legend notes)
  function range() {
    if (!map || !A.field()) return null;
    const inv = inverseOf(map), v = A.visibleRect();
    let mn = Infinity, mx = -Infinity;
    for (let j = 0; j < 28; j++) for (let i = 0; i < 44; i++) {
      const p = inv(v.x0 + (i + 0.5) * (v.x1 - v.x0) / 44, v.y0 + (j + 0.5) * (v.y1 - v.y0) / 28);
      if (!p) continue;
      const val = A.valueAt(p[0], p[1]);
      if (val === val) { mn = Math.min(mn, val); mx = Math.max(mx, val); }
    }
    return isFinite(mn) ? { mn, mx } : null;
  }

  // ---------------------------------------------------------------- PNG export: the same page as the flat map
  const whenIdle = (m, ms) => new Promise((ok, no) => {
    const end = (err) => { clearTimeout(t); if (err) no(new Error(err)); else ok(); };
    const t = setTimeout(() => end('the globe took too long to render'), ms);
    m.once('idle', () => end());
    m.once('webglcontextlost', () => end('the graphics card ran out of memory'));
  });
  // Renders an off-screen globe `ratio` times sharper than CSS pixels.  Returns the MapLibre map, which the caller removes.
  // Every tile that arrives repaints the whole canvas, so the tiles are loaded at screen resolution and only the
  // finished picture is drawn once at print resolution (far less work for the graphics card).
  async function offscreen(holder, camera, ratio) {
    ver++;
    const m = new ML.Map({ container: holder, style: buildStyle(512), ...camera, interactive: false, attributionControl: false, fadeDuration: 0,
                           pixelRatio: 0.5, maxCanvasSize: [8192, 8192], canvasContextAttributes: { preserveDrawingBuffer: true, antialias: false } });
    try {
      await whenIdle(m, 120000);
      const done = whenIdle(m, 120000);
      m.setPixelRatio(ratio);
      await done;
    } catch (err) { m.remove(); throw err; }
    return m;
  }

  async function renderExport(Wo, Ho, progress) {
    const home = $('expFrame').value === 'domain', v = A.visibleRect();
    const base = home ? fullCamera() : { center: map.getCenter(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() };
    const vw = v.x1 - v.x0, vh = v.y1 - v.y0;
    const closeUp = !!A.admin() && vw * metresPerPixel(map) < 5.5e6 && !home;
    const { s, pt, M, header, bottom } = A.pageChrome(Wo, closeUp);
    const fr = { x: M, y: M + header, w: Wo - 2 * M, h: Ho - 2 * M - header - bottom };
    const cw = Math.round(fr.w / (2.7 * s)), ch = Math.round(fr.h / (2.7 * s)), ratio = fr.w / cw;
    let zoom = base.zoom + Math.log2(Math.min(cw / vw, ch / vh));
    const lat = base.center.lat ?? base.center[1], disc = 512 * 2 ** base.zoom / (2 * Math.PI * Math.cos(lat * D2R));   // globe radius on screen
    if (2 * disc <= vh * 1.08 && !base.pitch) zoom = Math.log2(0.465 * Math.min(cw, ch) * 2 * Math.PI * Math.cos(lat * D2R) / 512);   // whole disc: fill the frame

    const holder = document.createElement('div');
    holder.style.cssText = `position:fixed;left:-30000px;top:0;width:${cw}px;height:${ch}px`;
    document.body.appendChild(holder);
    let m = null;
    try {
      progress('Drawing the globe', 0.1); await A.yieldUI();
      const camera = { ...base, zoom };
      try { m = await offscreen(holder, camera, ratio); }
      catch (err) {                               // limited graphics memory: once more at two thirds of the resolution
        console.warn('globe export', err);
        progress('Drawing the globe again, smaller', 0.3); await new Promise((r) => setTimeout(r, 1500));
        m = await offscreen(holder, camera, ratio * 0.66);
      }
      progress('Labels', 0.75); await A.yieldUI();

      const cv = document.createElement('canvas'); cv.width = Wo; cv.height = Ho;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, Wo, Ho);
      ctx.save(); ctx.beginPath(); ctx.rect(fr.x, fr.y, fr.w, fr.h); ctx.clip();
      ctx.fillStyle = SPACE; ctx.fillRect(fr.x, fr.y, fr.w, fr.h);
      ctx.drawImage(m.getCanvas(), fr.x, fr.y, fr.w, fr.h);
      if (m.painter.context.gl.isContextLost()) throw new Error('the graphics card ran out of memory');
      console.log('X copied', performance.now() | 0);
      const rect = { x0: 0, y0: 0, x1: cw, y1: ch };
      // scale bar (bottom left) and locator (top right) go on zoomed-in pages; labels keep clear of them
      const loc = { x: fr.x + fr.w - 116 * pt, y: fr.y + 8 * pt, w: 108 * pt, h: 84 * pt };
      const css = (x0, y0, x1, y1) => [(x0 - fr.x) / ratio, (y0 - fr.y) / ratio, (x1 - fr.x) / ratio, (y1 - fr.y) / ratio];
      const reserved = closeUp ? [css(loc.x - 4 * pt, loc.y - 4 * pt, loc.x + loc.w + 4 * pt, loc.y + loc.h + 4 * pt),
                                  css(fr.x, fr.y + fr.h - 40 * pt, fr.x + fr.w / 5 + 30 * pt, fr.y + fr.h)] : [];
      const L = computeLayout(m, rect, cw, ch, ctx, reserved);
      ctx.save(); ctx.translate(fr.x, fr.y); ctx.scale(ratio, ratio); drawLayout(ctx, m, L, cw); ctx.restore();

      // scale bar and locator only when zoomed in: on a whole globe there is no single scale
      const inv = inverseOf(m), pageInv = (x, y) => inv((x - fr.x) / ratio, (y - fr.y) / ratio);
      if (closeUp) {
        const k = ratio / metresPerPixel(m), km = A.niceDistance(fr.w / 7 / k / 1000), len = km * 1000 * k;
        const x = fr.x + 8 * pt, y = fr.y + fr.h - 34 * pt;
        ctx.fillStyle = 'rgba(255,255,255,.92)'; ctx.fillRect(x, y, len + 16 * pt, 26 * pt);
        ctx.strokeStyle = '#111'; ctx.lineWidth = 0.9 * pt; ctx.beginPath();
        ctx.moveTo(x + 8 * pt, y + 12 * pt); ctx.lineTo(x + 8 * pt, y + 20 * pt); ctx.lineTo(x + 8 * pt + len, y + 20 * pt); ctx.lineTo(x + 8 * pt + len, y + 12 * pt); ctx.stroke();
        ctx.fillStyle = '#111'; ctx.font = `600 ${7.5 * pt}px ${A.PFONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
        ctx.fillText(`${km} km (at centre)`, x + 11 * pt, y + 12 * pt);
        const outline = [];
        const edge = (x0, y0, x1, y1) => { for (let i = 0; i < 16; i++) { const p = pageInv(x0 + (x1 - x0) * i / 16, y0 + (y1 - y0) * i / 16); if (p) outline.push(p); } };
        edge(fr.x, fr.y, fr.x + fr.w, fr.y); edge(fr.x + fr.w, fr.y, fr.x + fr.w, fr.y + fr.h);
        edge(fr.x + fr.w, fr.y + fr.h, fr.x, fr.y + fr.h); edge(fr.x, fr.y + fr.h, fr.x, fr.y);
        if (outline.length > 3) A.paintLocator(ctx, loc.x, loc.y, loc.w, loc.h, outline, pt);
      }
      ctx.restore();
      ctx.strokeStyle = '#1b2330'; ctx.lineWidth = 0.9 * pt; ctx.strokeRect(fr.x, fr.y, fr.w, fr.h);
      A.pageText(ctx, Wo, Ho, pt, M, fr, closeUp ? A.areaSentence(L.present) : '', 'Globe view',
        A.specialInView({ x0: fr.x, y0: fr.y, x1: fr.x + fr.w, y1: fr.y + fr.h }, pageInv));
      return cv;
    } finally {
      if (m) m.remove();
      holder.remove();
    }
  }
  function exportAspect() { const v = A.visibleRect(); return (v.y1 - v.y0) / (v.x1 - v.x0); }

  return {
    async show() {
      host.hidden = false;
      if (!map) await create();
      map.resize(); map.setPadding(padding()); update(); relayout();
    },
    hide() { host.hidden = true; if (popup) popup.remove(); },
    update, detailReady, renderExport, exportAspect, range,
    redraw: relayout,
    resetPadding() { if (map) { map.setPadding(padding()); relayout(); } },
    home() { map.easeTo({ ...homeCamera(), duration: 900 }); },
    special: () => A.specialInView(A.visibleRect(), map ? inverseOf(map) : () => null),
    get map() { return map; },
  };
};
