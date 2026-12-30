// Smoke tests for Blond in the Sun — no network, no browser.
//   Part 1: pure module unit tests (time.js / geo.js / util.js imported directly)
//   Part 2: static integrity (element ids, local refs, manifest icons, CSP hosts)
//   Part 3: app behaviour in jsdom — the real index.html and the real app bundle,
//           evaluated with a fake maplibregl, canned fetch responses and stubs
//           for canvas/matchMedia/caches. Covers search, per-type icons, Google
//           Maps links, low-zoom honesty, lazy sun-time fill, the DST-gap snap,
//           the install prompt and the offline/timeout error paths.
// Run: node tools/smoke.js   (or npm test)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';
import SunCalc from 'suncalc';
import * as time from '../time.js';
import * as geo from '../geo.js';
import { escapeHtml } from '../util.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
globalThis.SunCalc = SunCalc; // geo.js shadowOffset() reads the global, as in the browser

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log('PASS ' + name); }
  else { failed++; console.log('FAIL ' + name); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ─────────────────────────────────────────────────────────────
// Part 1 — pure modules
// ─────────────────────────────────────────────────────────────
console.log('\n── Part 1: pure modules ──');

check('minutesToHHMM formats', time.minutesToHHMM(0) === '00:00' && time.minutesToHHMM(720) === '12:00' && time.minutesToHHMM(1439) === '23:59');

{
  const back = time.toCityTimeIn(time.fromCityTimeIn('2026-06-20', 720, 'Europe/Berlin'), 'Europe/Berlin');
  check('city time roundtrip on a normal day', back.day === '2026-06-20' && back.mins === 720);
}
{
  // 2026-03-29: clocks jump 02:00 -> 03:00 in Berlin, so 02:30 never exists
  const back = time.toCityTimeIn(time.fromCityTimeIn('2026-03-29', 150, 'Europe/Berlin'), 'Europe/Berlin');
  check('DST gap: 02:30 resolves to 03:00', back.day === '2026-03-29' && back.mins === 180);
}
{
  // 2026-10-25: clocks jump 03:00 -> 02:00; 02:30 happens twice, roundtrip must stay 02:30
  const back = time.toCityTimeIn(time.fromCityTimeIn('2026-10-25', 150, 'Europe/Berlin'), 'Europe/Berlin');
  check('DST fall-back: 02:30 roundtrips', back.day === '2026-10-25' && back.mins === 150);
}

check('addDays crosses year/month borders',
  time.addDays('2026-12-31', 1) === '2027-01-01' && time.addDays('2026-03-01', -1) === '2026-02-28');
check('addMonths clamps to the shorter month',
  time.addMonths('2026-01-31', 1) === '2026-02-28' && time.addMonths('2024-01-31', 1) === '2024-02-29' && time.addMonths('2026-03-31', -1) === '2026-02-28');
check('weekday is Monday-based', time.weekday('2026-03-23') === 0 && time.weekday('2026-03-29') === 6);

check('escapeHtml escapes tags, quotes and ampersands',
  escapeHtml('<a href="x">&</a>') === '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');

check('buildingHeight parses height and levels',
  geo.buildingHeight({ properties: { height: '12' } }) === 12 &&
  geo.buildingHeight({ properties: { 'building:levels': '4' } }) === 14);
check('buildingHeight never returns NaN (regression)',
  geo.buildingHeight({ properties: {} }) === 5 &&
  geo.buildingHeight({ properties: { height: 'abc' } }) === 5 &&
  Number.isFinite(geo.buildingHeight({ properties: { 'building:levels': 'x' } })));

{
  const sq = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
  check('ringArea magnitude and orientation sign',
    Math.abs(geo.ringArea(sq)) === 1 && geo.ringArea([...sq].reverse()) === -geo.ringArea(sq));
}
check('covers checks full containment',
  geo.covers({ s: 0, w: 0, n: 10, e: 10 }, { s: 1, w: 1, n: 9, e: 9 }) &&
  !geo.covers({ s: 1, w: 1, n: 9, e: 9 }, { s: 0, w: 0, n: 10, e: 10 }));
check('pointInRing ray-casting',
  geo.pointInRing([1, 1], [[0, 0], [2, 0], [2, 2], [0, 2]]) && !geo.pointInRing([3, 3], [[0, 0], [2, 0], [2, 2], [0, 2]]));
check('distanceM is metric',
  geo.distanceM([13.4, 52.5], [13.4, 52.5]) === 0 && Math.abs(geo.distanceM([0, 0], [0, 1]) - 111320) < 1);
{
  const pts = geo.pointsAround([13, 52], 100, 8);
  check('pointsAround places points at the requested radius',
    pts.length === 8 && pts.every(p => Math.abs(geo.distanceM(p, [13, 52]) - 100) < 1));
}
check('shadowOffset is null at night',
  geo.shadowOffset(new Date('2026-06-20T00:30:00Z'), 52.5, 13.4) === null);
{
  const off = geo.shadowOffset(new Date('2026-06-20T10:00:00Z'), 52.5, 13.4); // 12:00 CEST
  check('shadowOffset at noon is finite and capped',
    off && Number.isFinite(off.dx) && Number.isFinite(off.dy) && off.len > 0 && off.len <= geo.MAX_SHADOW_RATIO);
}
{
  // Unknown heights near known buildings get the neighbor median; isolated ones stay at the default
  const mPerDegLng = 111320 * Math.cos(52.5 * Math.PI / 180);
  const mk = (dx, dy, height) => ({
    poly: [[[13 + dx, 52 + dy], [13.001 + dx, 52 + dy], [13.001 + dx, 52.001 + dy], [13 + dx, 52.001 + dy], [13 + dx, 52 + dy]]],
    box: { w: 13 + dx, e: 13.001 + dx, s: 52 + dy, n: 52.001 + dy },
    height,
  });
  const unknown = mk(0.0002, 0.0002, 5);
  const isolated = mk(0.05, 0.05, 5);
  geo.estimateHeights([mk(0, 0, 20), mk(0.0005, 0, 20), mk(0, 0.0005, 20), unknown, isolated], mPerDegLng);
  check('estimateHeights replaces unknown height with the neighbor median', unknown.height === 20);
  check('estimateHeights leaves isolated unknowns at the default', isolated.height === 5);
}

// classifyExposure — the dappled majority rule (building points ignored, tie = dappled)
{
  const C = geo.classifyExposure;
  check('classifyExposure: buildings everywhere -> shady', C(['building', 'building']) === 'shady');
  check('classifyExposure: all open -> sunny', C(['open', 'open', 'open']) === 'sunny');
  check('classifyExposure: all under trees -> dappled', C(['tree', 'tree']) === 'dappled');
  check('classifyExposure: one open point among trees -> dappled (majority rule)',
    C(['tree', 'tree', 'tree', 'tree', 'tree', 'tree', 'tree', 'open']) === 'dappled');
  check('classifyExposure: exact tie -> dappled',
    C(['tree', 'tree', 'tree', 'tree', 'open', 'open', 'open', 'open']) === 'dappled');
  check('classifyExposure: minority tree cover -> sunny',
    C(['tree', 'tree', 'tree', 'open', 'open', 'open', 'open', 'open']) === 'sunny');
  check('classifyExposure: building points are ignored in the ratio',
    C(['building', 'building', 'tree', 'open']) === 'dappled' &&
    C(['building', 'tree', 'open', 'open']) === 'sunny' &&
    C(['building', 'tree']) === 'dappled');
}

// ─────────────────────────────────────────────────────────────
// Part 2 — static integrity
// ─────────────────────────────────────────────────────────────
console.log('\n── Part 2: static integrity ──');
const html = read('index.html');
const appJs = read('app.js');
const toml = read('netlify.toml');

{
  const ids = new Set();
  for (const m of appJs.matchAll(/\$\('([^']+)'\)/g)) ids.add(m[1]);
  for (const m of appJs.matchAll(/getElementById\('([^']+)'\)/g)) ids.add(m[1]);
  const missing = [...ids].filter(id => !html.includes(`id="${id}"`));
  check(`all ${ids.size} element ids used in app.js exist in index.html`, missing.length === 0);
  if (missing.length) console.log('  missing ids:', missing.join(', '));
}
{
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map(m => m[1])
    .filter(u => !/^(https?:|#|data:)/.test(u));
  const missing = refs.filter(u => !fs.existsSync(path.join(ROOT, u.replace(/^\//, ''))));
  check('all local src/href targets in index.html exist', missing.length === 0);
  if (missing.length) console.log('  missing files:', missing.join(', '));
}
{
  const imports = [...appJs.matchAll(/from '\.\/([a-z]+\.js)'/g)].map(m => m[1]);
  const missing = imports.filter(f => !html.includes(`rel="modulepreload" href="${f}"`));
  check(`all ${imports.length} statically imported modules are modulepreloaded`, imports.length === 3 && missing.length === 0);
  if (missing.length) console.log('  not preloaded:', missing.join(', '));
}
{
  const manifest = JSON.parse(read('manifest.webmanifest'));
  let ok = true;
  for (const icon of manifest.icons) {
    const p = path.join(ROOT, icon.src.replace(/^\//, ''));
    if (!fs.existsSync(p)) { ok = false; console.log('  missing icon:', icon.src); continue; }
    const sizes = (icon.sizes || '').split(' ').filter(Boolean);
    if (icon.src.endsWith('.png') && sizes.length) {
      const buf = fs.readFileSync(p);
      const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20); // PNG IHDR
      if (!sizes.some(s => s === `${w}x${h}`)) { ok = false; console.log(`  ${icon.src} is ${w}x${h}, declares ${sizes}`); }
    }
  }
  check('manifest icons exist and match their declared sizes', ok);
}
{
  const expectedHosts = ['tiles.openfreemap.org', 'unpkg.com', 'fonts.googleapis.com', 'fonts.gstatic.com',
    'overpass-api.de', 'overpass.kumi.systems', 'maps.mail.ru', 'overpass.private.coffee',
    'photon.komoot.io', 'api.open-meteo.com', 'gdi.berlin.de', 'opendata.paris.fr'];
  check('netlify.toml CSP allows every host the app needs', expectedHosts.every(h => toml.includes(h)));
  // Hosts inside <a href> strings (attribution, Google Maps link) are navigation,
  // which CSP does not govern — strip the tags, then every remaining host must be allowed.
  const withoutAnchors = appJs.replace(/<a\b[^>]*>/g, '');
  const codeHosts = new Set([...withoutAnchors.matchAll(/https:\/\/([a-z0-9.-]+)/g)].map(m => m[1]));
  const unlisted = [...codeHosts].filter(h => h !== 'www.google.com' && !expectedHosts.includes(h));
  check('no unlisted host is referenced in app.js', unlisted.length === 0);
  if (unlisted.length) console.log('  unlisted hosts:', unlisted.join(', '));
}

// ─────────────────────────────────────────────────────────────
// Part 3 — app behaviour in jsdom
// ─────────────────────────────────────────────────────────────
console.log('\n── Part 3: app behaviour (jsdom) ──');

const vc = new VirtualConsole();
const warns = [], jsdomErrors = [];
vc.on('warn', (...a) => warns.push(a.join(' ')));
vc.on('error', () => {}); // expected on the offline test
vc.on('log', () => {});
vc.on('jsdomError', e => jsdomErrors.push(e.message));

const dom = new JSDOM(html, {
  url: 'https://test.local/',
  runScripts: 'outside-only',
  pretendToBeVisual: true,
  virtualConsole: vc,
});
const { window } = dom;
const { document } = window;
const $ = id => document.getElementById(id);

// Mutable fake map/UI state, read by the stubs below
const state = {
  phone: false, standalone: false,
  zoom: 14,
  center: { lat: 52.4989, lng: 13.4228 },
  bounds: { s: 52.4949, w: 13.4188, n: 52.5029, e: 13.4268 },
  hang: { openmeteo: false, photon: false },
  offline: false,
  overpassDelayMs: 0,
  fetchLog: [],
};

const mediaListeners = [];
window.matchMedia = q => ({
  media: q,
  get matches() {
    if (q.includes('max-width')) return state.phone;
    if (q.includes('display-mode')) return state.standalone;
    return false;
  },
  addEventListener(t, cb) { if (t === 'change') mediaListeners.push(cb); },
  removeEventListener() {},
});
const fireMediaChange = () => mediaListeners.forEach(cb => cb());

// jsdom has no canvas package — a no-op 2d context is enough for the shadow drawing code
function makeCtx() {
  const noop = () => {};
  return {
    createRadialGradient: () => ({ addColorStop: noop }),
    createLinearGradient: () => ({ addColorStop: noop }),
    clearRect: noop, fillRect: noop, beginPath: noop, closePath: noop,
    moveTo: noop, lineTo: noop, fill: noop, stroke: noop, drawImage: noop,
    save: noop, restore: noop, setTransform: noop,
  };
}
window.HTMLCanvasElement.prototype.getContext = function () {
  this._ctx ??= makeCtx();
  return this._ctx;
};
window.Element.prototype.scrollIntoView = function () {};

if (typeof window.AbortSignal.timeout !== 'function') {
  window.AbortSignal.timeout = ms => {
    const c = new window.AbortController();
    setTimeout(() => c.abort(), ms);
    return c.signal;
  };
}
window.Response = class {
  constructor(body) { this._body = body; }
  async json() { return JSON.parse(this._body); }
  async text() { return this._body; }
};

// Cache storage stub (used by the app's saved-map-data layer)
const cacheStores = new Map();
const normReq = r => new URL(typeof r === 'string' ? r : r.url, 'https://test.local/').href;
window.caches = {
  open: async name => {
    if (!cacheStores.has(name)) cacheStores.set(name, new Map());
    const m = cacheStores.get(name);
    return {
      keys: async () => [...m.keys()].map(url => ({ url })),
      match: async r => m.get(normReq(r)),
      put: async (r, res) => m.set(normReq(r), res),
      delete: async r => m.delete(normReq(r)),
    };
  },
};

// Canned network. Venue elements near the fake map center; one cafe with addr:*
// tags (Google Maps address query), one bar without (coordinates fallback).
const VENUES = [
  { id: 1, lat: 52.4981, lon: 13.4211, tags: { amenity: 'cafe', name: 'Cafe A', outdoor_seating: 'yes', 'addr:street': 'Hauptstraße', 'addr:housenumber': '5', 'addr:postcode': '10997', 'addr:city': 'Berlin' } },
  { id: 2, lat: 52.4980, lon: 13.4210, tags: { amenity: 'bar', name: 'Bar B', outdoor_seating: 'yes' } },
  { id: 3, lat: 52.4982, lon: 13.4212, tags: { amenity: 'biergarten', name: 'Biergarten C' } },
  { id: 4, lat: 52.4983, lon: 13.4213, tags: { amenity: 'ice_cream', name: 'Eis D' } },
  { id: 5, lat: 52.4984, lon: 13.4214, tags: { amenity: 'restaurant', name: 'Restaurant E' } },
  { id: 6, lat: 52.4985, lon: 13.4215, tags: { amenity: 'fast_food', name: 'Imbiss F' } },
];
const jsonRes = obj => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
const hang = signal => new Promise((_, rej) => {
  if (!signal) return;
  if (signal.aborted) rej(new Error('aborted'));
  else signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
});
window.fetch = async (url, opts = {}) => {
  const u = String(url);
  state.fetchLog.push({ url: u, body: String(opts.body || '') });
  if (u.includes('overpass') && state.overpassDelayMs) await sleep(state.overpassDelayMs);
  if (u.includes('api.open-meteo.com')) {
    if (state.hang.openmeteo) return hang(opts.signal);
    return jsonRes({ hourly: { time: [], cloud_cover: [] } });
  }
  if (u.includes('photon.komoot.io')) {
    if (state.hang.photon) return hang(opts.signal);
    return jsonRes({ features: [{
      type: 'Feature',
      properties: { name: 'Alexanderplatz', city: 'Berlin', street: 'Alexanderstraße', housenumber: '1', postcode: '10178', district: 'Mitte' },
      geometry: { coordinates: [13.4132, 52.5219] },
    }] });
  }
  if (u.includes('gdi.berlin.de')) return jsonRes({ features: [] });
  if (u.includes('opendata.paris.fr')) return jsonRes([]);
  if (u.includes('overpass')) {
    if (state.offline) throw new Error('offline');
    if (String(opts.body || '').includes('natural')) return jsonRes({ elements: [] }); // OSM tree fallback
    return jsonRes({ elements: VENUES });
  }
  if (u.startsWith('trees/')) return { ok: false, status: 404 };
  throw new Error('unexpected fetch: ' + u);
};

// Fake maplibregl — records layers/sources/flyTo, renders markers and popups into #map
const mapHandlers = {}, onceHandlers = {}, sources = {}, layers = [];
const calls = { flyTo: [], setData: {} };
const recordSetData = (id, d) => (calls.setData[id] ??= []).push(d);
class FakeMap {
  on(ev, cb) { (mapHandlers[ev] ??= []).push(cb); }
  once(ev, cb) {
    if (cb) { (onceHandlers[ev] ??= []).push(cb); return; }
    return new Promise(res => (onceHandlers[ev] ??= []).push(res));
  }
  addControl() {}
  addSource(id, src) {
    sources[id] = { ...src, setData: d => recordSetData(id, d), setCoordinates() {}, play() {}, pause() {} };
  }
  addLayer(l) { layers.push(l); }
  getSource(id) { return sources[id]; }
  getStyle() {
    return { layers: [{ id: 'building-3d', source: 'omt', 'source-layer': 'building' }, { id: 'water', source: 'omt' }] };
  }
  querySourceFeatures() { return []; }
  getBounds() {
    const b = state.bounds;
    return { getNorth: () => b.n, getSouth: () => b.s, getEast: () => b.e, getWest: () => b.w };
  }
  getCenter() { return { lat: state.center.lat, lng: state.center.lng }; }
  getZoom() { return state.zoom; }
  getCanvas() { return { clientWidth: 800, clientHeight: 600 }; }
  getContainer() { return $('map'); }
  areTilesLoaded() { return true; }
  setPaintProperty() {}
  setLight() {}
  flyTo(o) { calls.flyTo.push(o); }
  jumpTo() {}
  stop() {}
  setMaxBounds() {}
  project() { return { dist: () => 9999 }; }
}
function emit(ev, arg) {
  (mapHandlers[ev] || []).forEach(cb => cb(arg));
  const once = onceHandlers[ev] || [];
  onceHandlers[ev] = [];
  once.forEach(cb => cb(arg));
}
class FakeMarker {
  constructor({ element } = {}) { this.element = element; }
  setLngLat(ll) { this.ll = ll; return this; }
  addTo() { if (this.element) $('map').appendChild(this.element); return this; }
  remove() { this.element?.remove(); }
}
class FakePopup {
  constructor() { this._open = false; }
  setHTML(html) {
    this.html = html;
    if (this._open && this.el) this.el.innerHTML = html;
    return this;
  }
  setLngLat() { return this; }
  addTo() {
    this._open = true;
    this.el ??= document.createElement('div');
    this.el.className = 'popup-mock';
    this.el.innerHTML = this.html;
    $('map').appendChild(this.el);
    return this;
  }
  remove() { this._open = false; this.el?.remove(); }
  isOpen() { return this._open; }
}
window.maplibregl = {
  Map: FakeMap, Marker: FakeMarker, Popup: FakePopup,
  NavigationControl: class {}, GeolocateControl: class {},
  MercatorCoordinate: {
    fromLngLat: ([lng, lat]) => ({
      x: (lng + 180) / 360,
      y: (1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2,
    }),
  },
};
window.SunCalc = SunCalc;

// Evaluate the real modules + app as one strict-mode bundle (imports/export stripped)
const bundle = ['util.js', 'time.js', 'geo.js', 'app.js']
  .map(f => read(f).replace(/^import .*$/gm, '').replace(/^export /gm, ''))
  .join('\n;\n');
window.localStorage.setItem('city', 'berlin'); // deterministic city, whatever the host timezone is
window.eval("'use strict';\n" + bundle);

// Deterministic summer day, 12:00 — sun is up, so shade math is exercised
$('date-input').value = '2026-06-20';
$('time-slider').value = '720';

// A hung cloud forecast must give up after ~10 s and log, not block forever
state.hang.openmeteo = true;
emit('load');
emit('idle');

check('city select offers 3 cities', $('city-select').options.length === 3);
check('sunrise/sunset are filled in', $('si-rise').textContent !== '—' && $('si-set').textContent !== '—');
check('search-area layers were added',
  layers.some(l => l.id === 'search-area-fill') && layers.some(l => l.id === 'search-area-line'));
check('icon sprite has 5 symbols', document.querySelectorAll('svg.sprite symbol').length === 5);
check('install banner hidden at load', $('install-banner').classList.contains('hidden'));

await sleep(11000);
check('hung cloud forecast gives up and logs [clouds]', warns.some(w => w.includes('[clouds]')));
state.hang.openmeteo = false;

// ── Search: rendering, icons, links ──
$('search-btn').click();
await sleep(1500);

check('6 venue cards rendered', document.querySelectorAll('#cafe-list .cafe-card').length === 6);
{
  const hrefs = [...document.querySelectorAll('.cafe-marker use')].map(u => u.getAttribute('href'));
  check('marker icon follows the venue type',
    JSON.stringify(hrefs) === JSON.stringify(['#i-coffee', '#i-beer', '#i-beer', '#i-icecream', '#i-cutlery', '#i-venue']));
}
check('no beer emoji left in the UI', !document.body.innerHTML.includes('🍺'));
check('cards are keyboard-operable with aria-labels', (() => {
  const cards = [...document.querySelectorAll('#cafe-list .cafe-card')];
  return cards.length === 6 && cards.every(c =>
    c.getAttribute('role') === 'button' && c.tabIndex === 0 && c.getAttribute('aria-label')) &&
    cards.some(c => c.getAttribute('aria-label').startsWith('Cafe A'));
})());
check('category chips only for present categories',
  document.querySelectorAll('#category-filters .filter-chip').length === 5);
check('status reports the found venues', $('status').textContent === 'Found 6 venues.');
check('search area rectangle drawn',
  (calls.setData['search-area'] || []).some(d => d.geometry?.type === 'Polygon'));

await sleep(600); // background sun-time scan
{
  const badges = [...document.querySelectorAll('.cafe-badge')].map(b => b.textContent);
  check('sun badges computed (no buildings in view -> sunny)',
    badges.some(t => /Sunny until (\d{2}:\d{2}|sunset)/.test(t)) && !badges.some(t => t.includes('Unknown')));
}

// Google Maps links: address query when addr:* tags exist, coordinates otherwise
{
  const markers = [...document.querySelectorAll('.cafe-marker')];
  const mapsQuery = () => {
    const a = document.querySelector('.popup-mock .maps-link');
    return a && new URL(a.getAttribute('href')).searchParams.get('query');
  };
  markers[0].click();
  await sleep(50);
  check('popup contains a Google Maps link', !!document.querySelector('.popup-mock .maps-link'));
  check('maps query uses name + address', mapsQuery() === 'Cafe A, Hauptstraße 5 10997 Berlin');
  markers[1].click();
  await sleep(50);
  check('maps query falls back to name + coordinates', mapsQuery() === 'Bar B 52.498000,13.421000');
}

// ── Far zoom: search still works, shade honestly unknown ──
state.zoom = 10;
state.bounds = { s: 52.3989, w: 13.2728, n: 52.5989, e: 13.5728 };
$('search-btn').click();
await sleep(1500);
check('far-zoom search still returns venues', document.querySelectorAll('#cafe-list .cafe-card').length === 6);
check('far-zoom status hints to zoom in', $('status').textContent.includes('Zoom in to see sun and shade'));
{
  const badges = [...document.querySelectorAll('.cafe-badge')].map(b => b.textContent);
  check('far-zoom badges are honestly unknown', badges.length === 6 && badges.every(t => t.includes('Unknown')));
}
check('no flyTo during venue searches', calls.flyTo.length === 0);

// ── Zoom back in: the lazy sun-time scan fills the badges ──
state.zoom = 14;
state.bounds = { s: 52.4949, w: 13.4188, n: 52.5029, e: 13.4268 };
emit('zoomstart');
emit('idle');
await sleep(1000);
{
  const badges = [...document.querySelectorAll('.cafe-badge')].map(b => b.textContent);
  check('zooming in fills in sun times lazily',
    badges.some(t => /Sunny until|In sun/.test(t)) && !badges.every(t => t.includes('Unknown')));
}

// ── Stale-while-revalidate venue cache ──
const staleVenues = [
  { id: 1, lat: 52.4981, lon: 13.4211, tags: { amenity: 'cafe', name: 'Cafe A (saved)', outdoor_seating: 'yes' } },
  { id: 99, lat: 52.4980, lon: 13.4210, tags: { amenity: 'bar', name: 'Old Bar Y', outdoor_seating: 'yes' } }
];
const seedSavedCopy = async ageMs => {
  cacheStores.set('map-data-v1', new Map()); // clear newer copies so this one wins
  const store = await window.caches.open('map-data-v1');
  await store.put(
    `/saved-map-data?kind=venues&s=52.49&w=13.41&n=52.51&e=13.43&savedAt=${Date.now() - ageMs}`,
    new window.Response(JSON.stringify(staleVenues)));
};
const venueFetches = () => state.fetchLog.filter(f => f.body.includes('outdoor_seating')).length;
const cardNames = () => [...document.querySelectorAll('#cafe-list .cafe-name')].map(n => n.textContent);

// A: a stale copy renders instantly; the background refresh swaps in, selection survives
await seedSavedCopy(2 * 86400000); // 2 days old: stale, but within the 30-day keep
state.overpassDelayMs = 1500; // slow network, so the stale-first render is observable
$('search-btn').click();
await sleep(400);
check('SWR: stale saved copy renders without waiting for the network',
  cardNames().join('|') === 'Cafe A (saved)|Old Bar Y');
check('SWR: status explains the saved copy is being refreshed',
  $('status').textContent.includes('saved copy') && $('status').textContent.includes('checking for updates'));
check('SWR: the background refresh has started', venueFetches() > 0);
document.querySelectorAll('.cafe-marker')[0].click(); // select saved venue id 1
await sleep(2300); // refresh (1.5 s) + processing
check('SWR: fresh results replace the saved copy',
  cardNames().length === 6 && cardNames().includes('Cafe A') && !cardNames().some(n => n.includes('(saved)')));
check('SWR: status reports the update', $('status').textContent.includes('updated'));
const selectedCard = document.querySelector('#cafe-list .cafe-card.selected');
check('SWR: the selection survives the swap',
  Boolean(selectedCard) && selectedCard.getAttribute('aria-label').startsWith('Cafe A'));
state.overpassDelayMs = 0;

// C: a fresh saved copy (< 24 h) is used as-is — no venue request at all
const fetchesBefore = venueFetches();
$('search-btn').click();
await sleep(600);
check('SWR: a fresh copy serves the repeat search without any venue request',
  cardNames().length === 6 && venueFetches() === fetchesBefore && $('status').textContent === 'Found 6 venues.');

// B: when the refresh fails, the saved copy stays and the status says so
await seedSavedCopy(2 * 86400000);
state.offline = true;
$('search-btn').click();
await sleep(400);
check('SWR offline: the saved copy still renders instantly',
  cardNames().join('|') === 'Cafe A (saved)|Old Bar Y');
await sleep(8000); // retry rounds at 0 + 2 s + 4 s, then the refresh gives up
check('SWR offline: the saved copy stays and the status says the servers did not answer',
  cardNames().join('|') === 'Cafe A (saved)|Old Bar Y' &&
  $('status').textContent.includes('not responding') && $('status').textContent.includes('saved copy'));
state.offline = false;

// ── DST gap: the controls snap to the resolved time ──
$('date-input').value = '2026-03-29';
$('time-slider').value = '150';
$('time-slider').dispatchEvent(new window.Event('input', { bubbles: true }));
check('DST gap snaps the slider from 02:30 to 03:00',
  $('time-slider').value === '180' && $('time-display').textContent === '03:00');
$('date-input').value = '2026-06-20';
$('time-slider').value = '720';

// ── Install prompt ──
{
  let ev = new window.Event('beforeinstallprompt', { cancelable: true });
  window.dispatchEvent(ev);
  check('desktop does not hijack beforeinstallprompt', !ev.defaultPrevented);
  check('desktop banner stays hidden', $('install-banner').classList.contains('hidden'));

  state.phone = true;
  let promptCalls = 0;
  const makeBip = () => {
    const e = new window.Event('beforeinstallprompt', { cancelable: true });
    e.prompt = () => { promptCalls++; };
    e.userChoice = Promise.resolve({ outcome: 'accepted' });
    return e;
  };
  ev = makeBip();
  window.dispatchEvent(ev);
  check('mobile preventDefaults the mini-infobar', ev.defaultPrevented);
  check('mobile banner shows once armed and offered', !$('install-banner').classList.contains('hidden'));

  // Resizing must re-evaluate the mobile-only banner (regression: it used to
  // stay visible and unstyled when the window was widened)
  state.phone = false;
  fireMediaChange();
  check('widening to desktop hides the banner', $('install-banner').classList.contains('hidden'));
  state.phone = true;
  fireMediaChange();
  check('narrowing back to mobile re-offers the banner', !$('install-banner').classList.contains('hidden'));

  $('install-btn').click();
  await sleep(20);
  check('install button triggers the native prompt once', promptCalls === 1);
  check('banner hides after the install click', $('install-banner').classList.contains('hidden'));
  check('an accepted install stores no dismissal', window.localStorage.getItem('install-dismissed-at') === null);

  // iOS has no programmatic prompt: Share instructions instead
  const origUA = window.navigator.userAgent;
  Object.defineProperty(window.navigator, 'userAgent', {
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    configurable: true,
  });
  window.localStorage.clear();
  window.dispatchEvent(makeBip());
  check('iOS shows Share -> Add to Home Screen instructions', $('install-hint').textContent.includes('Add to Home Screen'));
  check('iOS hides the Install button', $('install-btn').classList.contains('hidden'));
  check('iOS banner is visible', !$('install-banner').classList.contains('hidden'));
  Object.defineProperty(window.navigator, 'userAgent', { value: origUA, configurable: true });

  // Dismissal starts a cooldown
  window.localStorage.clear();
  $('install-banner').classList.add('hidden');
  window.dispatchEvent(makeBip());
  check('banner re-offers when storage is cleared', !$('install-banner').classList.contains('hidden'));
  $('install-dismiss').click();
  check('dismiss hides the banner', $('install-banner').classList.contains('hidden'));
  check('dismiss stores the cooldown timestamp', window.localStorage.getItem('install-dismissed-at') !== null);
  window.dispatchEvent(makeBip());
  check('cooldown suppresses a re-offer', $('install-banner').classList.contains('hidden'));

  // Already installed: never offer
  window.localStorage.clear();
  state.standalone = true;
  window.dispatchEvent(makeBip());
  check('standalone mode never shows the banner', $('install-banner').classList.contains('hidden'));
  state.standalone = false;
  state.phone = false;
}

// ── Place search (Photon) ──
{
  const placeInput = $('place-input');
  placeInput.value = 'Alex';
  placeInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await sleep(700); // 300 ms debounce + fetch
  check('place search renders suggestions', document.querySelectorAll('#place-results .place-item').length === 1);
  document.querySelector('#place-results .place-item').click();
  check('choosing a place flies the map there', calls.flyTo.length === 1 && calls.flyTo[0].zoom === 15);
  check('place input shows the chosen name', placeInput.value === 'Alexanderplatz');

  state.hang.photon = true;
  placeInput.value = 'Alexander';
  placeInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await sleep(9000); // 300 ms debounce + 8 s timeout
  check('hung place search reports "Search unavailable"', $('place-results').textContent.includes('Search unavailable'));
  state.hang.photon = false;
  placeInput.value = '';
  placeInput.dispatchEvent(new window.Event('input', { bubbles: true }));
}

// ── Offline: retries, then a friendly error (new area, so no saved copy applies) ──
state.center = { lat: 52.60, lng: 13.50 };
state.bounds = { s: 52.596, w: 13.496, n: 52.604, e: 13.504 };
state.offline = true;
Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true });
$('search-btn').click();
await sleep(9000); // retry rounds at 0 + 2 s + 4 s
check('offline search ends in a friendly error', $('status').textContent === 'You seem to be offline.');
Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
state.offline = false;

if (jsdomErrors.length) console.log('\njsdom errors (informational):\n  ' + jsdomErrors.join('\n  '));
console.log(`\n${passed}/${passed + failed} checks passed`);
if (failed) console.log('failed checks:\n - ' + 'see FAIL lines above');
process.exit(failed ? 1 : 0);
