/* =========================================================================
   Skycast — 3D Seoul with live weather
   Real terrain, rivers, roads and ~70k buildings (OpenStreetMap), rendered
   with three.js. Sky, sun position, clouds, rain, snow, fog and night lights
   are driven by live Open-Meteo data from the Flask API.
   ========================================================================= */
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { createLife } from "./seoul3d-life.js";

const ICON = (n) => `https://cdn.jsdelivr.net/gh/basmilius/weather-icons/production/fill/all/${n}.svg`;
const $ = (s) => document.querySelector(s);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const lerp = (a, b, t) => a + (b - a) * t;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const r0 = (n) => (n == null ? "--" : Math.round(n));
const REDUCED_MOTION = matchMedia("(prefers-reduced-motion: reduce)").matches;

let UNITS = "metric";
try { UNITS = JSON.parse(localStorage.getItem("units")) === "imperial" ? "imperial" : "metric"; } catch {}

const LANDMARKS = [
  { name: "N Seoul Tower", ko: "N서울타워", lat: 37.5512, lon: 126.9882 },
  { name: "Lotte World Tower", ko: "롯데월드타워", lat: 37.5126, lon: 127.1025 },
  { name: "Gyeongbokgung", ko: "경복궁", lat: 37.5796, lon: 126.9770 },
  { name: "63 Building", ko: "63빌딩", lat: 37.5198, lon: 126.9403 },
  { name: "Konkuk University", ko: "건국대학교", lat: 37.5408, lon: 127.0793 },
  { name: "COEX", ko: "코엑스", lat: 37.5116, lon: 127.0595 },
  { name: "DDP", ko: "동대문디자인플라자", lat: 37.5667, lon: 127.0095 },
  { name: "Seoul Station", ko: "서울역", lat: 37.5547, lon: 126.9707 },
  { name: "Olympic Park", ko: "올림픽공원", lat: 37.5207, lon: 127.1215 },
  { name: "Seoul Forest", ko: "서울숲", lat: 37.5444, lon: 127.0374 },
  { name: "World Cup Stadium", ko: "월드컵경기장", lat: 37.5683, lon: 126.8972 },
  { name: "Bukhansan", ko: "북한산", lat: 37.6587, lon: 126.9779 },
  { name: "Gwanaksan", ko: "관악산", lat: 37.4449, lon: 126.9636 },
];

/* ======================= Loading ======================= */
const T0 = performance.now();
const mark = (stage) => console.info(`[seoul3d] ${stage}: ${Math.round(performance.now() - T0)} ms`);
const loaderEl = $("#loader");
const setLoad = (text, p) => {
  $("#loaderText").textContent = text;
  if (p != null) $("#loaderBar").style.width = `${Math.round(p * 100)}%`;
};
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

// map data: served gzip-compressed and cached by the browser (see /data/ in app.py)
const dataUrl = (name) => `/data/${name}?v=${window.SEOUL_DATA_VERSION || "0"}`;

async function fetchBuffer(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ${url} (${res.status})`);
  // with gzip the browser hands us uncompressed bytes, so use the raw size header
  const total = +res.headers.get("x-raw-length") || (res.headers.get("content-encoding") ? 0 : +res.headers.get("content-length")) || 0;
  if (!res.body || !total) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress?.(got / total);
  }
  const out = new Uint8Array(got);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out.buffer;
}

/* ======================= State ======================= */
const S = {
  exag: 1.5,
  weatherMode: "live",
  timeLive: true,
  hour: 12,
  season: "live",
  layers: { temp: false, borders: true, labels: true, buildings: true, clouds: true },
  live: null,          // /api/weather for City Hall
  dwx: null,           // /api/districts
  selected: null,
  tour: false,
  is2D: false,
};

// smoothed environment values (lerped every frame towards targets)
const env = { cloud: 0.2, rain: 0, snow: 0, fog: 0, storm: 0, windX: 0, windZ: 0, flash: 0 };

/* ======================= Main ======================= */
let meta, elev, T, buildingsP, treesP;
try {
  setLoad("Unfolding Seoul's terrain…", 0.02);
  // start every download at once; the bigger ones keep going while the terrain is built
  const metaP = fetch(dataUrl("seoul.json")).then((r) => { if (!r.ok) throw new Error(`seoul.json ${r.status}`); return r.json(); });
  const elevP = fetchBuffer(dataUrl("terrain.bin"), (p) => setLoad("Loading terrain…", 0.08 + p * 0.17));
  buildingsP = fetchBuffer(dataUrl("buildings.bin"));
  treesP = fetchBuffer(dataUrl("trees.bin")).catch(() => null);
  buildingsP.catch(() => {});  // handled later, in loadBuildings
  meta = await metaP;
  setLoad("Loading terrain…", 0.08);
  elev = new Int16Array(await elevP);
  T = meta.terrain;
} catch (e) {
  loaderEl.classList.add("error");
  setLoad("Map data not found. Run: python scripts/build_seoul_data.py", 1);
  throw e;
}

const M = meta.m_per_deg, O = meta.origin;
const toXY = (lat, lon) => [(lon - O.lon) * M.lon, (lat - O.lat) * M.lat];
const toLatLon = (x, y) => [O.lat + y / M.lat, O.lon + x / M.lon];

function elevAt(x, y) {
  const c = clamp((x - T.xmin) / T.cell, 0, T.cols - 1.001);
  const r = clamp((T.ymax - y) / T.cell, 0, T.rows - 1.001);
  const c0 = c | 0, r0_ = r | 0, tx = c - c0, ty = r - r0_;
  const i = r0_ * T.cols + c0;
  return (elev[i] * (1 - tx) + elev[i + 1] * tx) * (1 - ty) + (elev[i + T.cols] * (1 - tx) + elev[i + T.cols + 1] * tx) * ty;
}

/* ---------- Renderer, scene, camera ---------- */
const canvas = $("#scene");
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, logarithmicDepthBuffer: true, powerPreference: "high-performance" });
} catch (e) {
  loaderEl.classList.add("error");
  setLoad("WebGL is not available in this browser.", 1);
  throw e;
}
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0x9fc9f0, 1e-5);
const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 5, 400000);
scene.add(camera);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = 1.45;
controls.minDistance = 150;
controls.maxDistance = 90000;
controls.zoomToCursor = true;
controls.screenSpacePanning = false;

// Seoul centre = average of district centres
const center = meta.districts.reduce((a, d) => [a[0] + d.center[0] / meta.districts.length, a[1] + d.center[1] / meta.districts.length], [0, 0]);
const CENTER = new THREE.Vector3(center[0], 0, -center[1]);
controls.target.copy(CENTER);
camera.position.copy(CENTER).add(new THREE.Vector3(0, 30000, 36000));

/* ---------- Lights ---------- */
const hemi = new THREE.HemisphereLight(0xbfd8ff, 0x2b2b24, 1.0);
const sunLight = new THREE.DirectionalLight(0xffffff, 2.5);
sunLight.castShadow = true;
sunLight.shadow.mapSize.set(innerWidth < 900 ? 2048 : 4096, innerWidth < 900 ? 2048 : 4096);
sunLight.shadow.bias = -0.0004;
sunLight.shadow.normalBias = 1.5;
scene.add(hemi, sunLight, sunLight.target);

/* ---------- Sky dome ---------- */
const skyUniforms = {
  uTop: { value: new THREE.Color() }, uHorizon: { value: new THREE.Color() }, uGround: { value: new THREE.Color(0x1a1c22) },
  uSunDir: { value: new THREE.Vector3(0, 1, 0) }, uSunColor: { value: new THREE.Color(1, 0.9, 0.7) },
  uSunVis: { value: 1 }, uStars: { value: 0 }, uTime: { value: 0 },
};
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(300000, 48, 24),
  new THREE.ShaderMaterial({
    uniforms: skyUniforms, side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false,
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uTop, uHorizon, uGround, uSunDir, uSunColor; uniform float uSunVis, uStars, uTime;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        float h = d.y;
        vec3 col = mix(uHorizon, uTop, pow(clamp(h, 0.0, 1.0), 0.5));
        col = mix(col, uGround, smoothstep(0.0, -0.12, h));
        float sd = max(dot(d, uSunDir), 0.0);
        col += uSunColor * (pow(sd, 1200.0) * 4.0 + pow(sd, 14.0) * 0.35) * uSunVis;
        if (uStars > 0.01 && h > 0.0) {
          vec3 p = floor(d * 700.0);
          float s = fract(sin(dot(p, vec3(12.9898, 78.233, 45.164))) * 43758.5453);
          col += step(0.9982, s) * uStars * (0.65 + 0.35 * sin(uTime * 2.0 + s * 80.0)) * smoothstep(0.0, 0.25, h);
        }
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  })
);
sky.renderOrder = -10;
sky.frustumCulled = false;
scene.add(sky);

/* ======================= Terrain ======================= */
setLoad("Shaping mountains…", 0.27);
mark("data loaded");
await nextFrame();

const terrainGeo = new THREE.BufferGeometry();
{
  const { cols, rows, cell, xmin, ymax } = T;
  const pos = new Float32Array(cols * rows * 3);
  const uv = new Float32Array(cols * rows * 2);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      pos[3 * i] = xmin + c * cell;
      pos[3 * i + 1] = elev[i];
      pos[3 * i + 2] = -(ymax - r * cell);
      uv[2 * i] = c / (cols - 1);
      uv[2 * i + 1] = 1 - r / (rows - 1);
    }
  }
  const idx = new Uint32Array((cols - 1) * (rows - 1) * 6);
  let k = 0;
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c, b = a + 1, d = a + cols, e = d + 1;
      idx[k++] = a; idx[k++] = d; idx[k++] = b;
      idx[k++] = b; idx[k++] = d; idx[k++] = e;
    }
  }
  terrainGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  terrainGeo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  terrainGeo.setIndex(new THREE.BufferAttribute(idx, 1));
  terrainGeo.computeVertexNormals();
  terrainGeo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(cols * rows * 3), 3));
}

// Overlay textures drawn on 2D canvases: colour (roads, temperature map) and glow (borders, night roads)
const OW = 3072, OH = Math.round((OW * (T.rows - 1)) / (T.cols - 1));
const colorCanvas = Object.assign(document.createElement("canvas"), { width: OW, height: OH });
const glowCanvas = Object.assign(document.createElement("canvas"), { width: OW, height: OH });
const colorTex = new THREE.CanvasTexture(colorCanvas);
colorTex.colorSpace = THREE.SRGBColorSpace;
colorTex.anisotropy = renderer.capabilities.getMaxAnisotropy();
const glowTex = new THREE.CanvasTexture(glowCanvas);
glowTex.colorSpace = THREE.SRGBColorSpace;
glowTex.anisotropy = colorTex.anisotropy;

const terrainMat = new THREE.MeshStandardMaterial({
  vertexColors: true, map: colorTex, emissiveMap: glowTex, emissive: 0xffffff, emissiveIntensity: 1, roughness: 0.95, metalness: 0,
});
terrainMat.onBeforeCompile = (sh) => {
  sh.vertexShader = sh.vertexShader
    .replace("#include <common>", "#include <common>\nvarying vec3 vWorldPos;")
    .replace("#include <begin_vertex>", "#include <begin_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;");
  sh.fragmentShader = sh.fragmentShader
    .replace("#include <common>", `#include <common>
      varying vec3 vWorldPos;
      float h2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float vnoise(vec2 p) {
        vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
        return mix(mix(h2(i), h2(i + vec2(1, 0)), f.x), mix(h2(i + vec2(0, 1)), h2(i + vec2(1, 1)), f.x), f.y);
      }`)
    .replace("#include <map_fragment>", `#include <map_fragment>
      // city-block style detail that fades out when far away
      vec2 wp = vWorldPos.xz;
      float fade = 1.0 - smoothstep(1500.0, 9000.0, length(vWorldPos - cameraPosition));
      float n = vnoise(wp / 45.0) * 0.5 + vnoise(wp / 13.0) * 0.3 + vnoise(wp / 4.0) * 0.2;
      vec2 blk = abs(fract(wp / 120.0) - 0.5);
      float lanes = smoothstep(0.47, 0.5, max(blk.x, blk.y));
      diffuseColor.rgb *= mix(1.0, (0.86 + 0.28 * n) * (1.0 - 0.12 * lanes), fade);`);
};
const terrain = new THREE.Mesh(terrainGeo, terrainMat);
terrain.scale.y = S.exag;
terrain.receiveShadow = true;
scene.add(terrain);

/* ---------- Map edges: walls down to a ground plane that fades into the haze ---------- */
{
  const { cols, rows, cell, xmin, ymax } = T;
  const edge = [];
  for (let c = 0; c < cols; c++) edge.push(c);                          // north
  for (let r = 1; r < rows; r++) edge.push(r * cols + cols - 1);        // east
  for (let c = cols - 2; c >= 0; c--) edge.push((rows - 1) * cols + c); // south
  for (let r = rows - 2; r >= 0; r--) edge.push(r * cols);              // west
  const P = [];
  for (let k = 0; k < edge.length - 1; k++) {
    const i = edge[k], j = edge[k + 1];
    const xi = xmin + (i % cols) * cell, zi = -(ymax - Math.floor(i / cols) * cell);
    const xj = xmin + (j % cols) * cell, zj = -(ymax - Math.floor(j / cols) * cell);
    const hi = Math.max(elev[i], 0), hj = Math.max(elev[j], 0);
    P.push(xi, hi, zi, xi, -2, zi, xj, -2, zj, xi, hi, zi, xj, -2, zj, xj, hj, zj);
  }
  const wg = new THREE.BufferGeometry();
  wg.setAttribute("position", new THREE.Float32BufferAttribute(P, 3));
  wg.computeVertexNormals();
  const walls = new THREE.Mesh(wg, new THREE.MeshStandardMaterial({ color: 0x4a4438, roughness: 1, side: THREE.DoubleSide }));
  walls.scale.y = S.exag;
  terrain.add(walls);
  walls.scale.y = 1; // inherits the terrain's vertical scale
  var groundPlane = new THREE.Mesh(
    new THREE.PlaneGeometry(600000, 600000).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: 0x5d6152, roughness: 1 })
  );
  groundPlane.position.set(CENTER.x, -3, CENTER.z);
  groundPlane.receiveShadow = false;
  scene.add(groundPlane);
}

const srgb = (r, g, b) => [r ** 2.2, g ** 2.2, b ** 2.2];
const PALETTE = {
  urban: srgb(0.66, 0.64, 0.6),
  rock: srgb(0.55, 0.53, 0.5),
  bed: srgb(0.12, 0.22, 0.3),
  snow: srgb(0.94, 0.96, 1.0),
  pine: srgb(0.17, 0.3, 0.18),
  forest: {
    spring: [srgb(0.45, 0.64, 0.3), srgb(0.96, 0.72, 0.82)],
    summer: [srgb(0.2, 0.44, 0.18), srgb(0.26, 0.5, 0.2)],
    autumn: [srgb(0.8, 0.4, 0.12), srgb(0.88, 0.64, 0.2)],
    winter: [srgb(0.4, 0.36, 0.29), srgb(0.32, 0.29, 0.24)],
  },
};

let terrainLook = "";
function colorTerrain(season, snow) {
  const key = `${season}-${snow.toFixed(1)}`;
  if (key === terrainLook) return;
  terrainLook = key;
  const col = terrainGeo.attributes.color.array;
  const nrm = terrainGeo.attributes.normal.array;
  const [f1, f2] = PALETTE.forest[season];
  for (let i = 0; i < elev.length; i++) {
    const h = elev[i];
    let c;
    if (h < 0) c = PALETTE.bed;
    else {
      const slope = 1 - nrm[3 * i + 1];
      const n = (Math.sin(i * 12.9898) * 43758.5453) % 1;
      const noise = Math.abs(n);
      const forest = clamp(smooth(20, 90, h) + smooth(0.015, 0.07, slope), 0, 1);
      const rock = smooth(480, 760, h) * 0.55;
      const leaf = noise > 0.86 && season === "spring" ? f2 : noise > 0.55 ? f2 : f1;
      const tree = season === "winter" && noise > 0.6 ? PALETTE.pine : leaf;
      const v = 0.92 + noise * 0.16;
      c = [0, 1, 2].map((j) => lerp(lerp(PALETTE.urban[j] * v, tree[j] * v, forest), PALETTE.rock[j], rock));
      if (snow > 0) {
        const s = snow * (0.55 + 0.45 * forest) * (0.85 + noise * 0.15);
        c = c.map((x, j) => lerp(x, PALETTE.snow[j], s));
      }
    }
    col[3 * i] = c[0]; col[3 * i + 1] = c[1]; col[3 * i + 2] = c[2];
  }
  terrainGeo.attributes.color.needsUpdate = true;
}

mark("terrain mesh");
/* ---------- Water ---------- */
const waterMat = new THREE.MeshStandardMaterial({ color: 0x2e5f8c, roughness: 0.32, metalness: 0.05 });
// gentle animated ripples: perturb the normal with a few moving sine waves
waterMat.onBeforeCompile = (sh) => {
  sh.uniforms.uTime = shared.uTime;
  sh.vertexShader = sh.vertexShader
    .replace("#include <common>", "#include <common>\nvarying vec3 vWorldPos;")
    .replace("#include <begin_vertex>", "#include <begin_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;");
  sh.fragmentShader = sh.fragmentShader
    .replace("#include <common>", "#include <common>\nuniform float uTime; varying vec3 vWorldPos;")
    .replace("#include <normal_fragment_maps>", `#include <normal_fragment_maps>
      vec2 wp = vWorldPos.xz;
      vec2 wv = vec2(
        sin(wp.x * 0.045 + uTime * 1.6) + 0.6 * sin(wp.x * 0.11 - wp.y * 0.07 + uTime * 2.3) + 0.3 * sin(wp.y * 0.21 + uTime * 3.1),
        sin(wp.y * 0.05 + uTime * 1.3) + 0.6 * sin(wp.y * 0.13 + wp.x * 0.06 - uTime * 2.0) + 0.3 * sin(wp.x * 0.19 - uTime * 2.7));
      vec3 bump = (viewMatrix * vec4(wv.x * 0.025, 0.0, wv.y * 0.025, 0.0)).xyz;
      normal = normalize(normal + bump);`);
};
let water = null;
{
  const shapes = [];
  const toV = (flat) => { const p = []; for (let i = 0; i < flat.length; i += 2) p.push(new THREE.Vector2(flat[i], flat[i + 1])); return p; };
  for (const poly of meta.water) {
    const shape = new THREE.Shape(toV(poly[0]));
    for (const hole of poly.slice(1)) shape.holes.push(new THREE.Path(toV(hole)));
    shapes.push(shape);
  }
  if (shapes.length) {
    const g = new THREE.ShapeGeometry(shapes);
    g.rotateX(-Math.PI / 2);
    water = new THREE.Mesh(g, waterMat);
    water.receiveShadow = true;
    scene.add(water);
  }
}

mark("water");
/* ======================= Buildings ======================= */
const shared = { uExag: { value: S.exag }, uNight: { value: 0 }, uTime: { value: 0 } };

const buildingMat = new THREE.MeshStandardMaterial({ color: 0xd9dde3, roughness: 0.75, metalness: 0.05 });
buildingMat.onBeforeCompile = (sh) => {
  Object.assign(sh.uniforms, shared);
  sh.vertexShader = sh.vertexShader
    .replace("#include <common>", `#include <common>
      attribute vec2 aWin; attribute float aBase; uniform float uExag;
      varying vec2 vWin; varying vec3 vWPos;`)
    .replace("#include <begin_vertex>", `#include <begin_vertex>
      transformed.y += aBase * uExag;
      vWin = aWin;
      vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`);
  sh.fragmentShader = sh.fragmentShader
    .replace("#include <common>", `#include <common>
      uniform float uNight; varying vec2 vWin; varying vec3 vWPos;
      float hash3(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }`)
    .replace("#include <color_fragment>", `#include <color_fragment>
      float isWall = step(0.0, vWin.x);
      vec2 g = vec2(vWin.x / 3.6, vWin.y / 3.4);
      vec2 f = fract(g);
      float aa = clamp(1.6 - max(fwidth(g.x), fwidth(g.y)) * 2.2, 0.0, 1.0);
      float winShape = step(0.2, f.x) * step(f.x, 0.8) * step(0.3, f.y) * step(f.y, 0.82) * step(1.0, g.y);
      float win = isWall * mix(0.28, winShape, aa);
      float bId = floor(vWPos.x / 45.0) + floor(vWPos.z / 45.0) * 131.0;
      float tint = hash3(vec3(bId, 1.0, 2.0));
      diffuseColor.rgb *= 0.86 + 0.18 * tint;
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.32, 0.42, 0.55), win * 0.55);
      diffuseColor.rgb *= mix(0.78, 1.0, isWall);`)
    .replace("#include <emissivemap_fragment>", `#include <emissivemap_fragment>
      float lit = step(0.6, hash3(vec3(floor(g), bId)));
      float glow = mix(0.07, lit * winShape, aa) * isWall;
      vec3 warm = mix(vec3(1.0, 0.72, 0.4), vec3(0.75, 0.85, 1.0), step(0.85, hash3(vec3(floor(g.y), bId, 3.0))));
      totalEmissiveRadiance += glow * uNight * warm * 1.4;`);
};

let buildings = null;
let buildingCount = 0;

async function loadBuildings() {
  setLoad("Raising buildings…", 0.5);
  const buf = await buildingsP;
  setLoad("Building the skyline…", 0.72);
  await nextFrame();
  const dv = new DataView(buf);
  const n = buf.byteLength;

  // pass 1: count vertices
  let o = 0, verts = 0;
  while (o < n) { const k = dv.getUint8(o + 2); verts += k * 6 + (k - 2) * 3; o += 3 + k * 4; buildingCount++; }

  const pos = new Float32Array(verts * 3);
  const nrm = new Int8Array(verts * 3);
  const win = new Float32Array(verts * 2);
  const base = new Float32Array(verts);
  const xs = new Float64Array(256), ys = new Float64Array(256);
  let v = 0;
  const put = (x, y, z, nx, ny, nz, u, w, b) => {
    pos[3 * v] = x; pos[3 * v + 1] = y; pos[3 * v + 2] = z;
    nrm[3 * v] = nx; nrm[3 * v + 1] = ny; nrm[3 * v + 2] = nz;
    win[2 * v] = u; win[2 * v + 1] = w; base[v] = b; v++;
  };

  o = 0;
  while (o < n) {
    const h = dv.getUint16(o, true) / 10, k = dv.getUint8(o + 2);
    o += 3;
    for (let j = 0; j < k; j++) { xs[j] = dv.getInt16(o, true) * 2; ys[j] = dv.getInt16(o + 2, true) * 2; o += 4; }
    let area = 0;
    for (let j = 0; j < k; j++) { const q = (j + 1) % k; area += xs[j] * ys[q] - xs[q] * ys[j]; }
    if (area < 0) { // make counter-clockwise so walls face outward
      for (let a = 0, b = k - 1; a < b; a++, b--) { [xs[a], xs[b]] = [xs[b], xs[a]]; [ys[a], ys[b]] = [ys[b], ys[a]]; }
    }
    let b = Infinity;
    for (let j = 0; j < k; j++) b = Math.min(b, elevAt(xs[j], ys[j]));
    b = Math.max(b, 0);

    // walls
    let u = 0;
    for (let j = 0; j < k; j++) {
      const q = (j + 1) % k;
      const dx = xs[q] - xs[j], dy = ys[q] - ys[j];
      const L = Math.hypot(dx, dy) || 1e-6;
      const nx = Math.round((dy / L) * 127), nz = Math.round((dx / L) * 127);
      const ax = xs[j], az = -ys[j], cx = xs[q], cz = -ys[q];
      put(ax, 0, az, nx, 0, nz, u, 0, b);
      put(cx, 0, cz, nx, 0, nz, u + L, 0, b);
      put(cx, h, cz, nx, 0, nz, u + L, h, b);
      put(ax, 0, az, nx, 0, nz, u, 0, b);
      put(cx, h, cz, nx, 0, nz, u + L, h, b);
      put(ax, h, az, nx, 0, nz, u, h, b);
      u += L;
    }
    // roof
    const contour = [];
    for (let j = 0; j < k; j++) contour.push(new THREE.Vector2(xs[j], ys[j]));
    const tris = THREE.ShapeUtils.triangulateShape(contour, []);
    for (let t = 0; t < k - 2; t++) {
      const tri = tris[t];
      if (!tri) { for (let z = 0; z < 3; z++) put(0, 0, 0, 0, 127, 0, -1, 0, 0); continue; }
      let [i0, i1, i2] = tri;
      // ensure upward facing (CCW in x/y = CCW seen from above)
      const cr = (xs[i1] - xs[i0]) * (ys[i2] - ys[i0]) - (ys[i1] - ys[i0]) * (xs[i2] - xs[i0]);
      if (cr < 0) [i1, i2] = [i2, i1];
      for (const i of [i0, i1, i2]) put(xs[i], h, -ys[i], 0, 127, 0, -1, h, b);
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(nrm, 3, true));
  g.setAttribute("aWin", new THREE.BufferAttribute(win, 2));
  g.setAttribute("aBase", new THREE.BufferAttribute(base, 1));
  g.boundingSphere = new THREE.Sphere(CENTER.clone(), 60000);
  buildings = new THREE.Mesh(g, buildingMat);
  buildings.frustumCulled = false;
  buildings.castShadow = buildings.receiveShadow = true;
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  depth.onBeforeCompile = (sh) => {
    sh.uniforms.uExag = shared.uExag;
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float aBase; uniform float uExag;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\ntransformed.y += aBase * uExag;");
  };
  buildings.customDepthMaterial = depth;
  scene.add(buildings);
}

/* ---------- N Seoul Tower (landmark model) ---------- */
const tower = new THREE.Group();
{
  const [tx, ty] = toXY(37.5512, 126.9882);
  tower.userData.xy = [tx, ty];
  const mat = new THREE.MeshStandardMaterial({ color: 0xe8ecf2, roughness: 0.5, emissive: 0x88aaff, emissiveIntensity: 0 });
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(7, 11, 140, 16), mat);
  shaft.position.y = 70;
  const deck = new THREE.Mesh(new THREE.CylinderGeometry(20, 16, 28, 24), mat);
  deck.position.y = 150;
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(2, 4, 80, 8), mat);
  mast.position.y = 204;
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(5, 12, 8), new THREE.MeshBasicMaterial({ color: 0xff3b3b }));
  beacon.position.y = 246;
  tower.add(shaft, deck, mast, beacon);
  tower.userData.mat = mat;
  tower.userData.beacon = beacon;
  scene.add(tower);
}

/* ======================= Weather effects ======================= */
// Rain: streaks in a box that travels with the camera
const RAIN_N = 6000, BOX = { x: 120, y: 80, z0: 3, z1: 260 };
const rainP = new Float32Array(RAIN_N * 3);
for (let i = 0; i < RAIN_N; i++) {
  rainP[3 * i] = (Math.random() * 2 - 1) * BOX.x;
  rainP[3 * i + 1] = (Math.random() * 2 - 1) * BOX.y;
  rainP[3 * i + 2] = -lerp(BOX.z0, BOX.z1, Math.random() ** 0.7);
}
const rainGeo = new THREE.BufferGeometry();
rainGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(RAIN_N * 6), 3));
const rainMat = new THREE.LineBasicMaterial({ color: 0xc8d8ee, transparent: true, opacity: 0, depthWrite: false, fog: false });
const rain = new THREE.LineSegments(rainGeo, rainMat);
rain.frustumCulled = false;
camera.add(rain);

// Snow: soft points
const SNOW_N = 5000;
const snowGeo = new THREE.BufferGeometry();
const snowP = new Float32Array(SNOW_N * 3);
for (let i = 0; i < SNOW_N; i++) {
  snowP[3 * i] = (Math.random() * 2 - 1) * BOX.x;
  snowP[3 * i + 1] = (Math.random() * 2 - 1) * BOX.y;
  snowP[3 * i + 2] = -lerp(BOX.z0, BOX.z1 * 0.6, Math.random() ** 0.8);
}
snowGeo.setAttribute("position", new THREE.BufferAttribute(snowP, 3));
const flakeTex = (() => {
  const c = Object.assign(document.createElement("canvas"), { width: 64, height: 64 });
  const x = c.getContext("2d");
  const g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, "rgba(255,255,255,1)"); g.addColorStop(0.4, "rgba(255,255,255,.8)"); g.addColorStop(1, "rgba(255,255,255,0)");
  x.fillStyle = g; x.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
})();
const snowMat = new THREE.PointsMaterial({ size: 0.6, map: flakeTex, transparent: true, opacity: 0, depthWrite: false, fog: false });
const snow = new THREE.Points(snowGeo, snowMat);
snow.frustumCulled = false;
camera.add(snow);

// Clouds: soft sprites floating above the city
const cloudTex = (() => {
  const c = Object.assign(document.createElement("canvas"), { width: 256, height: 256 });
  const x = c.getContext("2d");
  for (let i = 0; i < 14; i++) {
    const px = 128 + (Math.random() - 0.5) * 120, py = 128 + (Math.random() - 0.5) * 50, r = 40 + Math.random() * 50;
    const g = x.createRadialGradient(px, py, 0, px, py, r);
    g.addColorStop(0, "rgba(255,255,255,.55)"); g.addColorStop(1, "rgba(255,255,255,0)");
    x.fillStyle = g; x.fillRect(0, 0, 256, 256);
  }
  return new THREE.CanvasTexture(c);
})();
const clouds = new THREE.Group();
const xmax = T.xmin + (T.cols - 1) * T.cell, ymin = T.ymax - (T.rows - 1) * T.cell;
for (let i = 0; i < 90; i++) {
  const m = new THREE.SpriteMaterial({ map: cloudTex, transparent: true, depthWrite: false, opacity: 0 });
  const s = new THREE.Sprite(m);
  const size = 4000 + Math.random() * 6000;
  s.scale.set(size, size * 0.5, 1);
  s.position.set(lerp(T.xmin, xmax, Math.random()), 2600 + Math.random() * 1400, -lerp(ymin, T.ymax, Math.random()));
  s.userData.o = 0.5 + Math.random() * 0.5;
  clouds.add(s);
}
scene.add(clouds);

/* ======================= Sun position ======================= */
// Simplified solar position (accurate to a fraction of a degree)
function sunPosition(date, lat, lon) {
  const rad = Math.PI / 180;
  const d = date.getTime() / 86400000 - 10957.5; // days since J2000
  const g = (357.529 + 0.98560028 * d) * rad;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad;
  const e = (23.439 - 0.00000036 * d) * rad;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const H = (gmst * 15 + lon) * rad - ra;
  const la = lat * rad;
  const alt = Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(-Math.sin(H), Math.tan(dec) * Math.cos(la) - Math.sin(la) * Math.cos(H)); // from north, clockwise
  return { alt, az };
}

const KST = 9 * 3600e3;
function sceneDate() {
  const now = new Date();
  if (S.timeLive) return now;
  const k = new Date(now.getTime() + KST);
  return new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate()) - KST + S.hour * 3600e3);
}
const kstHM = (date) => new Date(date.getTime() + KST).toISOString().slice(11, 16);

function currentSeason() {
  if (S.season !== "live") return S.season;
  const m = new Date(Date.now() + KST).getUTCMonth() + 1;
  return m >= 3 && m <= 5 ? "spring" : m <= 8 && m >= 6 ? "summer" : m >= 9 && m <= 11 ? "autumn" : "winter";
}

/* ======================= Weather targets ======================= */
const PRESETS = {
  clear: { cloud: 0.05, rain: 0, snow: 0, fog: 0, storm: 0 },
  cloudy: { cloud: 0.85, rain: 0, snow: 0, fog: 0, storm: 0 },
  rain: { cloud: 0.95, rain: 0.75, snow: 0, fog: 0.1, storm: 0 },
  snow: { cloud: 0.9, rain: 0, snow: 0.8, fog: 0.15, storm: 0 },
  storm: { cloud: 1, rain: 1, snow: 0, fog: 0.1, storm: 1 },
  fog: { cloud: 0.6, rain: 0, snow: 0, fog: 1, storm: 0 },
};

function weatherTarget() {
  if (S.weatherMode !== "live" || !S.live) {
    const p = PRESETS[S.weatherMode] || PRESETS.clear;
    return { ...p, windDir: 290, wind: p.storm ? 40 : 12 };
  }
  const c = S.live.current;
  const intensity = clamp(0.35 + (c.precipitation || 0) / 3, 0.35, 1);
  const wet = ["rain", "snow", "storm"].includes(c.theme);
  return {
    cloud: Math.max((c.cloud_cover ?? 30) / 100, wet ? 0.85 : 0),
    rain: c.theme === "rain" || c.theme === "storm" ? intensity : 0,
    snow: c.theme === "snow" ? intensity : 0,
    fog: c.theme === "fog" ? 1 : clamp(1 - (c.visibility ?? 30000) / 8000, 0, 0.6),
    storm: c.theme === "storm" ? 1 : 0,
    windDir: c.wind_dir ?? 0,
    wind: UNITS === "imperial" ? (c.wind_speed || 0) * 1.609 : c.wind_speed || 0,
  };
}

/* ======================= Overlays (roads, borders, temperature) ======================= */
const toCanvas = (x, y) => [((x - T.xmin) / ((T.cols - 1) * T.cell)) * OW, ((T.ymax - y) / ((T.rows - 1) * T.cell)) * OH];
function tracePath(ctx, flat, close, fresh = true) {
  if (fresh) ctx.beginPath();
  for (let i = 0; i < flat.length; i += 2) {
    const [px, py] = toCanvas(flat[i], flat[i + 1]);
    i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
  }
  if (close) ctx.closePath();
}

const TEMP_STOPS = ["#3b82f6", "#22d3ee", "#4ade80", "#facc15", "#f97316", "#ef4444"].map((h) => new THREE.Color(h));
function tempColor(t, lo, hi) {
  const x = clamp((t - lo) / (hi - lo || 1), 0, 0.9999) * (TEMP_STOPS.length - 1);
  const i = Math.floor(x);
  return TEMP_STOPS[i].clone().lerp(TEMP_STOPS[i + 1], x - i);
}
function tempRange() {
  const ts = S.dwx.districts.map((d) => d.temp);
  let lo = Math.min(...ts), hi = Math.max(...ts);
  const mid = (lo + hi) / 2;
  if (hi - lo < 4) { lo = mid - 2; hi = mid + 2; }
  return [lo, hi];
}

const PARK_TINT = {
  spring: ["#a9d08a", "#8fbf73"], summer: ["#8cbf6e", "#6fa957"], autumn: ["#cdb27a", "#b98f5c"], winter: ["#b3a993", "#a1977f"],
};
let overlayNight = null, overlayLook = "";
function drawOverlays(night = overlayNight ?? false) {
  overlayNight = night;
  const season = currentSeason(), snowy = env.snow > 0.3;
  overlayLook = `${season}-${snowy}`;
  const c = colorCanvas.getContext("2d");
  c.fillStyle = "#fff";
  c.fillRect(0, 0, OW, OH);

  // parks, woods and grass
  for (const wood of [0, 1]) {
    c.fillStyle = snowy ? "#f1f4f8" : PARK_TINT[season][wood];
    c.beginPath();
    for (const g of meta.green || []) if (g.w === wood) tracePath(c, g.p, true, false);
    c.fill();
  }

  if (S.layers.temp && S.dwx) {
    const [lo, hi] = tempRange();
    c.globalAlpha = 0.55;
    for (const d of meta.districts) {
      const w = S.dwx.districts.find((x) => x.code === d.code);
      if (!w) continue;
      c.fillStyle = "#" + tempColor(w.temp, lo, hi).getHexString();
      tracePath(c, d.ring, true);
      c.fill();
    }
    c.globalAlpha = 1;
  }
  if (S.selected) {
    c.fillStyle = "rgba(253, 230, 138, 0.45)";
    tracePath(c, S.selected.ring, true);
    c.fill();
  }
  c.lineCap = c.lineJoin = "round";
  for (const k of [2, 1, 0]) {
    // one batched path per road class: thousands of roads in a single stroke() call
    c.strokeStyle = ["rgba(96,97,103,.9)", "rgba(106,107,112,.85)", "rgba(122,122,127,.75)"][k];
    c.lineWidth = [1.9, 1.5, 1.1][k];
    c.beginPath();
    for (const r of meta.roads) if (r.k === k) tracePath(c, r.p, false, false);
    c.stroke();
  }

  // railways
  c.strokeStyle = "rgba(60,55,62,.9)";
  c.lineWidth = 1.8;
  c.beginPath();
  for (const r of meta.rails || []) tracePath(c, r.p, false, false);
  c.stroke();

  const g = glowCanvas.getContext("2d");
  g.fillStyle = "#000";
  g.fillRect(0, 0, OW, OH);
  g.lineCap = g.lineJoin = "round";
  if (night) {
    for (const [col, w] of [["rgba(255,150,60,.06)", 2.2], ["rgba(255,190,110,.5)", 0.8]]) {
      g.strokeStyle = col;
      g.lineWidth = w;
      g.beginPath();
      for (const r of meta.roads) tracePath(g, r.p, false, false);
      g.stroke();
    }
  }
  if (S.layers.borders) {
    g.strokeStyle = night ? "rgba(140,200,255,.45)" : "rgba(255,255,255,.42)";
    g.lineWidth = 3;
    g.beginPath();
    for (const d of meta.districts) tracePath(g, d.ring, true, false);
    g.stroke();
  }
  if (S.selected) {
    g.strokeStyle = "rgba(253,224,120,.95)";
    g.lineWidth = 7;
    tracePath(g, S.selected.ring, true);
    g.stroke();
  }
  colorTex.needsUpdate = true;
  glowTex.needsUpdate = true;
}

/* ======================= Labels ======================= */
const labelsEl = $("#labels");
const labels = [];
for (const d of meta.districts) {
  const el = document.createElement("div");
  el.className = "label district";
  el.innerHTML = `${esc(d.name.replace("-gu", ""))}<span class="ko">${esc(d.name_ko)}</span><span class="temp hidden"></span>`;
  labelsEl.appendChild(el);
  labels.push({ el, kind: "district", d, x: d.center[0], y: d.center[1], lift: 250 });
}
for (const l of LANDMARKS) {
  const [x, y] = toXY(l.lat, l.lon);
  l.x = x; l.y = y;
  const el = document.createElement("div");
  el.className = "label landmark";
  el.textContent = l.name;
  labelsEl.appendChild(el);
  labels.push({ el, kind: "landmark", x, y, lift: l.name === "N Seoul Tower" ? 280 : l.name === "Lotte World Tower" ? 600 : 120 });
}

const _v = new THREE.Vector3();
function updateLabels() {
  if (!S.layers.labels) return;
  const camDist = camera.position.distanceTo(controls.target);
  for (const L of labels) {
    _v.set(L.x, elevAt(L.x, L.y) * S.exag + L.lift, -L.y);
    const dist = camera.position.distanceTo(_v);
    _v.project(camera);
    let op = _v.z < 1 && Math.abs(_v.x) < 1.1 && Math.abs(_v.y) < 1.1 ? 1 : 0;
    if (L.kind === "landmark") op *= 1 - smooth(16000, 26000, dist);
    else op *= camDist < 1200 ? 0.3 : 1;
    if (!op) { L.el.style.opacity = 0; continue; }
    L.el.style.opacity = op;
    L.el.style.transform = `translate(${((_v.x + 1) / 2) * innerWidth}px, ${((1 - _v.y) / 2) * innerHeight}px) translate(-50%, -100%)`;
  }
}

function updateDistrictLabels() {
  if (!S.dwx) return;
  const unit = S.dwx.units;
  for (const L of labels) {
    if (L.kind !== "district") continue;
    const w = S.dwx.districts.find((x) => x.code === L.d.code);
    const t = L.el.querySelector(".temp");
    if (w) { t.textContent = `${r0(w.temp)}${unit}`; t.classList.remove("hidden"); }
    L.el.classList.toggle("sel", S.selected?.code === L.d.code);
  }
  const [lo, hi] = tempRange();
  $("#legendMin").textContent = `${r0(lo)}°`;
  $("#legendMax").textContent = `${r0(hi)}°`;
  $("#legend").classList.toggle("hidden", !S.layers.temp);
}

/* ======================= Picking ======================= */
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
function pickGround(cx, cy) {
  ndc.set((cx / innerWidth) * 2 - 1, -(cy / innerHeight) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const { origin: o, direction: d } = raycaster.ray;
  if (d.y > -0.001) return null;
  let t = 0, prev = 0;
  for (let i = 0; i < 3000 && t < 200000; i++) {
    prev = t;
    t += Math.max(15, t * 0.003);
    const x = o.x + d.x * t, y = o.y + d.y * t, z = o.z + d.z * t;
    if (y <= elevAt(x, -z) * S.exag) {
      let lo = prev, hi = t;
      for (let j = 0; j < 12; j++) {
        const m = (lo + hi) / 2;
        (o.y + d.y * m <= elevAt(o.x + d.x * m, -(o.z + d.z * m)) * S.exag) ? (hi = m) : (lo = m);
      }
      return { x: o.x + d.x * hi, y: -(o.z + d.z * hi) };
    }
  }
  return null;
}

function inRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const xi = ring[i], yi = ring[i + 1], xj = ring[j], yj = ring[j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const districtAt = (x, y) => meta.districts.find((d) => inRing(x, y, d.ring)) || null;

/* ======================= Camera animation ======================= */
let anim = null;
function flyTo(target, dist, { polar = 0.95, az = controls.getAzimuthalAngle(), dur = 1800 } = {}) {
  const off = new THREE.Vector3(Math.sin(polar) * Math.sin(az), Math.cos(polar), Math.sin(polar) * Math.cos(az)).multiplyScalar(dist);
  anim = {
    t0: performance.now(), dur,
    fromT: controls.target.clone(), fromP: camera.position.clone(),
    toT: target.clone(), toP: target.clone().add(off),
  };
  anim.lift = Math.min(anim.fromP.distanceTo(anim.toP) * 0.25, 15000);
}
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
function stepAnim(now) {
  if (!anim) return;
  const t = clamp((now - anim.t0) / anim.dur, 0, 1), k = ease(t);
  controls.target.lerpVectors(anim.fromT, anim.toT, k);
  camera.position.lerpVectors(anim.fromP, anim.toP, k);
  camera.position.y += Math.sin(Math.PI * k) * anim.lift;
  if (t >= 1) anim = null;
}
const groundVec = (x, y, lift = 0) => new THREE.Vector3(x, elevAt(x, y) * S.exag + lift, -y);

function overview() {
  stopTour();
  S.is2D = false;
  $("#v2d").classList.remove("active");
  flyTo(CENTER, 42000, { polar: 0.82, az: 0.12 });
}

/* ---------- Auto tour ---------- */
let tourTimer = null, tourIdx = 0;
function tourStep() {
  const l = LANDMARKS[tourIdx++ % LANDMARKS.length];
  flyTo(groundVec(l.x, l.y), 2600, { polar: 1.05, az: controls.getAzimuthalAngle() + 0.6, dur: 3500 });
  tourTimer = setTimeout(tourStep, 9000);
}
function startTour() {
  S.tour = true;
  $("#vTour").classList.add("active");
  controls.autoRotate = true;
  controls.autoRotateSpeed = 0.7;
  tourStep();
}
function stopTour() {
  if (!S.tour) return;
  S.tour = false;
  clearTimeout(tourTimer);
  controls.autoRotate = false;
  $("#vTour").classList.remove("active");
}

/* ======================= District selection + forecast card ======================= */
const cardEl = $("#card"), cardBody = $("#cardBody");
async function selectDistrict(d, fly = true) {
  S.selected = d;
  $("#districtSelect").value = d ? d.code : "";
  drawOverlays();
  updateDistrictLabels();
  if (!d) { cardEl.classList.add("hidden"); return; }
  if (fly) flyTo(groundVec(d.center[0], d.center[1]), 9000, { polar: 0.9 });

  cardEl.classList.remove("hidden");
  cardBody.innerHTML = `<h2>${esc(d.name)}<small>${esc(d.name_ko)}</small></h2><div class="loading-msg">Loading forecast…</div>`;
  try {
    const res = await fetch(`/api/weather?lat=${d.lat}&lon=${d.lon}&units=${UNITS}`);
    const w = await res.json();
    if (!res.ok) throw new Error(w.error || "Forecast unavailable");
    if (S.selected !== d) return;
    renderCard(d, w);
  } catch (e) {
    if (S.selected === d) cardBody.innerHTML = `<h2>${esc(d.name)}<small>${esc(d.name_ko)}</small></h2><div class="loading-msg">⚠️ ${esc(e.message)}</div>`;
  }
}

function renderCard(d, w) {
  const c = w.current, u = w.units, today = w.daily[0];
  const dayName = (s, i) => i === 0 ? "Today" : new Date(s + "T00:00:00Z").toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
  cardBody.innerHTML = `
    <h2>${esc(d.name)}<small>${esc(d.name_ko)}</small></h2>
    <div class="cur">
      <img src="${ICON(c.icon)}" alt="">
      <div><div class="t">${r0(c.temp)}°</div><div class="d">${esc(c.text)}</div>
      <div class="s">H ${r0(today.max)}° · L ${r0(today.min)}° · Feels ${r0(c.feels_like)}°</div></div>
    </div>
    <div class="stats">
      <div class="stat"><small>Wind</small><b>${r0(c.wind_speed)} ${u.wind}</b></div>
      <div class="stat"><small>Humidity</small><b>${r0(c.humidity)}%</b></div>
      <div class="stat"><small>Air (AQI)</small><b style="color:${w.air_quality.aqi?.color || "inherit"}">${w.air_quality.aqi?.value ?? "--"}</b></div>
      <div class="stat"><small>Rain chance</small><b>${r0(today.pop)}%</b></div>
      <div class="stat"><small>UV max</small><b>${r0(today.uv)}</b></div>
      <div class="stat"><small>Sunset</small><b>${today.sunset.slice(11, 16)}</b></div>
    </div>
    <h4>Next 12 hours</h4>
    <div class="hrs">${w.hourly.slice(0, 12).map((h, i) => `
      <div class="hr"><span>${i ? h.time.slice(11, 13) + "h" : "Now"}</span><img src="${ICON(h.icon)}" alt="${esc(h.text)}"><b>${r0(h.temp)}°</b></div>`).join("")}
    </div>
    <h4>5 days</h4>
    <ul class="dys">${w.daily.slice(0, 5).map((x, i) => `
      <li class="dy"><span>${dayName(x.date, i)}</span><img src="${ICON(x.icon)}" alt="${esc(x.text)}">
      <span class="rg"><span>${r0(x.min)}°</span>${r0(x.max)}°</span></li>`).join("")}
    </ul>
    <a class="open" href="/?lat=${d.lat}&lon=${d.lon}&name=${encodeURIComponent(d.name)}&region=Seoul">Open full forecast →</a>`;
}

/* ======================= Live data ======================= */
async function loadLive() {
  try {
    const [w, dw] = await Promise.all([
      fetch(`/api/weather?lat=${O.lat}&lon=${O.lon}&units=${UNITS}`).then((r) => r.json()),
      fetch(`/api/districts?units=${UNITS}`).then((r) => r.json()),
    ]);
    if (w.current) {
      S.live = w;
      $("#nowIcon").src = ICON(w.current.icon);
      $("#nowTemp").textContent = r0(w.current.temp);
      $("#nowUnit").textContent = w.units.temp;
      $("#nowText").textContent = w.current.text;
      $("#nowSub").textContent = `Seoul · 서울 · wind ${r0(w.current.wind_speed)} ${w.units.wind}`;
    }
    if (dw.districts) {
      S.dwx = dw;
      updateDistrictLabels();
      drawOverlays();
    }
  } catch (e) {
    $("#nowText").textContent = "Live weather unavailable";
  }
}

/* ======================= UI wiring ======================= */
function chipGroup(sel, attr, fn) {
  const box = $(sel);
  box.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    box.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
    fn(b.dataset[attr]);
  });
}
chipGroup("#weatherChips", "w", (w) => {
  S.weatherMode = w;
  $("#liveBadge").classList.toggle("off", w !== "live");
  $("#liveBadge").textContent = w === "live" ? "● LIVE" : "PREVIEW";
});
chipGroup("#seasonChips", "s", (s) => { S.season = s; });

const timeSlider = $("#timeSlider"), timeLiveBtn = $("#timeLive");
timeSlider.addEventListener("input", () => {
  S.timeLive = false;
  S.hour = +timeSlider.value;
  timeLiveBtn.classList.remove("active");
});
timeLiveBtn.addEventListener("click", () => { S.timeLive = true; timeLiveBtn.classList.add("active"); });

const bindToggle = (id, key, fn) => $(id).addEventListener("change", (e) => { S.layers[key] = e.target.checked; fn?.(); });
bindToggle("#tTemp", "temp", () => { drawOverlays(); updateDistrictLabels(); });
bindToggle("#tBorders", "borders", () => drawOverlays());
bindToggle("#tLabels", "labels", () => { labelsEl.style.display = S.layers.labels ? "" : "none"; });
bindToggle("#tBuildings", "buildings", () => { if (buildings) buildings.visible = S.layers.buildings; });
bindToggle("#tClouds", "clouds");

$("#exag").addEventListener("input", (e) => {
  S.exag = +e.target.value;
  $("#exagVal").textContent = `${S.exag}×`;
  terrain.scale.y = S.exag;
  shared.uExag.value = S.exag;
});

const sel = $("#districtSelect");
for (const d of meta.districts) sel.add(new Option(`${d.name} · ${d.name_ko}`, d.code));
sel.addEventListener("change", () => { stopTour(); selectDistrict(meta.districts.find((d) => d.code === sel.value) || null); });

const lmBox = $("#landmarks");
for (const l of LANDMARKS) {
  const b = document.createElement("button");
  b.textContent = l.name;
  b.title = l.ko;
  b.addEventListener("click", () => { stopTour(); flyTo(groundVec(l.x, l.y), 2400, { polar: 1.05 }); });
  lmBox.appendChild(b);
}

$("#cardClose").addEventListener("click", () => selectDistrict(null));
$("#vOverview").addEventListener("click", overview);
$("#vTour").addEventListener("click", () => (S.tour ? stopTour() : startTour()));
$("#v2d").addEventListener("click", () => {
  stopTour();
  S.is2D = !S.is2D;
  $("#v2d").classList.toggle("active", S.is2D);
  const dist = Math.max(camera.position.distanceTo(controls.target), 6000);
  flyTo(controls.target.clone(), dist, S.is2D ? { polar: 0.001, az: 0 } : { polar: 0.95 });
});
$("#compass").addEventListener("click", () => {
  const dist = camera.position.distanceTo(controls.target);
  flyTo(controls.target.clone(), dist, { polar: controls.getPolarAngle(), az: 0, dur: 900 });
});
$("#fullscreenBtn").addEventListener("click", () => {
  document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.();
});
const panel = $("#panel");
if (innerWidth <= 900) panel.classList.add("collapsed");
$("#panelBtn").addEventListener("click", () => panel.classList.toggle("collapsed"));

/* ---------- Pointer: hover tooltip + click to select ---------- */
const tip = $("#tooltip"), coordsEl = $("#coords");
let down = null, hoverQueued = false, lastPointer = null;
canvas.addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY }; anim = null; stopTour(); });
canvas.addEventListener("pointerup", (e) => {
  if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
  const p = pickGround(e.clientX, e.clientY);
  const d = p && districtAt(p.x, p.y);
  if (d && d !== S.selected) selectDistrict(d);
});
canvas.addEventListener("pointermove", (e) => {
  lastPointer = e;
  if (hoverQueued) return;
  hoverQueued = true;
  requestAnimationFrame(() => {
    hoverQueued = false;
    const ev = lastPointer;
    const p = ev.buttons === 0 && ev.pointerType === "mouse" ? pickGround(ev.clientX, ev.clientY) : null;
    const d = p && districtAt(p.x, p.y);
    if (p) {
      const [lat, lon] = toLatLon(p.x, p.y);
      coordsEl.textContent = `${lat.toFixed(4)}° N · ${lon.toFixed(4)}° E · ${r0(elevAt(p.x, p.y))} m`;
    }
    if (!d) { tip.classList.add("hidden"); canvas.style.cursor = ""; return; }
    const w = S.dwx?.districts.find((x) => x.code === d.code);
    tip.innerHTML = `<b>${esc(d.name)}</b><span class="ko">${esc(d.name_ko)}</span>` +
      (w ? `<br>${r0(w.temp)}${S.dwx.units} · ${esc(w.text)}` : "");
    tip.style.left = ev.clientX + "px";
    tip.style.top = ev.clientY + "px";
    tip.classList.remove("hidden");
    canvas.style.cursor = "pointer";
  });
});
canvas.addEventListener("pointerleave", () => tip.classList.add("hidden"));

addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

/* ======================= Frame loop ======================= */
const C = (h) => new THREE.Color(h);
const SKY = {
  dayTop: C("#2a6bd1"), dayHor: C("#a4cdf2"),
  goldTop: C("#34477f"), goldHor: C("#f3a46e"),
  nightTop: C("#060b1c"), nightHor: C("#2b2a44"),
  greyTopD: C("#77818f"), greyHorD: C("#aab2bc"), greyTopN: C("#0d1018"), greyHorN: C("#1b2030"),
  fogD: C("#c9ced6"), fogN: C("#232836"),
};
const top_ = new THREE.Color(), hor_ = new THREE.Color(), tmp = new THREE.Color(), tmp2 = new THREE.Color();
const sunDir = new THREE.Vector3();
const camInv = new THREE.Quaternion(), vel = new THREE.Vector3();
let last = performance.now(), nextFlash = 3, lastLabelTime = "";

function frame(now) {
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  const time = now / 1000;
  shared.uTime.value = time;
  skyUniforms.uTime.value = time;

  // ---- weather (smoothly approach targets) ----
  const W = weatherTarget();
  const k = 1 - Math.exp(-dt * 1.5);
  for (const key of ["cloud", "rain", "snow", "fog", "storm"]) env[key] = lerp(env[key], W[key], k);
  const windRad = (W.windDir * Math.PI) / 180; // direction wind comes FROM
  env.windX = lerp(env.windX, -Math.sin(windRad) * W.wind / 3.6, k);
  env.windZ = lerp(env.windZ, Math.cos(windRad) * W.wind / 3.6, k);

  // ---- season + snow cover (recolours terrain only when it changes) ----
  colorTerrain(currentSeason(), Math.round(clamp(env.snow * 1.4, 0, 1) * 4) / 4);

  // ---- sun ----
  const date = sceneDate();
  const hm = kstHM(date);
  if (hm !== lastLabelTime) {
    lastLabelTime = hm;
    $("#timeLabel").textContent = `${hm} KST`;
    if (S.timeLive) timeSlider.value = +hm.slice(0, 2) + +hm.slice(3) / 60;
  }
  const { alt, az } = sunPosition(date, O.lat, O.lon);
  const altDeg = (alt * 180) / Math.PI;
  sunDir.set(Math.sin(az) * Math.cos(alt), Math.sin(alt), -Math.cos(az) * Math.cos(alt));
  const day = smooth(-7, 8, altDeg);
  const golden = smooth(-6, 1, altDeg) * (1 - smooth(5, 18, altDeg));
  const cloud = env.cloud;

  // ---- lightning ----
  if (env.storm > 0.5 && !REDUCED_MOTION) {
    nextFlash -= dt;
    if (nextFlash < 0) { env.flash = 1; nextFlash = 2 + Math.random() * 7; }
  }
  env.flash *= Math.exp(-dt * 7);
  const flicker = env.flash * (0.6 + 0.4 * Math.sin(time * 60));

  // ---- sky colours ----
  top_.copy(SKY.nightTop).lerp(SKY.dayTop, day).lerp(SKY.goldTop, golden * 0.7);
  hor_.copy(SKY.nightHor).lerp(SKY.dayHor, day).lerp(SKY.goldHor, golden * 0.85);
  tmp.copy(SKY.greyTopN).lerp(SKY.greyTopD, day);
  tmp2.copy(SKY.greyHorN).lerp(SKY.greyHorD, day);
  top_.lerp(tmp, cloud * 0.85);
  hor_.lerp(tmp2, cloud * 0.8);
  tmp.copy(SKY.fogN).lerp(SKY.fogD, day);
  hor_.lerp(tmp, env.fog * 0.85);
  top_.lerp(tmp, env.fog * 0.6);
  top_.multiplyScalar(1 - env.storm * 0.45);
  hor_.multiplyScalar(1 - env.storm * 0.4);
  if (flicker > 0.01) { top_.lerp(C("#c9d6ff"), flicker * 0.6); hor_.lerp(C("#e0e7ff"), flicker * 0.6); }
  skyUniforms.uTop.value.copy(top_);
  skyUniforms.uHorizon.value.copy(hor_);
  skyUniforms.uGround.value.copy(hor_).multiplyScalar(0.35);
  skyUniforms.uSunDir.value.copy(sunDir);
  skyUniforms.uSunVis.value = (1 - cloud * 0.9) * (1 - env.fog * 0.8) * smooth(-3, 1, altDeg);
  skyUniforms.uSunColor.value.setRGB(1, lerp(0.55, 0.92, smooth(0, 20, altDeg)), lerp(0.3, 0.8, smooth(0, 20, altDeg)));
  skyUniforms.uStars.value = (1 - smooth(-14, -4, altDeg)) * (1 - cloud * 0.95) * (1 - env.fog);
  sky.position.copy(camera.position);

  scene.fog.color.copy(hor_);
  scene.fog.density = 7e-6 + cloud * 5e-6 + env.rain * 1.6e-5 + env.snow * 2.4e-5 + env.fog * 9e-5;

  // ---- lights ----
  sunLight.position.copy(controls.target).addScaledVector(sunDir, 50000);
  sunLight.target.position.copy(controls.target);
  sunLight.intensity = 3.0 * smooth(-2, 10, altDeg) * (1 - 0.72 * cloud) * (1 - 0.5 * env.fog);
  sunLight.color.setRGB(1, lerp(0.62, 0.96, smooth(0, 25, altDeg)), lerp(0.4, 0.9, smooth(0, 25, altDeg)));
  hemi.color.copy(top_).lerp(C("#ffffff"), 0.35);
  hemi.groundColor.setRGB(0.17, 0.16, 0.13);
  hemi.intensity = 0.55 + day * (0.75 - 0.2 * cloud) + flicker * 2.5;
  if (day < 0.5) hemi.color.lerp(C("#8fa6d8"), 1 - day * 2); // cool moonlight

  const night = 1 - smooth(-5, 5, altDeg);
  shared.uNight.value = clamp(night + cloud * env.storm * 0.3, 0, 1);
  renderer.toneMappingExposure = lerp(1.15, 1.0, day);
  const isNight = night > 0.5;
  if (isNight !== overlayNight || overlayLook !== `${currentSeason()}-${env.snow > 0.3}`) drawOverlays(isNight);

  // sun shadows cover the area around the view centre (sharper when zoomed in)
  const viewDist = camera.position.distanceTo(controls.target);
  const ext = clamp(viewDist * 0.75, 1200, 16000);
  const sc = sunLight.shadow.camera;
  if (sc.right !== ext) {
    sc.left = sc.bottom = -ext; sc.right = sc.top = ext;
    sc.near = 100; sc.far = 120000;
    sc.updateProjectionMatrix();
  }
  sunLight.position.copy(controls.target).addScaledVector(sunDir, 50000);
  groundPlane.material.color.copy(hor_).lerp(C("#5d6152"), 0.6).multiplyScalar(lerp(0.25, 1, day));

  // city life: trees, traffic, trains, boats, planes
  if (life) {
    const hourKST = ((date.getTime() + KST) / 3600e3) % 24;
    life.update(dt, time, {
      camera, night, hourKST, season: currentSeason(), snow: env.snow > 0.3, reduceMotion: REDUCED_MOTION,
      target: controls.target, viewDist,
    });
  }
  terrainMat.emissiveIntensity = isNight ? 0.6 : 0.45;

  // water colour follows the sky
  waterMat.color.copy(hor_).lerp(C("#3b5866"), 0.7).multiplyScalar(lerp(0.3, 0.9, day));
  if (water) water.position.y = 0.6 * S.exag;

  // N Seoul Tower: sits on Namsan, lit at night, blinking beacon
  const [tx, ty] = tower.userData.xy;
  tower.position.set(tx, elevAt(tx, ty) * S.exag - 5, -ty);
  tower.userData.mat.emissiveIntensity = night * 0.9;
  tower.userData.beacon.visible = Math.sin(time * 3) > 0 || day > 0.5;

  // ---- clouds ----
  const showClouds = S.layers.clouds;
  clouds.visible = showClouds;
  if (showClouds) {
    tmp.setRGB(1, 1, 1).multiplyScalar(lerp(0.12, 1, day)).lerp(top_, 0.35);
    for (const s of clouds.children) {
      s.position.x += env.windX * dt * 8;
      s.position.z += env.windZ * dt * 8;
      if (s.position.x > xmax) s.position.x = T.xmin; else if (s.position.x < T.xmin) s.position.x = xmax;
      if (-s.position.z > T.ymax) s.position.z = -ymin; else if (-s.position.z < ymin) s.position.z = -T.ymax;
      const dCam = camera.position.distanceTo(s.position);
      s.material.opacity = smooth(0.15, 0.9, cloud) * 0.8 * s.userData.o * smooth(1500, 6000, dCam);
      s.material.color.copy(tmp).multiplyScalar(1 - env.storm * 0.5);
    }
  }

  // ---- rain & snow (camera-space particle boxes) ----
  camInv.copy(camera.quaternion).invert();
  const rainA = REDUCED_MOTION ? 0 : env.rain;
  rainMat.opacity = rainA * 0.5;
  rain.visible = rainA > 0.02;
  if (rain.visible) {
    vel.set(env.windX * 0.6, -32, env.windZ * 0.6).applyQuaternion(camInv);
    const seg = rainGeo.attributes.position.array;
    const count = Math.floor(RAIN_N * clamp(rainA, 0, 1));
    for (let i = 0; i < count; i++) {
      let x = rainP[3 * i] + vel.x * dt, y = rainP[3 * i + 1] + vel.y * dt, z = rainP[3 * i + 2] + vel.z * dt;
      if (y < -BOX.y) y += 2 * BOX.y; else if (y > BOX.y) y -= 2 * BOX.y;
      if (x < -BOX.x) x += 2 * BOX.x; else if (x > BOX.x) x -= 2 * BOX.x;
      if (z > -BOX.z0) z -= BOX.z1 - BOX.z0; else if (z < -BOX.z1) z += BOX.z1 - BOX.z0;
      rainP[3 * i] = x; rainP[3 * i + 1] = y; rainP[3 * i + 2] = z;
      seg[6 * i] = x; seg[6 * i + 1] = y; seg[6 * i + 2] = z;
      seg[6 * i + 3] = x - vel.x * 0.045; seg[6 * i + 4] = y - vel.y * 0.045; seg[6 * i + 5] = z - vel.z * 0.045;
    }
    rainGeo.setDrawRange(0, count * 2);
    rainGeo.attributes.position.needsUpdate = true;
    rainMat.color.setRGB(0.75, 0.82, 0.92).multiplyScalar(lerp(0.4, 1, day) + flicker);
  }
  const snowA = REDUCED_MOTION ? 0 : env.snow;
  snowMat.opacity = snowA * 0.95;
  snow.visible = snowA > 0.02;
  if (snow.visible) {
    vel.set(env.windX * 0.35, -1.8, env.windZ * 0.35).applyQuaternion(camInv);
    const count = Math.floor(SNOW_N * clamp(snowA, 0, 1));
    for (let i = 0; i < count; i++) {
      const sway = Math.sin(time * 1.3 + i) * 0.6;
      let x = snowP[3 * i] + (vel.x + sway) * dt, y = snowP[3 * i + 1] + vel.y * dt, z = snowP[3 * i + 2] + vel.z * dt;
      if (y < -BOX.y) y += 2 * BOX.y; else if (y > BOX.y) y -= 2 * BOX.y;
      if (x < -BOX.x) x += 2 * BOX.x; else if (x > BOX.x) x -= 2 * BOX.x;
      const zr = BOX.z1 * 0.6;
      if (z > -BOX.z0) z -= zr - BOX.z0; else if (z < -zr) z += zr - BOX.z0;
      snowP[3 * i] = x; snowP[3 * i + 1] = y; snowP[3 * i + 2] = z;
    }
    snowGeo.setDrawRange(0, count);
    snowGeo.attributes.position.needsUpdate = true;
    snowMat.color.setRGB(1, 1, 1).multiplyScalar(lerp(0.35, 1, day));
  }

  // ---- camera ----
  stepAnim(now);
  controls.enabled = !anim;
  controls.update();
  const ground = elevAt(camera.position.x, -camera.position.z) * S.exag + 60;
  if (camera.position.y < ground) camera.position.y = ground;
  $("#compass svg").style.transform = `rotate(${controls.getAzimuthalAngle()}rad)`;

  updateLabels();
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

/* ======================= Start ======================= */
mark("scene setup");
colorTerrain(currentSeason(), 0);
mark("terrain colours");
drawOverlays(false);
mark("overlays");
try {
  await loadBuildings();
} catch (e) {
  console.warn("Buildings unavailable:", e);
}
let life = null;
try {
  setLoad("Bringing the city to life…", 0.85);
  await nextFrame();
  life = await createLife({ scene, meta, elevAt, shared, toXY, sprite: flakeTex, treesP, setLoad: (t) => setLoad(t, 0.9) });
  mark(`life (${JSON.stringify(life.stats)})`);
} catch (e) {
  console.warn("City life unavailable:", e);
}
for (const [id, key] of [["#tTrees", "trees"], ["#tTraffic", "traffic"], ["#tBoats", "water"]]) {
  $(id)?.addEventListener("change", (e) => life?.setLayer(key, e.target.checked));
}
// handy for debugging in the browser console: seoul3d.flyTo(...), seoul3d.S
window.seoul3d = { camera, controls, scene, S, env, flyTo, groundVec, toXY, life };
setLoad(`Ready — ${buildingCount.toLocaleString()} buildings`, 1);
mark(`buildings (${buildingCount})`);
loadLive();
setInterval(loadLive, 10 * 60 * 1000);
requestAnimationFrame(frame);
setTimeout(() => loaderEl.classList.add("done"), 300);
setTimeout(overview, 400);
