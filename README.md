# Blond in the Sun

**Find a bar or cafe in the sun (or in the shade).**

Live app: **https://blondinthesun.netlify.app/**

Blond in the Sun is an interactive map that shows you which cafes and bars
currently have a sunny (or shady) spot. Pick a city, a date, and a time of
day, and the map draws the actual building shadows for that moment — then
lists nearby venues with a ☀ *in sun* or ☁ *in shade* badge, so you know
where to sit before you go.

Currently covers **Berlin**, **Paris** and **Warsaw**.

## Features

- 🗺️ Interactive map (MapLibre GL) with real building footprints and heights
- 🌗 Building shadows computed for any date and time, drawn directly on the map
- ☁️ Cloud cover taken into account — overcast skies soften the shadows
- 🔎 Venue search from OpenStreetMap (cafes, bars, restaurants) with opening hours.
  Works at any zoom: it covers ~1 km around the map center, shown as a dashed
  rectangle; sun/shade badges need zoom ≥ 14, where building data exists.
  Repeat searches are instant from a copy saved in the browser — stale copies
  refresh quietly in the background and swap in when fresh data arrives
- 🏷️ Filters: all / in sun / in shade / hide closed
- 📍 Place search and geolocation
- 📲 Installable PWA — add to home screen on Android/iOS; the app shell works
  offline (map tiles and live data need network). Mobile users get a dismissible
  install banner (native prompt on Android, Share-sheet instructions on iOS)
- 🌅 Sunrise/sunset times and a night indicator

## How it works

Everything runs client-side as static files — no build step, no backend, no
API keys. `index.html` is the page shell; the code lives in `app.js` (app
logic and state), `time.js` / `geo.js` (pure time and geometry helpers),
`util.js`, and `styles.css`, loaded as native ES modules. `manifest.webmanifest`
and `sw.js` make it an installable PWA (network-first shell caching, so online
loads are always fresh), with app icons in `icons/`. To develop locally, serve
the folder over HTTP (e.g. `python3 -m http.server`) — ES modules don't load
from `file://`.

- **Sun position** — [SunCalc](https://github.com/mourner/suncalc)
- **Building shadows** — building data from [OpenStreetMap](https://www.openstreetmap.org)
  via the [Overpass API](https://overpass-api.de), projected onto a canvas
  overlay using the sun's azimuth/elevation
- **Trees** — heights from official data: the city tree registers of
  [Berlin](https://gdi.berlin.de/geonetwork/srv/api/records/de7c3a7f-c084-38d5-9444-1e6629c92c11) and
  [Paris](https://www.data.gouv.fr/datasets/les-arbres-paris), loaded live, and Poland's
  [3D tree models](https://www.geoportal.gov.pl/pl/dane/inne-dane/modele-3d-drzew/) for Warsaw,
  converted into small files in `trees/warsaw/` by `tools/warsaw_trees.py`.
  OpenStreetMap is the backup
- **Cloud cover** — [Open-Meteo](https://open-meteo.com/)
- **Maps** — [MapLibre GL JS](https://maplibre.org/) with
  [OpenFreeMap](https://openfreemap.org/) vector tiles
- **Place search** — [Photon](https://photon.komoot.io/) geocoder
- **Opening hours** — [opening_hours.js](https://github.com/opening-hours/opening_hours.js)

Deployed on [Netlify](https://www.netlify.com/) (see `netlify.toml`).

## Tests

```sh
npm install   # once — dev-only dependencies (jsdom, suncalc)
npm test
```

This runs `tools/smoke.js` (pure-module unit tests, static integrity checks,
and the full app behaviour in jsdom with a fake map and canned network — no
real requests) and `tools/sw-test.js` (service-worker logic in a Node vm),
plus syntax checks of all JS files. A GitHub Action runs the same suite on
every push (`.github/workflows/smoke.yml`). All of this is dev-only: the site
itself has no build step and no runtime dependencies.

## Data credits

Venue and building data © [OpenStreetMap](https://www.openstreetmap.org/copyright)
contributors. Tree data: Geoportal Berlin; Ville de Paris (ODbL); Główny Urząd
Geodezji i Kartografii (CC BY 4.0, reduced to position and height). Weather data by Open-Meteo. Tiles by OpenFreeMap.
