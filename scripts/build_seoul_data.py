"""
Build the 3D Seoul map data used by the /3d page.

Run once (takes a few minutes; downloads public map data):
    pip install -r scripts/requirements-data.txt
    python scripts/build_seoul_data.py

Outputs (static/data/):
    terrain.bin     int16 elevation grid in metres (row-major, north row first)
    buildings.bin   building footprints + heights (see write_buildings())
    seoul.json      metadata, districts, water polygons, major roads

Sources
    * Elevation: AWS Terrain Tiles (Mapzen terrarium; SRTM/GMTED/ETOPO)
    * Buildings, water, roads: © OpenStreetMap contributors (ODbL) via Overpass API
    * District borders: southkorea/seoul-maps (KOSTAT 2013)

Coordinate system: metres on a local flat projection centred on Seoul City Hall.
    x = east, y = north.
"""

from __future__ import annotations

import io
import json
import math
import struct
import sys
import time
from pathlib import Path

import requests
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "static" / "data"
CACHE = ROOT / "scripts" / ".cache"

# Projection origin: Seoul City Hall
LAT0, LON0 = 37.5665, 126.9780
M_PER_DEG_LAT = 110_574.0
M_PER_DEG_LON = 111_320.0 * math.cos(math.radians(LAT0))

# Area covered by the terrain (Seoul + surrounding mountains)
T_SOUTH, T_NORTH, T_WEST, T_EAST = 37.36, 37.77, 126.70, 127.30
TERRAIN_CELL = 70.0  # metres per grid cell
TERRAIN_ZOOM = 12

# Area for OSM features (Seoul city limits + a margin)
B_SOUTH, B_NORTH, B_WEST, B_EAST = 37.413, 37.716, 126.734, 127.270

OVERPASS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]
HEADERS = {"User-Agent": "skycast-student-weather-project/1.0"}

DISTRICTS_URL = (
    "https://raw.githubusercontent.com/southkorea/seoul-maps/master/"
    "kostat/2013/json/seoul_municipalities_geo_simple.json"
)


def project(lon: float, lat: float) -> tuple[float, float]:
    return (lon - LON0) * M_PER_DEG_LON, (lat - LAT0) * M_PER_DEG_LAT


def log(*a):
    print(*a, flush=True)


# --------------------------------------------------------------------------- #
# Downloads (cached on disk so re-runs are fast)
# --------------------------------------------------------------------------- #
def cached_download(name: str, fetch) -> bytes:
    CACHE.mkdir(parents=True, exist_ok=True)
    path = CACHE / name
    if path.exists():
        return path.read_bytes()
    data = fetch()
    path.write_bytes(data)
    return data


class OverpassError(Exception):
    pass


def overpass(name: str, query: str, attempts: int = 12) -> dict:
    def fetch() -> bytes:
        delay = 10
        for attempt in range(attempts):
            url = OVERPASS[attempt % len(OVERPASS)]
            host = url.split("/")[2]
            try:
                r = requests.post(url, data={"data": query}, headers=HEADERS, timeout=300)
                if r.status_code == 200:
                    try:
                        data = json.loads(r.content)
                    except ValueError:
                        problem = "invalid JSON (server busy)"
                    else:
                        # Overpass reports timeouts/out-of-memory as a 'remark' with partial data
                        if "runtime error" not in data.get("remark", ""):
                            return r.content
                        problem = "incomplete result"
                else:
                    problem = f"HTTP {r.status_code}"
            except requests.RequestException as e:
                problem = type(e).__name__
            log(f"    {host} -> {problem}, retrying in {delay}s")
            time.sleep(delay)
            delay = min(delay * 2, 120)
        raise OverpassError(name)

    return json.loads(cached_download(name + ".json", fetch))


# --------------------------------------------------------------------------- #
# Terrain
# --------------------------------------------------------------------------- #
TERRAIN: dict = {}  # filled by build_terrain(); used by the river centreline and trees


def elev_at(x: float, y: float) -> float:
    t = TERRAIN
    c = min(max((x - t["xmin"]) / TERRAIN_CELL, 0), t["cols"] - 1.001)
    r = min(max((t["ymax"] - y) / TERRAIN_CELL, 0), t["rows"] - 1.001)
    c0, r0 = int(c), int(r)
    fx, fy = c - c0, r - r0
    g, w = t["grid"], t["cols"]
    i = r0 * w + c0
    return (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + w] * (1 - fx) + g[i + w + 1] * fx) * fy


def lonlat_to_pixel(lon: float, lat: float, z: int) -> tuple[float, float]:
    n = 256 * 2**z
    x = (lon + 180) / 360 * n
    s = math.sin(math.radians(lat))
    y = (0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * n
    return x, y


def build_terrain(water_polys: list[list[list[tuple[float, float]]]]):
    z = TERRAIN_ZOOM
    px0, py0 = lonlat_to_pixel(T_WEST, T_NORTH, z)
    px1, py1 = lonlat_to_pixel(T_EAST, T_SOUTH, z)
    tx0, ty0, tx1, ty1 = int(px0 // 256), int(py0 // 256), int(px1 // 256), int(py1 // 256)

    mosaic = Image.new("RGB", ((tx1 - tx0 + 1) * 256, (ty1 - ty0 + 1) * 256))
    total = (tx1 - tx0 + 1) * (ty1 - ty0 + 1)
    log(f"  terrain: {total} tiles at zoom {z}")
    for tx in range(tx0, tx1 + 1):
        for ty in range(ty0, ty1 + 1):
            url = f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{tx}/{ty}.png"
            png = cached_download(
                f"terrain_{z}_{tx}_{ty}.png",
                lambda url=url: requests.get(url, headers=HEADERS, timeout=60).content,
            )
            mosaic.paste(Image.open(io.BytesIO(png)).convert("RGB"), ((tx - tx0) * 256, (ty - ty0) * 256))

    # decode terrarium RGB → metres
    w, h = mosaic.size
    raw = mosaic.tobytes()
    elev = [0.0] * (w * h)
    for i in range(w * h):
        r, g, b = raw[3 * i], raw[3 * i + 1], raw[3 * i + 2]
        elev[i] = r * 256 + g + b / 256 - 32768

    def sample(lon: float, lat: float) -> float:
        x, y = lonlat_to_pixel(lon, lat, z)
        x -= tx0 * 256 + 0.5
        y -= ty0 * 256 + 0.5
        x0, y0 = int(x), int(y)
        fx, fy = x - x0, y - y0
        x0, y0 = max(0, min(w - 2, x0)), max(0, min(h - 2, y0))
        a = elev[y0 * w + x0]
        b = elev[y0 * w + x0 + 1]
        c = elev[(y0 + 1) * w + x0]
        d = elev[(y0 + 1) * w + x0 + 1]
        return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy

    xmin, ymin = project(T_WEST, T_SOUTH)
    xmax, ymax = project(T_EAST, T_NORTH)
    cols = int((xmax - xmin) / TERRAIN_CELL) + 1
    rows = int((ymax - ymin) / TERRAIN_CELL) + 1
    log(f"  terrain grid: {cols} x {rows}")

    grid = []
    for r in range(rows):
        y = ymax - r * TERRAIN_CELL
        lat = LAT0 + y / M_PER_DEG_LAT
        for c in range(cols):
            x = xmin + c * TERRAIN_CELL
            lon = LON0 + x / M_PER_DEG_LON
            grid.append(max(0.0, sample(lon, lat)))

    # Flatten the terrain under rivers and lakes so the water sits flat.
    mask = Image.new("L", (cols, rows), 0)
    draw = ImageDraw.Draw(mask)
    to_px = lambda p: ((p[0] - xmin) / TERRAIN_CELL, (ymax - p[1]) / TERRAIN_CELL)
    for poly in water_polys:
        draw.polygon([to_px(p) for p in poly[0]], fill=255)
        for hole in poly[1:]:
            draw.polygon([to_px(p) for p in hole], fill=0)
    soft = mask.filter(ImageFilter.GaussianBlur(1.5)).tobytes()
    hard = mask.tobytes()
    for i in range(len(grid)):
        if hard[i]:
            grid[i] = -2.0  # water bed, just below the water surface (0 m)
        elif soft[i]:
            t = soft[i] / 255  # blend banks down towards the water
            grid[i] = grid[i] * (1 - t) + 1.0 * t

    (OUT / "terrain.bin").write_bytes(struct.pack(f"<{len(grid)}h", *(round(v) for v in grid)))
    TERRAIN.update(grid=grid, cols=cols, rows=rows, xmin=xmin, ymax=ymax)
    return {
        "cols": cols,
        "rows": rows,
        "cell": TERRAIN_CELL,
        "xmin": round(xmin, 1),
        "ymax": round(ymax, 1),
        "max_elevation": round(max(grid)),
    }


# --------------------------------------------------------------------------- #
# OSM helpers
# --------------------------------------------------------------------------- #
def ring_area(ring: list[tuple[float, float]]) -> float:
    a = 0.0
    for i in range(len(ring)):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % len(ring)]
        a += x1 * y2 - x2 * y1
    return a / 2


def simplify(pts: list[tuple[float, float]], tol: float) -> list[tuple[float, float]]:
    """Douglas–Peucker line simplification (works for open lines and closed rings)."""
    if len(pts) < 3:
        return pts
    if pts[0] == pts[-1]:
        # Closed ring: split at the point farthest from the start, simplify both halves.
        k = max(range(len(pts)), key=lambda i: (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2)
        if k == 0:
            return pts[:1]
        return simplify(pts[: k + 1], tol)[:-1] + simplify(pts[k:], tol)
    (x1, y1), (x2, y2) = pts[0], pts[-1]
    dx, dy = x2 - x1, y2 - y1
    norm = math.hypot(dx, dy) or 1e-9
    idx, dmax = 0, 0.0
    for i in range(1, len(pts) - 1):
        d = abs(dy * pts[i][0] - dx * pts[i][1] + x2 * y1 - y2 * x1) / norm
        if d > dmax:
            idx, dmax = i, d
    if dmax <= tol:
        return [pts[0], pts[-1]]
    return simplify(pts[: idx + 1], tol)[:-1] + simplify(pts[idx:], tol)


def stitch_rings(ways: list[list[tuple[float, float]]]) -> list[list[tuple[float, float]]]:
    """Join open way segments end-to-end into closed rings (for multipolygons)."""
    rings, open_ = [], [list(w) for w in ways if len(w) >= 2]
    while open_:
        cur = open_.pop()
        changed = True
        while cur[0] != cur[-1] and changed:
            changed = False
            for i, w in enumerate(open_):
                if w[0] == cur[-1]:
                    cur += w[1:]
                elif w[-1] == cur[-1]:
                    cur += w[-2::-1]
                elif w[-1] == cur[0]:
                    cur = w[:-1] + cur
                elif w[0] == cur[0]:
                    cur = w[::-1][:-1] + cur
                else:
                    continue
                open_.pop(i)
                changed = True
                break
        if len(cur) >= 4 and cur[0] == cur[-1]:
            rings.append(cur)
    return rings


def point_in_ring(pt, ring) -> bool:
    x, y = pt
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i]
        xj, yj = ring[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi + 1e-12) + xi:
            inside = not inside
        j = i
    return inside


def geom_ll(geom) -> list[tuple[float, float]]:
    return [(round(p["lon"], 7), round(p["lat"], 7)) for p in geom]


def proj_ring(ring_ll, tol: float) -> list[tuple[float, float]]:
    pts = [project(lon, lat) for lon, lat in ring_ll]
    pts = simplify(pts, tol)
    return [(round(x, 1), round(y, 1)) for x, y in pts]


# --------------------------------------------------------------------------- #
# Water
# --------------------------------------------------------------------------- #
def build_water():
    bbox = f"{T_SOUTH},{T_WEST},{T_NORTH},{T_EAST}"
    q = f"""[out:json][timeout:240];
    (
      way["natural"="water"]({bbox});
      relation["natural"="water"]({bbox});
      way["waterway"="riverbank"]({bbox});
      relation["waterway"="riverbank"]({bbox});
    );
    out geom;"""
    log("  water: querying Overpass")
    data = overpass("water", q)

    polys = []  # each: [outer, hole, hole...] in projected metres
    for el in data["elements"]:
        if el["type"] == "way" and "geometry" in el:
            ring = geom_ll(el["geometry"])
            if len(ring) >= 4 and ring[0] == ring[-1]:
                polys.append([proj_ring(ring, 8)])
        elif el["type"] == "relation":
            outers = stitch_rings([geom_ll(m["geometry"]) for m in el.get("members", [])
                                   if m.get("role") == "outer" and "geometry" in m])
            inners = stitch_rings([geom_ll(m["geometry"]) for m in el.get("members", [])
                                   if m.get("role") == "inner" and "geometry" in m])
            outers = [proj_ring(r, 8) for r in outers]
            inners = [proj_ring(r, 8) for r in inners]
            for o in outers:
                holes = [i for i in inners if len(i) >= 4 and point_in_ring(i[0], o)]
                polys.append([o] + holes)

    # drop tiny ponds (< 0.5 ha) and degenerate shapes
    polys = [p for p in polys if len(p[0]) >= 4 and abs(ring_area(p[0])) > 5_000]
    log(f"  water: {len(polys)} polygons")
    return polys


# --------------------------------------------------------------------------- #
# Roads
# --------------------------------------------------------------------------- #
def build_roads():
    bbox = f"{B_SOUTH},{B_WEST},{B_NORTH},{B_EAST}"
    q = f"""[out:json][timeout:240];
    way["highway"~"^(motorway|trunk|primary)$"]({bbox});
    out geom;"""
    log("  roads: querying Overpass")
    data = overpass("roads", q)
    roads = []
    for el in data["elements"]:
        if "geometry" not in el:
            continue
        pts = proj_ring(geom_ll(el["geometry"]), 6)
        if len(pts) >= 2:
            tags = el["tags"]
            if is_tunnel(tags):
                continue
            kind = {"motorway": 0, "trunk": 1}.get(tags.get("highway"), 2)
            road = {"k": kind, "p": [c for p in pts for c in p]}
            if is_bridge(tags):
                road["b"] = 1
            roads.append(road)
    log(f"  roads: {len(roads)} polylines")
    return roads


def is_bridge(tags: dict) -> bool:
    return tags.get("bridge", "no") not in ("no", "") or tags.get("man_made") == "bridge"


def is_tunnel(tags: dict) -> bool:
    return tags.get("tunnel", "no") not in ("no", "") or tags.get("location") == "underground" \
        or tags.get("layer", "0").lstrip("-").isdigit() and int(tags.get("layer", "0")) < 0


# --------------------------------------------------------------------------- #
# Railways (above ground only: underground subway is invisible anyway)
# --------------------------------------------------------------------------- #
def build_rails():
    bbox = f"{B_SOUTH},{B_WEST},{B_NORTH},{B_EAST}"
    q = f"""[out:json][timeout:240];
    way["railway"~"^(rail|subway|light_rail)$"]({bbox});
    out geom;"""
    log("  rails: querying Overpass")
    data = overpass("rails", q)
    rails = []
    for el in data["elements"]:
        tags = el.get("tags", {})
        if "geometry" not in el or is_tunnel(tags) or tags.get("service") in ("yard", "siding", "spur", "crossover"):
            continue
        pts = proj_ring(geom_ll(el["geometry"]), 4)
        if len(pts) < 2:
            continue
        rail = {"k": 0 if tags.get("railway") == "rail" else 1, "p": [c for p in pts for c in p]}
        if is_bridge(tags):
            rail["b"] = 1
        rails.append(rail)
    log(f"  rails: {len(rails)} polylines")
    return rails


# --------------------------------------------------------------------------- #
# Parks, woods and grass
# --------------------------------------------------------------------------- #
def build_green():
    bbox = f"{B_SOUTH},{B_WEST},{B_NORTH},{B_EAST}"
    sel = ['["leisure"~"^(park|garden)$"]', '["landuse"~"^(forest|grass|recreation_ground|meadow|village_green)$"]',
           '["natural"~"^(wood|scrub)$"]']
    q = "[out:json][timeout:240];(" + "".join(f"way{f}({bbox});relation{f}({bbox});" for f in sel) + ");out geom;"
    log("  green: querying Overpass")
    data = overpass("green", q)
    polys = []
    for el in data["elements"]:
        tags = el.get("tags", {})
        wood = tags.get("natural") in ("wood", "scrub") or tags.get("landuse") == "forest"
        if el["type"] == "way" and "geometry" in el:
            ring = geom_ll(el["geometry"])
            if len(ring) >= 4 and ring[0] == ring[-1]:
                polys.append((wood, [proj_ring(ring, 6)]))
        elif el["type"] == "relation":
            outers = stitch_rings([geom_ll(m["geometry"]) for m in el.get("members", [])
                                   if m.get("role") == "outer" and "geometry" in m])
            for o in outers:
                polys.append((wood, [proj_ring(o, 6)]))
    polys = [(w, p) for w, p in polys if len(p[0]) >= 4 and abs(ring_area(p[0])) > 2_000]
    log(f"  green: {len(polys)} polygons")
    return polys


# --------------------------------------------------------------------------- #
# Han River centreline (for boats): cheapest path through the water mask that
# stays as far from the banks as possible.
# --------------------------------------------------------------------------- #
def river_centerline():
    import heapq
    t = TERRAIN
    cols, rows, g = t["cols"], t["rows"], t["grid"]
    water = [v < -1 for v in g]
    # distance (in cells) from each water cell to the nearest bank
    INF = 10**9
    dist = [0 if not w else INF for w in water]
    frontier = [i for i in range(len(g)) if not water[i]]
    d = 0
    while frontier:
        d += 1
        nxt = []
        for i in frontier:
            r, c = divmod(i, cols)
            for j in ((i - 1) if c else -1, (i + 1) if c < cols - 1 else -1, i - cols, i + cols):
                if 0 <= j < len(g) and dist[j] > d:
                    dist[j] = d
                    nxt.append(j)
        frontier = nxt

    def snap(lat, lon, radius=40):
        x, y = project(lon, lat)
        c0 = int((x - t["xmin"]) / TERRAIN_CELL)
        r0 = int((t["ymax"] - y) / TERRAIN_CELL)
        best, bi = -1, None
        for r in range(max(0, r0 - radius), min(rows, r0 + radius)):
            for c in range(max(0, c0 - radius), min(cols, c0 + radius)):
                i = r * cols + c
                if water[i] and dist[i] - 0.05 * math.hypot(r - r0, c - c0) > best:
                    best, bi = dist[i] - 0.05 * math.hypot(r - r0, c - c0), i
        return bi

    start, goal = snap(37.597, 126.795), snap(37.553, 127.195)
    if start is None or goal is None:
        log("  river: could not find the Han River in the water mask")
        return []
    cost = {start: 0.0}
    prev = {}
    pq = [(0.0, start)]
    while pq:
        cst, i = heapq.heappop(pq)
        if i == goal:
            break
        if cst > cost.get(i, INF):
            continue
        r, c = divmod(i, cols)
        for dr, dc, step in ((0, 1, 1), (0, -1, 1), (1, 0, 1), (-1, 0, 1), (1, 1, 1.414), (1, -1, 1.414), (-1, 1, 1.414), (-1, -1, 1.414)):
            rr, cc = r + dr, c + dc
            if not (0 <= rr < rows and 0 <= cc < cols):
                continue
            j = rr * cols + cc
            if not water[j]:
                continue
            nc = cst + step * (1 + 30.0 / (dist[j] ** 1.5))
            if nc < cost.get(j, INF):
                cost[j] = nc
                prev[j] = i
                heapq.heappush(pq, (nc, j))
    if goal not in prev:
        log("  river: no water path between the two ends")
        return []
    path, i = [], goal
    while i != start:
        path.append(i)
        i = prev[i]
    path.append(start)
    pts = []
    for i in reversed(path):
        r, c = divmod(i, cols)
        pts.append((t["xmin"] + c * TERRAIN_CELL, t["ymax"] - r * TERRAIN_CELL))
    # smooth, then simplify
    sm = [pts[0]] + [tuple(sum(p[k] for p in pts[max(0, i - 3):i + 4]) / len(pts[max(0, i - 3):i + 4]) for k in (0, 1))
                     for i in range(1, len(pts) - 1)] + [pts[-1]]
    sm = simplify(sm, 15)
    log(f"  river: centreline {len(sm)} points, {sum(math.dist(a, b) for a, b in zip(sm, sm[1:])) / 1000:.1f} km")
    return [round(v, 1) for p in sm for v in p]


# --------------------------------------------------------------------------- #
# Trees: scattered on mountains, in parks and along streets
# --------------------------------------------------------------------------- #
def build_trees(green, roads, rails, water, buildings):
    import random
    rnd = random.Random(42)
    cell = 10.0
    t = TERRAIN
    xmin, ymax = t["xmin"], t["ymax"]
    W = int((t["cols"] - 1) * TERRAIN_CELL / cell)
    H = int((t["rows"] - 1) * TERRAIN_CELL / cell)
    to_px = lambda p: ((p[0] - xmin) / cell, (ymax - p[1]) / cell)

    park = Image.new("L", (W, H), 0)
    dp = ImageDraw.Draw(park)
    for wood, poly in green:
        dp.polygon([to_px(p) for p in poly[0]], fill=2 if wood else 1)
    block = Image.new("L", (W, H), 0)
    db = ImageDraw.Draw(block)
    for poly in water:
        db.polygon([to_px(p) for p in poly[0]], fill=1)
    for line in roads + rails:
        f = line["p"]
        db.line([to_px((f[i], f[i + 1])) for i in range(0, len(f), 2)], fill=1, width=3 if line.get("k", 2) < 2 else 2)
    for _, pts in buildings:
        if len(pts) >= 3:
            db.polygon([to_px(p) for p in pts], fill=1)
    park_px, block_px = park.load(), block.load()

    trees = []
    target = 120_000
    tries = 0
    while len(trees) < target and tries < target * 12:
        tries += 1
        px, py = rnd.random() * (W - 1), rnd.random() * (H - 1)
        ix, iy = int(px), int(py)
        if block_px[ix, iy]:
            continue
        x, y = xmin + px * cell, ymax - py * cell
        h = elev_at(x, y)
        if h < 1:
            continue
        gx = elev_at(x + 35, y) - elev_at(x - 35, y)
        gy = elev_at(x, y + 35) - elev_at(x, y - 35)
        slope = math.hypot(gx, gy) / 70
        mountain = min(1.0, max(0.0, (h - 25) / 70) + max(0.0, (slope - 0.06) / 0.15))
        mountain *= 1 - max(0.0, (h - 640) / 200)  # rocky peaks
        pk = park_px[ix, iy]
        p = max(mountain * 0.9, 0.85 if pk == 2 else 0.45 if pk == 1 else 0.0, 0.02)
        if rnd.random() > p:
            continue
        in_forest = mountain > 0.4 or pk == 2
        r = rnd.random()
        if in_forest:
            kind = 1 if r < 0.45 else 0               # Korean red pine / oak
        else:
            kind = 2 if r < 0.3 else 1 if r < 0.45 else 0  # cherry / pine / zelkova & ginkgo
        height = {0: rnd.uniform(9, 17), 1: rnd.uniform(9, 18), 2: rnd.uniform(6, 10)}[kind]
        trees.append((x, y, kind, height))

    buf = bytearray()
    for x, y, kind, height in trees:
        buf += struct.pack("<hhBB", round(x / 2), round(y / 2), kind, min(255, round(height * 4)))
    (OUT / "trees.bin").write_bytes(bytes(buf))
    log(f"  trees: {len(trees)} ({len(buf) / 1e6:.1f} MB)")


# --------------------------------------------------------------------------- #
# Buildings
# --------------------------------------------------------------------------- #
def parse_height(tags: dict) -> float | None:
    h = tags.get("height")
    if h:
        try:
            return float(h.replace("m", "").strip())
        except ValueError:
            pass
    lv = tags.get("building:levels")
    if lv:
        try:
            return float(lv.split(";")[0]) * 3.3
        except ValueError:
            pass
    return None


def fetch_building_tile(name: str, s: float, w: float, n_: float, e: float, depth: int = 0) -> list[dict]:
    """Download one tile; if the servers keep failing, split it into 4 smaller tiles."""
    bbox = f"{s:.4f},{w:.4f},{n_:.4f},{e:.4f}"
    q = f"""[out:json][timeout:240];
    (way["building"]["building:levels"]({bbox});
     way["building"]["height"]({bbox}););
    out tags geom;"""
    try:
        return overpass(name, q, attempts=6 if depth < 2 else 12)["elements"]
    except OverpassError:
        if depth >= 2:
            sys.exit(f"Overpass failed for {name}; please run the script again later.")
        log(f"    splitting {name} into 4 smaller requests")
        ms, mw = (s + n_) / 2, (w + e) / 2
        parts = [(s, w, ms, mw), (s, mw, ms, e), (ms, w, n_, mw), (ms, mw, n_, e)]
        return [el for k, p in enumerate(parts) for el in fetch_building_tile(f"{name}_{k}", *p, depth + 1)]


def build_buildings():
    # split into tiles so each Overpass request stays small
    n = 4
    out = []
    for i in range(n):
        for j in range(n):
            s = B_SOUTH + (B_NORTH - B_SOUTH) * i / n
            nn = B_SOUTH + (B_NORTH - B_SOUTH) * (i + 1) / n
            w = B_WEST + (B_EAST - B_WEST) * j / n
            e = B_WEST + (B_EAST - B_WEST) * (j + 1) / n
            log(f"  buildings: tile {i * n + j + 1}/{n * n}")
            for el in fetch_building_tile(f"buildings_{i}_{j}", s, w, nn, e):
                geom = el.get("geometry")
                if not geom or len(geom) < 4:
                    continue
                h = parse_height(el.get("tags", {}))
                if not h or h < 2:
                    continue
                pts = [project(p["lon"], p["lat"]) for p in geom]
                if pts[0] == pts[-1]:
                    pts = pts[:-1]
                pts = simplify(pts + [pts[0]], 0.8)[:-1]
                if len(pts) < 3 or len(pts) > 255:
                    continue
                if abs(ring_area(pts + [pts[0]])) < 20:
                    continue
                out.append((el["id"], min(h, 600.0), pts))

    # de-duplicate ways that appear in two tiles
    seen, unique = set(), []
    for bid, h, pts in out:
        if bid not in seen:
            seen.add(bid)
            unique.append((h, pts))
    log(f"  buildings: {len(unique)}")
    return unique


def write_buildings(buildings):
    """
    Binary layout (little-endian), per building:
        uint16  height in decimetres
        uint8   number of points n
        n × (int16 x, int16 y)   position in units of 2 m from the origin
    """
    buf = bytearray()
    for h, pts in buildings:
        buf += struct.pack("<HB", min(65535, round(h * 10)), len(pts))
        for x, y in pts:
            buf += struct.pack("<hh", round(x / 2), round(y / 2))
    (OUT / "buildings.bin").write_bytes(bytes(buf))
    return len(buf)


# --------------------------------------------------------------------------- #
# Districts
# --------------------------------------------------------------------------- #
def build_districts():
    gj = json.loads(cached_download("districts.json",
                                    lambda: requests.get(DISTRICTS_URL, headers=HEADERS, timeout=60).content))
    districts = []
    for f in gj["features"]:
        g = f["geometry"]
        rings = g["coordinates"] if g["type"] == "Polygon" else [p[0] for p in g["coordinates"]]
        outer = max(rings, key=lambda r: abs(ring_area([project(*c) for c in r])))
        pts = [(round(x, 1), round(y, 1)) for x, y in (project(*c) for c in outer)]
        # area-weighted centroid
        a = cx = cy = 0.0
        for i in range(len(pts) - 1):
            x1, y1 = pts[i]
            x2, y2 = pts[i + 1]
            k = x1 * y2 - x2 * y1
            a += k
            cx += (x1 + x2) * k
            cy += (y1 + y2) * k
        cx, cy = cx / (3 * a), cy / (3 * a)
        lon = LON0 + cx / M_PER_DEG_LON
        lat = LAT0 + cy / M_PER_DEG_LAT
        p = f["properties"]
        districts.append({
            "code": p["code"],
            "name": p["name_eng"],
            "name_ko": p["name"],
            "center": [round(cx, 1), round(cy, 1)],
            "lat": round(lat, 4),
            "lon": round(lon, 4),
            "ring": [c for pt in pts for c in pt],
        })
    districts.sort(key=lambda d: d["name"])
    log(f"  districts: {len(districts)}")
    return districts


# --------------------------------------------------------------------------- #
def write_meta(districts, water, terrain, roads, rails, green, river):
    meta = {
        "origin": {"lat": LAT0, "lon": LON0},
        "m_per_deg": {"lat": M_PER_DEG_LAT, "lon": round(M_PER_DEG_LON, 3)},
        "terrain": terrain,
        "districts": districts,
        "water": [[[c for pt in ring for c in pt] for ring in poly] for poly in water],
        "roads": roads,
        "rails": rails,
        "green": [{"w": 1 if wood else 0, "p": [c for pt in poly[0] for c in pt]} for wood, poly in green],
        "river": river,
        "generated": time.strftime("%Y-%m-%d"),
        "attribution": "© OpenStreetMap contributors (ODbL); elevation: Mapzen Terrain Tiles; districts: KOSTAT 2013",
    }
    (OUT / "seoul.json").write_text(json.dumps(meta, separators=(",", ":")))
    log(f"  seoul.json: {(OUT / 'seoul.json').stat().st_size / 1e6:.1f} MB")


def main(with_buildings: bool = True):
    OUT.mkdir(parents=True, exist_ok=True)
    log("Districts…")
    districts = build_districts()
    log("Water…")
    water = build_water()
    log("Terrain…")
    terrain = build_terrain(water)
    log("Roads…")
    roads = build_roads()
    log("Railways…")
    rails = build_rails()
    log("Parks & woods…")
    green = build_green()
    log("River centreline…")
    river = river_centerline()
    # Write the map first, so the 3D page works even while buildings download.
    write_meta(districts, water, terrain, roads, rails, green, river)
    if with_buildings:
        log("Buildings…")
        buildings = build_buildings()
        size = write_buildings(buildings)
        log(f"  buildings.bin: {size / 1e6:.1f} MB")
        log("Trees…")
        build_trees(green, roads, rails, water, buildings)
    log("Done.")


if __name__ == "__main__":
    main(with_buildings="--no-buildings" not in sys.argv)
