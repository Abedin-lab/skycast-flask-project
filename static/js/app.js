/* =========================================================================
   Skycast — frontend logic
   Talks to the Flask JSON API (/api/search, /api/weather, /api/reverse)
   ========================================================================= */

const ICON_BASE = "https://cdn.jsdelivr.net/gh/basmilius/weather-icons/production/fill/all/";
const icon = (name) => `${ICON_BASE}${name}.svg`;

// Default: Seoul (Konkuk University)
const DEFAULT_PLACE = { name: "Seoul", region: "Seoul", country: "South Korea", lat: 37.5408, lon: 127.0793 };
const REFRESH_MS = 10 * 60 * 1000;

const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} },
};

// A place can be passed in the URL, e.g. /?lat=37.54&lon=127.08&name=Gwangjin-gu (used by the 3D page)
function placeFromUrl() {
  const q = new URLSearchParams(location.search);
  const lat = parseFloat(q.get("lat")), lon = parseFloat(q.get("lon"));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  history.replaceState(null, "", location.pathname);
  return { name: q.get("name") || "Selected place", region: q.get("region"), country: "South Korea", lat, lon };
}

const state = {
  place: placeFromUrl() || store.get("place", DEFAULT_PLACE),
  units: store.get("units", "metric"),
  recent: store.get("recent", []),
  data: null,
};

const $ = (sel) => document.querySelector(sel);
const el = {
  body: document.body,
  main: $("#main"),
  error: $("#error"),
  place: $("#place"),
  placeSub: $("#placeSub"),
  localTime: $("#localTime"),
  localDate: $("#localDate"),
  heroIcon: $("#heroIcon"),
  temp: $("#temp"),
  tempUnit: $("#tempUnit"),
  condition: $("#condition"),
  hilo: $("#hilo"),
  summary: $("#summary"),
  tiles: $("#tiles"),
  hours: $("#hours"),
  chart: $("#chart"),
  days: $("#days"),
  updated: $("#updated"),
  input: $("#searchInput"),
  suggestions: $("#suggestions"),
  locateBtn: $("#locateBtn"),
  recent: $("#recent"),
  particles: $("#particles"),
};

/* ---------------- Helpers ---------------- */
const r = (n) => (n == null ? "--" : Math.round(n));
const hhmm = (iso) => iso.slice(11, 16);
const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function dayName(dateStr, index) {
  if (index === 0) return "Today";
  if (index === 1) return "Tomorrow";
  return new Date(dateStr + "T00:00:00Z").toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
}
function shortDate(dateStr) {
  return new Date(dateStr + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}
function compassPoint(deg) {
  const dirs = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  return dirs[Math.round(deg / 22.5) % 16];
}
function uvLabel(uv) {
  if (uv < 3) return "Low";
  if (uv < 6) return "Moderate";
  if (uv < 8) return "High";
  if (uv < 11) return "Very high";
  return "Extreme";
}
function placeLabel(p) {
  return [p.region && p.region !== p.name ? p.region : null, p.country].filter(Boolean).join(", ");
}

async function api(path) {
  const res = await fetch(path);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

/* ---------------- Load weather ---------------- */
async function loadWeather(place = state.place) {
  state.place = place;
  store.set("place", place);
  el.body.classList.add("loading");
  el.error.classList.add("hidden");

  // show the last forecast for this place straight away (if under 1 hour old),
  // then replace it when the fresh one arrives
  const key = `${(+place.lat).toFixed(3)},${(+place.lon).toFixed(3)},${state.units}`;
  const last = store.get("lastWeather", null);
  if (!state.data && last && last.key === key && Date.now() - last.at < 3600e3) {
    state.data = last.data;
    try { render(last.data); } catch {}
  }

  try {
    const data = await api(`/api/weather?lat=${place.lat}&lon=${place.lon}&units=${state.units}`);
    state.data = data;
    render(data);
    store.set("lastWeather", { key, at: Date.now(), data });
    addRecent(place);
  } catch (err) {
    el.error.textContent = `⚠️ ${err.message}`;
    el.error.classList.remove("hidden");
  } finally {
    el.body.classList.remove("loading");
  }
}

/* ---------------- Rendering ---------------- */
function render(d) {
  const { current: c, daily, hourly, units } = d;
  const today = daily[0];

  // Theme + particles
  el.body.className = `theme-${c.theme} ${c.is_day ? "day" : "night"}`;
  renderParticles(c.theme, c.is_day);

  // Hero
  el.place.textContent = state.place.name;
  el.place.classList.remove("skeleton-text");
  el.placeSub.textContent = placeLabel(state.place);
  el.heroIcon.src = icon(c.icon);
  el.heroIcon.alt = c.text;
  el.temp.textContent = r(c.temp);
  el.tempUnit.textContent = units.temp;
  el.condition.textContent = c.text;
  el.hilo.textContent = `H: ${r(today.max)}°  ·  L: ${r(today.min)}°  ·  Feels like ${r(c.feels_like)}°`;
  el.summary.textContent = buildSummary(d);
  document.title = `${r(c.temp)}${units.temp} ${c.text} — ${state.place.name} · Skycast`;

  updateClock();
  el.updated.textContent = `Updated ${new Date(d.fetched_at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;

  renderTiles(d);
  renderHourly(hourly);
  renderDaily(daily, c.temp);
}

function buildSummary(d) {
  const { current: c, daily, hourly, units } = d;
  const today = daily[0];
  const parts = [`${c.text} right now with a temperature of ${r(c.temp)}${units.temp}.`];

  const wet = hourly.find((h) => h.pop >= 50);
  if (wet) {
    parts.push(`${wet.text} is likely around ${hhmm(wet.time)} (${wet.pop}% chance).`);
  } else {
    parts.push("No significant precipitation expected in the next 24 hours.");
  }

  const tomorrow = daily[1];
  if (tomorrow) {
    const diff = tomorrow.max - today.max;
    if (Math.abs(diff) >= 3) {
      parts.push(`Tomorrow will be ${diff > 0 ? "warmer" : "colder"}, with a high of ${r(tomorrow.max)}°.`);
    } else {
      parts.push(`Tomorrow looks similar: ${tomorrow.text.toLowerCase()}, high of ${r(tomorrow.max)}°.`);
    }
  }
  return parts.join(" ");
}

function renderTiles(d) {
  const { current: c, daily, units, air_quality: aq } = d;
  const today = daily[0];
  const uv = c.uv ?? today.uv ?? 0;
  const visKm = c.visibility != null ? c.visibility / 1000 : null;
  const vis = visKm == null ? "--" : state.units === "imperial" ? (visKm * 0.621).toFixed(1) : visKm.toFixed(visKm < 10 ? 1 : 0);
  const visUnit = state.units === "imperial" ? "mi" : "km";

  const tiles = [
    {
      icon: "wind", label: "Wind",
      value: `${r(c.wind_speed)}<small>${units.wind}</small>`,
      foot: `<svg class="compass" viewBox="0 0 24 24" style="transform:rotate(${c.wind_dir + 180}deg)"><path d="M12 2l5 18-5-4-5 4z" fill="currentColor"/></svg> ${compassPoint(c.wind_dir)} · gusts ${r(c.wind_gusts)}`,
    },
    {
      icon: "humidity", label: "Humidity",
      value: `${r(c.humidity)}<small>%</small>`,
      foot: `Dew point ${r(c.dew_point)}°`,
    },
    {
      icon: "uv-index", label: "UV index",
      value: `${r(uv)}<small>${uvLabel(uv)}</small>`,
      foot: `<div class="meter uv-meter"><i style="left:${Math.min(uv / 11, 1) * 100}%"></i></div>`,
    },
    aq.aqi
      ? {
          icon: "dust", label: "Air quality",
          value: `${aq.aqi.value}<small>AQI</small>`,
          foot: `<span style="color:${aq.aqi.color}">●</span> ${aq.aqi.label}`,
        }
      : { icon: "dust", label: "Air quality", value: "--", foot: "Unavailable" },
    {
      icon: "thermometer", label: "Feels like",
      value: `${r(c.feels_like)}<small>${units.temp}</small>`,
      foot: Math.abs(c.feels_like - c.temp) < 2 ? "Similar to actual" : c.feels_like < c.temp ? "Wind makes it colder" : "Humidity makes it warmer",
    },
    {
      icon: "haze", label: "Visibility",
      value: `${vis}<small>${visUnit}</small>`,
      foot: `Cloud cover ${r(c.cloud_cover)}%`,
    },
    {
      icon: "barometer", label: "Pressure",
      value: `${r(c.pressure)}<small>hPa</small>`,
      foot: c.pressure > 1020 ? "High pressure" : c.pressure < 1005 ? "Low pressure" : "Normal",
    },
    {
      icon: "sunrise", label: "Sunrise / Sunset",
      value: `${hhmm(today.sunrise)}`,
      foot: `<img src="${icon("sunset")}" alt="" style="width:20px;vertical-align:middle;margin:-4px"> Sunset ${hhmm(today.sunset)}`,
    },
  ];

  el.tiles.innerHTML = tiles
    .map(
      (t) => `
      <div class="tile">
        <div class="tile-head"><img src="${icon(t.icon)}" alt="">${t.label}</div>
        <div class="tile-value">${t.value}</div>
        <div class="tile-foot">${t.foot}</div>
      </div>`
    )
    .join("");
}

function renderHourly(hours) {
  el.hours.innerHTML = hours
    .map(
      (h, i) => `
      <div class="hour ${i === 0 ? "now" : ""}" title="${escapeHtml(h.text)}">
        <span class="t">${i === 0 ? "Now" : hhmm(h.time)}</span>
        <img src="${icon(h.icon)}" alt="${escapeHtml(h.text)}" loading="lazy">
        <span class="v">${r(h.temp)}°</span>
        <span class="p">${h.pop >= 10 ? `💧${h.pop}%` : ""}</span>
      </div>`
    )
    .join("");
  el.hours.parentElement.parentElement.scrollLeft = 0;
  renderChart(hours);
}

/* Smooth temperature curve aligned to the hour columns */
function renderChart(hours) {
  const n = hours.length;
  const W = n * 100, H = 100, pad = 18;
  const temps = hours.map((h) => h.temp);
  const min = Math.min(...temps), max = Math.max(...temps);
  const span = max - min || 1;
  const pts = temps.map((t, i) => [(i + 0.5) * 100, pad + (1 - (t - min) / span) * (H - pad * 2)]);

  // Catmull-Rom → cubic Bézier for a smooth line
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += ` C${c1[0]},${c1[1]} ${c2[0]},${c2[1]} ${p2[0]},${p2[1]}`;
  }
  const area = `${d} L${pts[n - 1][0]},${H} L${pts[0][0]},${H} Z`;

  el.chart.setAttribute("viewBox", `0 0 ${W} ${H}`);
  el.chart.innerHTML = `
    <defs>
      <linearGradient id="chartGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#fff" stop-opacity=".28"/>
        <stop offset="100%" stop-color="#fff" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <path class="chart-area" d="${area}"/>
    <path class="chart-line" d="${d}"/>`;
}

function renderDaily(days, currentTemp) {
  const lo = Math.min(...days.map((d) => d.min));
  const hi = Math.max(...days.map((d) => d.max));
  const span = hi - lo || 1;

  el.days.innerHTML = days
    .map((d, i) => {
      const left = ((d.min - lo) / span) * 100;
      const width = Math.max(((d.max - d.min) / span) * 100, 4);
      const dot = i === 0 ? `<span class="dot" style="left:${((currentTemp - lo) / span) * 100}%"></span>` : "";
      return `
      <li class="day-row" title="${escapeHtml(d.text)} · UV ${r(d.uv)} · wind ${r(d.wind)}">
        <span class="name">${dayName(d.date, i)}<small>${shortDate(d.date)}</small></span>
        <img src="${icon(d.icon)}" alt="${escapeHtml(d.text)}" loading="lazy">
        <span class="pop">${d.pop >= 10 ? `💧${d.pop}%` : ""}</span>
        <span class="range">
          <span class="lo">${r(d.min)}°</span>
          <span class="bar"><i style="left:${left}%;width:${width}%"></i>${dot}</span>
          <span class="hi">${r(d.max)}°</span>
        </span>
      </li>`;
    })
    .join("");
}

/* Background particles: rain, snow, or stars */
let lastParticles = "";
function renderParticles(theme, isDay) {
  const key = `${theme}-${isDay}`;
  if (key === lastParticles) return;
  lastParticles = key;

  let html = "";
  const rand = (a, b) => a + Math.random() * (b - a);
  if (theme === "rain" || theme === "storm") {
    for (let i = 0; i < 70; i++)
      html += `<i class="drop" style="left:${rand(0, 100)}%;animation-duration:${rand(0.6, 1.1)}s;animation-delay:${rand(-2, 0)}s;opacity:${rand(0.3, 0.8)}"></i>`;
  } else if (theme === "snow") {
    for (let i = 0; i < 60; i++) {
      const s = rand(2, 6);
      html += `<i class="flake" style="left:${rand(-10, 100)}%;width:${s}px;height:${s}px;animation-duration:${rand(7, 16)}s;animation-delay:${rand(-16, 0)}s"></i>`;
    }
  } else if (!isDay && theme === "clear") {
    for (let i = 0; i < 90; i++)
      html += `<i class="star" style="left:${rand(0, 100)}%;top:${rand(0, 70)}%;animation-duration:${rand(1.5, 4)}s;animation-delay:${rand(-4, 0)}s"></i>`;
  }
  el.particles.innerHTML = html;
}

/* Local time at the selected city */
function updateClock() {
  if (!state.data) return;
  const local = new Date(Date.now() + state.data.location.utc_offset_seconds * 1000);
  el.localTime.textContent = local.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  el.localDate.textContent = local.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });
}
setInterval(updateClock, 15 * 1000);
setInterval(() => loadWeather(), REFRESH_MS);

/* ---------------- Search with autocomplete ---------------- */
let searchTimer, searchResults = [], activeIndex = -1;

el.input.addEventListener("input", () => {
  clearTimeout(searchTimer);
  const q = el.input.value.trim();
  if (q.length < 2) { el.suggestions.innerHTML = ""; return; }
  searchTimer = setTimeout(() => runSearch(q), 250);
});

async function runSearch(q) {
  try {
    const results = await api(`/api/search?q=${encodeURIComponent(q)}`);
    if (el.input.value.trim() !== q) return; // a newer query is in progress
    searchResults = results;
    activeIndex = -1;
    el.suggestions.innerHTML = results.length
      ? results
          .map(
            (p, i) => `<li role="option" data-i="${i}">
              <span>${escapeHtml(p.name)}</span>
              <span class="sub">${escapeHtml(placeLabel(p))}</span></li>`
          )
          .join("")
      : `<li class="empty">No places found for “${escapeHtml(q)}”</li>`;
  } catch (err) {
    el.suggestions.innerHTML = `<li class="empty">${escapeHtml(err.message)}</li>`;
  }
}

function choose(i) {
  const p = searchResults[i];
  if (!p) return;
  el.input.value = "";
  el.suggestions.innerHTML = "";
  el.input.blur();
  loadWeather({ name: p.name, region: p.region, country: p.country, lat: p.lat, lon: p.lon });
}

el.suggestions.addEventListener("mousedown", (e) => {
  const li = e.target.closest("li[data-i]");
  if (li) choose(+li.dataset.i);
});

el.input.addEventListener("keydown", (e) => {
  const items = el.suggestions.querySelectorAll("li[data-i]");
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (!items.length) return;
    activeIndex = (activeIndex + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items.forEach((li, i) => li.classList.toggle("active", i === activeIndex));
  } else if (e.key === "Enter") {
    choose(activeIndex >= 0 ? activeIndex : 0);
  } else if (e.key === "Escape") {
    el.suggestions.innerHTML = "";
    el.input.blur();
  }
});
el.input.addEventListener("blur", () => setTimeout(() => (el.suggestions.innerHTML = ""), 150));

// Press "/" anywhere to focus search
document.addEventListener("keydown", (e) => {
  if (e.key === "/" && document.activeElement !== el.input) {
    e.preventDefault();
    el.input.focus();
  }
});

/* ---------------- Geolocation ---------------- */
el.locateBtn.addEventListener("click", () => {
  if (!navigator.geolocation) return alert("Geolocation is not supported by your browser.");
  el.locateBtn.classList.add("loading");
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const { latitude: lat, longitude: lon } = pos.coords;
      let info = { name: "My location", region: null, country: null };
      try { info = await api(`/api/reverse?lat=${lat}&lon=${lon}`); } catch {}
      el.locateBtn.classList.remove("loading");
      loadWeather({ ...info, lat, lon });
    },
    (err) => {
      el.locateBtn.classList.remove("loading");
      el.error.textContent = `⚠️ Couldn't get your location: ${err.message}`;
      el.error.classList.remove("hidden");
    },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 }
  );
});

/* ---------------- Units ---------------- */
document.querySelectorAll(".unit-toggle button").forEach((btn) => {
  btn.classList.toggle("active", btn.dataset.unit === state.units);
  btn.addEventListener("click", () => {
    if (btn.dataset.unit === state.units) return;
    state.units = btn.dataset.unit;
    store.set("units", state.units);
    document.querySelectorAll(".unit-toggle button").forEach((b) => b.classList.toggle("active", b === btn));
    loadWeather();
  });
});

/* ---------------- Recent places ---------------- */
function addRecent(place) {
  const same = (a, b) => Math.abs(a.lat - b.lat) < 0.01 && Math.abs(a.lon - b.lon) < 0.01;
  state.recent = [place, ...state.recent.filter((p) => !same(p, place))].slice(0, 6);
  store.set("recent", state.recent);
  renderRecent();
}

function renderRecent() {
  el.recent.innerHTML = state.recent
    .map(
      (p, i) => `<button class="chip" data-i="${i}">${escapeHtml(p.name)}<span class="x" data-remove="${i}" title="Remove">×</span></button>`
    )
    .join("");
}

el.recent.addEventListener("click", (e) => {
  const rm = e.target.closest("[data-remove]");
  if (rm) {
    e.stopPropagation();
    state.recent.splice(+rm.dataset.remove, 1);
    store.set("recent", state.recent);
    return renderRecent();
  }
  const chip = e.target.closest(".chip");
  if (chip) loadWeather(state.recent[+chip.dataset.i]);
});

/* ---------------- Start ---------------- */
renderRecent();
loadWeather();
