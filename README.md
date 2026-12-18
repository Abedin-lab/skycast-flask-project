# Skycast — Modern Weather App (Flask)

A responsive weather application with a modern glassmorphism interface, built with **Python Flask** for the backend and **vanilla HTML/CSS/JavaScript** for the frontend.

## Live demo

- Dashboard: **http://203.252.136.17:60909**
- 3D Seoul: **http://203.252.136.17:60909/3d**

(Hosted on the course server; it may only be reachable from the Konkuk campus network or VPN.)

## Features

- **Accurate forecasts** from [Open-Meteo](https://open-meteo.com). It blends high-resolution national weather models (KMA for Korea, ECMWF, NOAA, DWD and others) and picks the best one for each location.
- **Current conditions:** temperature, feels-like, humidity, dew point, wind speed, direction and gusts, UV index, visibility, pressure, cloud cover
- **Air quality:** US AQI with a color-coded category
- **24-hour forecast** with a smooth temperature chart and chance of rain
- **7-day forecast** with min/max temperature range bars
- **City search with autocomplete** (works worldwide; arrow keys + Enter; press `/` to focus)
- **"Use my location"** through browser geolocation
- **°C / °F switch**, saved between visits
- **Recent searches** saved in the browser (localStorage)
- **Dynamic theme:** the background colors and animations (rain, snow, stars) change with the weather and with day or night
- Fully **responsive** (desktop, tablet, mobile); respects "reduced motion"
- Server-side caching (10 min) and error handling
- **3D Seoul** (`/3d`): an interactive 3D model of Seoul driven by live weather (see below)

## 3D Seoul (`/3d`)

A real-time 3D city built from real map data, rendered with [three.js](https://threejs.org):

- **Real geography:** terrain elevation, the Han River and its islands, 25 district borders, major roads, railways, parks and about **72,000 buildings** from OpenStreetMap
- **Live weather in the scene:** the sky, the sun position (calculated for the current time in Seoul), clouds, rain, snow, fog and storm lightning all follow the current Open-Meteo data. You can preview any weather, time of day or season.
- **City life:**
  - ~120,000 trees that change with the seasons (cherry blossom, autumn leaves, bare branches, snow)
  - cars and Seoul's colored buses on the real road network, with rush-hour traffic levels
  - subway and rail trains on above-ground tracks, crossing 3D bridges with piers over the Han
  - cruise boats, water taxis and yachts with wakes, following a computed river centerline
  - aircraft on a circuit around Gimpo Airport with navigation lights
- **Night mode:** lit windows, glowing roads, headlights and taillights, boat and aircraft lights
- **Sun shadows** when zoomed in, plus animated water ripples
- **Interactive:** hover a district for its live temperature, click it for a full forecast card, temperature heat map, landmark fly-to, auto tour, 2D view, adjustable height exaggeration

**Fast loading:** the map data is sent gzip-compressed (6.1 MB shrinks to about 3.5 MB) and cached by the browser, so a second visit downloads almost nothing. All four data files start downloading at once, while the page's scripts load.

## Tech stack

| Layer    | Technology |
|----------|------------|
| Backend  | Python 3, Flask, Requests |
| Frontend | HTML5, CSS3 (Grid, backdrop-filter, custom properties, animations), ES6 JavaScript (Fetch API) |
| Data     | Open-Meteo Forecast, Air Quality and Geocoding APIs (free, no API key) |
| Icons    | Meteocons animated weather icons (MIT) |
| 3D       | three.js (WebGL), custom GLSL shaders, instanced rendering |
| Map data | OpenStreetMap (Overpass API), Mapzen Terrain Tiles, KOSTAT district borders |

## Project structure

```
Flask-Project/
├── app.py               # Flask server + JSON API
├── requirements.txt
├── deploy/
│   ├── deploy.sh        # one-command deploy over SSH (gunicorn + cron auto-start)
│   ├── start.sh         # starts the app on the server if it isn't running
│   ├── server.env.example  # copy to server.env: user, SSH port, app port (not committed)
│   └── skycast.service  # optional systemd service
├── scripts/
│   └── build_seoul_data.py   # one-time map data builder for the 3D page
├── templates/
│   ├── index.html       # Dashboard layout
│   └── seoul3d.html     # 3D Seoul page
└── static/
    ├── css/style.css    # Styling, themes, animations
    ├── css/seoul3d.css  # 3D page styling
    ├── data/            # generated map data (terrain, buildings, trees, roads…)
    └── js/
        ├── app.js            # Dashboard: search, rendering, chart
        ├── seoul3d.js        # 3D scene: terrain, sky, weather, buildings, UI
        └── seoul3d-life.js   # 3D city life: trees, traffic, trains, boats, planes
```

## How to run

```bash
python3 -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python app.py
```

Then open **http://127.0.0.1:5000** in your browser (and **http://127.0.0.1:5000/3d** for 3D Seoul). That is the copy running on your own computer.

The live version on the course server is at **http://203.252.136.17:60909** (3D: **http://203.252.136.17:60909/3d**). See [Live demo](#live-demo).

### Rebuilding the 3D map data (optional)

The generated files in `static/data/` are already included. To rebuild them from fresh OpenStreetMap data:

```bash
pip install -r scripts/requirements-data.txt
python scripts/build_seoul_data.py
```

The first run takes a few minutes, because it downloads from the public Overpass API, which is sometimes busy (the script retries automatically). Downloads are cached in `scripts/.cache/`.

## Deploying to a server

From a computer that can SSH into the server (campus network or VPN):

```bash
cp deploy/server.env.example deploy/server.env       # once: fill in user, host, ports
./deploy/deploy.sh                                     # uses deploy/server.env
./deploy/deploy.sh YOUR_USER@SERVER_IP          # serves on port 8000
./deploy/deploy.sh YOUR_USER@SERVER_IP 8080     # or another open port
```

The script copies the project to `~/skycast`, installs the requirements in a virtual environment, and runs it with **gunicorn** (a production web server) on `0.0.0.0:PORT`. Then open `http://SERVER_IP:PORT` and `/3d`.

- Logs: `~/skycast/error.log` and `~/skycast/access.log` on the server
- Redeploy after changes: run the same command again (it restarts the app)
- **Auto-restart:** the deploy script installs two cron entries (no sudo needed). One starts the app after a server reboot, and the other checks every 5 minutes and restarts it if it has stopped. See `crontab -l` on the server and `~/skycast/start.log`.
- With sudo you can use a systemd service instead: see `deploy/skycast.service`
- No internet on the server? The app needs outbound HTTPS access to `api.open-meteo.com` for weather data.

## API endpoints (served by Flask)

| Endpoint | Description |
|----------|-------------|
| `GET /api/weather?lat=37.54&lon=127.07&units=metric` | Current weather, 24 hours, 7 days and air quality (`units=imperial` for °F) |
| `GET /api/search?q=Seoul` | City search / autocomplete |
| `GET /api/districts` | Current weather for all 25 Seoul districts (one upstream request) |
| `GET /data/<file>` | 3D map data, gzip-compressed (about half the size) and cached by the browser |
| `GET /api/reverse?lat=..&lon=..` | Turns coordinates into a place name (for geolocation) |

## How it works

1. The browser calls the Flask API (`/api/weather`).
2. Flask requests the raw forecast and air-quality data from Open-Meteo and caches it for 10 minutes.
3. Flask converts WMO weather codes into readable descriptions, icons and themes, and returns clean JSON.
4. JavaScript renders the cards, draws the SVG temperature chart, and switches the background theme.

## Data & licences

- Map data © OpenStreetMap contributors, available under the Open Database License (ODbL)
- Elevation: Mapzen Terrain Tiles on AWS (SRTM, GMTED2010, ETOPO1)
- District boundaries: southkorea/seoul-maps (KOSTAT 2013)
- Weather: Open-Meteo (CC BY 4.0)
