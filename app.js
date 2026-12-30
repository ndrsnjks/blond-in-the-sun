import { escapeHtml } from './util.js';
import { minutesToHHMM, toCityTimeIn, fromCityTimeIn, wallDate, dayDate, dayText, addDays, addMonths, weekday } from './time.js';
import { MAX_SHADOW_RATIO, estimateHeights, ringArea, buildingHeight, shadowOffset, covers, distanceM, pointsAround, pointInPolygon, lineCrossesRing, ringBox, pointInRing, classifyExposure } from './geo.js';

// time.js takes the time zone explicitly; these wrappers keep every call site
// unchanged and always use the selected city's zone.
function toCityTime(date) { return toCityTimeIn(date, city.timeZone); }
function fromCityTime(day, mins) { return fromCityTimeIn(day, mins, city.timeZone); }

// ─────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────
// start: where the map opens. bounds: how far it can move. address: for public holidays in opening hours.
// loadTrees: reads the city's official tree data.
const CITIES = {
  berlin: {
    name: 'Berlin',
    start: [13.4228, 52.4989], // Cuvrystraße 3, Kreuzberg
    bounds: [[13.0883, 52.3382], [13.7611, 52.6755]],
    center: [13.405, 52.52],
    timeZone: 'Europe/Berlin',
    address: { country_code: 'de', state: 'Berlin' },
    loadTrees: berlinTrees
  },
  paris: {
    name: 'Paris',
    start: [2.3700, 48.8655], // Boulevard Richard-Lenoir, Oberkampf
    bounds: [[2.1500, 48.7700], [2.5400, 48.9500]],
    center: [2.3522, 48.8566],
    timeZone: 'Europe/Paris',
    address: { country_code: 'fr', state: 'Île-de-France' },
    loadTrees: parisTrees
  },
  warsaw: {
    name: 'Warsaw',
    start: [21.0178, 52.2199], // Plac Zbawiciela, Śródmieście
    bounds: [[20.8500, 52.0950], [21.2750, 52.3700]],
    center: [21.0122, 52.2297],
    timeZone: 'Europe/Warsaw',
    address: { country_code: 'pl', state: 'województwo mazowieckie' },
    loadTrees: warsawTrees
  }
};

// The city chosen last time, otherwise a guess from the device's time zone
const CITY_KEY = 'city';
function firstCity() {
  let saved = null;
  try { saved = localStorage.getItem(CITY_KEY); } catch { /* storage blocked */ }
  if (Object.hasOwn(CITIES, saved ?? '')) return CITIES[saved];
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return Object.values(CITIES).find(c => c.timeZone === zone) ?? CITIES.berlin;
}
let city = firstCity();

// ─────────────────────────────────────────────────────────────
// State
// ─────────────────────────────────────────────────────────────
let cafes = [];        // [{ id, name, lat, lng, marker, shade, card }]
let activeFilter = 'all';
let hideClosed = false;
const phoneLayout = window.matchMedia('(max-width: 639px)'); // same width as in the CSS
let selectedCafe = null;

// Category filter state
const CATEGORY_MAP = { cafe: 'café', bar: 'bar', pub: 'bar', restaurant: 'restaurant', biergarten: 'biergarten', ice_cream: 'ice cream' };
const ALL_CATEGORIES = ['café', 'bar', 'restaurant', 'biergarten', 'ice cream'];
const CATEGORY_LABELS = { café: 'Café', bar: 'Bar', restaurant: 'Restaurant', biergarten: 'Biergarten', 'ice cream': 'Ice cream' };
// Marker icon per category — sprite symbols live in index.html; unmapped types get the generic venue icon
const CATEGORY_ICONS = { café: 'i-coffee', bar: 'i-beer', biergarten: 'i-beer', 'ice cream': 'i-icecream', restaurant: 'i-cutlery' };
let activeCategories = new Set(ALL_CATEGORIES);
let shadowLayerReady = false;
const sidebar = document.getElementById('sidebar');
let cachedBuildings = []; // buildings for the drawn shadows, refreshed on map move
let shadowArea = null;    // { s, w, n, e } covered by the shadow canvas
const shadowCanvas = document.createElement('canvas');
let venueBuildings = [];  // buildings around the last search area, kept when the map moves

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const statusEl = $('status');

function showStatus(msg, durationMs = 2500) {
  statusEl.textContent = msg;
  statusEl.classList.remove('hidden');
  clearTimeout(showStatus._t);
  if (durationMs > 0) {
    showStatus._t = setTimeout(() => statusEl.classList.add('hidden'), durationMs);
  }
}

function selectedDay() { return $('date-input').value || toCityTime(new Date()).day; }
function selectedMins() { return parseInt($('time-slider').value); }
function getSelectedDate() { return fromCityTime(selectedDay(), selectedMins()); }

// On DST-gap days the picked wall time may not exist; fromCityTime() then resolves
// to the nearest valid instant. Snap the controls to it, so the displayed time
// always matches what is calculated. No-op on all other days.
function snapTimeToResolved() {
  const resolved = toCityTime(getSelectedDate());
  if (resolved.day !== selectedDay() || resolved.mins === selectedMins()) return;
  $('time-slider').value = resolved.mins;
  $('time-display').textContent = minutesToHHMM(resolved.mins);
}

// ─────────────────────────────────────────────────────────────
// Initialize date/time controls
// ─────────────────────────────────────────────────────────────
const now = toCityTime(new Date());
$('date-input').value = now.day;
updateDateButton();
$('time-slider').value = now.mins;
$('time-display').textContent = minutesToHHMM(now.mins);

// ─────────────────────────────────────────────────────────────
// Map setup
// ─────────────────────────────────────────────────────────────
// A tall phone screen shows more than can be searched at 14
function startZoom() { return phoneLayout.matches ? 14.5 : 14; }

const map = new maplibregl.Map({
  container: 'map',
  // OpenFreeMap — free vector tiles with building heights, no API key needed
  style: 'https://tiles.openfreemap.org/styles/liberty',
  center: city.start,
  zoom: startZoom(),
  maxZoom: 18,
  maxBounds: city.bounds,
  // The panel's own credit is hidden on phones while the panel is closed
  ...(phoneLayout.matches && {
    attributionControl: {
      customAttribution: [
        '<a href="https://maplibre.org/" target="_blank">MapLibre</a>',
        'Clouds: <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo</a>'
      ]
    }
  })
});

map.addControl(new maplibregl.NavigationControl(), 'top-right');
map.addControl(new maplibregl.GeolocateControl({
  positionOptions: { enableHighAccuracy: true },
  trackUserLocation: true
}), 'top-right');

// Center crosshair
const crosshair = document.createElement('div');
crosshair.style.cssText = `
  position:absolute; top:50%; left:50%; transform:translate(-50%,-50%);
  width:20px; height:20px; pointer-events:none; z-index:5;
`;
crosshair.innerHTML = `<svg viewBox="0 0 20 20" fill="none" stroke="#f5c518" stroke-width="1.5">
  <circle cx="10" cy="10" r="4"/><line x1="10" y1="0" x2="10" y2="6"/>
  <line x1="10" y1="14" x2="10" y2="20"/>
  <line x1="0" y1="10" x2="6" y2="10"/>
  <line x1="14" y1="10" x2="20" y2="10"/>
</svg>`;
document.getElementById('map').appendChild(crosshair);

// ─────────────────────────────────────────────────────────────
// Shadow layer setup
// ─────────────────────────────────────────────────────────────
map.on('load', () => {
  // Shadows are painted on a canvas, so overlapping ones don't add up to a darker tone
  map.addSource('building-shadows', {
    type: 'canvas',
    canvas: shadowCanvas,
    animate: false,
    coordinates: areaCorners(boundsArea())
  });

  // Insert shadow layer just below the first building-related layer
  const layers = map.getStyle().layers;
  const firstBuildingLayer = layers.find(l =>
    l.id !== 'building-shadows' && l.id.toLowerCase().includes('building')
  )?.id;

  map.addLayer({
    id: 'building-shadows',
    type: 'raster',
    source: 'building-shadows',
    minzoom: SHADOW_MIN_ZOOM,
    paint: {
      'raster-opacity': SHADOW_OPACITY_CLEAR,
      'raster-fade-duration': 0
    }
  }, firstBuildingLayer);

  // Trees stand among the buildings, below the labels
  map.addSource('trees', {
    type: 'geojson',
    data: treeShapes([]),
    tolerance: 0,
    attribution: 'Trees: Geoportal Berlin, Ville de Paris (ODbL), GUGiK (CC BY 4.0)'
  });
  const lastBuildingIndex = layers.findLastIndex(l => l.id.toLowerCase().includes('building'));
  map.addLayer({
    id: 'trees',
    type: 'fill-extrusion',
    source: 'trees',
    paint: {
      'fill-extrusion-base': ['get', 'from'],
      'fill-extrusion-height': ['get', 'to']
    }
  }, layers[lastBuildingIndex + 1]?.id);

  // The area the last venue search covered (see showSearchArea)
  map.addSource('search-area', { type: 'geojson', data: EMPTY_FC });
  map.addLayer({
    id: 'search-area-fill', type: 'fill', source: 'search-area',
    paint: { 'fill-color': '#d4880a', 'fill-opacity': 0.06 }
  });
  map.addLayer({
    id: 'search-area-line', type: 'line', source: 'search-area',
    paint: { 'line-color': '#d4880a', 'line-opacity': 0.45, 'line-width': 1.5, 'line-dasharray': [2, 2] }
  });

  console.log('[shadows] layer added, firstBuildingLayer:', firstBuildingLayer);
  shadowLayerReady = true;
  updateSunInfo();
  updateSearchBtn();

  // Wait for first full tile render before querying features
  updateTreeColors();
  map.once('idle', () => {
    updateShadows();
    updateTrees();
  });
});

// ─────────────────────────────────────────────────────────────
// Shadow computation
// ─────────────────────────────────────────────────────────────

const SHADOW_MIN_ZOOM = 14;
const SHADOW_OPACITY_CLEAR = 0.55;    // clear sky, or no forecast
const SHADOW_OPACITY_OVERCAST = 0.1;  // 100% cloud: just a hint of where shade would be
const WALL_CONTRAST_CLEAR = 0.5;      // MapLibre's default
const WALL_CONTRAST_OVERCAST = 0.15;
const SHADOW_CANVAS_MAX_PX = 2048;
const SHADOW_BLUR_M = 4;               // how far edges spread at 100% cloud...
const SHADOW_BLUR_MIN_PX = 3;          // ...but at least this much on screen

// Full update: re-query buildings from map, then compute shadows.
// Called on map move/load (buildings may have changed).
function updateShadows() {
  if (!shadowLayerReady) { console.log('[shadows] not ready'); return; }

  shadowArea = boundsArea(0.04); // a little extra, so blurred edges don't fade at the screen border
  cachedBuildings = map.getZoom() >= SHADOW_MIN_ZOOM ? collectBuildings(shadowArea) : [];
  console.log('[shadows] cached buildings:', cachedBuildings.length, 'zoom:', map.getZoom().toFixed(1));

  const { clientWidth, clientHeight } = map.getCanvas();
  const scale = Math.min(window.devicePixelRatio || 1, SHADOW_CANVAS_MAX_PX / Math.max(clientWidth, clientHeight));
  shadowCanvas.width = Math.max(1, Math.round(clientWidth * scale));
  shadowCanvas.height = Math.max(1, Math.round(clientHeight * scale));
  map.getSource('building-shadows').setCoordinates(areaCorners(shadowArea));
  computeShadows();
}

function boundsArea(margin = 0) {
  const b = map.getBounds();
  const padLat = (b.getNorth() - b.getSouth()) * margin, padLng = (b.getEast() - b.getWest()) * margin;
  return { s: b.getSouth() - padLat, w: b.getWest() - padLng, n: b.getNorth() + padLat, e: b.getEast() + padLng };
}

function areaCorners({ s, w, n, e }) {
  return [[w, n], [e, n], [e, s], [w, s]];
}

// Waits until the buildings in view are loaded. Without them, every venue would seem to be in the sun.
// areTilesLoaded() alone isn't enough: before the map is ready, and right after a jump, it's still
// true for the tiles from before.
const MAP_WAIT_MS = 15000;
async function mapSettled() {
  const giveUpAt = Date.now() + MAP_WAIT_MS;
  while (!shadowLayerReady || needsShadowRefresh || !map.areTilesLoaded()) {
    const left = giveUpAt - Date.now();
    if (left <= 0) throw new Error('The map is still loading. Please try again in a moment.');
    await Promise.race([map.once('idle'), new Promise(r => setTimeout(r, left))]);
  }
}

// Collect every building that could cast a shadow into the area. Reads the loaded
// map tiles, which reach beyond the viewport.
function collectBuildings({ s, w, n, e }) {
  const layer = map.getStyle().layers.find(l =>
    l.id !== 'building-shadows' && l.id.toLowerCase().includes('building')
  );
  if (!layer) return [];

  const mPerDegLng = 111320 * Math.cos((s + n) / 2 * Math.PI / 180);
  const all = [];
  for (const f of map.querySourceFeatures(layer.source, { sourceLayer: layer['source-layer'] })) {
    if (f.properties?.hide_3d) continue; // rough outline; its detailed parts are listed separately
    const height = buildingHeight(f);
    // One feature can hold many separate buildings, so keep each polygon on its own
    const polys = f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates : [f.geometry.coordinates];
    for (const poly of polys) all.push({ poly, height, box: ringBox(poly[0]) });
  }
  estimateHeights(all, mPerDegLng); // uses every loaded building, so the result doesn't depend on the area

  return all.filter(({ box, height }) => {
    const reachM = height * MAX_SHADOW_RATIO + MAX_TERRACE_M;
    const padLat = reachM / 111320, padLng = reachM / mPerDegLng;
    return box.e >= w - padLng && box.w <= e + padLng && box.n >= s - padLat && box.s <= n + padLat;
  }).map(({ poly, box, height }) => ({
    // Outer ring counterclockwise, then any courtyards clockwise
    rings: poly.map((ring, i) => (ringArea(ring) > 0) === (i === 0) ? ring : [...ring].reverse()),
    box, height
  }));
}

// Fast update: reuse cached buildings, just recompute shadow vectors for the new time.
// Called on every time slider tick — no map query needed.
function computeShadows() {
  if (!shadowLayerReady) return;

  const center = map.getCenter();
  const offset = shadowOffset(getSelectedDate(), center.lat, center.lng);
  const ctx = shadowCanvas.getContext('2d');
  ctx.clearRect(0, 0, shadowCanvas.width, shadowCanvas.height);
  if (offset && shadowArea) {
    const { sun, len } = offset;
    console.log('[shadows] sun alt:', (sun.altitude*180/Math.PI).toFixed(1)+'°', 'az:', (sun.azimuth*180/Math.PI).toFixed(1)+'°', 'shadowLen:', len.toFixed(2));
    ctx.fillStyle = '#1a1510';
    for (const b of cachedBuildings) drawBuildingShadow(ctx, b, b.height * offset.dx, b.height * offset.dy);
    drawTreeShadows(ctx, offset);
    if (cloudCover > 0) blurShadows(ctx);
  }

  // Playing for one frame makes MapLibre pick up the new canvas content
  const source = map.getSource('building-shadows');
  source.play();
  map.once('render', () => source.pause());
  updateAllShadeStatusThrottled();
}

// Soft edges: the average of several slightly shifted copies. (The canvas blur filter
// would be simpler, but Safari doesn't support it.)
const blurCanvas = document.createElement('canvas');
function blurShadows(ctx) {
  const { width, height } = shadowCanvas;
  const { s, w, e } = shadowArea;
  const pxPerM = width / ((e - w) * 111320 * Math.cos(s * Math.PI / 180));
  const minPx = SHADOW_BLUR_MIN_PX * width / map.getCanvas().clientWidth;
  const radius = cloudCover * Math.max(SHADOW_BLUR_M * pxPerM, minPx);

  blurCanvas.width = width; // also clears it
  blurCanvas.height = height;
  blurCanvas.getContext('2d').drawImage(shadowCanvas, 0, 0);

  const copies = 16;
  ctx.save();
  ctx.clearRect(0, 0, width, height);
  ctx.globalCompositeOperation = 'lighter'; // adds the copies up
  ctx.globalAlpha = 1 / copies;
  for (let i = 0; i < copies; i++) { // spread evenly over a disk
    const r = radius * Math.sqrt((i + 0.5) / copies), angle = i * 2.39996;
    ctx.drawImage(blurCanvas, r * Math.cos(angle), r * Math.sin(angle));
  }
  ctx.restore();
}

// Shadow = everything the footprint passes over when slid by (dx, dy): the footprint
// plus a quad for each wall facing away from the sun. Courtyards stay open where the
// sun reaches them. Same rule as isShaded(), so the map and the venue results agree.
function drawBuildingShadow(ctx, { rings }, dx, dy) {
  const { s, w, n, e } = shadowArea;
  const mercY = lat => maplibregl.MercatorCoordinate.fromLngLat([0, lat]).y;
  const top = mercY(n), scaleX = shadowCanvas.width / (e - w), scaleY = shadowCanvas.height / (mercY(s) - top);
  const px = (x, y) => [(x - w) * scaleX, (mercY(y) - top) * scaleY];

  ctx.beginPath();
  for (const ring of rings) {
    ring.forEach(([x, y], i) => i ? ctx.lineTo(...px(x, y)) : ctx.moveTo(...px(x, y)));
    ctx.closePath();
  }
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [ax, ay] = ring[j], [bx, by] = ring[i];
      if ((by - ay) * dx - (bx - ax) * dy <= 0) continue; // wall faces the sun
      ctx.moveTo(...px(ax, ay));
      ctx.lineTo(...px(ax + dx, ay + dy));
      ctx.lineTo(...px(bx + dx, by + dy));
      ctx.lineTo(...px(bx, by));
      ctx.closePath();
    }
  }
  ctx.fill(); // every piece runs the same way round, so overlaps never cancel out
}

// ─────────────────────────────────────────────────────────────
// Sun info
// ─────────────────────────────────────────────────────────────
function updateSunInfo() {
  const center = map.getCenter();
  const date = getSelectedDate();
  const pos = SunCalc.getPosition(date, center.lat, center.lng);
  const times = SunCalc.getTimes(fromCityTime(selectedDay(), 720), center.lat, center.lng);

  $('si-rise').textContent = minutesToHHMM(toCityTime(times.sunrise).mins);
  $('si-set').textContent  = minutesToHHMM(toCityTime(times.sunset).mins);

  // Night mode — before sunrise or after sunset
  const isNight = date < times.sunrise || date > times.sunset;
  document.body.classList.toggle('night-mode', isNight);
  updateClouds(isNight);
}

// ─────────────────────────────────────────────────────────────
// Clouds — hourly forecast for the city from Open-Meteo (free for non-commercial use, CC BY 4.0)
// ─────────────────────────────────────────────────────────────
const CLOUDY_PERCENT = 75; // from here on, warn that sun is unlikely
const CLOUD_MAX_AGE_MS = 60 * 60 * 1000;
const CLOUD_GIVE_UP_MS = 10000; // a hung forecast fails and retries, instead of blocking clouds forever
let cloudForecast = null;  // { loadedAt, byHour: Map('2026-06-20T17:00' -> percent) }
let cloudLoading = false;
let cloudCover = 0; // 0 to 1 for the selected hour; 0 without a forecast
let cloudRetryAt = 0;

// One request covers all 16 forecast days. It asks for the city center, never the user's position.
async function loadClouds() {
  if (cloudLoading || Date.now() < cloudRetryAt) return;
  cloudLoading = true;
  const forCity = city;
  try {
    const res = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${city.center[1]}&longitude=${city.center[0]}` +
      `&hourly=cloud_cover&timezone=${encodeURIComponent(city.timeZone)}&forecast_days=16`,
      { signal: AbortSignal.timeout(CLOUD_GIVE_UP_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { hourly } = await res.json();
    if (forCity === city) cloudForecast = { // else the city changed; updateSunInfo() below asks again
      loadedAt: Date.now(),
      byHour: new Map(hourly.time.map((time, i) => [time, hourly.cloud_cover[i]]).filter(([, pct]) => pct !== null))
    };
  } catch (err) {
    console.warn('[clouds]', err.message);
    cloudRetryAt = Date.now() + 60 * 1000;
  } finally {
    cloudLoading = false;
  }
  updateSunInfo();
  computeShadows(); // their edges depend on the clouds
}

function updateClouds(isNight) {
  if (!cloudForecast || Date.now() - cloudForecast.loadedAt > CLOUD_MAX_AGE_MS) loadClouds();

  const hour = String(Math.min(23, Math.round(selectedMins() / 60))).padStart(2, '0');
  const percent = cloudForecast?.byHour.get(`${selectedDay()}T${hour}:00`);
  const cloudy = percent >= CLOUDY_PERCENT;

  $('cloud-display').textContent = percent !== undefined ? `${percent}% cloud`
    : cloudForecast ? 'No cloud forecast'
    : cloudLoading ? '' : 'Clouds unavailable';
  $('cloud-display').title = percent === undefined && cloudForecast ? 'Forecasts cover today and the next 15 days' : '';
  $('cloud-display').classList.toggle('cloudy', cloudy);

  // The more clouds, the fainter the shadows and the dimmer everything else, like outside
  cloudCover = (percent ?? 0) / 100;
  $('map-tint').style.setProperty('--clouds', isNight ? 0 : cloudCover);
  if (shadowLayerReady) {
    map.setPaintProperty('building-shadows', 'raster-opacity',
      SHADOW_OPACITY_CLEAR + (SHADOW_OPACITY_OVERCAST - SHADOW_OPACITY_CLEAR) * cloudCover);
    // Same for the walls of the 3D buildings, which would otherwise look like crisp shadows
    map.setLight({ intensity: WALL_CONTRAST_CLEAR + (WALL_CONTRAST_OVERCAST - WALL_CONTRAST_CLEAR) * cloudCover });
  }

  const warn = cloudy && !isNight;
  $('cloud-warning').classList.toggle('hidden', !warn);
  if (warn) $('cloud-warning').textContent = `☁ Mostly cloudy at ${minutesToHHMM(selectedMins())}, so direct sun is unlikely.`;
}

// ─────────────────────────────────────────────────────────────
// Overpass — fetch venues
// ─────────────────────────────────────────────────────────────
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter', // verified responding 2026-12-29
];

// Returns a 2 km-capped bbox centred on the map centre
function getSearchBbox() {
  const center = map.getCenter();
  const MAX_KM = 1;
  const dLat = MAX_KM / 111.32;
  const dLng = MAX_KM / (111.32 * Math.cos(center.lat * Math.PI / 180));
  const bounds = map.getBounds();
  const s = Math.max(bounds.getSouth(), center.lat - dLat);
  const n = Math.min(bounds.getNorth(), center.lat + dLat);
  const w = Math.max(bounds.getWest(),  center.lng - dLng);
  const e = Math.min(bounds.getEast(),  center.lng + dLng);
  return { s, w, n, e };
}

// True when the visible area fits within the 2 km cap (i.e. zoomed in enough)
function isZoomSufficient() {
  const center = map.getCenter();
  const MAX_KM = 1;
  const dLat = MAX_KM / 111.32;
  const dLng = MAX_KM / (111.32 * Math.cos(center.lat * Math.PI / 180));
  const bounds = map.getBounds();
  return (bounds.getNorth() - bounds.getSouth()) <= dLat * 2.05 &&
         (bounds.getEast()  - bounds.getWest())  <= dLng * 2.05;
}

function updateSearchBtn() {
  const btn = $('search-btn');
  if (!btn.disabled) {
    btn.textContent = 'Search venues';
    btn.title = 'Venues within ~1 km of the map center — the dashed rectangle shows the searched area';
  }
}

// The rectangle the last venue search covered. getSearchBbox() caps every search
// at ~1 km around the map center, so this stays the same size at any zoom.
const EMPTY_FC = { type: 'FeatureCollection', features: [] };
function showSearchArea(area) {
  const ring = [[area.w, area.s], [area.e, area.s], [area.e, area.n], [area.w, area.n], [area.w, area.s]];
  map.getSource('search-area')?.setData({
    type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] }
  });
}
function hideSearchArea() {
  map.getSource('search-area')?.setData(EMPTY_FC);
}

// Venues with any kind of outdoor seating, plus terraces mapped as their own shape
async function fetchCafes(area) {
  const { elements, outdatedSince, refresh } = await loadArea('venues', area, (wide, { quiet = false } = {}) => {
    const bbox = `${wide.s},${wide.w},${wide.n},${wide.e}`;
    return queryOverpass(`
[out:json][timeout:15][maxsize:33554432];
(
  nwr["amenity"~"^(cafe|restaurant|bar|pub|ice_cream)$"]["outdoor_seating"]["outdoor_seating"!="no"](${bbox});
  nwr["amenity"="biergarten"](${bbox});
);
out center;
way["leisure"="outdoor_seating"](${bbox});
out geom;
`, { quiet });
  }, { swr: true });
  const isTerrace = el => el.tags?.leisure === 'outdoor_seating' && el.geometry;
  const mapElements = els => ({
    venues: els.filter(el => !isTerrace(el))
      .map(el => ({ ...el, lat: el.lat ?? el.center?.lat, lon: el.lon ?? el.center?.lon }))
      .filter(({ lat, lon }) => lat >= area.s && lat <= area.n && lon >= area.w && lon <= area.e),
    terraces: els.filter(isTerrace)
  });
  return {
    ...mapElements(elements),
    outdatedSince,
    refresh: refresh ? refresh.then(els => (els ? mapElements(els) : null)).catch(() => null) : null
  };
}

// Asks the servers in turn: the next one as soon as one fails, or alongside it when there is
// no answer after a few seconds. The first good answer wins. Busy servers often refuse a request
// and accept the same one moments later, so it's worth going round again.
const SLOW_AFTER_MS = 3000;
const GIVE_UP_AFTER_MS = 12000;     // per request
const NO_NEW_ROUND_AFTER_MS = 15000;
const OVERALL_DEADLINE_MS = 25000;     // whole operation, all retry rounds included
const TROUBLE_MS = 5 * 60 * 1000;   // how long a server that failed or was slow goes to the back
const troubledAt = new Map();       // server -> time

async function queryOverpass(query, { retryDelays = [0, 2000, 4000], quiet = false } = {}) {
  const body = 'data=' + encodeURIComponent(query);
  const notify = msg => { if (!quiet) showStatus(msg, 0); };
  const startedAt = Date.now();
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(), OVERALL_DEADLINE_MS);

  try {
    for (const delay of retryDelays) {
      if (deadline.signal.aborted) break;
      if (delay > 0) {
        if (Date.now() - startedAt > NO_NEW_ROUND_AFTER_MS) break;
        notify('The venue servers are busy, trying again…');
        await new Promise(r => setTimeout(r, delay));
      }
      try {
        return await askServers(body, () => notify('This is taking longer than usual, trying another server…'), deadline.signal);
      } catch (err) {
        console.warn('[overpass]', err.message);
      }
    }
    throw new Error(navigator.onLine === false
      ? 'You seem to be offline.'
      : 'The venue servers are not responding. Please try again in a minute.');
  } finally {
    clearTimeout(deadlineTimer);
  }
}

function askServers(body, onSlow, parentSignal) {
  const trouble = server => {
    const at = troubledAt.get(server) ?? 0;
    return Date.now() - at < TROUBLE_MS ? at : 0;
  };
  const servers = [...OVERPASS_ENDPOINTS].sort((a, b) => trouble(a) - trouble(b));
  const requests = []; // AbortControllers
  let failed = 0, done = false, slowTimer;

  return new Promise((resolve, reject) => {
    const askNext = () => {
      clearTimeout(slowTimer);
      if (parentSignal?.aborted) return reject(new Error('overall deadline reached'));
      if (requests.length === servers.length) return;
      const server = servers[requests.length];
      const request = new AbortController();
      requests.push(request);
      // The overall deadline aborts every request still in flight
      parentSignal?.addEventListener('abort', () => request.abort(), { once: true });
      const limit = setTimeout(() => request.abort(), GIVE_UP_AFTER_MS);
      if (requests.length < servers.length) {
        slowTimer = setTimeout(() => {
          troubledAt.set(server, Date.now());
          onSlow();
          askNext();
        }, SLOW_AFTER_MS);
      }

      askServer(server, body, request.signal).then(elements => {
        if (done) return;
        done = true;
        clearTimeout(slowTimer);
        requests.forEach(r => { if (r !== request) r.abort(); });
        troubledAt.delete(server);
        resolve(elements);
      }, err => {
        if (done) return;
        console.warn(`[overpass] ${server} failed:`, err.message);
        troubledAt.set(server, Date.now());
        failed++;
        if (failed === servers.length) reject(new Error('all servers failed'));
        else askNext();
      }).finally(() => clearTimeout(limit));
    };
    askNext();
  });
}

async function askServer(server, body, signal) {
  const res = await fetch(server, { method: 'POST', body, signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { elements, remark } = await res.json();
  // An overloaded server can stop halfway and still report success
  if (/error/i.test(remark ?? '')) throw new Error(remark);
  return elements;
}

// ─────────────────────────────────────────────────────────────
// Saved map data — kept in the browser, so searching the same area again is instant,
// and still works when no server answers
// ─────────────────────────────────────────────────────────────
const SAVED_DATA = 'map-data-v1'; // raise the number when a query changes
const SAVED_FRESH_MS = 24 * 60 * 60 * 1000;          // used without asking a server
const SAVED_MAX_MS = 30 * 24 * 60 * 60 * 1000;       // used only when no server answers
const SAVED_MAX_ENTRIES = 40;
const EXTRA_AREA = 0.15; // load a bit more on each side, so small map moves stay covered

// Everything of one kind in an area, possibly with some extra around it.
// `outdatedSince` is set when an older saved copy is served. With `swr`, a stale
// saved copy is returned immediately and `refresh` resolves to the fresh elements
// (or null when no server answered) after a quiet background revalidation.
async function loadArea(kind, area, load, { swr = false } = {}) {
  const saved = await findSaved(kind, area);
  if (saved && Date.now() - saved.savedAt < SAVED_FRESH_MS) return { elements: saved.elements, area: saved.area };

  const padLat = (area.n - area.s) * EXTRA_AREA, padLng = (area.e - area.w) * EXTRA_AREA;
  const wide = { s: area.s - padLat, w: area.w - padLng, n: area.n + padLat, e: area.e + padLng };

  if (swr && saved) {
    const refresh = load(wide, { quiet: true })
      .then(elements => { saveArea(kind, wide, elements); return elements; })
      .catch(() => null);
    return { elements: saved.elements, area: saved.area, outdatedSince: saved.savedAt, refresh };
  }

  try {
    const elements = await load(wide);
    saveArea(kind, wide, elements); // no need to wait for it
    return { elements, area: wide };
  } catch (err) {
    if (saved) return { elements: saved.elements, area: saved.area, outdatedSince: saved.savedAt };
    throw err;
  }
}

// The newest saved copy that covers the whole area, or null. Browsers can block this storage;
// the search then simply works without it.
async function findSaved(kind, area) {
  try {
    const store = await caches.open(SAVED_DATA);
    const [best] = (await store.keys())
      .map(request => ({ request, ...savedInfo(request) }))
      .filter(x => x.kind === kind && Date.now() - x.savedAt < SAVED_MAX_MS &&
        covers(x, area))
      .sort((a, b) => b.savedAt - a.savedAt);
    if (!best) return null;
    const { s, w, n, e, savedAt } = best;
    return { area: { s, w, n, e }, savedAt, elements: await (await store.match(best.request)).json() };
  } catch {
    return null;
  }
}

async function saveArea(kind, { s, w, n, e }, elements) {
  try {
    const store = await caches.open(SAVED_DATA);
    const info = new URLSearchParams({ kind, s, w, n, e, savedAt: Date.now() });
    await store.put(`/saved-map-data?${info}`, new Response(JSON.stringify(elements)));
    const oldestFirst = (await store.keys()).sort((a, b) => savedInfo(a).savedAt - savedInfo(b).savedAt);
    for (const request of oldestFirst.slice(0, -SAVED_MAX_ENTRIES)) await store.delete(request);
  } catch (err) {
    console.warn('[saved]', err.message);
  }
}

function savedInfo(request) {
  const { kind, ...numbers } = Object.fromEntries(new URL(request.url).searchParams);
  return { kind, ...Object.fromEntries(Object.entries(numbers).map(([key, value]) => [key, Number(value)])) };
}

// ─────────────────────────────────────────────────────────────
// Shade check per café — does a building block the sun at its terrace?
// ─────────────────────────────────────────────────────────────

// Where the terrace could be: 8 points in a ring around the café, minus any inside
// a building. If the café is mapped indoors and all 8 are inside, use the closest
// open-air spot instead, whether that's the street or a backyard.
const TERRACE_RING_M = 4;
const MAX_TERRACE_M = 30;
function guessTerracePoints(lat, lng) {
  const outdoor = pointsAround([lng, lat], TERRACE_RING_M, 8).filter(pt => !isInBuilding(pt));
  if (outdoor.length > 0) return outdoor;

  for (let radius = 1; radius <= MAX_TERRACE_M; radius++) {
    const spot = pointsAround([lng, lat], radius, 32).find(pt =>
      // Needs 1 m of space around it, so slivers between buildings don't count
      !isInBuilding(pt) && !pointsAround(pt, 1, 8).some(isInBuilding)
    );
    if (spot) return [spot];
  }
  return [];
}

// Terraces that are mapped as a shape: spread test points over the real seating area.
function mappedTerracePoints(terrace) {
  const ring = terrace.geometry.map(p => [p.lon, p.lat]);
  if (ring.length < 4) return [];
  const box = ringBox(ring);
  const mPerDegLng = 111320 * Math.cos(box.s * Math.PI / 180);
  const areaM2 = (box.e - box.w) * mPerDegLng * (box.n - box.s) * 111320;
  const stepM = Math.max(1, Math.sqrt(areaM2 / 25));
  const points = [];
  for (let y = box.s + stepM / 222640; y < box.n; y += stepM / 111320) {
    for (let x = box.w + stepM / mPerDegLng / 2; x < box.e; x += stepM / mPerDegLng) {
      if (pointInRing([x, y], ring) && !isInBuilding([x, y])) points.push([x, y]);
    }
  }
  return points;
}

// Match terraces to venues: by operator name nearby, or if unnamed, to a venue
// right next to it with no other candidate close by.
function matchTerraces(venues, terraces) {
  const norm = str => (str || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const matches = new Map(); // venue -> { points, covered }
  for (const terrace of terraces) {
    const points = mappedTerracePoints(terrace);
    if (points.length === 0) continue;
    const outline = [...points, ...terrace.geometry.map(p => [p.lon, p.lat])];
    const near = venues
      .map(venue => ({ venue, dist: Math.min(...outline.map(pt => distanceM(pt, [venue.lon, venue.lat]))) }))
      .sort((a, b) => a.dist - b.dist);
    const owner = norm(terrace.tags.operator || terrace.tags.name);
    const hit = owner
      ? near.find(c => c.dist <= 60 && norm(c.venue.tags?.name) === owner)
      : near[0]?.dist <= 12 && !(near[1]?.dist < near[0].dist * 2) ? near[0] : null;
    if (!hit) continue;
    const match = matches.get(hit.venue) || { points: [], covered: true };
    match.points.push(...points);
    match.covered = match.covered && terrace.tags.covered === 'yes';
    matches.set(hit.venue, match);
  }
  return matches;
}

// Per terrace point: building-shaded points don't count; of the rest, at least
// half under tree crowns means 'dappled', otherwise 'sunny' (majority rule —
// a single sunlit corner shouldn't flip a mostly shaded terrace to 'sunny').
// Buildings blocking every point means 'shady'. The rule itself lives in
// classifyExposure (geo.js), unit-tested in tools/smoke.js.
function checkShadeForCafe(cafe, offset) {
  if (!shadowLayerReady) return 'unknown';
  // Building footprints only exist in the tiles from SHADOW_MIN_ZOOM up; below
  // that nothing can cast a shadow, so don't claim every venue is sunny.
  if (map.getZoom() < SHADOW_MIN_ZOOM) return 'unknown';
  if (!offset) return 'shady'; // nighttime
  if (cafe.terracePoints.length === 0) return 'unknown'; // no outdoor spot nearby

  const states = cafe.terracePoints.map(pt =>
    isShaded(pt, offset, cafe.nearby) ? 'building'
    : isUnderTrees(pt, offset, cafe.trees) ? 'tree'
    : 'open');
  return classifyExposure(states);
}

// Buildings tall and close enough to ever shade these points
function buildingsNear(points) {
  const { w, s, e, n } = ringBox(points);
  const mPerDegLng = 111320 * Math.cos(s * Math.PI / 180);
  return venueBuildings.filter(({ box, height }) => {
    const reachM = height * MAX_SHADOW_RATIO;
    const dx = Math.max(box.w - e, w - box.e, 0) * mPerDegLng;
    const dy = Math.max(box.s - n, s - box.n, 0) * 111320;
    return Math.hypot(dx, dy) <= reachM;
  });
}

function isInBuilding(pt) {
  const [x, y] = pt;
  return venueBuildings.some(({ rings, box }) =>
    x >= box.w && x <= box.e && y >= box.s && y <= box.n && pointInPolygon(pt, rings)
  );
}

// A building shades a point if it stands on the line from the point toward the sun,
// closer than the length of its shadow.
function isShaded(pt, { dx, dy }, buildings = venueBuildings) {
  const [x, y] = pt;
  return buildings.some(({ rings, box, height }) => {
    const end = [x - dx * height, y - dy * height];
    if (Math.max(x, end[0]) < box.w || Math.min(x, end[0]) > box.e ||
        Math.max(y, end[1]) < box.s || Math.min(y, end[1]) > box.n) return false;
    return pointInPolygon(pt, rings) || rings.some(ring => lineCrossesRing(pt, end, ring));
  });
}

function updateAllShadeStatus() {
  const offset = cafes.length > 0 ? shadowOffset(getSelectedDate(), cafes[0].lat, cafes[0].lng) : null;
  cafes.forEach(cafe => {
    cafe.shade = checkShadeForCafe(cafe, offset);
    updateCafeVisuals(cafe);
  });
  sortCards();
  applyFilter();
}

// Shadows redraw every animation frame while the slider moves, but venue statuses,
// cards and sorting don't need that rate: coalesce them to ~8 updates a second,
// with a trailing call so the final slider position is always reflected.
let shadeStatusAt = 0, shadeStatusTimer = null;
function updateAllShadeStatusThrottled() {
  const wait = 120 - (performance.now() - shadeStatusAt);
  if (wait <= 0) {
    clearTimeout(shadeStatusTimer);
    shadeStatusTimer = null;
    shadeStatusAt = performance.now();
    updateAllShadeStatus();
  } else if (!shadeStatusTimer) {
    shadeStatusTimer = setTimeout(() => {
      shadeStatusTimer = null;
      shadeStatusAt = performance.now();
      updateAllShadeStatus();
    }, wait);
  }
}

function updateCafeVisuals(cafe) {
  // Marker
  cafe.markerEl.classList.remove('sunny', 'dappled', 'shady', 'unknown');
  cafe.markerEl.classList.add(cafe.shade);

  // Card
  const badge = cafe.card.querySelector('.cafe-badge');
  badge.className = 'cafe-badge ' + ({ sunny: 'badge-sun', dappled: 'badge-dappled', shady: 'badge-shade' }[cafe.shade] || 'badge-unknown');
  badge.textContent = sunText(cafe);
  cafe.card.querySelector('.cafe-extra').textContent = [hoursText(cafe), ...cautionTexts(cafe)].join(' · ');
  cafe.card.classList.remove('sunny', 'dappled', 'shady', 'unknown');
  cafe.card.classList.add(cafe.shade);

  if (cafe.popup.isOpen()) cafe.popup.setHTML(popupHtml(cafe));
  if (cafe === selectedCafe) showSelectedVenue();
}

function cautionTexts(cafe) {
  if (cafe.shade !== 'sunny' && cafe.shade !== 'dappled') return [];
  return [
    cafe.covered && 'Terrace may be covered',
    cafe.shade === 'dappled' && '🌳 Likely under trees'
  ].filter(Boolean);
}

// ─────────────────────────────────────────────────────────────
// Sunny until — when each venue has full or dappled sun during the selected day
// ─────────────────────────────────────────────────────────────
const SUN_STEP_MIN = 5;
let dayRun = 0;

// Recompute everything that depends on the day, not the time: sun times and opening
// hours. Sun times are scanned lazily in the background (fillLightRanges) so a long
// venue list never blocks the page; opening hours are re-read here. With keepOld,
// the previous opening hours stay on screen until the new ones are ready.
async function updateDayInfo({ keepOld = false } = {}) {
  const run = ++dayRun;
  const day = selectedDay();
  const list = cafes;
  if (list.length === 0) return;
  list.forEach(cafe => { cafe.lightRanges = null; });
  if (!keepOld) list.forEach(cafe => { cafe.openIntervals = null; });

  const offsetAt = mins => shadowOffset(fromCityTime(day, mins), list[0].lat, list[0].lng);
  const steps = [];
  for (let mins = 0; mins < 1440; mins += SUN_STEP_MIN) {
    const offset = offsetAt(mins);
    if (offset) steps.push({ mins, offset });
  }
  lightCtx = { day, steps, offsetAt };

  updateAllShadeStatus();
  fillLightRanges(); // background, progressive — deliberately not awaited

  const hasLibrary = await loadOpeningHours();
  if (run !== dayRun || !hasLibrary) return;
  list.forEach(cafe => { cafe.openIntervals = findOpenIntervals(cafe, day); });
  updateAllShadeStatus();
}

// Day-scoped input for the light-range scan, shared by all venues. Replaced by
// every updateDayInfo; a scan that started on an older ctx discards its result.
let lightCtx = null;

// Compute one venue's sun times immediately — selection should show times at
// once, without waiting for the background fill to reach this venue.
function ensureLightRanges(cafe) {
  const ctx = lightCtx;
  if (!cafe || cafe.lightRanges || !ctx || ctx.day !== selectedDay()) return;
  if (map.getZoom() < SHADOW_MIN_ZOOM) return; // no building data to scan against
  const ranges = findLightRanges(cafe, ctx.steps, ctx.offsetAt);
  if (lightCtx === ctx) cafe.lightRanges = ranges;
}

// Scan sun times for the venues that need them, one at a time with short yields
// so the page stays responsive. Hidden venues are skipped until they become
// visible; a newer day or search replaces lightCtx and the scan re-reads state
// every venue, so stale results are discarded instead of cancelling mid-scan.
let fillRunning = false;
async function fillLightRanges() {
  if (fillRunning) return; // a pass is already running and re-reads state every venue
  fillRunning = true;
  try {
    let sliceStart = performance.now();
    for (;;) {
      const ctx = lightCtx;
      const cafe = ctx && map.getZoom() >= SHADOW_MIN_ZOOM &&
        cafes.find(c => !c.lightRanges && (c === selectedCafe || isVisible(c)));
      if (!cafe) break; // nothing (left) to compute
      const ranges = findLightRanges(cafe, ctx.steps, ctx.offsetAt);
      if (lightCtx !== ctx) continue; // day or search changed mid-scan; discard and re-read
      cafe.lightRanges = ranges;
      if (performance.now() - sliceStart > 12) {
        await new Promise(r => setTimeout(r));
        sliceStart = performance.now();
        updateAllShadeStatusThrottled(); // badges fill in as times arrive
      }
    }
  } finally {
    fillRunning = false;
  }
  updateAllShadeStatusThrottled();
}

// Returns [{ shade, from, to }] for the times with full ('sunny') or 'dappled' sun, in
// minutes of the day; to is null when it lasts until sunset
function findLightRanges(cafe, steps, offsetAt) {
  // First minute after `from` with this state
  const startOf = (shade, from) => {
    let m = from + 1;
    while (m < from + SUN_STEP_MIN && checkShadeForCafe(cafe, offsetAt(m)) !== shade) m++;
    return m;
  };
  const ranges = [];
  let current = null;
  for (const { mins, offset } of steps) {
    const shade = checkShadeForCafe(cafe, offset);
    if (shade === (current?.shade ?? 'shady')) continue;
    const from = startOf(shade, mins - SUN_STEP_MIN);
    if (current) current.to = from;
    current = shade === 'sunny' || shade === 'dappled' ? { shade, from, to: null } : null;
    if (current) ranges.push(current);
  }
  return ranges;
}

// The period the venue is in now, if it matches the status shown
function currentLight(cafe) {
  const mins = selectedMins();
  return cafe.lightRanges?.find(r => r.shade === cafe.shade && mins >= r.from && (r.to === null || mins < r.to));
}
// The next full sun, otherwise the next dappled sun
function nextLight(cafe) {
  const later = cafe.lightRanges?.filter(r => r.from > selectedMins()) ?? [];
  return later.find(r => r.shade === 'sunny') ?? later[0];
}

function sunText(cafe) {
  if (cafe.shade === 'unknown') return '? Unknown';
  const time = mins => mins === null ? 'sunset' : minutesToHHMM(mins);
  const now = currentLight(cafe), next = nextLight(cafe);
  if (cafe.shade === 'sunny') return now ? `☀ Sunny until ${time(now.to)}` : '☀ In sun';
  if (cafe.shade === 'dappled') {
    if (next?.shade === 'sunny') return `◐ Dappled · full sun ${time(next.from)}–${time(next.to)}`;
    return now ? `◐ Dappled until ${time(now.to)}` : '◐ Dappled';
  }
  if (!cafe.lightRanges) return '☁ In shade';
  if (!next) return '☁ No more sun today';
  return `☁ Shade · ${next.shade === 'sunny' ? 'sun' : 'dappled'} ${time(next.from)}–${time(next.to)}`;
}

// Full sun first, then dappled, each with the longest remaining first, then whichever
// gets sun soonest
function sortCards() {
  const rank = cafe => {
    if (cafe.shade === 'sunny' || cafe.shade === 'dappled') {
      const now = currentLight(cafe);
      return [cafe.shade === 'sunny' ? 0 : 1, now ? selectedMins() - (now.to ?? 1440) : 0];
    }
    const next = cafe.shade === 'shady' && nextLight(cafe);
    return next ? [2, next.from] : [cafe.shade === 'shady' ? 3 : 4, 0];
  };
  const ranked = cafes.map(cafe => ({ cafe, rank: rank(cafe) }))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.cafe.name.localeCompare(b.cafe.name));
  const list = $('cafe-list');
  if (ranked.some(({ cafe }, i) => list.children[i] !== cafe.card)) {
    list.append(...ranked.map(({ cafe }) => cafe.card));
  }
}

// ─────────────────────────────────────────────────────────────
// Opening hours
// ─────────────────────────────────────────────────────────────
// Loaded on the first search only, since it's a fairly large library
let openingHoursLoading = null;
const OPENING_HOURS_GIVE_UP_MS = 15000; // a hung CDN script must not block hours forever
function loadOpeningHours() {
  openingHoursLoading ??= new Promise(resolve => {
    const script = document.createElement('script');
    script.src = 'https://unpkg.com/opening_hours@3.16.0/build/opening_hours.js';
    script.integrity = 'sha256-n9gClZUj+2m+klK9Tw/uwK7Gs2RYPoyvv3VQuP6eGiQ=';
    script.crossOrigin = 'anonymous';
    // A script that neither loads nor errors (hung connection) would leave this
    // promise pending forever; time out, remove it, and allow a later retry.
    const timer = setTimeout(() => {
      script.remove();
      openingHoursLoading = null;
      resolve(false);
    }, OPENING_HOURS_GIVE_UP_MS);
    script.onload = () => { clearTimeout(timer); resolve(true); };
    script.onerror = () => { clearTimeout(timer); openingHoursLoading = null; resolve(false); };
    document.head.appendChild(script);
  });
  return openingHoursLoading;
}

function findOpenIntervals(cafe, day) {
  if (!cafe.tags.opening_hours) return null;
  try {
    const hours = new opening_hours(cafe.tags.opening_hours, {
      lat: cafe.lat, lon: cafe.lng, address: city.address
    });
    // Two days, so closing times after midnight are included
    return hours.getOpenIntervals(wallDate(day, 0), wallDate(day, 2 * 1440))
      .map(([from, to, unsure]) => ({ from, to, unsure }));
  } catch (err) {
    console.warn('[hours] cannot read', cafe.name, cafe.tags.opening_hours);
    return null;
  }
}

// 'open', 'closed' or 'unknown' at the selected time
function openStatus(cafe) {
  if (!cafe.openIntervals) return { state: 'unknown' };
  const at = wallDate(selectedDay(), selectedMins());
  const current = cafe.openIntervals.find(i => i.from <= at && at < i.to);
  if (current) return current.unsure ? { state: 'unknown' } : { state: 'open', until: current.to };
  const next = cafe.openIntervals.find(i => i.from > at && i.from < wallDate(selectedDay(), 1440));
  return { state: 'closed', next: next?.from };
}

function hoursText(cafe) {
  const { state, until, next } = openStatus(cafe);
  const clock = date => minutesToHHMM(date.getHours() * 60 + date.getMinutes());
  if (state === 'unknown') return 'Hours unknown';
  if (state === 'closed') return next ? `Closed, opens ${clock(next)}` : 'Closed';
  return until >= wallDate(selectedDay(), 2 * 1440) ? 'Open' : `Open until ${clock(until)}`;
}

// ─────────────────────────────────────────────────────────────
// Trees — from the city's official data, with OpenStreetMap as the backup
// ─────────────────────────────────────────────────────────────
// A tree is { pos: [lng, lat], height, radius (of the crown), evergreen }, in meters.
const TREE_REACH_M = 100; // how far around an area trees are loaded
const TREE_GIVE_UP_AFTER_MS = 10000;
const EVERGREENS = new Set(['Abies', 'Araucaria', 'Arbutus', 'Calocedrus', 'Cedrus', 'Chamaecyparis', 'Cryptomeria',
  'Cupressocyparis', 'Cupressus', 'Eriobotrya', 'Eucalyptus', 'Ilex', 'Juniperus', 'Laurus', 'Ligustrum', 'Olea',
  'Photinia', 'Picea', 'Pinus', 'Pseudotsuga', 'Sequoia', 'Sequoiadendron', 'Taxus', 'Thuja', 'Trachycarpus', 'Tsuga']);

// Fills gaps with typical values, taken from about 4,000 fully measured trees in Berlin:
// a trunk of 60 cm around means about 9 m of height, 150 cm about 15 m, and a crown is
// about three quarters as wide as the tree is tall.
function makeTree(lng, lat, { height, crown, trunkCm, evergreen }) {
  const inRange = (value, min, max) => value >= min && value <= max ? value : null;
  const round = value => Math.round(value * 10) / 10;
  const h = inRange(height, 1, 45) ?? (trunkCm > 0 ? Math.min(25, Math.max(3, 1.2 * Math.sqrt(trunkCm))) : 10);
  const c = Math.min(inRange(crown, 0.5, 35) ?? 0.74 * h, 1.5 * h);
  return { pos: [lng, lat], height: round(h), radius: round(c / 2), evergreen };
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TREE_GIVE_UP_AFTER_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Street trees and park trees are separate lists
async function berlinTrees({ s, w, n, e }) {
  const lists = await Promise.all(['strassenbaeume', 'anlagenbaeume'].map(type => getJson(
    'https://gdi.berlin.de/services/wfs/baumbestand?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature' +
    `&TYPENAMES=baumbestand:${type}&PROPERTYNAME=geom,gattung,baumhoehe,kronedurch,stammumfg` +
    `&OUTPUTFORMAT=application/json&SRSNAME=EPSG:4326&BBOX=${s},${w},${n},${e},urn:ogc:def:crs:EPSG::4326`)));
  return lists.flatMap(({ features }) => features).filter(f => f.geometry).map(({ geometry, properties: p }) =>
    makeTree(...geometry.coordinates, {
      height: p.baumhoehe, crown: p.kronedurch, trunkCm: p.stammumfg, evergreen: EVERGREENS.has(p.gattung)
    }));
}

async function parisTrees({ s, w, n, e }) {
  const params = new URLSearchParams({
    select: 'geo_point_2d,hauteurenm,circonferenceencm,genre',
    where: `in_bbox(geo_point_2d,${s},${w},${n},${e})`
  });
  const list = await getJson(`https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/les-arbres/exports/json?${params}`);
  return list.filter(t => t.geo_point_2d).map(t => makeTree(t.geo_point_2d.lon, t.geo_point_2d.lat, {
    height: t.hauteurenm, trunkCm: t.circonferenceencm, evergreen: EVERGREENS.has(t.genre)
  }));
}

// Every tree over 4 m, found by laser scans from the air. The files in trees/warsaw/ are made
// by tools/warsaw_trees.py, which also describes their format.
const WARSAW_CELL_LAT = 0.01, WARSAW_CELL_LNG = 0.015;
async function warsawTrees({ s, w, n, e }) {
  const cells = [];
  for (let row = Math.floor(s / WARSAW_CELL_LAT); row <= Math.floor(n / WARSAW_CELL_LAT); row++) {
    for (let col = Math.floor(w / WARSAW_CELL_LNG); col <= Math.floor(e / WARSAW_CELL_LNG); col++) cells.push([row, col]);
  }
  const lists = await Promise.all(cells.map(async ([row, col]) => {
    const res = await fetch(`trees/warsaw/${row}_${col}.bin`, { signal: AbortSignal.timeout(TREE_GIVE_UP_AFTER_MS) });
    if (res.status === 404) return []; // no trees there, or outside the city
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Array.from(new Uint32Array(await res.arrayBuffer()), tree => {
      const lng = (col + ((tree & 4095) + 0.5) / 4096) * WARSAW_CELL_LNG;
      const lat = (row + ((tree >>> 12 & 4095) + 0.5) / 4096) * WARSAW_CELL_LAT;
      const height = (tree >>> 24) / 5;
      return makeTree(lng, lat, { height, crown: 0.53 * height, evergreen: false }); // crown as in the source
    });
  }));
  return lists.flat().filter(({ pos: [x, y] }) => x >= w && x <= e && y >= s && y <= n);
}

async function openStreetMapTrees({ s, w, n, e }) {
  const elements = await queryOverpass(`
[out:json][timeout:15][maxsize:33554432];
node["natural"="tree"](${s},${w},${n},${e});
out body;
`, { retryDelays: [0], quiet: true });
  return elements.map(({ lat, lon, tags = {} }) => makeTree(lon, lat, {
    height: parseFloat(tags.height), crown: parseFloat(tags.diameter_crown), trunkCm: parseFloat(tags.circumference) * 100,
    evergreen: tags.leaf_cycle === 'evergreen' || EVERGREENS.has(tags.genus)
  }));
}

// Trees in an area and a bit around it. The map and the venue search often ask for the
// same area, so the last few answers are shared, also while they are still loading.
const treeLoads = []; // { area, trees: Promise }
function getTrees({ s, w, n, e }) {
  const padLat = TREE_REACH_M / 111320, padLng = padLat / Math.cos(s * Math.PI / 180);
  const area = { s: s - padLat, w: w - padLng, n: n + padLat, e: e + padLng };
  const known = treeLoads.find(l => covers(l.area, area));
  if (known) return known.trees;

  const loadTrees = city.loadTrees;
  const load = { area };
  load.trees = loadArea('city-trees', area, async wide => {
    const trees = await loadTrees(wide);
    if (trees.length === 0) throw new Error('no trees listed here'); // the registers end at the city limits
    return trees;
  })
    .catch(err => {
      console.warn('[trees] official data failed:', err.message);
      return loadArea('osm-trees', area, openStreetMapTrees);
    })
    .then(result => {
      load.area = result.area;
      return result.elements;
    });
  load.trees.catch(() => treeLoads.splice(treeLoads.indexOf(load), 1)); // ask again next time
  treeLoads.unshift(load);
  treeLoads.length = Math.min(treeLoads.length, 4);
  return load.trees;
}

// Trees near each venue, to tell dappled from full sun
async function loadVenueTrees(area) {
  const list = cafes;
  try {
    const trees = await getTrees(area);
    if (list !== cafes) return; // a newer search took over
    cafes.forEach(cafe => {
      cafe.trees = trees.filter(t => distanceM(t.pos, [cafe.lng, cafe.lat]) <= TREE_REACH_M);
    });
    updateAllShadeStatus();
    updateDayInfo({ keepOld: true }); // sun times depend on trees too
  } catch (err) {
    console.warn('[trees]', err.message);
    if (list === cafes) showStatus('Tree data unavailable, so dappled shade is not marked.', 5000);
  }
}

// ─────────────────────────────────────────────────────────────
// Tree model — a trunk with an egg-shaped crown from a third of the height to the top
// ─────────────────────────────────────────────────────────────
const LEAF_SHADE = 0.8;  // how dark a tree's shadow is compared with a building's
const BARE_SHADE = 0.2;  // without leaves
const TRUNK_SHADOW_M = 0.5;

let shownTrees = [];     // trees on the map, for their shapes and drawn shadows

function isLeafSeason() {
  const month = Number(selectedDay().slice(5, 7));
  return month >= 4 && month <= 10;
}

// The crown's shadow is an ellipse on the ground. In meters: its distance from the trunk
// per axis (east, north), and half its length and width.
function crownShadow({ pos, height, radius }, { dx, dy, len }) {
  const middle = height * 2 / 3, halfTall = height / 3;
  return {
    east: middle * dx * 111320 * Math.cos(pos[1] * Math.PI / 180),
    north: middle * dy * 111320,
    halfLength: Math.hypot(radius, halfTall * len),
    halfWidth: radius
  };
}

// True when a tree crown stands between a point and the sun. Bare trees don't count.
function isUnderTrees([x, y], offset, trees) {
  if (trees.length === 0) return false;
  const leafSeason = isLeafSeason();
  const mPerDegLng = 111320 * Math.cos(y * Math.PI / 180);
  const away = [Math.sin(offset.sun.azimuth), Math.cos(offset.sun.azimuth)]; // from the sun

  return trees.some(tree => {
    if (!leafSeason && !tree.evergreen) return false;
    const { east, north, halfLength, halfWidth } = crownShadow(tree, offset);
    const px = (x - tree.pos[0]) * mPerDegLng - east, py = (y - tree.pos[1]) * 111320 - north;
    const along = px * away[0] + py * away[1], aside = px * away[1] - py * away[0];
    return (along / halfLength) ** 2 + (aside / halfWidth) ** 2 <= 1;
  });
}

// Soft round shadows with specks of light, stretched and turned for each tree. Much faster
// than drawing thousands of blurred ellipses on every move of the time slider. There are a
// few versions, so that neighboring trees don't look the same.
const CROWN_SPRITE_R = 48, CROWN_SPRITE_EDGE = 1.2; // the soft edge reaches a bit beyond the crown
const LEAFY_CROWNS = makeCrownSprites('32, 62, 22');
const BARE_CROWNS = makeCrownSprites('26, 21, 16');

function makeCrownSprites(rgb) {
  let seed = 7;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647; // the same specks every time
  return Array.from({ length: 6 }, () => {
    const canvas = document.createElement('canvas');
    const size = canvas.width = canvas.height = Math.ceil(2 * CROWN_SPRITE_R * CROWN_SPRITE_EDGE);
    const ctx = canvas.getContext('2d');
    const spot = (x, y, r, stops) => {
      const fill = ctx.createRadialGradient(x, y, 0, x, y, r);
      for (const [at, alpha] of stops) fill.addColorStop(at, `rgba(${rgb}, ${alpha})`);
      ctx.fillStyle = fill;
      ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
    };
    // 0.83 is the edge of the crown
    spot(size / 2, size / 2, size / 2, [[0, 1], [0.6, 0.95], [0.83, 0.5], [1, 0]]);
    ctx.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 26; i++) {
      const turn = random() * 2 * Math.PI, far = Math.sqrt(random()) * CROWN_SPRITE_R * 0.95;
      spot(size / 2 + far * Math.cos(turn), size / 2 + far * Math.sin(turn),
        CROWN_SPRITE_R * (0.09 + 0.1 * random()), [[0, 0.65], [0.45, 0.5], [1, 0]]);
    }
    return canvas;
  });
}

// Drawn under the building shadows, so trees don't darken those. Where crowns overlap, less
// light gets through, so their shadows do add up.
function drawTreeShadows(ctx, offset) {
  const { s, w, n, e } = shadowArea;
  const { width, height } = shadowCanvas;
  const mercY = lat => maplibregl.MercatorCoordinate.fromLngLat([0, lat]).y;
  const top = mercY(n), scaleX = width / (e - w), scaleY = height / (mercY(s) - top);
  const cosLat = Math.cos((s + n) / 2 * Math.PI / 180);
  const pxPerM = scaleX / (111320 * cosLat);
  const angle = Math.atan2(-offset.dy, offset.dx * cosLat);
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const leafSeason = isLeafSeason();
  const showTrunks = pxPerM * TRUNK_SHADOW_M >= 1;

  ctx.save();
  ctx.globalCompositeOperation = 'destination-over';
  ctx.strokeStyle = '#1a1510';
  ctx.lineWidth = TRUNK_SHADOW_M * pxPerM;
  for (const [i, tree] of shownTrees.entries()) {
    const shadow = crownShadow(tree, offset);
    const footX = (tree.pos[0] - w) * scaleX, footY = (mercY(tree.pos[1]) - top) * scaleY;
    const x = footX + shadow.east * pxPerM, y = footY - shadow.north * pxPerM;
    const reach = shadow.halfLength * pxPerM * CROWN_SPRITE_EDGE;
    if (x + reach < 0 || x - reach > width || y + reach < 0 || y - reach > height) continue;

    const leafy = leafSeason || tree.evergreen;
    const crowns = leafy ? LEAFY_CROWNS : BARE_CROWNS;
    const sprite = crowns[i % crowns.length];
    ctx.globalAlpha = leafy ? LEAF_SHADE : BARE_SHADE;
    const a = shadow.halfLength * pxPerM / CROWN_SPRITE_R, b = shadow.halfWidth * pxPerM / CROWN_SPRITE_R;
    ctx.setTransform(a * cos, a * sin, -b * sin, b * cos, x, y);
    ctx.drawImage(sprite, -sprite.width / 2, -sprite.height / 2);
    if (showTrunks) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.beginPath();
      ctx.moveTo(footX, footY);
      ctx.lineTo(x, y);
      ctx.stroke();
    }
  }
  ctx.restore();
}

// Trees are shown at the zoom levels where venues can be searched
async function updateTrees() {
  if (!shadowLayerReady) return;
  let trees = [];
  if (isZoomSufficient()) {
    const forCity = city, view = boundsArea();
    try {
      trees = await getTrees(view);
    } catch (err) {
      console.warn('[trees]', err.message);
    }
    if (forCity !== city || !isZoomSufficient() || !covers(boundsArea(0.5), view)) return; // moved on
  }
  if (trees === shownTrees || (trees.length === 0 && shownTrees.length === 0)) return;
  shownTrees = trees;
  map.getSource('trees').setData(treeShapes(trees));
  computeShadows();
}

// Each tree as stacked slices: [from, to, width], the first two as parts of the height
const TREE_SLICES = [[0.33, 0.5, 0.75], [0.5, 0.82, 1], [0.82, 1, 0.6]];
const TREE_SIDES = 8;
function treeShapes(trees) {
  const features = [];
  for (const tree of trees) {
    const { pos: [lng, lat], height, radius, evergreen } = tree;
    const perLng = 1 / (111320 * Math.cos(lat * Math.PI / 180)), perLat = 1 / 111320;
    const slice = (r, from, to, part) => {
      const ring = [];
      for (let i = 0; i <= TREE_SIDES; i++) {
        const turn = (i % TREE_SIDES) / TREE_SIDES * 2 * Math.PI;
        ring.push([lng + r * Math.cos(turn) * perLng, lat + r * Math.sin(turn) * perLat]);
      }
      features.push({
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [ring] },
        properties: { from: from * height, to: to * height, part, evergreen }
      });
    };
    slice(Math.max(0.15, height * 0.015), 0, 0.35, 'trunk');
    for (const [from, to, width] of TREE_SLICES) slice(radius * width, from, to, 'crown');
  }
  return { type: 'FeatureCollection', features };
}

// Bare crowns in winter are paler and more see-through
function updateTreeColors() {
  if (!shadowLayerReady) return;
  const leaves = isLeafSeason();
  map.setPaintProperty('trees', 'fill-extrusion-color', ['case',
    ['==', ['get', 'part'], 'trunk'], 'hsl(28, 22%, 42%)',
    ['get', 'evergreen'], 'hsl(130, 20%, 45%)',
    leaves ? 'hsl(95, 28%, 55%)' : 'hsl(38, 14%, 62%)'
  ]);
  map.setPaintProperty('trees', 'fill-extrusion-opacity', leaves ? 0.7 : 0.35);
}

// ─────────────────────────────────────────────────────────────
// Category filter chips
// ─────────────────────────────────────────────────────────────
function cafeCategory(cafe) {
  return CATEGORY_MAP[cafe.tags.amenity] || cafe.amenity;
}

function buildCategoryFilters() {
  const container = $('category-filters');
  container.innerHTML = '';

  // Count how many venues fall into each category
  const counts = {};
  ALL_CATEGORIES.forEach(c => counts[c] = 0);
  cafes.forEach(cafe => {
    const cat = cafeCategory(cafe);
    if (counts[cat] !== undefined) counts[cat]++;
  });

  const presentCats = ALL_CATEGORIES.filter(c => counts[c] > 0);

  // Only show the bar if there are at least 2 distinct categories
  if (presentCats.length <= 1) {
    activeCategories = new Set(presentCats.length === 1 ? presentCats : ALL_CATEGORIES);
    container.classList.add('hidden');
    return;
  }

  container.classList.remove('hidden');
  // Reset — all present categories active
  activeCategories = new Set(presentCats);

  ALL_CATEGORIES.forEach(cat => {
    const count = counts[cat];
    if (count === 0) return; // skip absent categories entirely
    const chip = document.createElement('button');
    chip.className = 'filter-chip active';
    chip.dataset.category = cat;
    chip.textContent = CATEGORY_LABELS[cat] || cat;
    chip.addEventListener('click', () => toggleCategory(cat));
    container.appendChild(chip);
  });
}

function toggleCategory(cat) {
  if (activeCategories.has(cat)) {
    if (activeCategories.size === 1) return; // always keep at least one
    activeCategories.delete(cat);
  } else {
    activeCategories.add(cat);
  }
  document.querySelectorAll('.filter-chip').forEach(chip => {
    chip.classList.toggle('active', activeCategories.has(chip.dataset.category));
  });
  applyFilter();
  fillLightRanges(); // newly visible venues get their sun times scanned
}

// ─────────────────────────────────────────────────────────────
// Render cafes onto map + sidebar
// ─────────────────────────────────────────────────────────────
function clearCafes() {
  hideSearchArea();
  cafes.forEach(c => { c.marker.remove(); c.popup.remove(); });
  cafes = [];
  selectedCafe = null;
  activeCategories = new Set(ALL_CATEGORIES);
  $('cafe-list').innerHTML = '';
  $('category-filters').innerHTML = '';
  $('category-filters').classList.add('hidden');
  updatePanel('closed');
  showSelectedVenue();
}

function renderCafes(elements, terraces) {
  clearCafes();
  const mapped = matchTerraces(elements, terraces);

  elements.forEach(el => {
    const name = el.tags?.name || el.tags?.['name:en'] || 'Unnamed venue';
    const amenity = (el.tags?.amenity || 'place').replace('_', ' ');
    const terrace = mapped.get(el);
    const terracePoints = terrace?.points ?? guessTerracePoints(el.lat, el.lon);

    // Sidebar card
    const card = document.createElement('div');
    card.className = 'cafe-card unknown';
    card.innerHTML = `
      <div class="cafe-name">${escapeHtml(name)}</div>
      <div class="cafe-meta">${escapeHtml(amenity)} · ${el.lat.toFixed(4)}, ${el.lon.toFixed(4)}</div>
      <span class="cafe-badge badge-unknown">? Checking…</span>
      <div class="cafe-extra"></div>
    `;
    $('cafe-list').appendChild(card);

    // Map marker — icon follows the venue type (sprite in index.html), always light ink
    const markerEl = document.createElement('div');
    markerEl.className = 'cafe-marker unknown';
    const category = CATEGORY_MAP[el.tags?.amenity] || amenity;
    markerEl.innerHTML = `<svg class="ic" width="15" height="15" aria-hidden="true"><use href="#${CATEGORY_ICONS[category] || 'i-venue'}"/></svg>`;

    const marker = new maplibregl.Marker({ element: markerEl })
      .setLngLat([el.lon, el.lat])
      .addTo(map);

    const cafe = {
      id: el.id,
      name,
      amenity,
      lat: el.lat,
      lng: el.lon,
      marker,
      markerEl,
      shade: 'unknown',
      terracePoints,
      hasMappedTerrace: Boolean(terrace),
      covered: Boolean(terrace?.covered),
      nearby: buildingsNear(terracePoints),
      trees: [],
      lightRanges: null,     // filled in by updateDayInfo()
      openIntervals: null,
      popup: new maplibregl.Popup({ offset: 18, closeButton: false }),
      card,
      tags: el.tags || {}
    };
    cafes.push(cafe);

    markerEl.addEventListener('click', e => {
      e.stopPropagation(); // otherwise the map sees this click and closes the popup again
      selectCafe(cafe);
      if (phoneLayout.matches) return flyToVisible(cafe, map.getZoom());
      cafe.popup.setHTML(popupHtml(cafe)).setLngLat([el.lon, el.lat]).addTo(map);
      card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });

    card.addEventListener('click', () => {
      selectCafe(cafe);
      flyToVisible(cafe, 16);
    });

    // Keyboard: cards and markers are focusable and open on Enter/Space
    for (const node of [card, markerEl]) {
      node.tabIndex = 0;
      node.setAttribute('role', 'button');
      node.setAttribute('aria-label', `${name}, ${amenity}`);
      node.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); node.click(); }
      });
    }
  });

  buildCategoryFilters();
  updateSidebarHeader();
  updatePanel('open');
}

function venueDetails(cafe) {
  return [
    hoursText(cafe),
    ...cautionTexts(cafe),
    `Terrace: ${cafe.hasMappedTerrace ? 'mapped' : 'estimated from the pin'}`,
    cafe.tags['addr:street']
  ].filter(Boolean);
}

// Google Maps search link (official Maps URLs syntax). Query is the venue name
// plus its address from OSM addr:* tags; when those are missing — common in OSM —
// fall back to name + exact coordinates so the pin still lands on the right spot.
function googleMapsUrl(cafe) {
  const t = cafe.tags || {};
  const street = [t['addr:street'], t['addr:housenumber']].filter(Boolean).join(' ');
  const address = [street, t['addr:postcode'], t['addr:city']].filter(Boolean).join(' ');
  const query = address
    ? `${cafe.name}, ${address}`
    : `${cafe.name} ${cafe.lat.toFixed(6)},${cafe.lng.toFixed(6)}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

function popupHtml(cafe) {
  const lines = [cafe.amenity, sunText(cafe), ...venueDetails(cafe)];
  return `<div class="popup-name">${escapeHtml(cafe.name)}</div>
    <div class="popup-detail">${lines.map(escapeHtml).join('<br>')}</div>
    <div class="popup-detail"><a class="maps-link" href="${escapeHtml(googleMapsUrl(cafe))}" target="_blank" rel="noopener">Open in Google Maps ↗</a></div>`;
}

function selectCafe(cafe) {
  if (selectedCafe) {
    selectedCafe.markerEl.classList.remove('selected');
    selectedCafe.card.classList.remove('selected');
    selectedCafe.popup.remove();
  }
  selectedCafe = cafe;
  ensureLightRanges(cafe); // times in the popup/panel immediately, not after the background fill
  cafe?.markerEl.classList.add('selected');
  cafe?.card.classList.add('selected');
  showSelectedVenue();
}

// Phones show the selected venue in the panel instead of a popup
function showSelectedVenue() {
  const cafe = phoneLayout.matches ? selectedCafe : null;
  sidebar.classList.toggle('has-venue', Boolean(cafe));
  $('selected-venue').innerHTML = !cafe ? '' : `
    <div class="venue-head">
      <span class="venue-name">${escapeHtml(cafe.name)}</span>
      <button id="venue-close" aria-label="Back to the list">✕</button>
    </div>
    <div class="venue-sun ${cafe.shade}">${escapeHtml(sunText(cafe))}</div>
    <div class="venue-lines">${[cafe.amenity, ...venueDetails(cafe)].map(escapeHtml).join('<br>')}</div>
    <div class="venue-lines"><a class="maps-link" href="${escapeHtml(googleMapsUrl(cafe))}" target="_blank" rel="noopener">Open in Google Maps ↗</a></div>`;
}

// Center a venue in the part of the map that the panel doesn't cover
function flyToVisible(cafe, zoom) {
  const covered = phoneLayout.matches
    ? Math.max(0, map.getContainer().getBoundingClientRect().bottom - sidebar.getBoundingClientRect().top)
    : 0;
  map.flyTo({ center: [cafe.lng, cafe.lat], zoom, offset: [0, -covered / 2] });
}

function updateSidebarHeader() {
  const visible = cafes.filter(isVisible);
  const total = visible.length;
  const count = shade => visible.filter(c => c.shade === shade).length;
  // Phones show only the symbols and numbers, to fit one line
  const part = (symbol, shade, label) =>
    `<span class="count">${symbol} ${count(shade)}<span class="count-label"> ${label}</span></span>`;
  $('sidebar-header-text').innerHTML =
    cafes.length === 0
      ? '0 venues — click "Search venues"'
      : [`<span class="count">${total} venues</span>`, part('☀', 'sunny', 'in sun'),
          part('◐', 'dappled', 'dappled'), part('☁', 'shady', 'in shade')].join(' · ');
}

// ── Phone layout: controls live in the bottom panel ─────────
// The elements are moved rather than duplicated, so their listeners and values stay.
function placeControls() {
  const phone = phoneLayout.matches;
  closeCalendar();
  const dateGroup = $('date-group');
  const timeGroup = $('time-slider').parentElement;
  if (phone) {
    $('sheet-controls').append(dateGroup, timeGroup);
    $('sheet-scroll').prepend($('filter-pills'));
    selectedCafe?.popup.remove();
  } else {
    $('place-search-wrap').after(dateGroup, timeGroup, $('search-btn'), $('filter-pills'));
  }
  $('time-slider').step = phone ? 5 : 1;
  $('time-display').textContent = minutesToHHMM(selectedMins()); // the step can round the time
  updatePanel();
  showSelectedVenue();
}

// Levels: 'closed', 'open' (list and map) or 'full' (list only)
let panelLevel = 'closed';
function updatePanel(level = panelLevel) {
  const hasResults = cafes.length > 0;
  panelLevel = hasResults ? level : 'closed';
  sidebar.style.height = '';
  sidebar.classList.toggle('no-results', !hasResults);
  sidebar.classList.toggle('open', panelLevel !== 'closed');
  sidebar.classList.toggle('full', panelLevel === 'full');
  $('panel-toggle').setAttribute('aria-expanded', String(panelLevel !== 'closed'));
  if (phoneLayout.matches) (hasResults ? $('main') : $('sidebar-header')).append($('search-btn'));
}

$('sidebar-header').addEventListener('click', () => {
  if (!phoneLayout.matches || cafes.length === 0 || Date.now() - lastDragEnd < 300) return;
  updatePanel(panelLevel === 'closed' ? 'open' : 'closed');
});
$('selected-venue').addEventListener('click', e => {
  if (e.target.closest('#venue-close')) selectCafe(null);
});

// A tap near a marker counts as a tap on it, since markers are smaller than a fingertip
const TAP_RADIUS_PX = 24;
map.on('click', e => {
  if (!phoneLayout.matches) return;
  const [nearest] = cafes
    .filter(isVisible)
    .map(cafe => ({ cafe, dist: map.project([cafe.lng, cafe.lat]).dist(e.point) }))
    .sort((a, b) => a.dist - b.dist);
  if (nearest?.dist <= TAP_RADIUS_PX) {
    selectCafe(nearest.cafe);
    flyToVisible(nearest.cafe, map.getZoom());
  } else if (selectedCafe) {
    selectCafe(null);
  }
});

// ── Dragging the panel ───────────────────────────────────────
// Works on the handle and the rows without controls. The list scrolls and the slider
// slides as usual. With a venue open, dragging down goes back to the list.
const DRAG_START_PX = 6;
const FLICK_PX_PER_MS = 0.4;
let drag = null;
let lastDragEnd = 0;

sidebar.addEventListener('pointerdown', e => {
  if (!phoneLayout.matches || cafes.length === 0 || !e.isPrimary || e.button !== 0) return;
  if (e.target.closest('button, input') || !e.target.closest('#panel-handle, #sheet-controls, #cloud-warning, #sidebar-header, .venue-head')) return;
  drag = {
    id: e.pointerId, startY: e.clientY, lastY: e.clientY, lastTime: e.timeStamp, speed: 0,
    startHeight: sidebar.offsetHeight, venue: Boolean(selectedCafe), moving: false
  };
});

sidebar.addEventListener('pointermove', e => {
  if (e.pointerId !== drag?.id) return;
  const dy = e.clientY - drag.startY;
  if (!drag.moving) {
    if (Math.abs(dy) < DRAG_START_PX) return;
    drag.moving = true;
    sidebar.setPointerCapture(e.pointerId);
    sidebar.classList.add('dragging');
  }
  const elapsed = e.timeStamp - drag.lastTime;
  if (elapsed > 0) drag.speed = 0.6 * (e.clientY - drag.lastY) / elapsed + 0.4 * drag.speed; // px per ms, down is positive
  drag.lastY = e.clientY;
  drag.lastTime = e.timeStamp;

  if (drag.venue) {
    sidebar.style.transform = `translateY(${Math.max(0, dy)}px)`;
  } else {
    const { closed, full } = panelHeights();
    sidebar.style.height = `${Math.min(full, Math.max(closed, drag.startHeight - dy))}px`;
  }
});

function endDrag(e) {
  if (e.pointerId !== drag?.id) return;
  const { moving, venue, startY, lastY, lastTime } = drag;
  const speed = e.timeStamp - lastTime > 100 ? 0 : drag.speed; // held still before letting go
  drag = null;
  if (!moving) return;
  lastDragEnd = Date.now();

  if (venue) {
    sidebar.classList.remove('dragging');
    sidebar.style.transform = '';
    if (e.type === 'pointerup' && (lastY - startY > 60 || speed > FLICK_PX_PER_MS)) selectCafe(null);
    return;
  }
  const heights = panelHeights();
  const height = sidebar.offsetHeight;
  const levels = ['closed', 'open', 'full'];
  let level;
  if (Math.abs(speed) > FLICK_PX_PER_MS) { // a flick goes to the next height in that direction
    level = speed < 0
      ? levels.find(l => heights[l] > height) ?? 'full'
      : levels.findLast(l => heights[l] < height) ?? 'closed';
  } else {
    level = levels.reduce((a, b) => Math.abs(heights[b] - height) < Math.abs(heights[a] - height) ? b : a);
  }
  sidebar.classList.remove('dragging');
  sidebar.offsetHeight; // start the animation from where the finger let go
  updatePanel(level);
}
sidebar.addEventListener('pointerup', endDrag);
sidebar.addEventListener('pointercancel', endDrag);

// In pixels; keep in sync with the panel heights in the CSS
function panelHeights() {
  const main = $('main').clientHeight;
  return { closed: main - $('map').clientHeight, open: Math.round(main * 0.64), full: main - 10 };
}

phoneLayout.addEventListener('change', () => {
  placeControls();
  // The install banner is mobile-only: re-evaluate it on every layout change,
  // so a banner shown while narrow disappears again when the window is widened.
  // (Runs only on actual change events, after the whole module has evaluated.)
  if (phoneLayout.matches) maybeShowInstallBanner();
  else hideInstallBanner();
});
placeControls();

// ─────────────────────────────────────────────────────────────
// Filter
// ─────────────────────────────────────────────────────────────
function isVisible(cafe) {
  // Dappled is a bit of both, so those venues show up under "In sun" and "In shade"
  return (activeFilter === 'all' || cafe.shade === activeFilter || cafe.shade === 'dappled') &&
         (activeCategories.size === 0 || activeCategories.has(cafeCategory(cafe))) &&
         !(hideClosed && openStatus(cafe).state === 'closed');
}

function applyFilter() {
  cafes.forEach(cafe => {
    const show = isVisible(cafe);
    cafe.card.classList.toggle('hidden', !show);
    cafe.card.style.display = show ? '' : 'none';
    const keepSelected = phoneLayout.matches && cafe === selectedCafe; // its details are still on screen
    cafe.markerEl.style.display = show || keepSelected ? '' : 'none';
  });
  updateSidebarHeader();
}

$('open-pill').addEventListener('click', () => {
  hideClosed = !hideClosed;
  $('open-pill').classList.toggle('active', hideClosed);
  $('open-pill').setAttribute('aria-pressed', String(hideClosed));
  applyFilter();
  fillLightRanges();
});

document.querySelectorAll('.pill[data-filter]').forEach(pill => {
  pill.addEventListener('click', () => {
    document.querySelectorAll('.pill[data-filter]').forEach(p => {
      p.classList.remove('active');
      p.setAttribute('aria-pressed', 'false');
    });
    pill.classList.add('active');
    pill.setAttribute('aria-pressed', 'true');
    activeFilter = pill.dataset.filter;
    applyFilter();
    fillLightRanges();
  });
});

// ─────────────────────────────────────────────────────────────
// Search button
// ─────────────────────────────────────────────────────────────
let searchSerial = 0; // a background refresh may only swap into the newest search
$('search-btn').addEventListener('click', async () => {
  const btn = $('search-btn');
  const serial = ++searchSerial;
  btn.disabled = true;
  btn.textContent = 'Searching…';
  showStatus('Fetching venues from OpenStreetMap…', 0);

  try {
    const forCity = city;
    await mapSettled();
    // Read buildings right away, in case the map moves while venues are loading
    const area = getSearchBbox();
    const buildings = collectBuildings(area);
    const { venues, terraces, outdatedSince, refresh } = await fetchCafes(area);

    if (forCity !== city) return;

    // Below SHADOW_MIN_ZOOM the tiles carry no building footprints, so shade
    // cannot be computed — say so instead of marking everything sunny.
    const zoomHint = map.getZoom() < SHADOW_MIN_ZOOM ? ' Zoom in to see sun and shade.' : '';
    const day = outdatedSince ? new Date(outdatedSince).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';

    const showResults = (list, terraceList, msg, ms) => {
      venueBuildings = buildings;
      renderCafes(list, terraceList);
      showSearchArea(area);
      updateAllShadeStatus();
      showStatus(msg, ms);
      updateDayInfo();
      loadVenueTrees(area);
    };

    if (venues.length === 0 && !refresh) {
      clearCafes();
      showSearchArea(area);
      showStatus('No venues with outdoor seating found in this area.');
      return;
    }

    if (venues.length > 0) {
      showResults(venues, terraces,
        outdatedSince ? `Showing your saved copy from ${day} — checking for updates…${zoomHint}` : `Found ${venues.length} venues.${zoomHint}`,
        outdatedSince ? 0 : 2500);
    } else {
      clearCafes();
      showSearchArea(area);
      showStatus('No venues in your saved copy — checking for updates…', 0);
    }
    armInstallPrompt(); // engaged user — a good moment to offer installing

    // Stale-while-revalidate: when the background refresh arrives, swap it in —
    // unless a newer search or a city change made this view obsolete.
    if (refresh) refresh.then(fresh => {
      if (serial !== searchSerial || forCity !== city) return;
      if (!fresh) {
        if (outdatedSince) showStatus(`The venue servers are not responding, so this is your saved copy from ${day}.${zoomHint}`, 6000);
        return;
      }
      if (fresh.venues.length === 0) {
        showStatus(outdatedSince ? `No venues found right now — still showing your saved copy from ${day}.` : 'No venues with outdoor seating found in this area.', 5000);
        return;
      }
      const selectedId = selectedCafe?.id;
      showResults(fresh.venues, fresh.terraces, `Found ${fresh.venues.length} venues — updated.${zoomHint}`, 4000);
      if (selectedId != null) selectCafe(cafes.find(c => c.id === selectedId) ?? null);
    });
  } catch (err) {
    console.error(err);
    showStatus(err.message, 6000);
  } finally {
    btn.disabled = false;
    updateSearchBtn();
  }
});

// ─────────────────────────────────────────────────────────────
// Time slider
// ─────────────────────────────────────────────────────────────
let timeFrame = 0;
$('time-slider').addEventListener('input', () => {
  snapTimeToResolved();
  $('time-display').textContent = minutesToHHMM(selectedMins());
  // At most one recalculation per frame, however fast the slider moves
  cancelAnimationFrame(timeFrame);
  timeFrame = requestAnimationFrame(() => {
    updateSunInfo();
    computeShadows();
  });
});

// ─────────────────────────────────────────────────────────────
// Calendar (larger screens). The date itself lives in the date input; days are 'YYYY-MM-DD'
// ─────────────────────────────────────────────────────────────
const CALENDAR_WIDTH = 272; // same as in the CSS
let calendarDay = null; // the day the keyboard is on; its month is shown

function updateDateButton() {
  const text = dayText(selectedDay(), { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  $('date-btn').textContent = text;
  $('date-btn').setAttribute('aria-label', `Date: ${text}`);
}

function showCalendar(day, { focusDay = true } = {}) {
  calendarDay = day;
  const today = toCityTime(new Date()).day, first = `${day.slice(0, 7)}-01`;
  const start = addDays(first, -weekday(first));
  const cells = Array.from({ length: 42 }, (_, i) => { // always six weeks, so the size stays the same
    const d = addDays(start, i);
    const classes = ['cal-day', d.slice(0, 7) !== day.slice(0, 7) && 'other-month', d === today && 'today',
      d === selectedDay() && 'selected'].filter(Boolean).join(' ');
    return `<button type="button" class="${classes}" data-day="${d}" tabindex="${d === day ? 0 : -1}"
      aria-label="${dayText(d, { dateStyle: 'full' })}" aria-pressed="${d === selectedDay()}"
      ${d === today ? 'aria-current="date"' : ''}>${Number(d.slice(8))}</button>`;
  });
  $('calendar').innerHTML = `
    <div class="cal-head">
      <button type="button" class="cal-step" data-step="-1" aria-label="Previous month">‹</button>
      <span class="cal-title" aria-live="polite">${dayText(day, { month: 'long', year: 'numeric' })}</span>
      <button type="button" class="cal-step" data-step="1" aria-label="Next month">›</button>
    </div>
    <div class="cal-grid">
      ${['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map(d => `<span class="cal-weekday" aria-hidden="true">${d}</span>`).join('')}
      ${cells.join('')}
    </div>
    <button type="button" class="cal-today" data-day="${today}">Today</button>`;
  // In narrow windows, move it left just enough to fit
  const groupLeft = $('date-group').getBoundingClientRect().left;
  $('calendar').style.left = `${Math.min(0, document.documentElement.clientWidth - 12 - CALENDAR_WIDTH - groupLeft)}px`;
  $('calendar').classList.add('open');
  $('date-btn').setAttribute('aria-expanded', 'true');
  if (focusDay) $('calendar').querySelector(`.cal-day[data-day="${day}"]`).focus();
}

function closeCalendar() {
  $('calendar').classList.remove('open');
  $('date-btn').setAttribute('aria-expanded', 'false');
}
function calendarIsOpen() { return $('calendar').classList.contains('open'); }

$('date-btn').addEventListener('click', () => calendarIsOpen() ? closeCalendar() : showCalendar(selectedDay()));

$('calendar').addEventListener('click', e => {
  const button = e.target.closest('button');
  if (!button) return;
  if (button.dataset.step) {
    showCalendar(addMonths(calendarDay, Number(button.dataset.step)), { focusDay: false });
    $('calendar').querySelector(`[data-step="${button.dataset.step}"]`).focus();
    return;
  }
  const changed = button.dataset.day !== selectedDay();
  $('date-input').value = button.dataset.day;
  closeCalendar();
  $('date-btn').focus();
  if (changed) $('date-input').dispatchEvent(new Event('change'));
});

$('date-group').addEventListener('keydown', e => {
  if (!calendarIsOpen()) return;
  if (e.key === 'Escape') {
    closeCalendar();
    $('date-btn').focus();
    return;
  }
  if (!e.target.classList.contains('cal-day')) return;
  const move = {
    ArrowLeft: d => addDays(d, -1), ArrowRight: d => addDays(d, 1),
    ArrowUp: d => addDays(d, -7), ArrowDown: d => addDays(d, 7),
    Home: d => addDays(d, -weekday(d)), End: d => addDays(d, 6 - weekday(d)),
    PageUp: d => addMonths(d, -1), PageDown: d => addMonths(d, 1)
  }[e.key];
  if (!move) return;
  e.preventDefault();
  showCalendar(move(calendarDay));
});

// Close when clicking or tabbing somewhere else
document.addEventListener('pointerdown', e => {
  if (!$('date-group').contains(e.target)) closeCalendar();
}, true);
$('date-group').addEventListener('focusout', e => {
  if (e.relatedTarget && !$('date-group').contains(e.relatedTarget)) closeCalendar();
});

// Phones: open the device's date picker from anywhere on the field, not just its small icon
$('date-input').addEventListener('click', () => {
  try {
    $('date-input').showPicker();
  } catch { /* older browsers: the icon still works */ }
});

$('date-input').addEventListener('change', () => {
  snapTimeToResolved();
  updateDateButton();
  updateSunInfo();
  updateTreeColors();
  computeShadows();
  updateDayInfo();
});

// Re-query buildings only after the map is fully idle (tiles loaded)
let needsShadowRefresh = false;
map.on('movestart', () => { needsShadowRefresh = true; });
map.on('zoomstart', () => { needsShadowRefresh = true; });
map.on('idle', () => {
  updateSearchBtn();
  if (!needsShadowRefresh) return;
  needsShadowRefresh = false;
  updateSunInfo();
  updateShadows();
  updateTrees();
  fillLightRanges(); // zooming in makes building data available for the sun-time scan
});

// ─────────────────────────────────────────────────────────────
// Place search (Photon, based on OpenStreetMap), within the selected city
// ─────────────────────────────────────────────────────────────
const placeInput   = $('place-input');
const placeResults = $('place-results');
const placeClear   = $('place-clear');
let placeDebounce;
let placeQuery = 0; // ignore answers that arrive after a newer query
const PLACE_GIVE_UP_MS = 8000; // a hung geocoder shows "Search unavailable" instead of hanging

placeInput.addEventListener('input', () => {
  const q = placeInput.value.trim();
  placeClear.style.display = q ? 'block' : 'none';
  clearTimeout(placeDebounce);
  // closePlaceResults() also bumps placeQuery, so an in-flight answer to the
  // previous query can no longer reopen the dropdown with stale suggestions.
  if (q.length < 2) { closePlaceResults(); return; }
  placeDebounce = setTimeout(() => searchPlace(q), 300);
});

placeInput.addEventListener('keydown', e => {
  if (e.key === 'Escape') closePlaceResults();
  if (e.key === 'Enter') goToFirstPlace();
});

placeClear.addEventListener('click', () => {
  placeInput.value = '';
  placeClear.style.display = 'none';
  closePlaceResults();
  placeInput.focus();
});

document.addEventListener('click', e => {
  if (!$('place-search-wrap').contains(e.target)) closePlaceResults();
});

// Enter: take the first suggestion, or look it up right away if it isn't there yet
async function goToFirstPlace() {
  const q = placeInput.value.trim();
  if (q.length < 2) return;
  clearTimeout(placeDebounce);
  if (placeResults.dataset.query !== q) await searchPlace(q);
  if (placeInput.value.trim() === q) placeResults.querySelector('.place-item')?.click();
}

function closePlaceResults() {
  placeQuery++;
  placeResults.style.display = 'none';
  placeResults.innerHTML = '';
  delete placeResults.dataset.query;
}

async function searchPlace(q) {
  const query = ++placeQuery;
  const center = map.getCenter();
  const [[w, s], [e, n]] = city.bounds;
  const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=20&lang=en` +
    `&bbox=${w},${s},${e},${n}&lat=${center.lat}&lon=${center.lng}`;

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(PLACE_GIVE_UP_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { features } = await res.json();
    if (query !== placeQuery) return;
    renderPlaceResults(toPlaces(features));
    placeResults.dataset.query = q;
  } catch {
    if (query !== placeQuery) return;
    placeResults.innerHTML = '<div class="place-no-results">Search unavailable</div>';
    placeResults.style.display = 'block';
  }
}

// The box around the city includes nearby towns, so keep only places in the city itself
function toPlaces(features) {
  const seen = new Set();
  return features
    .filter(({ properties: p }) => [p.city, p.state, p.name].includes(city.name))
    .map(({ properties: p, geometry }) => {
      const address = [p.street, p.housenumber].filter(Boolean).join(' ');
      const name = p.name || address;
      const detail = [p.name && address, p.district !== city.name && p.district, p.postcode].filter(Boolean).join(', ');
      return { name, detail, lng: geometry.coordinates[0], lat: geometry.coordinates[1] };
    })
    .filter(({ name, detail }) => name && !seen.has(name + detail) && seen.add(name + detail))
    .slice(0, 6);
}

function renderPlaceResults(items) {
  if (!items.length) {
    placeResults.innerHTML = `<div class="place-no-results">No places found in ${city.name}</div>`;
    placeResults.style.display = 'block';
    return;
  }

  placeResults.innerHTML = items.map((item, i) => {
    return `<div class="place-item" data-index="${i}" tabindex="0" role="button">
      <span class="place-item-name">${escapeHtml(item.name)}</span>
      <span class="place-item-detail">${escapeHtml(item.detail)}</span>
    </div>`;
  }).join('');

  placeResults.querySelectorAll('.place-item').forEach((el, i) => {
    el.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); }
    });
    el.addEventListener('click', () => {
      const item = items[i];
      placeInput.blur(); // closes the phone keyboard
      if (phoneLayout.matches) { // show the place, not the previous results
        selectCafe(null);
        updatePanel('closed');
      }
      map.flyTo({
        center: [item.lng, item.lat],
        zoom: 15,
        duration: 1000
      });
      placeInput.value = item.name;
      placeClear.style.display = 'block';
      closePlaceResults();
    });
  });

  placeResults.style.display = 'block';
}

// ─────────────────────────────────────────────────────────────
// City
// ─────────────────────────────────────────────────────────────
const citySelect = $('city-select');
for (const [id, c] of Object.entries(CITIES)) citySelect.add(new Option(c.name, id, false, c === city));
$('city-name').textContent = city.name;

citySelect.addEventListener('change', () => {
  city = CITIES[citySelect.value];
  try { localStorage.setItem(CITY_KEY, citySelect.value); } catch { /* storage blocked */ }
  $('city-name').textContent = city.name;

  // Nothing from the previous city applies anymore; the chosen date and time stay
  clearCafes();
  updateSidebarHeader();
  statusEl.classList.add('hidden');
  venueBuildings = [];
  cloudForecast = null;
  cloudRetryAt = 0;
  placeInput.value = '';
  placeClear.style.display = 'none';
  closePlaceResults();

  map.stop();
  map.setMaxBounds(null); // or the old limits would stop the jump
  map.jumpTo({ center: city.start, zoom: startZoom() });
  map.setMaxBounds(city.bounds);
  updateSunInfo();
});

// ─────────────────────────────────────────────────────────────
// PWA — service worker for the offline app shell + installability.
// Registered on load so it never blocks first render; failures (e.g. file://)
// are logged and ignored.
// ─────────────────────────────────────────────────────────────
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(err => console.warn('[sw]', err.message));
  });
}

// ─────────────────────────────────────────────────────────────
// Install prompt (mobile). Android/Chrome: capture beforeinstallprompt and
// show our own banner whose Install button triggers the native dialog.
// iOS has no programmatic prompt: show Share → Add to Home Screen instructions.
// Shown once the user has engaged (first search or 45 s), never when already
// installed, and at most once per cooldown after a dismissal.
// ─────────────────────────────────────────────────────────────
const INSTALL_KEY = 'install-dismissed-at';
const INSTALL_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;
const INSTALL_DELAY_MS = 45 * 1000;
let deferredInstallPrompt = null;
let installArmed = false;

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}
function isIOS() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPadOS with desktop UA
}
function installDismissedRecently() {
  try { return Date.now() - Number(localStorage.getItem(INSTALL_KEY) || 0) < INSTALL_COOLDOWN_MS; }
  catch { return false; }
}
function hideInstallBanner() { $('install-banner').classList.add('hidden'); }

function maybeShowInstallBanner() {
  if (!installArmed || !phoneLayout.matches || isStandalone() || installDismissedRecently()) return;
  if (!deferredInstallPrompt && !isIOS()) return; // Android: only once the browser offers install
  if (isIOS()) {
    $('install-hint').textContent = 'Tap Share, then “Add to Home Screen”.';
    $('install-btn').classList.add('hidden');
  }
  $('install-banner').classList.remove('hidden');
}
function armInstallPrompt() {
  installArmed = true;
  maybeShowInstallBanner();
}

window.addEventListener('beforeinstallprompt', e => {
  if (!phoneLayout.matches) return; // desktop keeps the browser's own install UI
  e.preventDefault(); // replace the mini-infobar with our banner
  deferredInstallPrompt = e;
  maybeShowInstallBanner();
});
window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  hideInstallBanner();
});
$('install-btn').addEventListener('click', async () => {
  if (!deferredInstallPrompt) return;
  const promptEvent = deferredInstallPrompt;
  deferredInstallPrompt = null;
  hideInstallBanner();
  promptEvent.prompt();
  try {
    const { outcome } = await promptEvent.userChoice;
    if (outcome !== 'accepted') {
      try { localStorage.setItem(INSTALL_KEY, String(Date.now())); } catch { /* storage blocked */ }
    }
  } catch { /* ignore */ }
});
$('install-dismiss').addEventListener('click', () => {
  hideInstallBanner();
  try { localStorage.setItem(INSTALL_KEY, String(Date.now())); } catch { /* storage blocked */ }
});
setTimeout(armInstallPrompt, INSTALL_DELAY_MS);
