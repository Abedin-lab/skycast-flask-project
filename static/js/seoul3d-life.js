/* =========================================================================
   Skycast 3D Seoul — city life
   Trees, bridges, cars & buses, trains, boats on the Han River and planes
   around Gimpo Airport. Everything is placed on real OpenStreetMap data.
   ========================================================================= */
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[(Math.random() * arr.length) | 0];
const srgb = (hex) => new THREE.Color(hex);

const TIME_SCALE = 2.5; // vehicles move a little faster than real life so the city feels alive

/* ---------- small geometry helpers ---------- */
function colored(geo, hex) {
  const c = new THREE.Color(hex);
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[3 * i] = c.r; arr[3 * i + 1] = c.g; arr[3 * i + 2] = c.b; }
  geo.setAttribute("color", new THREE.BufferAttribute(arr, 3));
  return geo;
}
function flagged(geo, name, value) {
  geo.setAttribute(name, new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count).fill(value), 1));
  return geo;
}
const strip = (geo) => { geo.deleteAttribute("uv"); return geo.index ? geo.toNonIndexed() : geo; };

/** Polyline helper: cumulative length + position/direction at distance s. */
class Path {
  constructor(flat) {
    this.x = []; this.y = []; this.cum = [0];
    for (let i = 0; i < flat.length; i += 2) { this.x.push(flat[i]); this.y.push(flat[i + 1]); }
    for (let i = 1; i < this.x.length; i++) this.cum.push(this.cum[i - 1] + Math.hypot(this.x[i] - this.x[i - 1], this.y[i] - this.y[i - 1]));
    this.length = this.cum[this.cum.length - 1];
  }
  /** writes {x, y, dx, dy} into out; seg is a hint index for speed */
  at(s, out, seg = 0) {
    const c = this.cum;
    s = clamp(s, 0, this.length);
    let i = clamp(seg, 0, c.length - 2);
    while (i < c.length - 2 && c[i + 1] < s) i++;
    while (i > 0 && c[i] > s) i--;
    const L = c[i + 1] - c[i] || 1e-6, t = (s - c[i]) / L;
    out.dx = (this.x[i + 1] - this.x[i]) / L;
    out.dy = (this.y[i + 1] - this.y[i]) / L;
    out.x = this.x[i] + (this.x[i + 1] - this.x[i]) * t;
    out.y = this.y[i] + (this.y[i + 1] - this.y[i]) * t;
    out.seg = i;
    return out;
  }
}

/** Fast matrix for "object at (x,y,z) facing (fx,fz) in the ground plane, scaled (sx,sy,sz)". Local +X = forward. */
function setYawMatrix(e, o, x, y, z, fx, fz, sx, sy, sz) {
  e[o] = fx * sx; e[o + 1] = 0; e[o + 2] = fz * sx; e[o + 3] = 0;
  e[o + 4] = 0; e[o + 5] = sy; e[o + 6] = 0; e[o + 7] = 0;
  e[o + 8] = -fz * sz; e[o + 9] = 0; e[o + 10] = fx * sz; e[o + 11] = 0;
  e[o + 12] = x; e[o + 13] = y; e[o + 14] = z; e[o + 15] = 1;
}

/** Glowing dots (headlights, boat lights, aircraft strobes) drawn at a fixed pixel size. */
class Lights {
  constructor(scene, count, sprite, size) {
    this.pos = new Float32Array(count * 3);
    this.col = new Float32Array(count * 3);
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(this.pos, 3));
    g.setAttribute("color", new THREE.BufferAttribute(this.col, 3));
    this.mat = new THREE.PointsMaterial({
      size: size * Math.min(devicePixelRatio, 2), sizeAttenuation: false, map: sprite, vertexColors: true,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0,
    });
    this.points = new THREE.Points(g, this.mat);
    this.points.frustumCulled = false;
    this.geo = g;
    this.n = 0;
    scene.add(this.points);
  }
  begin() { this.n = 0; }
  add(x, y, z, r, g, b) {
    const i = this.n++;
    this.pos[3 * i] = x; this.pos[3 * i + 1] = y; this.pos[3 * i + 2] = z;
    this.col[3 * i] = r; this.col[3 * i + 1] = g; this.col[3 * i + 2] = b;
  }
  end() {
    this.geo.setDrawRange(0, this.n);
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.color.needsUpdate = true;
  }
}

/** Standard material whose vertices are lifted by aBase × vertical exaggeration. */
function exagInject(sh, shared) {
  sh.uniforms.uExag = shared.uExag;
  sh.vertexShader = sh.vertexShader
    .replace("#include <common>", "#include <common>\nattribute float aBase; uniform float uExag;")
    .replace("#include <begin_vertex>", "#include <begin_vertex>\ntransformed.y += aBase * uExag;");
}

/* =========================================================================
   createLife(ctx) — builds everything and returns an update() for the frame loop
   ========================================================================= */
export async function createLife(ctx) {
  const { scene, meta, elevAt, shared, toXY, sprite, setLoad } = ctx;
  const state = { exag: shared.uExag.value };
  const groundY = (x, y) => Math.max(elevAt(x, y), 0) * state.exag;

  /* ===================== Bridges ===================== */
  const bridgeLines = [];
  for (const r of meta.roads) if (r.b) bridgeLines.push({ line: r, w: [26, 21, 16][r.k] });
  for (const r of meta.rails || []) if (r.b) bridgeLines.push({ line: r, w: 11 });
  const CLEAR = 8, THICK = 2.4; // metres above the deck base, deck thickness
  {
    const P = [], N = [], B = [];
    const quad = (a, b, c, d, n, ba, bb, bc, bd) => {
      for (const [v, bs] of [[a, ba], [b, bb], [c, bc], [a, ba], [c, bc], [d, bd]]) { P.push(...v); N.push(...n); B.push(bs); }
    };
    for (const { line, w } of bridgeLines) {
      const f = line.p, n = f.length / 2;
      // the deck slopes from one abutment to the other
      let total = 0;
      for (let i = 0; i < n - 1; i++) total += Math.hypot(f[2 * i + 2] - f[2 * i], f[2 * i + 3] - f[2 * i + 1]);
      line.deck0 = Math.max(elevAt(f[0], f[1]), 2);
      line.deck1 = Math.max(elevAt(f[f.length - 2], f[f.length - 1]), 2);
      line.len = total || 1;
      const deckAt = (d) => line.deck0 + (line.deck1 - line.deck0) * clamp(d / line.len, 0, 1);
      let acc = 0;
      for (let i = 0; i < n - 1; i++) {
        const x0 = f[2 * i], y0 = f[2 * i + 1], x1 = f[2 * i + 2], y1 = f[2 * i + 3];
        const L = Math.hypot(x1 - x0, y1 - y0) || 1e-6, dx = (x1 - x0) / L, dy = (y1 - y0) / L;
        const d0 = deckAt(acc), d1 = deckAt(acc + L);
        const px = -dy * w / 2, py = dx * w / 2; // left side (xy space)
        const T = CLEAR, Bt = CLEAR - THICK;
        const A = [x0 + px, T, -(y0 + py)], Bv = [x1 + px, T, -(y1 + py)], C = [x1 - px, T, -(y1 - py)], D = [x0 - px, T, -(y0 - py)];
        quad(D, C, Bv, A, [0, 1, 0], d0, d1, d1, d0); // top (CCW from above)
        const A2 = [A[0], Bt, A[2]], B2 = [Bv[0], Bt, Bv[2]], C2 = [C[0], Bt, C[2]], D2 = [D[0], Bt, D[2]];
        quad(A, Bv, B2, A2, [-dy, 0, -dx], d0, d1, d1, d0); // left side
        quad(C, D, D2, C2, [dy, 0, dx], d1, d0, d0, d1);    // right side
        quad(D2, A2, B2, C2, [0, -1, 0], d0, d0, d1, d1);   // underside
        // piers where the ground falls away (river, valleys)
        for (let s = (70 - acc % 70); s < L; s += 70) {
          const cx = x0 + dx * s, cy = y0 + dy * s;
          const deck = deckAt(acc + s);
          if (elevAt(cx, cy) > deck - 4) continue;
          const r = Math.min(w * 0.22, 3.5);
          const corners = [[cx - r, cy - r], [cx + r, cy - r], [cx + r, cy + r], [cx - r, cy + r]];
          for (let k = 0; k < 4; k++) {
            const [ax, ay] = corners[k], [bx, by] = corners[(k + 1) % 4];
            const nx = (by - ay) / (2 * r), ny = -(bx - ax) / (2 * r);
            quad([ax, -4, -ay], [bx, -4, -by], [bx, Bt, -by], [ax, Bt, -ay], [nx, 0, -ny], 0, 0, deck, deck);
          }
        }
        acc += L;
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(P, 3));
    g.setAttribute("normal", new THREE.Float32BufferAttribute(N, 3));
    g.setAttribute("aBase", new THREE.Float32BufferAttribute(B, 1));
    const mat = new THREE.MeshStandardMaterial({ color: 0xb9bcc0, roughness: 0.8 });
    mat.onBeforeCompile = (sh) => exagInject(sh, shared);
    const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    depth.onBeforeCompile = (sh) => exagInject(sh, shared);
    var bridges = new THREE.Mesh(g, mat);
    bridges.customDepthMaterial = depth;
    bridges.castShadow = bridges.receiveShadow = true;
    bridges.frustumCulled = false;
    scene.add(bridges);
  }
  // height of a road/rail at distance s along it (bridge decks slope between their ends)
  const lineY = (line, x, y, s) => line.b
    ? (line.deck0 + (line.deck1 - line.deck0) * clamp(s / line.len, 0, 1)) * state.exag + CLEAR
    : groundY(x, y) + 0.3;

  /* ===================== Trees ===================== */
  setLoad?.("Planting trees…");
  const treeBuf = await (ctx.treesP || fetch("/static/data/trees.bin").then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null));
  const treeData = [];
  if (treeBuf) {
    const dv = new DataView(treeBuf);
    for (let o = 0; o + 6 <= treeBuf.byteLength; o += 6) {
      treeData.push({ x: dv.getInt16(o, true) * 2, y: dv.getInt16(o + 2, true) * 2, kind: dv.getUint8(o + 4), h: dv.getUint8(o + 5) / 4, r: Math.random() });
    }
  }
  const trunk = (h) => flagged(colored(strip(new THREE.CylinderGeometry(0.12, 0.18, h, 5, 1, true).translate(0, h / 2, 0)), "#fff"), "aTrunk", 1);
  const crown = (geo) => flagged(colored(strip(geo), "#fff"), "aTrunk", 0);
  const TREE_GEO = [
    mergeGeometries([trunk(0.45), crown(new THREE.IcosahedronGeometry(0.36, 0).scale(1, 0.9, 1).translate(0, 0.62, 0))]), // broadleaf
    mergeGeometries([trunk(0.3), crown(new THREE.ConeGeometry(0.28, 0.8, 7).translate(0, 0.6, 0))]),                       // pine
    mergeGeometries([trunk(0.4), crown(new THREE.IcosahedronGeometry(0.42, 0).scale(1, 0.75, 1).translate(0, 0.62, 0))]),  // cherry
  ];
  const treeMat = new THREE.MeshStandardMaterial({ roughness: 0.9, flatShading: true });
  treeMat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float aTrunk;")
      .replace("#include <color_vertex>", "#include <color_vertex>\nvColor = mix(vColor, vec3(0.13, 0.09, 0.06), aTrunk);");
  };
  // Trees are grouped in square chunks so far-away chunks can be hidden
  const CHUNK = 6000;
  const chunks = new Map();
  for (const t of treeData) {
    const key = `${Math.floor(t.x / CHUNK)},${Math.floor(t.y / CHUNK)},${t.kind}`;
    if (!chunks.has(key)) chunks.set(key, []);
    chunks.get(key).push(t);
  }
  const treeMeshes = [];
  for (const [key, list] of chunks) {
    const kind = +key.split(",")[2];
    const m = new THREE.InstancedMesh(TREE_GEO[kind], treeMat, list.length);
    m.userData = { list, cx: (Math.floor(list[0].x / CHUNK) + 0.5) * CHUNK, cy: (Math.floor(list[0].y / CHUNK) + 0.5) * CHUNK, kind };
    m.castShadow = true;
    m.receiveShadow = true;
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(list.length * 3), 3);
    treeMeshes.push(m);
    scene.add(m);
  }
  let treeScaleWinter = 1;
  function placeTrees() {
    for (const m of treeMeshes) {
      const e = m.instanceMatrix.array;
      m.userData.list.forEach((t, i) => {
        const h = t.h * (m.userData.kind !== 1 ? treeScaleWinter : 1);
        const w = h * (m.userData.kind === 1 ? 0.85 : 1.05);
        setYawMatrix(e, i * 16, t.x, groundY(t.x, t.y) - 0.5, -t.y, Math.cos(t.r * 6.28), Math.sin(t.r * 6.28), w, h, w);
      });
      m.instanceMatrix.needsUpdate = true;
      m.computeBoundingSphere();
    }
  }
  const SEASON_COLORS = {
    spring: { 0: ["#7fb24a", "#93c15a", "#6ea33f"], 1: ["#2c5a2e", "#355f30"], 2: ["#f6c6d6", "#f9d5e1", "#efb3c8", "#f3f0f2"] },
    summer: { 0: ["#3f7a2c", "#4b8733", "#356b27"], 1: ["#24502a", "#2d5a2c"], 2: ["#4a8a35", "#3f7d2e"] },
    autumn: { 0: ["#d9821f", "#c24a1c", "#e5b62a", "#9c5a26", "#f0c63a"], 1: ["#2a5229", "#33582c"], 2: ["#c8461f", "#d9732a", "#a83a1e"] },
    winter: { 0: ["#9c8d7b", "#a89884", "#8e7f6e"], 1: ["#3f6440", "#4a6d45"], 2: ["#9a8a7c", "#a6978a"] },
  };
  let treeLook = "";
  function colorTrees(season, snow) {
    const key = `${season}-${snow}`;
    if (key === treeLook) return;
    treeLook = key;
    const newScale = season === "winter" ? 0.82 : 1;
    const c = new THREE.Color(), white = new THREE.Color(1, 1, 1);
    for (const m of treeMeshes) {
      const pal = SEASON_COLORS[season][m.userData.kind].map(srgb);
      m.userData.list.forEach((t, i) => {
        c.copy(pal[(t.r * 997) % pal.length | 0]).multiplyScalar(0.85 + ((t.r * 7919) % 1) * 0.3);
        if (snow) c.lerp(white, m.userData.kind === 1 ? 0.45 : 0.6);
        m.setColorAt(i, c);
      });
      m.instanceColor.needsUpdate = true;
    }
    if (newScale !== treeScaleWinter) { treeScaleWinter = newScale; placeTrees(); }
  }
  placeTrees();

  /* ===================== Cars & buses ===================== */
  const carGeo = mergeGeometries([
    colored(strip(new THREE.BoxGeometry(1, 0.5, 1).translate(0, 0.25, 0)), "#ffffff"),
    colored(strip(new THREE.BoxGeometry(0.55, 0.42, 0.88).translate(-0.06, 0.71, 0)), "#1b2129"),
  ]);
  const MAX_CARS = 3500;
  const carMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.3 });
  const cars = new THREE.InstancedMesh(carGeo, carMat, MAX_CARS);
  cars.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  cars.frustumCulled = false;
  cars.castShadow = true;
  scene.add(cars);

  const roads = meta.roads.map((r) => {
    const path = new Path(r.p);
    return { r, path, cx: path.x[path.x.length >> 1], cy: path.y[path.y.length >> 1] };
  }).filter((x) => x.path.length > 60);
  // Traffic is concentrated around where the camera looks, so nearby streets look busy.
  // Bigger roads get more cars.
  let near = roads, wsum = [], acc = 0;
  const view = { x: 0, y: 0, R: 1e9 };
  function setView(x, y, R) {
    if (Math.hypot(x - view.x, y - view.y) < R * 0.25 && Math.abs(R - view.R) < R * 0.3) return false;
    Object.assign(view, { x, y, R });
    near = roads.filter((rd) => Math.hypot(rd.cx - x, rd.cy - y) < R);
    if (near.length < 20) near = roads;
    wsum = []; acc = 0;
    for (const rd of near) { acc += rd.path.length * [3, 2, 1][rd.r.k]; wsum.push(acc); }
    return true;
  }
  setView(0, 0, 1e9);
  const pickRoad = () => {
    const v = Math.random() * acc;
    let lo = 0, hi = wsum.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; wsum[mid] < v ? (lo = mid + 1) : (hi = mid); }
    return near[lo];
  };
  const CAR_COLORS = ["#f4f4f4", "#f4f4f4", "#1d1f22", "#1d1f22", "#9aa1a8", "#9aa1a8", "#5b6168", "#1e3a8a", "#8b1a1a", "#c9c3b5"].map(srgb);
  const BUS_COLORS = ["#2f9e44", "#2f9e44", "#2563eb", "#2563eb", "#dc2626", "#eab308"].map(srgb); // Seoul: green, blue, red, yellow buses
  const vehicles = [];
  const spawnCar = (v) => {
    const rd = pickRoad();
    v.road = rd;
    v.dir = Math.random() < 0.5 ? 1 : -1;
    v.s = v.dir > 0 ? rand(0, rd.path.length * 0.5) : rand(rd.path.length * 0.5, rd.path.length);
    v.speed = [24, 17, 12][rd.r.k] * rand(0.75, 1.15) * TIME_SCALE;
    v.lane = rd.r.k === 2 ? 2 : 2 + ((Math.random() * 3) | 0) * 3.4;
    v.seg = 0;
  };
  for (let i = 0; i < MAX_CARS; i++) {
    const bus = Math.random() < 0.07;
    const v = { bus, len: bus ? 11 : rand(4.2, 5), wid: bus ? 2.5 : 1.85, hgt: bus ? 3.1 : rand(1.4, 1.7) };
    spawnCar(v);
    cars.setColorAt(i, pick(bus ? BUS_COLORS : CAR_COLORS));
    vehicles.push(v);
  }
  cars.instanceColor.needsUpdate = true;

  /* ===================== Trains ===================== */
  const rails = (meta.rails || []).map((r) => ({ r, path: new Path(r.p) })).filter((x) => x.path.length > 400);
  const LINE_COLORS = ["#0052A4", "#00A84D", "#EF7C1C", "#00A5DE", "#996CAC", "#CD7C2F", "#747F00", "#E6186C", "#BDB092", "#77C4A3"].map(srgb);
  const N_TRAINS = rails.length ? 36 : 0, CARS_PER_TRAIN = 6, CAR_LEN = 20;
  const trainGeo = mergeGeometries([
    colored(strip(new THREE.BoxGeometry(1, 0.62, 1).translate(0, 0.31, 0)), "#d9dde2"),
    colored(strip(new THREE.BoxGeometry(0.96, 0.22, 1.02).translate(0, 0.5, 0)), "#28303a"),
    colored(strip(new THREE.BoxGeometry(1.0, 0.08, 1.03).translate(0, 0.2, 0)), "#ffffff"),
  ]);
  const trainMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.4, metalness: 0.5, emissive: 0xffd9a0, emissiveIntensity: 0 });
  const trainMesh = new THREE.InstancedMesh(trainGeo, trainMat, Math.max(1, N_TRAINS * CARS_PER_TRAIN));
  trainMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  trainMesh.frustumCulled = false;
  trainMesh.castShadow = true;
  scene.add(trainMesh);
  const trains = [];
  const spawnTrain = (t) => {
    t.rail = pick(rails);
    t.dir = Math.random() < 0.5 ? 1 : -1;
    t.s = t.dir > 0 ? CAR_LEN * CARS_PER_TRAIN : t.rail.path.length - CAR_LEN * CARS_PER_TRAIN;
    t.s += rand(0, Math.max(0, t.rail.path.length - 2 * CAR_LEN * CARS_PER_TRAIN)) * t.dir;
    t.speed = (t.rail.r.k === 0 ? 28 : 18) * TIME_SCALE * rand(0.85, 1.1);
  };
  for (let i = 0; i < N_TRAINS; i++) {
    const t = { color: pick(LINE_COLORS) };
    spawnTrain(t);
    trains.push(t);
    for (let k = 0; k < CARS_PER_TRAIN; k++) trainMesh.setColorAt(i * CARS_PER_TRAIN + k, t.color.clone().lerp(new THREE.Color(1, 1, 1), 0.35));
  }
  if (trainMesh.instanceColor) trainMesh.instanceColor.needsUpdate = true;

  /* ===================== Boats on the Han ===================== */
  const river = meta.river && meta.river.length >= 4 ? new Path(meta.river) : null;
  const hullShape = new THREE.Shape();
  hullShape.moveTo(-0.5, -0.5); hullShape.lineTo(0.22, -0.5);
  hullShape.quadraticCurveTo(0.5, -0.32, 0.5, 0); hullShape.quadraticCurveTo(0.5, 0.32, 0.22, 0.5);
  hullShape.lineTo(-0.5, 0.5); hullShape.closePath();
  const hull = new THREE.ExtrudeGeometry(hullShape, { depth: 1, bevelEnabled: false, curveSegments: 6 });
  hull.rotateX(-Math.PI / 2).translate(0, -0.45, 0);
  const boatGeo = mergeGeometries([
    colored(strip(hull), "#ffffff"),
    colored(strip(new THREE.BoxGeometry(0.55, 0.9, 0.78).translate(-0.08, 1.0, 0)), "#e8eef4"),
    colored(strip(new THREE.BoxGeometry(0.56, 0.32, 0.8).translate(-0.08, 1.05, 0)), "#25303c"),
  ]);
  const BOAT_TYPES = [
    { name: "cruise", L: 52, W: 12, H: 3.2, speed: 5, colors: ["#ffffff", "#f1f5f9"], n: 7 },
    { name: "taxi", L: 12, W: 3.6, H: 1.4, speed: 11, colors: ["#facc15", "#f59e0b"], n: 8 },
    { name: "yacht", L: 15, W: 4.4, H: 1.8, speed: 8, colors: ["#ffffff", "#e2e8f0", "#1e3a8a"], n: 9 },
    { name: "work", L: 32, W: 8.5, H: 2.2, speed: 3, colors: ["#8b3a2b", "#475569"], n: 4 },
  ];
  const boats = [];
  if (river) for (const type of BOAT_TYPES) for (let i = 0; i < type.n; i++) {
    boats.push({ type, s: rand(0, river.length), dir: Math.random() < 0.5 ? 1 : -1, off: rand(-230, 230), color: srgb(pick(type.colors)), seg: 0 });
  }
  const boatMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, emissive: 0xfff1c9, emissiveIntensity: 0 });
  const boatMesh = new THREE.InstancedMesh(boatGeo, boatMat, Math.max(1, boats.length));
  boatMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  boatMesh.frustumCulled = false;
  boatMesh.castShadow = true;
  boats.forEach((b, i) => boatMesh.setColorAt(i, b.color));
  if (boatMesh.instanceColor) boatMesh.instanceColor.needsUpdate = true;
  scene.add(boatMesh);
  // wakes: a soft white V behind each boat
  const wakeTex = (() => {
    const c = Object.assign(document.createElement("canvas"), { width: 128, height: 64 });
    const x = c.getContext("2d");
    const g = x.createLinearGradient(0, 0, 128, 0);
    g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.75, "rgba(255,255,255,.55)"); g.addColorStop(1, "rgba(255,255,255,.9)");
    x.fillStyle = g; x.fillRect(0, 0, 128, 64);
    x.globalCompositeOperation = "destination-in";
    const v = x.createLinearGradient(0, 0, 0, 64);
    v.addColorStop(0, "rgba(0,0,0,1)"); v.addColorStop(0.3, "rgba(0,0,0,.15)"); v.addColorStop(0.5, "rgba(0,0,0,0)");
    v.addColorStop(0.7, "rgba(0,0,0,.15)"); v.addColorStop(1, "rgba(0,0,0,1)");
    x.fillStyle = v; x.fillRect(0, 0, 128, 64);
    return new THREE.CanvasTexture(c);
  })();
  const wakeGeo = new THREE.BufferGeometry();
  wakeGeo.setAttribute("position", new THREE.Float32BufferAttribute([-6, 0, -2.2, -0.45, 0, -0.5, -0.45, 0, 0.5, -6, 0, -2.2, -0.45, 0, 0.5, -6, 0, 2.2], 3));
  wakeGeo.setAttribute("uv", new THREE.Float32BufferAttribute([0, 0, 1, 0.38, 1, 0.62, 0, 0, 1, 0.62, 0, 1], 2));
  const wakeMat = new THREE.MeshBasicMaterial({ map: wakeTex, transparent: true, depthWrite: false, opacity: 0.6, side: THREE.DoubleSide });
  const wakes = new THREE.InstancedMesh(wakeGeo, wakeMat, Math.max(1, boats.length));
  wakes.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  wakes.frustumCulled = false;
  scene.add(wakes);

  /* ===================== Planes around Gimpo Airport ===================== */
  const planeGeo = mergeGeometries([
    strip(new THREE.CylinderGeometry(1.9, 1.9, 34, 10).rotateX(Math.PI / 2)),
    strip(new THREE.ConeGeometry(1.9, 5, 10).rotateX(Math.PI / 2).translate(0, 0, 19.5)),
    strip(new THREE.ConeGeometry(1.9, 5, 10).rotateX(-Math.PI / 2).translate(0, 0.6, -19.5)),
    strip(new THREE.BoxGeometry(34, 0.5, 5.5).translate(0, -0.6, 1)),
    strip(new THREE.BoxGeometry(12, 0.35, 3).translate(0, 0.8, -18)),
    strip(new THREE.BoxGeometry(0.4, 7, 4.5).translate(0, 4.5, -18.5)),
    strip(new THREE.CylinderGeometry(1.1, 1.1, 4.5, 8).rotateX(Math.PI / 2).translate(-7, -1.8, 3)),
    strip(new THREE.CylinderGeometry(1.1, 1.1, 4.5, 8).rotateX(Math.PI / 2).translate(7, -1.8, 3)),
  ]);
  const planeMat = new THREE.MeshStandardMaterial({ color: 0xf3f5f8, roughness: 0.35, metalness: 0.2 });
  const [gx, gy] = toXY(37.5583, 126.7906); // Gimpo airport
  const u = [Math.sin((320 * Math.PI) / 180), Math.cos((320 * Math.PI) / 180)]; // runway 32 heading (north-west)
  const rt = [u[1], -u[0]];                                                    // to its right (north-east)
  const P = (a, b, alt) => new THREE.Vector3(gx + u[0] * a + rt[0] * b, alt, -(gy + u[1] * a + rt[1] * b));
  const circuit = new THREE.CatmullRomCurve3([
    P(-17000, 0, 1100), P(-8000, 0, 480), P(-2200, 0, 30), P(-1500, 0, 6), P(700, 0, 6), P(1800, 0, 60),
    P(6500, 0, 600), P(11000, 5000, 1300), P(5000, 16000, 1900), P(-9000, 22000, 2100), P(-21000, 9000, 1600),
  ], true, "centripetal");
  const circuitLen = circuit.getLength();
  const planes = [];
  for (let i = 0; i < 4; i++) {
    const mesh = new THREE.Mesh(planeGeo, planeMat);
    mesh.castShadow = true;
    scene.add(mesh);
    planes.push({ mesh, t: i / 4 });
  }

  /* ===================== Lights at night ===================== */
  const carLights = new Lights(scene, MAX_CARS * 2, sprite, 2.6);
  const boatLights = new Lights(scene, boats.length * 2 + 8, sprite, 3.2);
  const planeLights = new Lights(scene, planes.length * 3 + 2, sprite, 4.5);

  /* ===================== Visibility toggles ===================== */
  const layers = { trees: true, traffic: true, water: true };
  function setLayer(name, on) {
    layers[name] = on;
    if (name === "traffic") { cars.visible = trainMesh.visible = carLights.points.visible = on; }
    if (name === "water") {
      boatMesh.visible = wakes.visible = boatLights.points.visible = on;
      for (const p of planes) p.mesh.visible = on;
      planeLights.points.visible = on;
    }
  }

  /* ===================== Per-frame update ===================== */
  const tmp = {}, tmp2 = {}, v3 = new THREE.Vector3(), q = new THREE.Vector3();
  function update(dt, time, info) {
    const { camera, night, hourKST, season, snow, reduceMotion, target, viewDist } = info;
    const viewChanged = setView(target.x, -target.z, clamp(viewDist * 1.4, 2500, 14000));
    const step = reduceMotion ? 0 : dt;
    if (shared.uExag.value !== state.exag) { state.exag = shared.uExag.value; placeTrees(); }
    colorTrees(season, snow);

    // trees: only draw chunks near the camera (far away they are too small to see)
    const camX = camera.position.x, camY = -camera.position.z;
    const camH = camera.position.y;
    for (const m of treeMeshes) {
      const d = Math.hypot(m.userData.cx - camX, m.userData.cy - camY);
      m.visible = layers.trees && d < 14000 + camH * 0.6 && camH < 26000;
    }

    // ---- traffic: busier at rush hour, quiet at night ----
    const pk = (c, w) => Math.exp(-((hourKST - c) ** 2) / (2 * w * w));
    const level = clamp(0.12 + 0.5 * smooth(5, 8, hourKST) * (1 - smooth(22, 24.5, hourKST)) + 0.4 * pk(8, 1.3) + 0.4 * pk(18.5, 1.6), 0.08, 1);
    const active = Math.round(MAX_CARS * level);
    if (layers.traffic) {
      const e = cars.instanceMatrix.array;
      carLights.begin();
      for (let i = 0; i < active; i++) {
        const v = vehicles[i];
        v.s += v.speed * step * v.dir;
        if (v.s < 0 || v.s > v.road.path.length) spawnCar(v);
        else if (viewChanged && Math.hypot(v.road.cx - view.x, v.road.cy - view.y) > view.R * 1.5) spawnCar(v);
        const p = v.road.path.at(v.s, tmp, v.seg);
        v.seg = p.seg;
        const fx = p.dx * v.dir, fy = p.dy * v.dir;
        const x = p.x + fy * v.lane, y = p.y - fx * v.lane; // keep right (Korea drives on the right)
        const z = lineY(v.road.r, x, y, v.s);
        setYawMatrix(e, i * 16, x, z, -y, fx, -fy, v.len, v.hgt, v.wid);
        if (night > 0.05) {
          const hx = x + fx * v.len * 0.5, hy = y + fy * v.len * 0.5, bx = x - fx * v.len * 0.5, by = y - fy * v.len * 0.5;
          carLights.add(hx, z + 0.7, -hy, 1, 0.92, 0.75);
          carLights.add(bx, z + 0.7, -by, 1, 0.12, 0.08);
        }
      }
      cars.count = active;
      cars.instanceMatrix.needsUpdate = true;
      carLights.end();
      carLights.mat.opacity = night;

      // trains
      const te = trainMesh.instanceMatrix.array;
      trains.forEach((t, i) => {
        t.s += t.speed * step * t.dir;
        if (t.s < 0 || t.s > t.rail.path.length) spawnTrain(t);
        for (let k = 0; k < CARS_PER_TRAIN; k++) {
          const s = t.s - t.dir * k * (CAR_LEN + 1);
          const o = (i * CARS_PER_TRAIN + k) * 16;
          if (s < 0 || s > t.rail.path.length) { setYawMatrix(te, o, 0, -1e5, 0, 1, 0, 0, 0, 0); continue; }
          const p = t.rail.path.at(s, tmp2);
          const fx = p.dx * t.dir, fy = p.dy * t.dir;
          setYawMatrix(te, o, p.x, lineY(t.rail.r, p.x, p.y, s) + 0.3, -p.y, fx, -fy, CAR_LEN, 3.7, 3.1);
        }
      });
      trainMesh.instanceMatrix.needsUpdate = true;
      trainMat.emissiveIntensity = night * 0.35;
    }

    // ---- boats ----
    if (layers.water && river) {
      const be = boatMesh.instanceMatrix.array, we = wakes.instanceMatrix.array;
      const waterY = 0.6 * state.exag;
      boatLights.begin();
      boats.forEach((b, i) => {
        b.s += b.type.speed * TIME_SCALE * step * b.dir;
        if (b.s < 200 || b.s > river.length - 200) { b.dir *= -1; b.s = clamp(b.s, 200, river.length - 200); }
        const p = river.at(b.s, tmp, b.seg);
        b.seg = p.seg;
        const fx = p.dx * b.dir, fy = p.dy * b.dir;
        const x = p.x + fy * b.off * b.dir, y = p.y - fx * b.off * b.dir;
        const bob = Math.sin(time * 1.3 + i) * 0.15;
        setYawMatrix(be, i * 16, x, waterY + bob, -y, fx, -fy, b.type.L, b.type.H, b.type.W);
        setYawMatrix(we, i * 16, x, waterY + 0.15, -y, fx, -fy, b.type.L, 1, b.type.W);
        if (night > 0.05) {
          boatLights.add(x + fx * b.type.L * 0.45, waterY + b.type.H * 1.6, -(y + fy * b.type.L * 0.45), 1, 0.95, 0.8);
          boatLights.add(x, waterY + b.type.H * 1.4, -y, 1, 0.8, 0.5);
        }
      });
      boatMesh.instanceMatrix.needsUpdate = true;
      wakes.instanceMatrix.needsUpdate = true;
      boatLights.end();
      boatLights.mat.opacity = night;
      boatMat.emissiveIntensity = night * 0.25;

      // ---- planes ----
      planeLights.begin();
      for (const pl of planes) {
        pl.t = (pl.t + (75 * TIME_SCALE * step) / circuitLen) % 1;
        circuit.getPointAt(pl.t, v3);
        circuit.getPointAt((pl.t + 0.002) % 1, q);
        const terrain = groundY(v3.x, -v3.z);
        const lift = v3.y < 100 ? 0 : 1;
        v3.y = Math.max(v3.y + terrain * lift, terrain + (lift ? 250 : 2.5));
        q.y = Math.max(q.y + groundY(q.x, -q.z) * lift, groundY(q.x, -q.z) + (lift ? 250 : 2.5));
        pl.mesh.position.copy(v3);
        pl.mesh.lookAt(q);
        const blink = Math.sin(time * 6 + pl.t * 50) > 0.6 ? 1 : 0;
        const m = pl.mesh.matrixWorld;
        pl.mesh.updateMatrixWorld();
        const wing = (lx, r, g, b) => { const w = new THREE.Vector3(lx, -0.6, 1).applyMatrix4(m); planeLights.add(w.x, w.y, w.z, r, g, b); };
        wing(-17, 0, 1, 0.3);
        wing(17, 1, 0.1, 0.1);
        const top = new THREE.Vector3(0, 2.5, 0).applyMatrix4(m);
        planeLights.add(top.x, top.y, top.z, blink, blink, blink);
      }
      planeLights.end();
      planeLights.mat.opacity = 0.35 + night * 0.65;
    }

    return { cars: layers.traffic ? active : 0, trains: layers.traffic ? trains.length : 0, boats: layers.water ? boats.length : 0 };
  }

  return {
    update, setLayer,
    stats: { trees: treeData.length, bridges: bridgeLines.length, boats: boats.length, trains: trains.length },
  };
}
