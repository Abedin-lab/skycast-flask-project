"""
Skycast — a modern weather application built with Flask.

Data source: Open-Meteo (https://open-meteo.com)
  * Free, no API key required.
  * Blends high-resolution national weather models (KMA, ECMWF, NOAA GFS/HRRR,
    DWD ICON, Météo-France, JMA ...) and automatically picks the best model
    for each location, which gives very accurate local forecasts.

Run:
    pip install -r requirements.txt
    python app.py
Then open http://127.0.0.1:5000
"""

from __future__ import annotations

import gzip
import json
import mimetypes
import os
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import requests
from flask import Flask, abort, jsonify, render_template, request, send_file
from werkzeug.security import safe_join

app = Flask(__name__)

# Re-use HTTPS connections to the weather service (saves a TLS handshake per call)
http = requests.Session()
http.mount("https://", requests.adapters.HTTPAdapter(pool_connections=8, pool_maxsize=32))
# Runs the forecast and air-quality requests at the same time
_pool = ThreadPoolExecutor(max_workers=8)

FORECAST_URL = "https://api.open-meteo.com/v1/forecast"
AIR_QUALITY_URL = "https://air-quality-api.open-meteo.com/v1/air-quality"
GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search"
REVERSE_GEOCODING_URL = "https://api.bigdatacloud.net/data/reverse-geocode-client"

HTTP_TIMEOUT = 10  # seconds
CACHE_TTL = 600  # cache weather responses for 10 minutes

# --------------------------------------------------------------------------- #
# Tiny in-memory cache, so repeated requests don't hit the API every time.
# --------------------------------------------------------------------------- #
_cache: dict[str, tuple[float, Any]] = {}


def cached_get(url: str, params: dict[str, Any], ttl: int = CACHE_TTL) -> Any:
    """GET a JSON resource, re-using a cached copy if it's still fresh."""
    key = url + "?" + "&".join(f"{k}={params[k]}" for k in sorted(params))
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]

    resp = http.get(url, params=params, timeout=HTTP_TIMEOUT)
    resp.raise_for_status()
    data = resp.json()
    _cache[key] = (time.time(), data)
    return data


# --------------------------------------------------------------------------- #
# WMO weather codes -> human text, icon and background theme
# Icons: Meteocons by Bas Milius (MIT licence)
# --------------------------------------------------------------------------- #
WMO_CODES: dict[int, tuple[str, str, str, str]] = {
    # code: (description, day icon, night icon, theme)
    0: ("Clear sky", "clear-day", "clear-night", "clear"),
    1: ("Mainly clear", "clear-day", "clear-night", "clear"),
    2: ("Partly cloudy", "partly-cloudy-day", "partly-cloudy-night", "cloudy"),
    3: ("Overcast", "overcast-day", "overcast-night", "cloudy"),
    45: ("Fog", "fog-day", "fog-night", "fog"),
    48: ("Freezing fog", "fog-day", "fog-night", "fog"),
    51: ("Light drizzle", "partly-cloudy-day-drizzle", "partly-cloudy-night-drizzle", "rain"),
    53: ("Drizzle", "drizzle", "drizzle", "rain"),
    55: ("Heavy drizzle", "drizzle", "drizzle", "rain"),
    56: ("Freezing drizzle", "sleet", "sleet", "snow"),
    57: ("Heavy freezing drizzle", "sleet", "sleet", "snow"),
    61: ("Light rain", "partly-cloudy-day-rain", "partly-cloudy-night-rain", "rain"),
    63: ("Rain", "rain", "rain", "rain"),
    65: ("Heavy rain", "rain", "rain", "rain"),
    66: ("Freezing rain", "sleet", "sleet", "snow"),
    67: ("Heavy freezing rain", "sleet", "sleet", "snow"),
    71: ("Light snow", "partly-cloudy-day-snow", "partly-cloudy-night-snow", "snow"),
    73: ("Snow", "snow", "snow", "snow"),
    75: ("Heavy snow", "snow", "snow", "snow"),
    77: ("Snow grains", "snow", "snow", "snow"),
    80: ("Light showers", "partly-cloudy-day-rain", "partly-cloudy-night-rain", "rain"),
    81: ("Showers", "rain", "rain", "rain"),
    82: ("Violent showers", "rain", "rain", "storm"),
    85: ("Snow showers", "partly-cloudy-day-snow", "partly-cloudy-night-snow", "snow"),
    86: ("Heavy snow showers", "snow", "snow", "snow"),
    95: ("Thunderstorm", "thunderstorms-day", "thunderstorms-night", "storm"),
    96: ("Thunderstorm with hail", "thunderstorms-day-rain", "thunderstorms-night-rain", "storm"),
    99: ("Severe thunderstorm with hail", "hail", "hail", "storm"),
}


def describe(code: int | None, is_day: bool = True) -> dict[str, str]:
    desc, day_icon, night_icon, theme = WMO_CODES.get(
        int(code or 0), ("Unknown", "clear-day", "clear-night", "clear")
    )
    return {
        "text": desc,
        "icon": day_icon if is_day else night_icon,
        "theme": theme,
    }


def aqi_category(aqi: float | None) -> dict[str, Any] | None:
    """US AQI → label + colour."""
    if aqi is None:
        return None
    scale = [
        (50, "Good", "#4ade80"),
        (100, "Moderate", "#facc15"),
        (150, "Unhealthy for sensitive groups", "#fb923c"),
        (200, "Unhealthy", "#f87171"),
        (300, "Very unhealthy", "#c084fc"),
        (10_000, "Hazardous", "#be123c"),
    ]
    for limit, label, color in scale:
        if aqi <= limit:
            return {"value": round(aqi), "label": label, "color": color}
    return None


# --------------------------------------------------------------------------- #
# Pages
# --------------------------------------------------------------------------- #
@app.url_defaults
def static_version(endpoint: str, values: dict) -> None:
    """Add ?v=<file time> to static URLs so browsers can cache them for a long time."""
    if endpoint == "static" and "filename" in values and "v" not in values:
        f = Path(app.static_folder) / values["filename"]
        if f.is_file():
            values["v"] = int(f.stat().st_mtime)


COMPRESSIBLE = ("text/", "application/json", "application/javascript")


@app.after_request
def speed_up(resp):
    """gzip text responses and let browsers cache versioned static files."""
    if request.endpoint == "static" and request.args.get("v") and resp.status_code == 200:
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    if request.endpoint == "static" and resp.status_code == 200:
        resp.direct_passthrough = False  # let small static files be compressed too
    if (
        resp.status_code == 200
        and not resp.direct_passthrough
        and "gzip" in request.headers.get("Accept-Encoding", "")
        and resp.mimetype.startswith(COMPRESSIBLE)
        and "Content-Encoding" not in resp.headers
    ):
        body = resp.get_data()
        if len(body) > 1024:
            resp.set_data(gzip.compress(body, compresslevel=6))
            resp.headers["Content-Encoding"] = "gzip"
            resp.headers["Vary"] = "Accept-Encoding"
    return resp


@app.route("/")
def index():
    return render_template("index.html")


DATA_DIR = Path(app.static_folder) / "data"
DATA_FILES = ("seoul.json", "terrain.bin", "buildings.bin", "trees.bin")


def data_version() -> str:
    """Changes whenever the map data is rebuilt, so browsers can cache it forever."""
    stamps = [int((DATA_DIR / f).stat().st_mtime) for f in DATA_FILES if (DATA_DIR / f).exists()]
    return str(max(stamps, default=0))


@app.route("/3d")
def seoul_3d():
    """Interactive 3D Seoul driven by live weather."""
    return render_template("seoul3d.html", data_version=data_version(), data_files=DATA_FILES)


@app.route("/data/<path:name>")
def map_data(name: str):
    """
    Serve the 3D map data gzip-compressed (about half the size) with long-lived
    browser caching. The compressed copy is created on first request.
    """
    path = safe_join(str(DATA_DIR), name)
    if not path or not os.path.isfile(path) or path.endswith(".gz"):
        abort(404)
    raw = Path(path)
    gz = raw.with_name(raw.name + ".gz")
    if not gz.exists() or gz.stat().st_mtime < raw.stat().st_mtime:
        tmp = gz.with_name(f"{gz.name}.{os.getpid()}.tmp")
        tmp.write_bytes(gzip.compress(raw.read_bytes(), compresslevel=9))
        os.replace(tmp, gz)

    versioned = bool(request.args.get("v"))
    mimetype = mimetypes.guess_type(raw.name)[0] or "application/octet-stream"
    use_gzip = "gzip" in request.headers.get("Accept-Encoding", "")
    resp = send_file(gz if use_gzip else raw, mimetype=mimetype, conditional=True,
                     max_age=31_536_000 if versioned else 3600)
    if use_gzip:
        resp.headers["Content-Encoding"] = "gzip"
        resp.headers["X-Raw-Length"] = str(raw.stat().st_size)  # lets the page show real progress
    resp.headers["Vary"] = "Accept-Encoding"
    if versioned:
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return resp


# --------------------------------------------------------------------------- #
# JSON API
# --------------------------------------------------------------------------- #
@app.route("/api/search")
def search():
    """City autocomplete: /api/search?q=Seoul"""
    query = request.args.get("q", "").strip()
    if len(query) < 2:
        return jsonify([])

    try:
        data = cached_get(
            GEOCODING_URL,
            {"name": query, "count": 8, "language": "en", "format": "json"},
            ttl=86_400,
        )
    except requests.RequestException:
        return jsonify({"error": "Location search is unavailable right now."}), 502

    results = [
        {
            "name": r.get("name"),
            "region": r.get("admin1"),
            "country": r.get("country"),
            "country_code": r.get("country_code"),
            "lat": r.get("latitude"),
            "lon": r.get("longitude"),
        }
        for r in data.get("results", [])
    ]
    return jsonify(results)


@app.route("/api/reverse")
def reverse():
    """Coordinates → place name (used for 'Use my location')."""
    try:
        lat = float(request.args["lat"])
        lon = float(request.args["lon"])
    except (KeyError, ValueError):
        return jsonify({"error": "lat and lon are required"}), 400

    try:
        data = cached_get(
            REVERSE_GEOCODING_URL,
            {"latitude": round(lat, 3), "longitude": round(lon, 3), "localityLanguage": "en"},
            ttl=86_400,
        )
        name = data.get("city") or data.get("locality") or "My location"
        return jsonify(
            {
                "name": name,
                "region": data.get("principalSubdivision"),
                "country": data.get("countryName"),
            }
        )
    except requests.RequestException:
        return jsonify({"name": "My location", "region": None, "country": None})


_districts: list[dict] | None = None


def load_districts() -> list[dict]:
    """District names + centre points, produced by scripts/build_seoul_data.py."""
    global _districts
    if _districts is None:
        path = Path(app.static_folder) / "data" / "seoul.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        _districts = [
            {k: d[k] for k in ("code", "name", "name_ko", "lat", "lon")}
            for d in data["districts"]
        ]
    return _districts


@app.route("/api/districts")
def districts_weather():
    """Current weather for all 25 Seoul districts in a single upstream request."""
    try:
        districts = load_districts()
    except FileNotFoundError:
        return jsonify({"error": "Map data missing: run scripts/build_seoul_data.py"}), 500

    imperial = request.args.get("units") == "imperial"
    params = {
        "latitude": ",".join(str(d["lat"]) for d in districts),
        "longitude": ",".join(str(d["lon"]) for d in districts),
        "timezone": "Asia/Seoul",
        "temperature_unit": "fahrenheit" if imperial else "celsius",
        "wind_speed_unit": "mph" if imperial else "kmh",
        "current": "temperature_2m,apparent_temperature,relative_humidity_2m,"
                   "weather_code,is_day,wind_speed_10m,precipitation",
    }
    try:
        data = cached_get(FORECAST_URL, params)
    except requests.RequestException:
        return jsonify({"error": "Weather service is unavailable. Please try again."}), 502

    results = data if isinstance(data, list) else [data]
    out = []
    for d, res in zip(districts, results):
        cur = res["current"]
        out.append(
            {
                **d,
                "temp": cur["temperature_2m"],
                "feels_like": cur["apparent_temperature"],
                "humidity": cur["relative_humidity_2m"],
                "wind_speed": cur["wind_speed_10m"],
                "precipitation": cur["precipitation"],
                **describe(cur["weather_code"], bool(cur["is_day"])),
            }
        )
    return jsonify({"units": "°F" if imperial else "°C", "districts": out})


@app.route("/api/weather")
def weather():
    """Full forecast: /api/weather?lat=37.54&lon=127.07&units=metric"""
    try:
        lat = float(request.args["lat"])
        lon = float(request.args["lon"])
    except (KeyError, ValueError):
        return jsonify({"error": "lat and lon are required numbers"}), 400

    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return jsonify({"error": "Coordinates out of range"}), 400

    imperial = request.args.get("units") == "imperial"

    params = {
        "latitude": round(lat, 4),
        "longitude": round(lon, 4),
        "timezone": "auto",
        "forecast_days": 8,
        "temperature_unit": "fahrenheit" if imperial else "celsius",
        "wind_speed_unit": "mph" if imperial else "kmh",
        "precipitation_unit": "inch" if imperial else "mm",
        "current": ",".join(
            [
                "temperature_2m", "apparent_temperature", "relative_humidity_2m",
                "dew_point_2m", "is_day", "precipitation", "weather_code",
                "cloud_cover", "pressure_msl", "wind_speed_10m",
                "wind_direction_10m", "wind_gusts_10m", "uv_index", "visibility",
            ]
        ),
        "hourly": ",".join(
            ["temperature_2m", "weather_code", "precipitation_probability", "is_day"]
        ),
        "daily": ",".join(
            [
                "weather_code", "temperature_2m_max", "temperature_2m_min",
                "sunrise", "sunset", "uv_index_max", "precipitation_sum",
                "precipitation_probability_max", "wind_speed_10m_max",
            ]
        ),
    }

    # forecast and air quality are fetched in parallel
    aq_future = _pool.submit(
        cached_get,
        AIR_QUALITY_URL,
        {
            "latitude": params["latitude"],
            "longitude": params["longitude"],
            "timezone": "auto",
            "current": "us_aqi,pm2_5,pm10",
        },
    )
    try:
        fc = cached_get(FORECAST_URL, params)
    except requests.RequestException:
        return jsonify({"error": "Weather service is unavailable. Please try again."}), 502

    # Air quality is a nice extra — don't fail the whole request if it's down.
    try:
        aq = aq_future.result(timeout=HTTP_TIMEOUT + 2).get("current", {})
    except Exception:
        aq = {}

    cur = fc["current"]
    is_day = bool(cur.get("is_day"))

    # ---- Hourly: next 24 hours starting from the current local hour ----
    hourly = fc["hourly"]
    now_hour = cur["time"][:13] + ":00"  # "2026-12-18T07:15" -> "2026-12-18T07:00"
    start = next((i for i, t in enumerate(hourly["time"]) if t >= now_hour), 0)
    hours = []
    for i in range(start, min(start + 24, len(hourly["time"]))):
        cond = describe(hourly["weather_code"][i], bool(hourly["is_day"][i]))
        hours.append(
            {
                "time": hourly["time"][i],
                "temp": hourly["temperature_2m"][i],
                "pop": hourly["precipitation_probability"][i],
                "icon": cond["icon"],
                "text": cond["text"],
            }
        )

    # ---- Daily: 8 days (today + 7) ----
    daily = fc["daily"]
    days = []
    for i, date in enumerate(daily["time"]):
        cond = describe(daily["weather_code"][i], True)
        days.append(
            {
                "date": date,
                "min": daily["temperature_2m_min"][i],
                "max": daily["temperature_2m_max"][i],
                "pop": daily["precipitation_probability_max"][i],
                "precip": daily["precipitation_sum"][i],
                "uv": daily["uv_index_max"][i],
                "wind": daily["wind_speed_10m_max"][i],
                "sunrise": daily["sunrise"][i],
                "sunset": daily["sunset"][i],
                "icon": cond["icon"],
                "text": cond["text"],
            }
        )

    condition = describe(cur.get("weather_code"), is_day)

    return jsonify(
        {
            "location": {
                "lat": fc["latitude"],
                "lon": fc["longitude"],
                "timezone": fc["timezone"],
                "utc_offset_seconds": fc["utc_offset_seconds"],
                "elevation": fc.get("elevation"),
            },
            "units": {
                "temp": "°F" if imperial else "°C",
                "wind": "mph" if imperial else "km/h",
                "precip": "in" if imperial else "mm",
            },
            "current": {
                "time": cur["time"],
                "temp": cur["temperature_2m"],
                "feels_like": cur["apparent_temperature"],
                "humidity": cur["relative_humidity_2m"],
                "dew_point": cur["dew_point_2m"],
                "pressure": cur["pressure_msl"],
                "wind_speed": cur["wind_speed_10m"],
                "wind_gusts": cur["wind_gusts_10m"],
                "wind_dir": cur["wind_direction_10m"],
                "cloud_cover": cur["cloud_cover"],
                "precipitation": cur["precipitation"],
                "uv": cur.get("uv_index"),
                "visibility": cur.get("visibility"),
                "is_day": is_day,
                **condition,
            },
            "air_quality": {
                "aqi": aqi_category(aq.get("us_aqi")),
                "pm2_5": aq.get("pm2_5"),
                "pm10": aq.get("pm10"),
            },
            "hourly": hours,
            "daily": days,
            "fetched_at": int(time.time()),
        }
    )


if __name__ == "__main__":
    # Local development:  python app.py
    # On a server use gunicorn instead (see deploy/README.md), or set HOST=0.0.0.0
    import os

    app.run(
        host=os.environ.get("HOST", "127.0.0.1"),
        port=int(os.environ.get("PORT", "5000")),
        debug=os.environ.get("FLASK_DEBUG", "1") == "1",
    )
