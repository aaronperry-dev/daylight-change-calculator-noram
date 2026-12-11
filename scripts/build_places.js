#!/usr/bin/env node
/*
 * Build data/places.json.gz: cities and towns for the zoom-dependent place labels.
 * Source: GeoNames (CC BY 4.0) through the `all-the-cities` npm package (populated places with >= 1000 people).
 *   npm install all-the-cities        (in any scratch folder)
 *   NODE_PATH=<that folder>/node_modules node scripts/build_places.js [out.json.gz]
 * Keeps every place >= 1000 people inside the North America grid and places >= 25,000 people elsewhere.
 * Output: {"p": [[name, lat, lon, population, region], ...]} sorted by population (largest first).
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const cities = require('all-the-cities');
const out = process.argv[2] || path.join(__dirname, '..', 'data', 'places.json.gz');
const W = -165, E = -35, S = 10, N = 80;                       // North America grid domain
const CA = { '01': 'AB', '02': 'BC', '03': 'MB', '04': 'NB', '05': 'NL', '07': 'NS', '08': 'ON', '09': 'PE', '10': 'QC', '11': 'SK', '12': 'YT', '13': 'NT', '14': 'NU' };
const seen = new Set(), rows = [];
for (const c of cities) {
  const [lon, lat] = c.loc.coordinates, pop = c.population || 0;
  if (/^PPLX|^PPLQ|^PPLW|^PPLH/.test(c.featureCode)) continue;   // sections of a city, abandoned / destroyed places
  const inNA = lon >= W && lon <= E && lat >= S && lat <= N;
  if (pop < (inNA ? 1000 : 25000) || lat < -60) continue;
  const key = c.name + '|' + lat.toFixed(1) + '|' + lon.toFixed(1);
  if (seen.has(key)) continue; seen.add(key);
  let reg = c.country;
  if (c.country === 'US') reg = c.adminCode || 'US';
  else if (c.country === 'CA') reg = CA[c.adminCode] || 'CA';
  rows.push([c.name, +lat.toFixed(3), +lon.toFixed(3), pop, reg]);
}
rows.sort((a, b) => b[3] - a[3]);
fs.writeFileSync(out, zlib.gzipSync(JSON.stringify({ p: rows, source: 'GeoNames (CC BY 4.0) via all-the-cities' }), { level: 9 }));
console.log(rows.length, 'places ->', out, (fs.statSync(out).size / 1024) | 0, 'KB');
