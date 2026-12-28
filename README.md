# Blond in the Sun

**Find a bar or cafe in the sun (or in the shade).**

Live app: **https://magical-chaja-4a23fa.netlify.app/**

Blond in the Sun is an interactive map that shows you which cafes and bars
currently have a sunny (or shady) spot. Pick a city, a date, and a time of
day, and the map draws the actual building shadows for that moment — then
lists nearby venues with a ☀ *in sun* or ☁ *in shade* badge, so you know
where to sit before you go.

Currently covers **Berlin** and **Paris**.

## Features

- 🗺️ Interactive map (MapLibre GL) with real building footprints and heights
- 🌗 Building shadows computed for any date and time, drawn directly on the map
- ☁️ Cloud cover taken into account — overcast skies soften the shadows
- 🔎 Venue search from OpenStreetMap (cafes, bars, restaurants) with opening hours
- 🏷️ Filters: all / in sun / in shade / hide closed
- 📍 Place search and geolocation
- 🌅 Sunrise/sunset times and a night indicator

## How it works

Everything runs client-side in a single static `index.html` — no build step,
no backend, no API keys.

- **Sun position** — [SunCalc](https://github.com/mourner/suncalc)
- **Building shadows** — building data from [OpenStreetMap](https://www.openstreetmap.org)
  via the [Overpass API](https://overpass-api.de), projected onto a canvas
  overlay using the sun's azimuth/elevation
- **Cloud cover** — [Open-Meteo](https://open-meteo.com/)
- **Maps** — [MapLibre GL JS](https://maplibre.org/) with
  [OpenFreeMap](https://openfreemap.org/) vector tiles
- **Place search** — [Photon](https://photon.komoot.io/) geocoder
- **Opening hours** — [opening_hours.js](https://github.com/opening-hours/opening_hours.js)

Deployed on [Netlify](https://www.netlify.com/) (see `netlify.toml`).

## Data credits

Venue and building data © [OpenStreetMap](https://www.openstreetmap.org/copyright)
contributors. Weather data by Open-Meteo. Tiles by OpenFreeMap.
